import crypto from 'node:crypto';
import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { recordAuditEvent } from './auditService';
import {
  APPROVAL_MODES,
  GOVERNANCE_ACTIONS,
  assertActorCanApprovePolicy,
  assertActorCanRequestPolicy,
  assertSelfAdministrativePreconditions,
  canActorApproveAction,
  canActorViewApprovalRequest,
  getGovernancePolicy,
  isSelfAdministrativeAllowed,
  type ApprovalMode,
  type GovernanceAction,
  type GovernanceActorProfile,
} from './governancePolicyRegistry';
import { assertRecentMfaVerificationInTx } from './mfaService';
import {
  notifyPendingApprovalReviewersInTx,
  resolvePendingApprovalNotificationsInTx,
} from './platformNotificationService';
import { getEffectivePlatformPermissions } from './rbacService';
import { countActiveSuperAdmins, lockSuperAdminInvariant } from './superAdminInvariant';

export const FOUR_EYES_ACTIONS = GOVERNANCE_ACTIONS;

export type FourEyesAction = GovernanceAction;
export { APPROVAL_MODES, type ApprovalMode };

export const APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'executed',
  'cancelled',
  'expired',
] as const;

export type ApprovalStatus = typeof APPROVAL_STATUSES[number];

const MAX_REASON_LENGTH = 500;
const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_APPROVAL_TTL_MS = 72 * 60 * 60 * 1000;

type DbClient = typeof prisma | Prisma.TransactionClient;

const canonicalize = (value: unknown): unknown => {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return Object.fromEntries(entries.map(([k, v]) => [k, canonicalize(v)]));
  }
  return value;
};

export const computeApprovalPayloadHash = (payload: unknown): string =>
  crypto.createHash('sha256').update(JSON.stringify(canonicalize(payload)), 'utf8').digest('hex');

const toPositiveInt = (value: unknown): number | null => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const parseOptionalPositiveInt = (value: unknown, fieldLabel: string): number | null => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = toPositiveInt(value);
  if (!parsed) {
    throw new ApiError(422, `${fieldLabel} غير صالح`);
  }
  return parsed;
};

const normalizeOptionalReason = (reason: unknown): string | null => {
  if (reason === undefined || reason === null) return null;
  if (typeof reason !== 'string') {
    throw new ApiError(422, 'سبب الطلب يجب أن يكون نصاً');
  }
  const trimmed = reason.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_REASON_LENGTH) {
    throw new ApiError(422, `سبب الطلب يجب ألا يتجاوز ${MAX_REASON_LENGTH} حرف`);
  }
  return trimmed;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const ROLE_TEMPLATE_KEY_PATTERN = /^[a-z][a-z0-9_]{1,58}$/;
const RESERVED_ROLE_TEMPLATE_KEYS = new Set(['staff', 'platform_admin', 'admin']);
const ROLE_TEMPLATE_CATEGORIES = new Set(['governance', 'operations', 'supervision', 'oversight', 'reporting', 'general']);
const ROLE_TEMPLATE_SCOPES = new Set(['all', 'department', 'assigned']);
const ROLE_TEMPLATE_POLICIES = new Set(['manual_opt_in', 'auto_sync_new_tenants', 'sync_system_role']);

const ALLOWED_SNAPSHOT_KEYS: Record<FourEyesAction, readonly string[]> = {
  'tenant.archive': ['reason'],
  'tenant.delete': ['reason'],
  'super_admin.status_change': ['isSuperAdmin'],
  'platform_user.role_change': ['operation', 'roleId'],
  'platform_role.update': ['nameAr', 'nameEn', 'description', 'isActive', 'permissionIds'],
  'tenant.data_export': ['format', 'scope', 'reason'],
  'role_template.update': [
    'key',
    'nameAr',
    'nameEn',
    'description',
    'category',
    'recommendedScope',
    'permissionIds',
    'updatePolicy',
    'changeNote',
  ],
  'user.mfa_reset': ['reason'],
};

const assertNoUnknownKeys = (obj: Record<string, unknown>, allowed: readonly string[]): void => {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new ApiError(422, `حقل غير مسموح في بيانات طلب الموافقة: ${key}`);
    }
  }
};

export const sanitizeApprovalPayloadSnapshot = (
  action: string,
  snapshot: unknown
): Record<string, unknown> | null => {
  if (!isPlainObject(snapshot)) return null;
  if (!FOUR_EYES_ACTIONS.includes(action as FourEyesAction)) return null;
  const allowed = ALLOWED_SNAPSHOT_KEYS[action as FourEyesAction];
  const entries = Object.entries(snapshot).filter(([key]) => allowed.includes(key));
  return entries.length > 0 ? Object.fromEntries(entries) : null;
};

const validateAndNormalizeApprovalTargetAndPayload = (
  action: FourEyesAction,
  entityType: string,
  organizationId: number | null,
  entityId: number | null,
  rawPayload: unknown
): {
  organizationId: number | null;
  entityType: string;
  entityId: number | null;
  payload: Record<string, unknown>;
} => {
  if (!isPlainObject(rawPayload)) {
    throw new ApiError(422, 'بيانات العملية المطلوبة في طلب الموافقة يجب أن تكون كائناً صالحاً');
  }
  assertNoUnknownKeys(rawPayload, ALLOWED_SNAPSHOT_KEYS[action]);

  switch (action) {
    case 'tenant.archive': {
      const targetOrgId = entityId ?? organizationId;
      if (entityType !== 'organization' || !targetOrgId || (organizationId !== null && organizationId !== targetOrgId)) {
        throw new ApiError(422, 'طلب أرشفة المؤسسة يتطلب entityType=organization ومعرّف مؤسسة متطابق');
      }
      let normalizedReason: string | null = null;
      if (rawPayload.reason !== undefined && rawPayload.reason !== null) {
        if (typeof rawPayload.reason !== 'string') {
          throw new ApiError(422, 'سبب الأرشفة في بيانات الطلب يجب أن يكون نصاً');
        }
        const trimmed = rawPayload.reason.trim();
        if (trimmed.length > 255) {
          throw new ApiError(422, 'سبب تغيير حالة المؤسسة يتجاوز 255 حرفاً');
        }
        normalizedReason = trimmed || null;
      }
      return {
        organizationId: targetOrgId,
        entityType: 'organization',
        entityId: targetOrgId,
        payload: { reason: normalizedReason },
      };
    }

    case 'super_admin.status_change': {
      if (entityType !== 'user' || !entityId) {
        throw new ApiError(422, 'طلب تغيير حالة المدير الأعلى يتطلب entityType=user ومعرّف مستخدم');
      }
      if (typeof rawPayload.isSuperAdmin !== 'boolean') {
        throw new ApiError(422, 'قيمة isSuperAdmin مطلوبة ويجب أن تكون منطقية');
      }
      return {
        organizationId,
        entityType: 'user',
        entityId,
        payload: { isSuperAdmin: rawPayload.isSuperAdmin },
      };
    }

    case 'platform_user.role_change': {
      if (entityType !== 'user' || !entityId) {
        throw new ApiError(422, 'طلب تعديل دور المنصة للمستخدم يتطلب entityType=user ومعرّف مستخدم');
      }
      const roleId = toPositiveInt(rawPayload.roleId);
      if ((rawPayload.operation !== 'assign' && rawPayload.operation !== 'revoke') || !roleId) {
        throw new ApiError(422, 'بيانات طلب تغيير دور المنصة يجب أن تتضمن operation وroleId صالحين');
      }
      return {
        organizationId,
        entityType: 'user',
        entityId,
        payload: { operation: rawPayload.operation, roleId },
      };
    }

    case 'platform_role.update': {
      if (entityType !== 'role' || !entityId) {
        throw new ApiError(422, 'طلب تحديث دور المنصة يتطلب entityType=role ومعرّف دور');
      }
      const normalized: Record<string, unknown> = {};
      if (rawPayload.nameAr !== undefined) {
        if (typeof rawPayload.nameAr !== 'string' || rawPayload.nameAr.trim().length < 2 || rawPayload.nameAr.trim().length > 100) {
          throw new ApiError(422, 'الاسم العربي لدور المنصة غير صالح');
        }
        normalized.nameAr = rawPayload.nameAr.trim();
      }
      if (rawPayload.nameEn !== undefined) {
        if (rawPayload.nameEn !== null && (typeof rawPayload.nameEn !== 'string' || rawPayload.nameEn.length > 100)) {
          throw new ApiError(422, 'الاسم الإنجليزي لدور المنصة غير صالح');
        }
        normalized.nameEn = rawPayload.nameEn;
      }
      if (rawPayload.description !== undefined) {
        if (rawPayload.description !== null && (typeof rawPayload.description !== 'string' || rawPayload.description.length > 1000)) {
          throw new ApiError(422, 'وصف دور المنصة غير صالح');
        }
        normalized.description = rawPayload.description;
      }
      if (rawPayload.isActive !== undefined) {
        if (typeof rawPayload.isActive !== 'boolean') {
          throw new ApiError(422, 'قيمة isActive لدور المنصة غير صالحة');
        }
        normalized.isActive = rawPayload.isActive;
      }
      if (rawPayload.permissionIds !== undefined) {
        if (!Array.isArray(rawPayload.permissionIds) || rawPayload.permissionIds.some((id) => !toPositiveInt(id))) {
          throw new ApiError(422, 'قائمة صلاحيات دور المنصة غير صالحة');
        }
        normalized.permissionIds = rawPayload.permissionIds.map((id) => toPositiveInt(id)!);
      }
      if (Object.keys(normalized).length === 0) {
        throw new ApiError(422, 'طلب تحديث دور المنصة يجب أن يتضمن حقلاً واحداً صالحاً على الأقل');
      }
      return {
        organizationId,
        entityType: 'role',
        entityId,
        payload: normalized,
      };
    }

    case 'role_template.update': {
      if (entityType !== 'role_template' || entityId !== null || organizationId !== null) {
        throw new ApiError(422, 'طلب تحديث قالب الدور يتطلب entityType=role_template بدون معرّف رقمي أو مؤسسة');
      }
      const key = typeof rawPayload.key === 'string' ? rawPayload.key.trim().toLowerCase() : '';
      if (!ROLE_TEMPLATE_KEY_PATTERN.test(key) || RESERVED_ROLE_TEMPLATE_KEYS.has(key) || key.startsWith('platform')) {
        throw new ApiError(422, 'رمز قالب الدور (key) في طلب الموافقة غير صالح أو محجوز');
      }
      const normalized: Record<string, unknown> = { key };
      if (rawPayload.nameAr !== undefined) {
        if (typeof rawPayload.nameAr !== 'string' || rawPayload.nameAr.trim().length < 2 || rawPayload.nameAr.trim().length > 100) {
          throw new ApiError(422, 'الاسم العربي لقالب الدور غير صالح');
        }
        normalized.nameAr = rawPayload.nameAr.trim();
      }
      if (rawPayload.nameEn !== undefined) {
        if (rawPayload.nameEn !== null && (typeof rawPayload.nameEn !== 'string' || rawPayload.nameEn.trim().length > 100)) {
          throw new ApiError(422, 'الاسم الإنجليزي لقالب الدور غير صالح');
        }
        normalized.nameEn = rawPayload.nameEn === null ? null : (rawPayload.nameEn.trim() || null);
      }
      if (rawPayload.description !== undefined) {
        if (rawPayload.description !== null && (typeof rawPayload.description !== 'string' || rawPayload.description.trim().length > 1000)) {
          throw new ApiError(422, 'وصف قالب الدور غير صالح');
        }
        normalized.description = rawPayload.description === null ? null : (rawPayload.description.trim() || null);
      }
      if (rawPayload.category !== undefined) {
        if (typeof rawPayload.category !== 'string' || !ROLE_TEMPLATE_CATEGORIES.has(rawPayload.category)) {
          throw new ApiError(422, 'تصنيف قالب الدور غير صالح');
        }
        normalized.category = rawPayload.category;
      }
      if (rawPayload.recommendedScope !== undefined) {
        if (typeof rawPayload.recommendedScope !== 'string' || !ROLE_TEMPLATE_SCOPES.has(rawPayload.recommendedScope)) {
          throw new ApiError(422, 'النطاق المقترح لقالب الدور غير صالح');
        }
        normalized.recommendedScope = rawPayload.recommendedScope;
      }
      if (rawPayload.updatePolicy !== undefined) {
        if (typeof rawPayload.updatePolicy !== 'string' || !ROLE_TEMPLATE_POLICIES.has(rawPayload.updatePolicy)) {
          throw new ApiError(422, 'آلية تحديث قالب الدور غير صالحة');
        }
        normalized.updatePolicy = rawPayload.updatePolicy;
      }
      if (rawPayload.permissionIds !== undefined) {
        if (!Array.isArray(rawPayload.permissionIds) || rawPayload.permissionIds.some((id) => !toPositiveInt(id))) {
          throw new ApiError(422, 'قائمة صلاحيات قالب الدور غير صالحة');
        }
        const ids = rawPayload.permissionIds.map((id) => toPositiveInt(id)!);
        if (new Set(ids).size !== ids.length) {
          throw new ApiError(422, 'لا يمكن تكرار معرّفات الصلاحيات في قالب الدور');
        }
        normalized.permissionIds = ids;
      }
      if (rawPayload.changeNote !== undefined) {
        if (rawPayload.changeNote !== null && (typeof rawPayload.changeNote !== 'string' || rawPayload.changeNote.trim().length > 500)) {
          throw new ApiError(422, 'ملاحظة التغيير في قالب الدور غير صالحة');
        }
        normalized.changeNote = rawPayload.changeNote === null ? null : (rawPayload.changeNote.trim() || null);
      }
      return {
        organizationId: null,
        entityType: 'role_template',
        entityId: null,
        payload: normalized,
      };
    }

    case 'user.mfa_reset': {
      if (entityType !== 'user' || !entityId || organizationId !== null) {
        throw new ApiError(422, 'طلب إعادة تعيين المصادقة متعددة العوامل يتطلب entityType=user ومعرّف مستخدم بدون نطاق مؤسسة');
      }
      let normalizedReason: string | null = null;
      if (rawPayload.reason !== undefined && rawPayload.reason !== null) {
        if (typeof rawPayload.reason !== 'string') {
          throw new ApiError(422, 'سبب إعادة تعيين المصادقة متعددة العوامل في بيانات الطلب يجب أن يكون نصاً');
        }
        const trimmed = rawPayload.reason.trim();
        if (trimmed.length > MAX_REASON_LENGTH) {
          throw new ApiError(422, `سبب إعادة تعيين المصادقة متعددة العوامل يجب ألا يتجاوز ${MAX_REASON_LENGTH} حرف`);
        }
        normalizedReason = trimmed || null;
      }
      return {
        organizationId: null,
        entityType: 'user',
        entityId,
        payload: { reason: normalizedReason },
      };
    }

    default:
      return {
        organizationId,
        entityType,
        entityId,
        payload: canonicalize(rawPayload) as Record<string, unknown>,
      };
  }
};

export const computeApprovalDedupeKey = (
  action: FourEyesAction,
  organizationId: number | null,
  entityType: string,
  entityId: number | null,
  payload: Record<string, unknown>
): string => {
  if (action === 'role_template.update') {
    return `${action}:role_template:${String(payload.key ?? computeApprovalPayloadHash(payload))}`;
  }
  if (action === 'platform_user.role_change') {
    return `${action}:user:${entityId ?? 0}:role:${String(payload.roleId ?? computeApprovalPayloadHash(payload))}`;
  }
  return `${action}:${entityType}:${entityId ?? organizationId ?? computeApprovalPayloadHash(payload)}`;
};

const loadGovernanceActorInTx = async (
  tx: DbClient,
  actorUserId: number
): Promise<GovernanceActorProfile | null> => {
  if (typeof (tx as any).users?.findUnique !== 'function') return null;
  const actor = await (tx as any).users.findUnique({
    where: { id: actorUserId },
    select: { id: true, is_active: true, is_super_admin: true },
  });
  if (!actor || !actor.is_active) {
    throw new ApiError(403, 'هذه العملية محصورة بالمدير الأعلى النشط للمنصة', {
      code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
    });
  }
  if (Boolean(actor.is_super_admin)) {
    return {
      id: actor.id,
      isActive: true,
      isSuperAdmin: true,
      platformPermissions: new Set<string>(),
    };
  }
  const permissions = typeof (tx as any).user_platform_roles?.findMany === 'function'
    ? await getEffectivePlatformPermissions(actorUserId, tx)
    : [];
  return {
    id: actor.id,
    isActive: true,
    isSuperAdmin: false,
    platformPermissions: new Set(permissions.map(({ code }) => code)),
  };
};

const assertActorCanApproveAnyGovernanceAction = (actor: GovernanceActorProfile | null): void => {
  if (actor && !GOVERNANCE_ACTIONS.some((action) => canActorApproveAction(actor, action))) {
    throw new ApiError(403, 'هذه العملية محصورة بالمدير الأعلى النشط للمنصة', {
      code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
    });
  }
};

const countActiveSuperAdminsIfAvailable = async (tx: DbClient): Promise<number | undefined> => {
  if (typeof (tx as any).users?.count !== 'function') return undefined;
  const rawCount = await countActiveSuperAdmins(tx);
  return typeof rawCount === 'number' && Number.isSafeInteger(rawCount) ? rawCount : undefined;
};

const isDuplicateActiveApprovalError = (error: unknown): boolean => {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }
  const target = error.meta?.target;
  if (typeof target === 'string') return target.includes('dedupe') || target.includes('approval_requests');
  if (Array.isArray(target)) return target.some((entry) => String(entry).includes('dedupe'));
  return true;
};

const expireStaleApprovalsInClient = async (client: DbClient, now: Date = new Date()): Promise<void> => {
  const approvalRepo = (client as any).approval_requests;
  if (typeof approvalRepo?.updateMany !== 'function') return;
  await approvalRepo.updateMany({
    where: { status: 'pending', expires_at: { lte: now } },
    data: { status: 'expired', resolved_at: now, updated_at: now },
  });
  await approvalRepo.updateMany({
    where: { status: 'approved', expires_at: { lte: now } },
    data: { status: 'expired', updated_at: now },
  });
};

const resolvePendingApprovalNotificationsSafely = async (requestId: number): Promise<void> => {
  if (typeof (prisma as any).$transaction === 'function') {
    await prisma.$transaction((tx) => resolvePendingApprovalNotificationsInTx(tx, requestId));
    return;
  }
  await resolvePendingApprovalNotificationsInTx(prisma, requestId);
};

export const persistExpiredApprovalRequest = async (requestId: number): Promise<void> => {
  const approvalRepo = (prisma as any).approval_requests;
  if (typeof approvalRepo?.updateMany !== 'function') return;
  const now = new Date();
  await approvalRepo.updateMany({
    where: { id: requestId, status: 'pending', expires_at: { lte: now } },
    data: { status: 'expired', resolved_at: now, updated_at: now },
  });
  await approvalRepo.updateMany({
    where: { id: requestId, status: 'approved', expires_at: { lte: now } },
    data: { status: 'expired', updated_at: now },
  });
  await resolvePendingApprovalNotificationsSafely(requestId);
};

const lockApprovalRowForUpdate = async (tx: Prisma.TransactionClient, requestId: number): Promise<void> => {
  if (typeof (tx as any).$queryRaw === 'function') {
    await (tx as any).$queryRaw`SELECT id FROM approval_requests WHERE id = ${requestId} FOR UPDATE`;
  }
};

const expirePendingOrApprovedIfElapsed = async (
  tx: Prisma.TransactionClient,
  existing: { id: number; status: string; expires_at: Date },
  now: Date
): Promise<void> => {
  if (existing.status === 'pending' && existing.expires_at <= now) {
    await tx.approval_requests.updateMany({
      where: { id: existing.id, status: 'pending' },
      data: { status: 'expired', resolved_at: now, updated_at: now },
    });
    await resolvePendingApprovalNotificationsInTx(tx, existing.id);
    throw new ApiError(410, 'انتهت صلاحية طلب الموافقة', { code: 'FOUR_EYES_EXPIRED' });
  }
  if (existing.status === 'approved' && existing.expires_at <= now) {
    await tx.approval_requests.updateMany({
      where: { id: existing.id, status: 'approved' },
      data: { status: 'expired', updated_at: now },
    });
    await resolvePendingApprovalNotificationsInTx(tx, existing.id);
    throw new ApiError(410, 'انتهت صلاحية طلب الموافقة', { code: 'FOUR_EYES_EXPIRED' });
  }
};

export interface CreateApprovalRequestInput {
  action: FourEyesAction;
  approvalMode?: ApprovalMode;
  organizationId?: number | null;
  entityType: string;
  entityId?: number | null;
  payload: unknown;
  reason?: string | null;
  ttlHours?: number;
}

export interface ApprovalOperationOptions {
  sessionId?: string | null;
}

export interface GovernanceViewerContext {
  userId: number;
  isActive: boolean;
  isSuperAdmin: boolean;
  platformPermissions?: readonly string[];
}

export const createApprovalRequest = async (
  requesterUserId: number,
  input: CreateApprovalRequestInput,
  options: ApprovalOperationOptions = {}
) => {
  const parsedRequesterId = toPositiveInt(requesterUserId);
  if (!parsedRequesterId) throw new ApiError(403, 'مقدم الطلب غير صالح');
  if (!FOUR_EYES_ACTIONS.includes(input.action)) {
    throw new ApiError(422, 'نوع العملية غير مدعوم في سير عمل الموافقة المزدوجة');
  }
  const resolvedApprovalMode: ApprovalMode = input.approvalMode === undefined ? 'four_eyes' : input.approvalMode;
  if (!APPROVAL_MODES.includes(resolvedApprovalMode)) {
    throw new ApiError(422, 'نمط الموافقة غير صالح؛ يجب أن يكون four_eyes أو self_administrative', {
      code: 'GOVERNANCE_INVALID_APPROVAL_MODE',
    });
  }
  let approvalMode: ApprovalMode = resolvedApprovalMode;
  if (typeof input.entityType !== 'string' || !input.entityType.trim()) {
    throw new ApiError(422, 'نوع الكيان المستهدف مطلوب');
  }
  const entityType = input.entityType.trim();
  const parsedOrganizationId = parseOptionalPositiveInt(input.organizationId, 'معرّف المؤسسة');
  const parsedEntityId = parseOptionalPositiveInt(input.entityId, 'معرّف الكيان المستهدف');
  const reason = normalizeOptionalReason(input.reason);
  const validated = validateAndNormalizeApprovalTargetAndPayload(
    input.action,
    entityType,
    parsedOrganizationId,
    parsedEntityId,
    input.payload
  );

  const policy = getGovernancePolicy(input.action);
  if (!policy.executorImplemented) {
    throw new ApiError(422, 'لا يمكن إنشاء طلب موافقة لعملية لا تملك منفذاً فعلياً مفعّلاً في النظام', {
      code: 'GOVERNANCE_EXECUTOR_UNAVAILABLE',
    });
  }

  if (input.action === 'user.mfa_reset' && validated.entityId === parsedRequesterId) {
    throw new ApiError(403, 'لا يمكنك طلب إعادة تعيين المصادقة متعددة العوامل لحسابك بنفسك', {
      code: 'SELF_MFA_RESET_FORBIDDEN',
    });
  }

  let ttlMs = DEFAULT_APPROVAL_TTL_MS;
  if (input.ttlHours !== undefined) {
    if (typeof input.ttlHours !== 'number' || !Number.isFinite(input.ttlHours) || input.ttlHours <= 0) {
      throw new ApiError(422, 'مدة صلاحية طلب الموافقة غير صالحة');
    }
    ttlMs = Math.min(MAX_APPROVAL_TTL_MS, Math.max(60 * 60 * 1000, input.ttlHours * 60 * 60 * 1000));
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);
  const payloadHash = computeApprovalPayloadHash(validated.payload);
  const dedupeKey = computeApprovalDedupeKey(
    input.action,
    validated.organizationId,
    validated.entityType,
    validated.entityId,
    validated.payload
  );

  try {
    return await prisma.$transaction(async (tx) => {
      await lockSuperAdminInvariant(tx);

      const actor = await loadGovernanceActorInTx(tx, parsedRequesterId);
      if (actor) {
        assertActorCanRequestPolicy(actor, input.action);
      }

      const activeSaCount = await countActiveSuperAdminsIfAvailable(tx);
      let mfaVerifiedAt: Date | null = null;

      if (approvalMode === 'self_administrative') {
        if (!actor || !actor.isSuperAdmin || !actor.isActive) {
          throw new ApiError(403, 'الاعتماد الإداري الذاتي محصور بالمدير الأعلى النشط الوحيد للمنصة', {
            code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
          });
        }
        if (typeof activeSaCount !== 'number' || activeSaCount !== 1) {
          const isMultiple = typeof activeSaCount === 'number' && activeSaCount > 1;
          throw new ApiError(
            409,
            isMultiple
              ? 'لا يمكن استخدام الاعتماد الإداري الذاتي عند وجود أكثر من مدير أعلى نشط؛ يجب استخدام مسار Four-Eyes'
              : 'يتطلب الاعتماد الإداري الذاتي وجود مدير أعلى نشط وحيد فقط',
            {
              code: isMultiple
                ? 'SELF_ADMIN_APPROVAL_BLOCKED_MULTIPLE_SUPER_ADMINS'
                : 'SELF_ADMIN_APPROVAL_REQUIRES_SOLE_SUPER_ADMIN',
            }
          );
        }
        assertSelfAdministrativePreconditions(policy, {
          activeSuperAdminCount: activeSaCount,
          reason,
          payload: validated.payload,
        });
        if (policy.requireRecentMfa) {
          mfaVerifiedAt = await assertRecentMfaVerificationInTx(
            tx,
            options.sessionId,
            parsedRequesterId,
            policy.recentMfaWindowMs
          );
        }
      } else if (typeof activeSaCount === 'number') {
        if (activeSaCount === 0) {
          throw new ApiError(409, 'لا يوجد مدير أعلى نشط قادر على مراجعة الطلب واعتماده', {
            code: 'GOVERNANCE_NO_INDEPENDENT_REVIEWER',
          });
        }
        if (activeSaCount === 1 && actor?.isSuperAdmin) {
          const selfAllowed = isSelfAdministrativeAllowed(policy, { payload: validated.payload });
          if (!selfAllowed) {
            throw new ApiError(
              409,
              'لا يوجد مراجع مستقل ثانٍ لاعتماد هذه العملية الحساسة؛ أنشئ حساب مدير أعلى ثانياً أولاً',
              { code: 'GOVERNANCE_NO_INDEPENDENT_REVIEWER' }
            );
          }
          // The sole active Super Admin has no independent reviewer for Four-Eyes, but this
          // action exposes a governed self_administrative path (mandatory reason + recent MFA).
          // Do not deadlock the request: it is created in self_administrative mode so the
          // requester must still approve it explicitly under the self-administrative controls.
          approvalMode = 'self_administrative';
          assertSelfAdministrativePreconditions(policy, {
            activeSuperAdminCount: activeSaCount,
            reason,
            payload: validated.payload,
          });
          if (policy.requireRecentMfa) {
            mfaVerifiedAt = await assertRecentMfaVerificationInTx(
              tx,
              options.sessionId,
              parsedRequesterId,
              policy.recentMfaWindowMs
            );
          }
        }
      }

      if (validated.organizationId !== null && typeof (tx as any).organizations?.findUnique === 'function') {
        const org = await (tx as any).organizations.findUnique({
          where: { id: validated.organizationId },
          select: { id: true, deleted_at: true },
        });
        if (!org || org.deleted_at !== null) {
          throw new ApiError(404, 'المؤسسة المحددة غير موجودة');
        }
      }

      await expireStaleApprovalsInClient(tx, now);

      if (typeof (tx as any).approval_requests?.findFirst === 'function') {
        const duplicate = await (tx as any).approval_requests.findFirst({
          where: {
            dedupe_key: dedupeKey,
            status: { in: ['pending', 'approved'] },
            expires_at: { gt: now },
          },
          select: { id: true, status: true },
        });
        if (duplicate) {
          throw new ApiError(409, 'يوجد طلب موافقة نشط بالفعل لنفس العملية والهدف', {
            code: 'APPROVAL_DUPLICATE_ACTIVE_REQUEST',
            existingRequestId: duplicate.id,
          });
        }
      }

      const created = await tx.approval_requests.create({
        data: {
          action: input.action,
          approval_mode: approvalMode,
          organization_id: validated.organizationId,
          entity_type: validated.entityType,
          entity_id: validated.entityId,
          payload_hash: payloadHash,
          payload_snapshot: canonicalize(validated.payload) as Prisma.InputJsonValue,
          dedupe_key: dedupeKey,
          reason,
          mfa_verified_at: mfaVerifiedAt,
          requested_by_user_id: parsedRequesterId,
          status: 'pending',
          expires_at: expiresAt,
          created_at: now,
          updated_at: now,
        },
      });

      await recordAuditEvent(tx, {
        organizationId: validated.organizationId,
        actorUserId: parsedRequesterId,
        action: 'approval_request.created',
        entityType: 'approval_request',
        entityId: created.id,
        metadata: {
          source: 'platform',
          targetAction: input.action,
          approvalMode,
          targetEntityType: validated.entityType,
          targetEntityId: validated.entityId,
          payloadHash,
          dedupeKey,
          ...(mfaVerifiedAt ? { mfaVerifiedAt: mfaVerifiedAt.toISOString() } : {}),
          expiresAt: expiresAt.toISOString(),
        },
      });

      await notifyPendingApprovalReviewersInTx(tx, created);

      return created;
    });
  } catch (error) {
    if (isDuplicateActiveApprovalError(error)) {
      throw new ApiError(409, 'يوجد طلب موافقة نشط بالفعل لنفس العملية والهدف', {
        code: 'APPROVAL_DUPLICATE_ACTIVE_REQUEST',
      });
    }
    throw error;
  }
};

const APPROVAL_USERS_INCLUDE = {
  requester: { select: { id: true, full_name: true, email: true } },
  approver: { select: { id: true, full_name: true, email: true } },
  rejecter: { select: { id: true, full_name: true, email: true } },
} as const;

export const listApprovalRequests = async (
  filters: { status?: string; action?: string } = {},
  viewer?: GovernanceViewerContext
) => {
  const where: Prisma.approval_requestsWhereInput = {};
  if (filters.status !== undefined) {
    if (!APPROVAL_STATUSES.includes(filters.status as ApprovalStatus)) {
      throw new ApiError(422, 'حالة طلب الموافقة غير صالحة');
    }
    where.status = filters.status;
  }
  if (filters.action !== undefined) {
    if (!FOUR_EYES_ACTIONS.includes(filters.action as FourEyesAction)) {
      throw new ApiError(422, 'نوع العملية غير صالح للتصفية');
    }
    where.action = filters.action;
  }

  if (viewer && !viewer.isSuperAdmin) {
    if (!viewer.isActive) return [];
    const profile: GovernanceActorProfile = {
      id: viewer.userId,
      isActive: viewer.isActive,
      isSuperAdmin: false,
      platformPermissions: new Set(viewer.platformPermissions ?? []),
    };
    const approvableActions = GOVERNANCE_ACTIONS.filter((act) => canActorApproveAction(profile, act));
    where.OR = [
      { requested_by_user_id: viewer.userId },
      ...(approvableActions.length > 0 ? [{ action: { in: approvableActions } }] : []),
    ];
  }

  await expireStaleApprovalsInClient(prisma);

  return prisma.approval_requests.findMany({
    where,
    orderBy: { created_at: 'desc' },
    take: 100,
    include: APPROVAL_USERS_INCLUDE,
  });
};

export const getApprovalRequestById = async (
  requestIdInput: unknown,
  viewer?: GovernanceViewerContext
) => {
  const requestId = toPositiveInt(requestIdInput);
  if (!requestId) {
    throw new ApiError(404, 'طلب الموافقة غير موجود', { code: 'FOUR_EYES_NOT_FOUND' });
  }

  const existing = await prisma.approval_requests.findUnique({
    where: { id: requestId },
    include: APPROVAL_USERS_INCLUDE,
  });
  if (!existing) {
    throw new ApiError(404, 'طلب الموافقة غير موجود', { code: 'FOUR_EYES_NOT_FOUND' });
  }

  if (viewer) {
    const profile: GovernanceActorProfile = {
      id: viewer.userId,
      isActive: viewer.isActive,
      isSuperAdmin: viewer.isSuperAdmin,
      platformPermissions: new Set(viewer.platformPermissions ?? []),
    };
    if (!canActorViewApprovalRequest(profile, existing)) {
      throw new ApiError(403, 'لا تملك صلاحية الاطلاع على طلب الموافقة هذا', {
        code: 'APPROVAL_VIEW_FORBIDDEN',
      });
    }
  }

  const now = new Date();
  if ((existing.status === 'pending' || existing.status === 'approved') && existing.expires_at <= now) {
    const approvalRepo = (prisma as any).approval_requests;
    if (typeof approvalRepo?.updateMany === 'function') {
      if (existing.status === 'pending') {
        await approvalRepo.updateMany({
          where: { id: requestId, status: 'pending', expires_at: { lte: now } },
          data: { status: 'expired', resolved_at: now, updated_at: now },
        });
      } else {
        await approvalRepo.updateMany({
          where: { id: requestId, status: 'approved', expires_at: { lte: now } },
          data: { status: 'expired', updated_at: now },
        });
      }
      await resolvePendingApprovalNotificationsSafely(requestId);
    }
    return {
      ...existing,
      status: 'expired',
      resolved_at: existing.resolved_at ?? now,
      updated_at: now,
    };
  }

  return existing;
};

export const approveApprovalRequest = async (
  requestIdInput: unknown,
  approverUserId: number,
  options: ApprovalOperationOptions = {}
) => {
  const requestId = toPositiveInt(requestIdInput);
  const parsedApproverId = toPositiveInt(approverUserId);
  if (!requestId) throw new ApiError(404, 'طلب الموافقة غير موجود');
  if (!parsedApproverId) throw new ApiError(403, 'الموافق غير صالح');

  try {
    return await prisma.$transaction(async (tx) => {
      await lockSuperAdminInvariant(tx);
      await lockApprovalRowForUpdate(tx, requestId);
      const actor = await loadGovernanceActorInTx(tx, parsedApproverId);
      assertActorCanApproveAnyGovernanceAction(actor);

      const existing = await tx.approval_requests.findUnique({ where: { id: requestId } });
      if (!existing) throw new ApiError(404, 'طلب الموافقة غير موجود');

      const approvalMode: ApprovalMode =
        existing.approval_mode === 'self_administrative' ? 'self_administrative' : 'four_eyes';
      if (approvalMode === 'four_eyes' && existing.requested_by_user_id === parsedApproverId) {
        throw new ApiError(403, 'لا يمكن لمقدم الطلب اعتماد طلبه بنفسه (ضابط الموافقة المزدوجة)', {
          code: 'FOUR_EYES_SELF_APPROVAL_FORBIDDEN',
        });
      }
      const policy = getGovernancePolicy(existing.action);
      if (actor) {
        assertActorCanApprovePolicy(actor, existing.action as FourEyesAction);
      }

      if (approvalMode === 'four_eyes') {
        if (existing.action === 'user.mfa_reset' && existing.entity_id === parsedApproverId) {
          throw new ApiError(403, 'لا يمكن للمستخدم اعتماد طلب إعادة تعيين المصادقة متعددة العوامل لحسابه بنفسه', {
            code: 'SELF_MFA_RESET_FORBIDDEN',
          });
        }
      } else {
        if (!actor || !actor.isSuperAdmin || !actor.isActive) {
          throw new ApiError(403, 'الاعتماد الإداري الذاتي محصور بالمدير الأعلى النشط الوحيد للمنصة', {
            code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
          });
        }
        if (existing.requested_by_user_id !== parsedApproverId) {
          throw new ApiError(403, 'مسار الاعتماد الإداري الذاتي يخص مقدم الطلب نفسه فقط', {
            code: 'SELF_ADMIN_APPROVAL_REQUESTER_MISMATCH',
          });
        }
        const snapshotPayload = isPlainObject(existing.payload_snapshot) ? existing.payload_snapshot : null;
        if (!isSelfAdministrativeAllowed(policy, { payload: snapshotPayload })) {
          throw new ApiError(403, 'هذه العملية شديدة الحساسية ولا تقبل الاعتماد الإداري الذاتي', {
            code: 'GOVERNANCE_SELF_ADMIN_FORBIDDEN',
          });
        }
        const activeSaCount = await countActiveSuperAdminsIfAvailable(tx);
        if (typeof activeSaCount !== 'number' || activeSaCount !== 1) {
          const isMultiple = typeof activeSaCount === 'number' && activeSaCount > 1;
          throw new ApiError(
            409,
            isMultiple
              ? 'لا يمكن إكمال الاعتماد الإداري الذاتي بعد وجود أكثر من مدير أعلى نشط؛ ألغِ الطلب واستخدم Four-Eyes'
              : 'يتطلب الاعتماد الإداري الذاتي وجود مدير أعلى نشط وحيد فقط',
            {
              code: isMultiple
                ? 'SELF_ADMIN_APPROVAL_BLOCKED_MULTIPLE_SUPER_ADMINS'
                : 'SELF_ADMIN_APPROVAL_REQUIRES_SOLE_SUPER_ADMIN',
            }
          );
        }
        const trimmedReason = typeof existing.reason === 'string' ? existing.reason.trim() : '';
        if (trimmedReason.length < policy.minSelfAdministrativeReasonLength) {
          throw new ApiError(
            422,
            `يتطلب الاعتماد الإداري الذاتي سبباً إلزامياً لا يقل عن ${policy.minSelfAdministrativeReasonLength} أحرف`,
            { code: 'GOVERNANCE_SELF_ADMIN_REASON_REQUIRED' }
          );
        }
      }

      const now = new Date();
      await expirePendingOrApprovedIfElapsed(tx, existing, now);

      if (existing.status !== 'pending') {
        throw new ApiError(409, 'تمت معالجة طلب الموافقة مسبقاً أو إلغاؤه', {
          code: 'FOUR_EYES_INVALID_STATE',
        });
      }

      let approvalMfaVerifiedAt: Date | null = null;
      if (approvalMode === 'self_administrative' && policy.requireRecentMfa) {
        approvalMfaVerifiedAt = await assertRecentMfaVerificationInTx(
          tx,
          options.sessionId,
          parsedApproverId,
          policy.recentMfaWindowMs
        );
      }

      const updated = await tx.approval_requests.updateMany({
        where: {
          id: requestId,
          status: 'pending',
          expires_at: { gt: now },
          ...(approvalMode === 'self_administrative'
            ? { requested_by_user_id: parsedApproverId, approval_mode: 'self_administrative' }
            : { requested_by_user_id: { not: parsedApproverId } }),
        },
        data: {
          status: 'approved',
          approved_by_user_id: parsedApproverId,
          resolved_at: now,
          updated_at: now,
        },
      });
      if (updated.count !== 1) {
        throw new ApiError(409, 'تعارض متزامن أثناء اعتماد طلب الموافقة', {
          code: 'FOUR_EYES_CONFLICT',
        });
      }

      await recordAuditEvent(tx, {
        organizationId: existing.organization_id,
        actorUserId: parsedApproverId,
        action: approvalMode === 'self_administrative'
          ? 'approval_request.self_approved'
          : 'approval_request.approved',
        entityType: 'approval_request',
        entityId: existing.id,
        metadata: {
          source: 'platform',
          targetAction: existing.action,
          approvalMode,
          requestedByUserId: existing.requested_by_user_id,
          payloadHash: existing.payload_hash,
          ...(approvalMode === 'self_administrative'
            ? {
                reason: existing.reason,
                mfaVerifiedAt: approvalMfaVerifiedAt?.toISOString() ?? null,
              }
            : {}),
        },
      });

      await resolvePendingApprovalNotificationsInTx(tx, existing.id);

      return tx.approval_requests.findUnique({ where: { id: requestId } });
    });
  } catch (error) {
    if ((error as ApiError)?.details && ((error as ApiError).details as { code?: string }).code === 'FOUR_EYES_EXPIRED') {
      await persistExpiredApprovalRequest(requestId);
    }
    throw error;
  }
};

export const rejectApprovalRequest = async (requestIdInput: unknown, actorUserId: number, reason?: unknown) => {
  const requestId = toPositiveInt(requestIdInput);
  const parsedActorId = toPositiveInt(actorUserId);
  if (!requestId) throw new ApiError(404, 'طلب الموافقة غير موجود');
  if (!parsedActorId) throw new ApiError(403, 'المستخدم غير صالح');
  const normalizedReason = normalizeOptionalReason(reason);

  try {
    return await prisma.$transaction(async (tx) => {
      await lockApprovalRowForUpdate(tx, requestId);
      const actor = await loadGovernanceActorInTx(tx, parsedActorId);
      assertActorCanApproveAnyGovernanceAction(actor);

      const existing = await tx.approval_requests.findUnique({ where: { id: requestId } });
      if (!existing) throw new ApiError(404, 'طلب الموافقة غير موجود');
      if (actor) {
        assertActorCanApprovePolicy(actor, existing.action as FourEyesAction);
      }
      if (existing.requested_by_user_id === parsedActorId) {
        throw new ApiError(403, 'استخدم الإلغاء بدلاً من الرفض لطلبك الخاص');
      }

      const now = new Date();
      await expirePendingOrApprovedIfElapsed(tx, existing, now);

      if (existing.status !== 'pending') {
        throw new ApiError(409, 'لا يمكن رفض طلب تمت معالجته مسبقاً', {
          code: 'FOUR_EYES_INVALID_STATE',
        });
      }

      const updated = await tx.approval_requests.updateMany({
        where: {
          id: requestId,
          status: 'pending',
          expires_at: { gt: now },
          requested_by_user_id: { not: parsedActorId },
        },
        data: { status: 'rejected', rejected_by_user_id: parsedActorId, resolved_at: now, updated_at: now },
      });
      if (updated.count !== 1) {
        throw new ApiError(409, 'تعارض متزامن أثناء رفض الطلب', { code: 'FOUR_EYES_CONFLICT' });
      }

      await recordAuditEvent(tx, {
        organizationId: existing.organization_id,
        actorUserId: parsedActorId,
        action: 'approval_request.rejected',
        entityType: 'approval_request',
        entityId: existing.id,
        metadata: { source: 'platform', targetAction: existing.action, reason: normalizedReason },
      });

      await resolvePendingApprovalNotificationsInTx(tx, existing.id);

      return tx.approval_requests.findUnique({ where: { id: requestId } });
    });
  } catch (error) {
    if ((error as ApiError)?.details && ((error as ApiError).details as { code?: string }).code === 'FOUR_EYES_EXPIRED') {
      await persistExpiredApprovalRequest(requestId);
    }
    throw error;
  }
};

const PRE_M41_APPROVAL_REQUEST_SELECT = {
  id: true,
  action: true,
  organization_id: true,
  entity_type: true,
  entity_id: true,
  payload_hash: true,
  payload_snapshot: true,
  reason: true,
  requested_by_user_id: true,
  approved_by_user_id: true,
  rejected_by_user_id: true,
  status: true,
  expires_at: true,
  resolved_at: true,
  executed_at: true,
  created_at: true,
  updated_at: true,
} as const;

export const cancelApprovalRequest = async (requestIdInput: unknown, actorUserId: number) => {
  const requestId = toPositiveInt(requestIdInput);
  const parsedActorId = toPositiveInt(actorUserId);
  if (!requestId) throw new ApiError(404, 'طلب الموافقة غير موجود');
  if (!parsedActorId) throw new ApiError(403, 'المستخدم غير صالح');

  try {
    return await prisma.$transaction(async (tx) => {
      await lockApprovalRowForUpdate(tx, requestId);
      await loadGovernanceActorInTx(tx, parsedActorId);

      const existing = await tx.approval_requests.findUnique({
        where: { id: requestId },
        select: PRE_M41_APPROVAL_REQUEST_SELECT,
      });
      if (!existing) throw new ApiError(404, 'طلب الموافقة غير موجود');
      if (existing.requested_by_user_id !== parsedActorId) {
        throw new ApiError(403, 'يحق لمقدم الطلب فقط إلغاء طلبه');
      }

      const now = new Date();
      await expirePendingOrApprovedIfElapsed(tx, existing, now);

      if (existing.status !== 'pending' && existing.status !== 'approved') {
        throw new ApiError(409, 'لا يمكن إلغاء طلب منتهٍ أو منفذ', {
          code: 'FOUR_EYES_INVALID_STATE',
        });
      }

      const updated = await tx.approval_requests.updateMany({
        where: { id: requestId, status: { in: ['pending', 'approved'] }, requested_by_user_id: parsedActorId },
        data: { status: 'cancelled', resolved_at: now, updated_at: now },
      });
      if (updated.count !== 1) {
        throw new ApiError(409, 'تعارض متزامن أثناء إلغاء الطلب', { code: 'FOUR_EYES_CONFLICT' });
      }

      await recordAuditEvent(tx, {
        organizationId: existing.organization_id,
        actorUserId: parsedActorId,
        action: 'approval_request.cancelled',
        entityType: 'approval_request',
        entityId: existing.id,
        metadata: { source: 'platform', targetAction: existing.action },
      });

      await resolvePendingApprovalNotificationsInTx(tx, existing.id);

      return tx.approval_requests.findUnique({
        where: { id: requestId },
        select: PRE_M41_APPROVAL_REQUEST_SELECT,
      });
    });
  } catch (error) {
    if ((error as ApiError)?.details && ((error as ApiError).details as { code?: string }).code === 'FOUR_EYES_EXPIRED') {
      await persistExpiredApprovalRequest(requestId);
    }
    throw error;
  }
};

/**
 * Atomically verifies and consumes an approved governance request inside the caller's
 * mutation transaction. Binds strictly to action, entityType, entityId, payloadHash,
 * and the active approvalMode (`four_eyes` or `self_administrative`).
 */
export const consumeApprovedRequest = async (
  tx: DbClient,
  {
    approvalRequestId,
    expectedAction,
    expectedEntityType,
    expectedEntityId,
    expectedPayload,
    executorUserId,
    sessionId,
  }: {
    approvalRequestId: unknown;
    expectedAction: FourEyesAction;
    expectedEntityType: string;
    expectedEntityId: number | null;
    expectedPayload: unknown;
    executorUserId: number;
    sessionId?: string | null;
  }
) => {
  const parsedId = toPositiveInt(approvalRequestId);
  if (!parsedId) {
    throw new ApiError(403, 'يتطلب هذا الإجراء طلب موافقة مزدوجة معتمداً وصالحاً', {
      code: 'FOUR_EYES_APPROVAL_REQUIRED',
    });
  }

  const now = new Date();
  const payloadHash = computeApprovalPayloadHash(expectedPayload);
  const existing = await tx.approval_requests.findUnique({ where: { id: parsedId } });
  if (!existing) {
    throw new ApiError(404, 'طلب الموافقة المزدوجة غير موجود', { code: 'FOUR_EYES_NOT_FOUND' });
  }
  if (
    existing.action !== expectedAction
    || existing.entity_type !== expectedEntityType
    || existing.entity_id !== expectedEntityId
    || existing.payload_hash !== payloadHash
  ) {
    throw new ApiError(403, 'طلب الموافقة المزدوجة غير مطابق للعملية أو الهدف أو البيانات المحددة', {
      code: 'FOUR_EYES_BINDING_MISMATCH',
    });
  }

  const approvalMode: ApprovalMode =
    existing.approval_mode === 'self_administrative' ? 'self_administrative' : 'four_eyes';
  const policy = getGovernancePolicy(expectedAction);

  if (approvalMode === 'four_eyes') {
    if (!existing.approved_by_user_id || existing.approved_by_user_id === existing.requested_by_user_id) {
      throw new ApiError(403, 'لم تكتمل موافقة شخص آخر غير مقدم الطلب', {
        code: 'FOUR_EYES_APPROVAL_REQUIRED',
      });
    }
  } else {
    const payloadObj = isPlainObject(expectedPayload) ? expectedPayload : null;
    if (!isSelfAdministrativeAllowed(policy, { payload: payloadObj })) {
      throw new ApiError(403, 'هذه العملية شديدة الحساسية ولا تقبل الاعتماد الإداري الذاتي', {
        code: 'GOVERNANCE_SELF_ADMIN_FORBIDDEN',
      });
    }
    if (
      !existing.approved_by_user_id
      || existing.approved_by_user_id !== existing.requested_by_user_id
      || existing.requested_by_user_id !== executorUserId
    ) {
      throw new ApiError(403, 'طلب الاعتماد الإداري الذاتي لا يطابق المنفّذ المصرح له', {
        code: 'FOUR_EYES_APPROVAL_REQUIRED',
      });
    }
    const activeSaCount = await countActiveSuperAdminsIfAvailable(tx);
    if (typeof activeSaCount !== 'number' || activeSaCount !== 1) {
      const isMultiple = typeof activeSaCount === 'number' && activeSaCount > 1;
      throw new ApiError(
        409,
        isMultiple
          ? 'لا يمكن تنفيذ طلب الاعتماد الإداري الذاتي بعد وجود أكثر من مدير أعلى نشط'
          : 'يتطلب تنفيذ الاعتماد الإداري الذاتي وجود مدير أعلى نشط وحيد فقط',
        {
          code: isMultiple
            ? 'SELF_ADMIN_APPROVAL_BLOCKED_MULTIPLE_SUPER_ADMINS'
            : 'SELF_ADMIN_APPROVAL_REQUIRES_SOLE_SUPER_ADMIN',
        }
      );
    }
    if (policy.requireRecentMfa) {
      await assertRecentMfaVerificationInTx(tx, sessionId, executorUserId, policy.recentMfaWindowMs);
    }
  }

  if (existing.expires_at <= now) {
    throw new ApiError(410, 'انتهت صلاحية طلب الموافقة المزدوجة', { code: 'FOUR_EYES_EXPIRED' });
  }
  if (existing.status !== 'approved') {
    throw new ApiError(409, 'طلب الموافقة المزدوجة غير معتمد أو تم استهلاكه مسبقاً', {
      code: 'FOUR_EYES_INVALID_STATE',
    });
  }

  const consumed = await tx.approval_requests.updateMany({
    where: {
      id: parsedId,
      status: 'approved',
      action: expectedAction,
      entity_type: expectedEntityType,
      entity_id: expectedEntityId,
      payload_hash: payloadHash,
      expires_at: { gt: now },
    },
    data: {
      status: 'executed',
      executed_at: now,
      updated_at: now,
    },
  });
  if (consumed.count !== 1) {
    throw new ApiError(409, 'تم استهلاك طلب الموافقة المزدوجة مسبقاً', {
      code: 'FOUR_EYES_ALREADY_EXECUTED',
    });
  }

  await recordAuditEvent(tx, {
    organizationId: existing.organization_id,
    actorUserId: executorUserId,
    action: 'approval_request.executed',
    entityType: 'approval_request',
    entityId: existing.id,
    metadata: {
      source: 'platform',
      targetAction: expectedAction,
      approvalMode,
      requestedByUserId: existing.requested_by_user_id,
      approvedByUserId: existing.approved_by_user_id,
    },
  });

  return existing;
};
