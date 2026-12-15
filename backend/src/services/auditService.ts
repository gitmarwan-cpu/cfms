import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { getRequestIpAddress } from '../utils/requestContext';
import { normalizeClientIp } from '../utils/requestIp';
import { getRlsContext } from '../utils/rlsContext';

type AuditClient = typeof prisma | Prisma.TransactionClient;

export interface AuditEvent {
  organizationId?: number | null;
  actorUserId?: number | null;
  action: string;
  entityType: string;
  entityId?: number | null;
  ipAddress?: string | null;
  metadata?: Prisma.InputJsonValue | null;
}

/**
 * Trusted server-side context for an operation initiated by platform
 * administration. It is intentionally separate from request payload data:
 * only platform service call paths may supply it.
 */
export interface AuditOriginContext {
  origin?: 'platform';
}

/**
 * Preserves legacy metadata for ordinary tenant callers while marking an
 * explicitly platform-initiated event for the approved platform audit filter.
 */
export const withAuditOrigin = (
  metadata: Prisma.InputJsonObject,
  context?: AuditOriginContext
): Prisma.InputJsonObject => (
  context?.origin === 'platform' ? { ...metadata, source: 'platform' } : metadata
);

export interface AuditLogFilters {
  page?: string | number;
  limit?: string | number;
  entityType?: string;
  entityId?: string | number;
  organizationId?: string | number;
  action?: string;
  search?: string;
  dateFrom?: string;
  dateTo?: string;
}

const applyCommonAuditFilters = (
  where: Prisma.audit_logsWhereInput,
  filters: AuditLogFilters
): void => {
  const action = typeof filters.action === 'string' ? filters.action.trim() : '';
  if (action) {
    where.action = { contains: action, mode: 'insensitive' };
  }

  const dateFrom = typeof filters.dateFrom === 'string' && filters.dateFrom.trim()
    ? new Date(filters.dateFrom.trim())
    : null;
  const dateTo = typeof filters.dateTo === 'string' && filters.dateTo.trim()
    ? new Date(filters.dateTo.trim())
    : null;
  if ((dateFrom && !Number.isNaN(dateFrom.getTime())) || (dateTo && !Number.isNaN(dateTo.getTime()))) {
    where.created_at = {
      ...(dateFrom && !Number.isNaN(dateFrom.getTime()) ? { gte: dateFrom } : {}),
      ...(dateTo && !Number.isNaN(dateTo.getTime()) ? { lte: dateTo } : {}),
    };
  }

  const search = typeof filters.search === 'string' ? filters.search.trim() : '';
  if (search) {
    const searchClauses: Prisma.audit_logsWhereInput[] = [
      { action: { contains: search, mode: 'insensitive' } },
      { entity_type: { contains: search, mode: 'insensitive' } },
      { users: { full_name: { contains: search, mode: 'insensitive' } } },
      { users: { email: { contains: search, mode: 'insensitive' } } },
    ];
    if (Array.isArray(where.AND)) {
      where.AND.push({ OR: searchClauses });
    } else if (where.AND) {
      where.AND = [where.AND, { OR: searchClauses }];
    } else {
      where.AND = [{ OR: searchClauses }];
    }
  }
};

const toPositiveInteger = (value: string | number | undefined): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const COMMUNICATION_CONTENT_ACTIONS = new Set([
  'complaint.internal_note_added',
  'complaint.complainant_message_sent',
  'complaint.additional_information_requested',
  'complaint.complainant_information_received',
]);

/**
 * Audit viewers may see that a communication event happened, but the generic
 * audit feed is not a complaint-content channel. Sensitive content is exposed
 * only by the complaint timeline after complaint-level authorization.
 */
const sanitizeAuditMetadata = (action: string, metadata: Prisma.JsonValue | null) => {
  if (!COMMUNICATION_CONTENT_ACTIONS.has(action) || metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return metadata;
  }
  const contentKeys = new Set(['note', 'message', 'request', 'response']);
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => !contentKeys.has(key)));
};

const isWriteOnlyAuditContext = (event: AuditEvent): boolean => {
  const mode = getRlsContext()?.mode;
  if (mode === 'auth_user' || mode === 'auth_anonymous' || mode === 'worker_outbox') {
    return true;
  }
  if (mode === 'platform_admin') {
    const metadataSource =
      event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
        ? (event.metadata as Record<string, unknown>).source
        : undefined;
    const isReadableByPlatformAdmin =
      event.organizationId == null ||
      metadataSource === 'platform' ||
      event.action === 'organization.created' ||
      event.action === 'organization.lifecycle.changed';
    return !isReadableByPlatformAdmin;
  }
  return false;
};

export const recordAuditEvent = async (client: AuditClient, event: AuditEvent): Promise<number | null> => {
  const ipAddress = normalizeClientIp(
    event.ipAddress !== undefined ? event.ipAddress : getRequestIpAddress()
  );
  const data = {
    organization_id: event.organizationId ?? null,
    actor_user_id: event.actorUserId ?? null,
    action: event.action,
    entity_type: event.entityType,
    entity_id: event.entityId ?? null,
    ip_address: ipAddress,
    metadata: event.metadata ?? undefined,
    created_at: new Date(),
  };

  if (isWriteOnlyAuditContext(event) && typeof (client as any).audit_logs?.createMany === 'function') {
    // Write-only RLS modes (auth_user, auth_anonymous, worker_outbox, and non-platform-marked
    // tenant rows under platform_admin) are intentionally excluded from audit_logs_select.
    // Prisma create() emits INSERT ... RETURNING which evaluates SELECT RLS and fails with 42501;
    // createMany omits RETURNING while still strictly enforcing audit_logs_insert WITH CHECK.
    await client.audit_logs.createMany({ data: [data] });
    return null;
  }

  const created = await client.audit_logs.create({ data });
  return created.id;
};

export const listAuditLogs = async (organizationId: number, filters: AuditLogFilters = {}) => {
  const page = Math.max(1, Number.parseInt(String(filters.page || ''), 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(filters.limit || ''), 10) || 50));
  const entityId = toPositiveInteger(filters.entityId);
  const where: Prisma.audit_logsWhereInput = { organization_id: organizationId };
  if (filters.entityType) where.entity_type = filters.entityType;
  if (filters.entityId !== undefined) where.entity_id = entityId;
  applyCommonAuditFilters(where, filters);

  const [rows, total] = await Promise.all([
    prisma.audit_logs.findMany({
      where,
      orderBy: { created_at: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        organization_id: true,
        actor_user_id: true,
        action: true,
        entity_type: true,
        entity_id: true,
        ip_address: true,
        metadata: true,
        created_at: true,
        users: { select: { id: true, full_name: true, email: true } },
      },
    }),
    prisma.audit_logs.count({ where }),
  ]);

  return {
    data: rows.map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      actorUserId: row.actor_user_id,
      actor: row.users
        ? { id: row.users.id, fullName: row.users.full_name, email: row.users.email }
        : null,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      ipAddress: row.ip_address ?? null,
      metadata: sanitizeAuditMetadata(row.action, row.metadata),
      createdAt: row.created_at,
    })),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
};

const PLATFORM_AUDIT_METADATA_KEYS = new Set([
  'source',
  'method',
  'result',
  'userId',
  'targetUserId',
  'roleId',
  'roleCode',
  'previousStatus',
  'nextStatus',
  'previousIsSuperAdmin',
  'nextIsSuperAdmin',
  'operation',
  'outcome',
  'reason',
  'fields',
  'templateKey',
  'category',
  'version',
  'updatePolicy',
  'publishedScope',
  'targetOrganizationIds',
  'permissionCount',
  'targetAction',
  'targetEntityType',
  'targetEntityId',
  'requestedByUserId',
  'approvedByUserId',
  'expiresAt',
  'approvalRequestId',
  'revokedSessionsCount',
  'wasMfaEnabled',
  'remainingRecoveryCodes',
  'generatedCount',
  'previousRemainingCount',
  'totpDecryptionUnavailable',
  'provider',
]);

const sanitizePlatformAuditMetadata = (metadata: Prisma.JsonValue | null) => {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  return Object.fromEntries(
    Object.entries(metadata).filter(([key]) => PLATFORM_AUDIT_METADATA_KEYS.has(key))
  );
};

export const listPlatformAuditLogs = async (filters: AuditLogFilters = {}) => {
  const page = Math.max(1, Number.parseInt(String(filters.page || ''), 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(filters.limit || ''), 10) || 50));
  const entityId = toPositiveInteger(filters.entityId);
  const where: Prisma.audit_logsWhereInput = {};

  if (filters.organizationId !== undefined) {
    const organizationId = toPositiveInteger(filters.organizationId);
    if (!organizationId) {
      throw new ApiError(422, 'معرّف المؤسسة غير صالح');
    }
    where.organization_id = organizationId;
    where.OR = [
      { metadata: { path: ['source'], equals: 'platform' } },
      { action: { in: ['organization.created', 'organization.lifecycle.changed'] } },
    ];
  } else {
    where.organization_id = null;
  }

  if (filters.entityType) where.entity_type = filters.entityType;
  if (filters.entityId !== undefined) where.entity_id = entityId;
  applyCommonAuditFilters(where, filters);

  const [rows, total] = await Promise.all([
    prisma.audit_logs.findMany({
      where,
      orderBy: { created_at: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        organization_id: true,
        actor_user_id: true,
        action: true,
        entity_type: true,
        entity_id: true,
        ip_address: true,
        metadata: true,
        created_at: true,
        users: { select: { id: true, full_name: true, email: true } },
      },
    }),
    prisma.audit_logs.count({ where }),
  ]);

  return {
    data: rows.map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      actorUserId: row.actor_user_id,
      actor: row.users
        ? { id: row.users.id, fullName: row.users.full_name, email: row.users.email }
        : null,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      ipAddress: row.ip_address ?? null,
      metadata: sanitizePlatformAuditMetadata(row.metadata),
      createdAt: row.created_at,
    })),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
};
