import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { getGovernancePolicy, isSelfAdministrativeAllowed } from './governancePolicyRegistry';

const PLATFORM_NOTIFICATIONS_CATEGORY = 'platform_notifications';
const PLATFORM_NOTIFICATIONS_LOCK_KEY = 2026121501;
const MAX_STORED_NOTIFICATIONS = 200;
const PENDING_DISCOVERY_BATCH_SIZE = 100;
const MAX_PENDING_DISCOVERY_BATCHES = 10;

const ACTION_LABELS: Record<string, string> = {
  'tenant.archive': 'أرشفة مؤسسة',
  'tenant.delete': 'حذف مؤسسة نهائياً',
  'super_admin.status_change': 'تغيير حالة Super Admin',
  'platform_user.role_change': 'تغيير دور مستخدم منصة',
  'platform_role.update': 'تعديل دور منصة حساس',
  'tenant.data_export': 'تصدير بيانات مؤسسة',
  'role_template.update': 'تعديل قالب دور معياري',
  'user.mfa_reset': 'إعادة تعيين المصادقة متعددة العوامل (MFA)',
};

type DbClient = typeof prisma | Prisma.TransactionClient;

export interface StoredPlatformNotification {
  id: number;
  userId: number;
  type: string;
  idempotencyKey: string;
  title: string;
  message: string;
  entityType: string;
  entityId: number;
  metadata: Record<string, unknown>;
  readAt: string | null;
  createdAt: string;
}

interface StoredPlatformNotificationsState {
  nextId: number;
  items: StoredPlatformNotification[];
}

export interface PlatformNotificationFilters {
  page?: string | number;
  limit?: string | number;
  unreadOnly?: string | boolean;
}

export interface PendingApprovalNotificationTarget {
  id: number;
  action: string;
  approval_mode?: string | null;
  entity_type: string;
  entity_id: number | null;
  requested_by_user_id: number;
  payload_snapshot?: unknown;
  reason?: string | null;
  expires_at: Date;
  created_at: Date;
}

const resolveApprovalMode = (mode: unknown): 'four_eyes' | 'self_administrative' =>
  mode === 'self_administrative' ? 'self_administrative' : 'four_eyes';

const toPositiveInt = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const buildPendingKey = (
  approvalRequestId: number,
  reviewerUserId: number,
  approvalMode: 'four_eyes' | 'self_administrative' = 'four_eyes'
): string => `${approvalMode}:pending:${approvalRequestId}:user:${reviewerUserId}`;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const parseStoredState = (rawSettings: unknown): StoredPlatformNotificationsState => {
  if (!isPlainObject(rawSettings)) {
    return { nextId: 1, items: [] };
  }
  const rawItems = Array.isArray(rawSettings.items) ? rawSettings.items : [];
  const items: StoredPlatformNotification[] = [];
  let maxId = 0;

  for (const entry of rawItems) {
    if (!isPlainObject(entry)) continue;
    const id = toPositiveInt(entry.id);
    const userId = toPositiveInt(entry.userId);
    const entityId = toPositiveInt(entry.entityId);
    if (!id || !userId || !entityId) continue;
    if (typeof entry.idempotencyKey !== 'string' || !entry.idempotencyKey) continue;
    maxId = Math.max(maxId, id);
    items.push({
      id,
      userId,
      type: typeof entry.type === 'string' ? entry.type : 'approval_request.pending',
      idempotencyKey: entry.idempotencyKey,
      title: typeof entry.title === 'string' ? entry.title : 'طلب موافقة مزدوجة معلق للمراجعة',
      message: typeof entry.message === 'string' ? entry.message : '',
      entityType: typeof entry.entityType === 'string' ? entry.entityType : 'approval_request',
      entityId,
      metadata: isPlainObject(entry.metadata) ? entry.metadata : {},
      readAt: typeof entry.readAt === 'string' ? entry.readAt : null,
      createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : new Date().toISOString(),
    });
  }

  const nextIdRaw = toPositiveInt(rawSettings.nextId);
  return {
    nextId: Math.max(nextIdRaw ?? 1, maxId + 1),
    items,
  };
};

const trimStateItems = (items: StoredPlatformNotification[]): StoredPlatformNotification[] => {
  if (items.length <= MAX_STORED_NOTIFICATIONS) return items;
  const unread = items.filter((item) => item.readAt === null);
  const read = items
    .filter((item) => item.readAt !== null)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  const remainingSlots = Math.max(0, MAX_STORED_NOTIFICATIONS - unread.length);
  return [...unread, ...read.slice(0, remainingSlots)];
};

/**
 * Atomically initializes (on cold start) and locks the `platform_notifications`
 * row inside the caller's transaction so concurrent requests never race on a
 * missing row or lose updates. Lock order: always acquired after governance
 * approval/invariant locks, never before `approval_requests` row locks.
 */
const lockSettingsRow = async (tx: DbClient): Promise<void> => {
  if (typeof (tx as any).$queryRaw === 'function') {
    await (tx as any).$queryRaw`SELECT pg_advisory_xact_lock(${PLATFORM_NOTIFICATIONS_LOCK_KEY})::text`;
  }
  if (typeof (tx as any).$executeRaw === 'function') {
    const initialSettings = JSON.stringify({ nextId: 1, items: [] });
    await (tx as any).$executeRaw`
      INSERT INTO "platform_settings" ("category", "settings", "created_at", "updated_at")
      VALUES (${PLATFORM_NOTIFICATIONS_CATEGORY}, ${initialSettings}::jsonb, NOW(), NOW())
      ON CONFLICT ("category") DO NOTHING
    `;
  }
  if (typeof (tx as any).$queryRaw === 'function') {
    await (tx as any).$queryRaw`SELECT id FROM platform_settings WHERE category = ${PLATFORM_NOTIFICATIONS_CATEGORY} FOR UPDATE`;
  }
};

const readStateFromClient = async (client: DbClient): Promise<StoredPlatformNotificationsState> => {
  const row = await client.platform_settings.findUnique({
    where: { category: PLATFORM_NOTIFICATIONS_CATEGORY },
    select: { settings: true },
  });
  return parseStoredState(row?.settings);
};

const saveStateWithClient = async (client: DbClient, state: StoredPlatformNotificationsState): Promise<void> => {
  const trimmed: StoredPlatformNotificationsState = {
    nextId: state.nextId,
    items: trimStateItems(state.items),
  };
  await client.platform_settings.upsert({
    where: { category: PLATFORM_NOTIFICATIONS_CATEGORY },
    create: {
      category: PLATFORM_NOTIFICATIONS_CATEGORY,
      settings: trimmed as unknown as Prisma.InputJsonValue,
    },
    update: {
      settings: trimmed as unknown as Prisma.InputJsonValue,
    },
  });
};

const countActiveSuperAdminsIfAvailable = async (tx: DbClient): Promise<number | null> => {
  if (typeof (tx as any).users?.count !== 'function') return null;
  const count = await (tx as any).users.count({
    where: { is_active: true, is_super_admin: true },
  });
  return typeof count === 'number' ? count : null;
};

const isReviewerEligibleForApproval = (
  reviewerUserId: number,
  approval: Pick<
    PendingApprovalNotificationTarget,
    'action' | 'approval_mode' | 'entity_id' | 'requested_by_user_id' | 'payload_snapshot' | 'reason'
  >,
  activeSuperAdminCount: number | null = null
): boolean => {
  if (approval.action === 'user.mfa_reset' && approval.entity_id === reviewerUserId) return false;
  const mode = resolveApprovalMode(approval.approval_mode);
  if (mode === 'self_administrative') {
    if (approval.requested_by_user_id !== reviewerUserId) return false;
    if (activeSuperAdminCount !== 1) return false;
    try {
      const policy = getGovernancePolicy(approval.action);
      const snapshotPayload = isPlainObject(approval.payload_snapshot) ? approval.payload_snapshot : null;
      if (!isSelfAdministrativeAllowed(policy, { payload: snapshotPayload })) return false;
      if (approval.reason !== undefined) {
        const trimmedReason = typeof approval.reason === 'string' ? approval.reason.trim() : '';
        if (trimmedReason.length < policy.minSelfAdministrativeReasonLength) return false;
      }
    } catch {
      return false;
    }
    return true;
  }
  return approval.requested_by_user_id !== reviewerUserId;
};

const buildApprovalNotificationRecord = (
  id: number,
  reviewerUserId: number,
  approval: PendingApprovalNotificationTarget,
  now: Date
): StoredPlatformNotification => {
  const mode = resolveApprovalMode(approval.approval_mode);
  const actionLabel = ACTION_LABELS[approval.action] ?? approval.action;
  const actionUrl = `/admin/platform?approvalId=${approval.id}#approvals`;
  const isSelfAdmin = mode === 'self_administrative';
  return {
    id,
    userId: reviewerUserId,
    type: isSelfAdmin ? 'approval_request.self_administrative_pending' : 'approval_request.pending',
    idempotencyKey: buildPendingKey(approval.id, reviewerUserId, mode),
    title: isSelfAdmin ? 'طلب اعتماد إداري ذاتي معلق للمراجعة' : 'طلب موافقة مزدوجة معلق للمراجعة',
    message: isSelfAdmin
      ? `الطلب #${approval.id} (${actionLabel}) بانتظار الاعتماد والتنفيذ الإداري الذاتي.`
      : `الطلب #${approval.id} (${actionLabel}) بانتظار المراجعة والاعتماد.`,
    entityType: 'approval_request',
    entityId: approval.id,
    metadata: {
      approvalRequestId: approval.id,
      action: approval.action,
      approvalMode: mode,
      approvalStatus: 'pending',
      targetEntityType: approval.entity_type,
      targetEntityId: approval.entity_id,
      requestedByUserId: approval.requested_by_user_id,
      expiresAt: approval.expires_at.toISOString(),
      actionUrl,
    },
    readAt: null,
    createdAt: (approval.created_at ?? now).toISOString(),
  };
};

const mapNotificationDto = (item: StoredPlatformNotification) => ({
  id: item.id,
  organizationId: null as number | null,
  userId: item.userId,
  type: item.type,
  title: item.title,
  message: item.message,
  entityType: item.entityType,
  entityId: item.entityId,
  metadata: item.metadata,
  readAt: item.readAt,
  createdAt: item.createdAt,
});

const assertActiveSuperAdmin = async (client: DbClient, userId: number): Promise<void> => {
  if (typeof (client as any).users?.findUnique !== 'function') return;
  const user = await (client as any).users.findUnique({
    where: { id: userId },
    select: { id: true, is_active: true, is_super_admin: true },
  });
  if (!user || !user.is_active || !Boolean(user.is_super_admin)) {
    throw new ApiError(403, 'هذه العملية محصورة بالمدير الأعلى النشط للمنصة', {
      code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
    });
  }
};

export const notifyPendingApprovalReviewersInTx = async (
  tx: DbClient,
  approval: PendingApprovalNotificationTarget
): Promise<void> => {
  if (
    typeof (tx as any).users?.findMany !== 'function'
    || typeof (tx as any).platform_settings?.findUnique !== 'function'
    || typeof (tx as any).platform_settings?.upsert !== 'function'
  ) {
    return;
  }

  const mode = resolveApprovalMode(approval.approval_mode);
  const activeSuperAdminCount = mode === 'self_administrative'
    ? await countActiveSuperAdminsIfAvailable(tx)
    : null;
  if (mode === 'self_administrative' && activeSuperAdminCount !== 1) {
    return;
  }

  const excludedUserIds = [
    ...(mode === 'four_eyes' ? [approval.requested_by_user_id] : []),
    ...(approval.action === 'user.mfa_reset' && approval.entity_id ? [approval.entity_id] : []),
  ];

  const reviewers = await (tx as any).users.findMany({
    where: {
      is_active: true,
      is_super_admin: true,
      ...(mode === 'self_administrative'
        ? { id: approval.requested_by_user_id }
        : { id: { notIn: excludedUserIds } }),
    },
    select: { id: true },
  });
  if (!Array.isArray(reviewers) || reviewers.length === 0) return;

  await lockSettingsRow(tx);
  const state = await readStateFromClient(tx);
  const existingKeys = new Set(state.items.map((item) => item.idempotencyKey));
  const now = new Date();
  let changed = false;

  for (const reviewer of reviewers) {
    const reviewerId = toPositiveInt(reviewer?.id);
    if (!reviewerId || !isReviewerEligibleForApproval(reviewerId, approval, activeSuperAdminCount)) continue;
    const key = buildPendingKey(approval.id, reviewerId, mode);
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    state.items.push(buildApprovalNotificationRecord(state.nextId++, reviewerId, approval, now));
    changed = true;
  }

  if (changed) {
    await saveStateWithClient(tx, state);
  }
};

const buildCleanMetadata = (
  metadata: Record<string, unknown>,
  updates: Record<string, unknown>
): Record<string, unknown> => {
  const next: Record<string, unknown> = { ...metadata, ...updates };
  delete next.suspendedByIneligibility;
  delete next.priorReadAt;
  return next;
};

export const resolvePendingApprovalNotificationsInTx = async (
  tx: DbClient,
  approvalRequestId: number
): Promise<void> => {
  if (
    typeof (tx as any).platform_settings?.findUnique !== 'function'
    || typeof (tx as any).platform_settings?.upsert !== 'function'
  ) {
    return;
  }

  await lockSettingsRow(tx);
  const state = await readStateFromClient(tx);
  const nowIso = new Date().toISOString();
  let changed = false;

  for (const item of state.items) {
    if (item.entityType === 'approval_request' && item.entityId === approvalRequestId) {
      if (item.readAt === null) {
        item.readAt = nowIso;
        changed = true;
      }
      if (
        item.metadata.approvalStatus !== 'resolved'
        || item.metadata.suspendedByIneligibility !== undefined
        || item.metadata.priorReadAt !== undefined
      ) {
        item.metadata = buildCleanMetadata(item.metadata, { approvalStatus: 'resolved' });
        changed = true;
      }
    }
  }

  if (changed) {
    await saveStateWithClient(tx, state);
  }
};

const APPROVAL_NOTIFICATION_SELECT = {
  id: true,
  action: true,
  approval_mode: true,
  entity_type: true,
  entity_id: true,
  requested_by_user_id: true,
  payload_snapshot: true,
  reason: true,
  expires_at: true,
  created_at: true,
} as const;

const fetchLivePendingApprovalsForReconciliation = async (
  tx: DbClient,
  now: Date,
  trackedApprovalIds: number[]
): Promise<{ rows: PendingApprovalNotificationTarget[]; completeScan: boolean }> => {
  const byId = new Map<number, PendingApprovalNotificationTarget>();
  let lastId: number | undefined;
  let completeScan = false;

  for (let batchIdx = 0; batchIdx < MAX_PENDING_DISCOVERY_BATCHES; batchIdx += 1) {
    const batch = await (tx as any).approval_requests.findMany({
      where: {
        status: 'pending',
        expires_at: { gt: now },
        ...(lastId !== undefined ? { id: { gt: lastId } } : {}),
      },
      orderBy: { id: 'asc' },
      take: PENDING_DISCOVERY_BATCH_SIZE,
      select: APPROVAL_NOTIFICATION_SELECT,
    });
    const rows = (Array.isArray(batch) ? batch : []) as PendingApprovalNotificationTarget[];
    let newInBatch = 0;
    for (const row of rows) {
      if (!byId.has(row.id)) {
        byId.set(row.id, row);
        newInBatch += 1;
      }
      lastId = lastId === undefined ? row.id : Math.max(lastId, row.id);
    }
    if (rows.length < PENDING_DISCOVERY_BATCH_SIZE || newInBatch === 0) {
      completeScan = true;
      break;
    }
  }

  // If discovery reached the batch safety cap, explicitly check any still-unseen tracked IDs
  // so pending notifications beyond the cap are never falsely marked resolved.
  if (!completeScan) {
    const missingTrackedIds = trackedApprovalIds.filter((id) => !byId.has(id));
    if (missingTrackedIds.length > 0) {
      const trackedRows = await (tx as any).approval_requests.findMany({
        where: {
          id: { in: missingTrackedIds },
          status: 'pending',
          expires_at: { gt: now },
        },
        select: APPROVAL_NOTIFICATION_SELECT,
      });
      for (const row of (Array.isArray(trackedRows) ? trackedRows : []) as PendingApprovalNotificationTarget[]) {
        byId.set(row.id, row);
      }
    }
  }

  return { rows: Array.from(byId.values()), completeScan };
};

export const listPlatformNotifications = async (
  actorUserIdInput: number,
  filters: PlatformNotificationFilters = {}
) => {
  const actorUserId = toPositiveInt(actorUserIdInput);
  if (!actorUserId) {
    throw new ApiError(403, 'مستخدم المنصة غير صالح');
  }

  const page = Math.max(1, Number.parseInt(String(filters.page || ''), 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(filters.limit || ''), 10) || 25));
  const unreadOnly = filters.unreadOnly === true || filters.unreadOnly === 'true';

  const items = await prisma.$transaction(async (tx) => {
    await assertActiveSuperAdmin(tx, actorUserId);

    const hasSettingsStore =
      typeof (tx as any).platform_settings?.findUnique === 'function'
      && typeof (tx as any).platform_settings?.upsert === 'function';

    if (!hasSettingsStore) {
      return [] as StoredPlatformNotification[];
    }

    await lockSettingsRow(tx);
    const state = await readStateFromClient(tx);
    const now = new Date();
    const nowIso = now.toISOString();
    let changed = false;

    if (typeof (tx as any).approval_requests?.findMany === 'function') {
      const trackedApprovalIds = Array.from(
        new Set(
          state.items
            .filter((item) => item.userId === actorUserId && item.entityType === 'approval_request')
            .map((item) => item.entityId)
        )
      );
      const [{ rows: livePendingRows }, activeSuperAdminCount] = await Promise.all([
        fetchLivePendingApprovalsForReconciliation(tx, now, trackedApprovalIds),
        countActiveSuperAdminsIfAvailable(tx),
      ]);

      const livePendingById = new Map<number, PendingApprovalNotificationTarget>(
        livePendingRows.map((row) => [row.id, row])
      );
      const existingByKey = new Map<string, StoredPlatformNotification>(
        state.items.map((item) => [item.idempotencyKey, item])
      );

      for (const approval of livePendingRows) {
        if (!isReviewerEligibleForApproval(actorUserId, approval, activeSuperAdminCount)) continue;
        const mode = resolveApprovalMode(approval.approval_mode);
        const key = buildPendingKey(approval.id, actorUserId, mode);
        const existing = existingByKey.get(key);
        if (!existing) {
          const createdItem = buildApprovalNotificationRecord(state.nextId++, actorUserId, approval, now);
          existingByKey.set(key, createdItem);
          state.items.push(createdItem);
          changed = true;
          continue;
        }
        if (existing.metadata.suspendedByIneligibility === true) {
          const restoredReadAt =
            typeof existing.metadata.priorReadAt === 'string' ? existing.metadata.priorReadAt : null;
          existing.readAt = restoredReadAt;
          existing.metadata = buildCleanMetadata(existing.metadata, {
            approvalStatus: 'pending',
            approvalMode: mode,
          });
          changed = true;
        }
      }

      for (const item of state.items) {
        if (item.userId === actorUserId && item.entityType === 'approval_request') {
          const liveRow = livePendingById.get(item.entityId);
          if (!liveRow) {
            if (item.readAt === null) {
              item.readAt = nowIso;
              changed = true;
            }
            if (
              item.metadata.approvalStatus !== 'resolved'
              || item.metadata.suspendedByIneligibility !== undefined
              || item.metadata.priorReadAt !== undefined
            ) {
              item.metadata = buildCleanMetadata(item.metadata, { approvalStatus: 'resolved' });
              changed = true;
            }
          } else if (!isReviewerEligibleForApproval(actorUserId, liveRow, activeSuperAdminCount)) {
            if (item.metadata.suspendedByIneligibility !== true || item.metadata.approvalStatus !== 'resolved') {
              const priorReadAt =
                item.metadata.suspendedByIneligibility === true
                  ? (item.metadata.priorReadAt ?? null)
                  : item.readAt;
              item.readAt = item.readAt ?? nowIso;
              item.metadata = {
                ...item.metadata,
                approvalStatus: 'resolved',
                suspendedByIneligibility: true,
                priorReadAt,
              };
              changed = true;
            }
          } else {
            const liveMode = resolveApprovalMode(liveRow.approval_mode);
            if (item.metadata.approvalStatus !== 'pending' || item.metadata.approvalMode !== liveMode) {
              item.metadata = { ...item.metadata, approvalStatus: 'pending', approvalMode: liveMode };
              changed = true;
            }
          }
        }
      }
    }

    if (changed) {
      await saveStateWithClient(tx, state);
    }

    return state.items.filter((item) => item.userId === actorUserId);
  });

  const sorted = [...items].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() || b.id - a.id
  );
  const unreadCount = sorted.filter((item) => item.readAt === null).length;
  const filtered = unreadOnly ? sorted.filter((item) => item.readAt === null) : sorted;
  const total = filtered.length;
  const paged = filtered.slice((page - 1) * limit, page * limit);

  return {
    data: paged.map(mapNotificationDto),
    unreadCount,
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
};

export const markPlatformNotificationRead = async (
  actorUserIdInput: number,
  notificationIdInput: string | number
): Promise<void> => {
  const actorUserId = toPositiveInt(actorUserIdInput);
  if (!actorUserId) {
    throw new ApiError(403, 'مستخدم المنصة غير صالح');
  }

  const notificationId = toPositiveInt(notificationIdInput);
  if (notificationId === null) {
    throw new ApiError(404, 'الإشعار غير موجود');
  }

  await prisma.$transaction(async (tx) => {
    await assertActiveSuperAdmin(tx, actorUserId);

    if (
      typeof (tx as any).platform_settings?.findUnique !== 'function'
      || typeof (tx as any).platform_settings?.upsert !== 'function'
    ) {
      throw new ApiError(404, 'الإشعار غير موجود');
    }

    await lockSettingsRow(tx);
    const state = await readStateFromClient(tx);
    const target = state.items.find((item) => item.id === notificationId && item.userId === actorUserId);
    if (!target) {
      throw new ApiError(404, 'الإشعار غير موجود');
    }

    if (target.readAt === null) {
      target.readAt = new Date().toISOString();
      await saveStateWithClient(tx, state);
    }
  });
};
