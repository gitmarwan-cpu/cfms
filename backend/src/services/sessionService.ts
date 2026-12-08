import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { recordAuditEvent } from './auditService';

type DbClient = typeof prisma | Prisma.TransactionClient;

export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

export interface SessionContext {
  deviceId?: string | null;
  userAgent?: string | null;
  ipAddress?: string | null;
}

const STRICT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SessionListFilters {
  page?: unknown;
  limit?: unknown;
}

const clean = (value: unknown, maximum: number): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maximum) : null;
};

export const createSession = async (userId: number, context: SessionContext = {}) => {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  const id = randomUUID();
  await prisma.user_sessions.create({
    data: {
      id,
      user_id: userId,
      device_id: clean(context.deviceId, 150),
      user_agent: clean(context.userAgent, 500),
      ip_address: clean(context.ipAddress, 64),
      created_at: now,
      last_activity_at: now,
      expires_at: expiresAt,
    },
  });
  return { id, expiresAt };
};

/** Validates the server-side half of a JWT and records last activity. */
export const validateSession = async (sessionId: unknown, userId: number): Promise<void> => {
  if (typeof sessionId !== 'string' || !STRICT_UUID_PATTERN.test(sessionId)) {
    throw new ApiError(401, 'الجلسة غير صالحة أو منتهية، الرجاء تسجيل الدخول مجدداً');
  }
  const now = new Date();
  const session = await prisma.user_sessions.findFirst({
    where: { id: sessionId, user_id: userId, revoked_at: null, expires_at: { gt: now } },
    select: { id: true },
  });
  if (!session) throw new ApiError(401, 'الجلسة غير صالحة أو منتهية، الرجاء تسجيل الدخول مجدداً');
  await prisma.user_sessions.update({ where: { id: session.id }, data: { last_activity_at: now } });
};

export const revokeCurrentSession = async (
  sessionId: unknown,
  userId: number,
  organizationId: number | null = null,
  ipAddress: string | null = null
): Promise<{ revoked: boolean }> => {
  if (typeof sessionId !== 'string' || !STRICT_UUID_PATTERN.test(sessionId)) {
    throw new ApiError(401, 'الجلسة غير صالحة أو منتهية، الرجاء تسجيل الدخول مجدداً');
  }
  return prisma.$transaction(async (tx) => {
    const result = await tx.user_sessions.updateMany({
      where: { id: sessionId, user_id: userId, revoked_at: null },
      data: {
        revoked_at: new Date(),
        revoked_by_user_id: userId,
        revocation_reason: 'user_logout',
      },
    });
    if (result.count > 0) {
      await recordAuditEvent(tx, {
        organizationId,
        actorUserId: userId,
        action: 'auth.logout',
        entityType: 'user_session',
        ipAddress,
        metadata: { sessionId },
      });
    }
    return { revoked: result.count > 0 };
  });
};

export const revokeAllSessionsForUser = async (
  client: DbClient,
  userId: number,
  actorUserId: number | null,
  reason: string
): Promise<number> => {
  const result = await client.user_sessions.updateMany({
    where: { user_id: userId, revoked_at: null },
    data: { revoked_at: new Date(), revoked_by_user_id: actorUserId, revocation_reason: reason },
  });
  return result.count;
};

export const revokeAllSessionsForUsers = async (
  client: DbClient,
  userIds: readonly number[],
  actorUserId: number | null,
  reason: string
): Promise<number> => {
  const uniqueIds = [...new Set(userIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (uniqueIds.length === 0) return 0;
  const result = await client.user_sessions.updateMany({
    where: { user_id: { in: uniqueIds }, revoked_at: null },
    data: { revoked_at: new Date(), revoked_by_user_id: actorUserId, revocation_reason: reason },
  });
  return result.count;
};

const parseId = (value: unknown): number | null => {
  const id = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

const assertTenantIsolatedSessionSubject = async (
  organizationId: number,
  userId: number,
  client: DbClient = prisma
): Promise<void> => {
  const subjectUser = typeof (client as any).users?.findUnique === 'function'
    ? await client.users.findUnique({ where: { id: userId }, select: { is_super_admin: true } })
    : null;
  if (subjectUser && (subjectUser as any).is_super_admin === true) {
    throw new ApiError(403, 'لا يمكن عرض أو إلغاء جلسات المدير الأعلى للمنصة من لوحة المؤسسة', {
      code: 'SUPER_ADMIN_TENANT_FORBIDDEN',
    });
  }

  const member = await client.user_organizations.findFirst({
    where: { organization_id: organizationId, user_id: userId, is_active: true },
    select: { id: true },
  });
  if (!member) {
    throw new ApiError(404, 'المستخدم غير موجود ضمن مؤسستك');
  }

  let otherActiveOrgCount = 0;
  if (typeof (client as any).$queryRaw === 'function') {
    const rows = await (client as any).$queryRaw`
      SELECT public.cfms_user_has_other_active_org(${userId}::integer, ${organizationId}::integer) AS has_other_org
    `;
    if (Array.isArray(rows) && rows[0] && typeof rows[0].has_other_org === 'boolean') {
      otherActiveOrgCount = rows[0].has_other_org ? 1 : 0;
    } else if (typeof (client as any).user_organizations?.count === 'function') {
      otherActiveOrgCount = await client.user_organizations.count({
        where: { user_id: userId, organization_id: { not: organizationId }, is_active: true },
      });
    }
  } else if (typeof (client as any).user_organizations?.count === 'function') {
    otherActiveOrgCount = await client.user_organizations.count({
      where: { user_id: userId, organization_id: { not: organizationId }, is_active: true },
    });
  }

  const platformRoleCount = typeof (client as any).user_platform_roles?.count === 'function'
    ? await client.user_platform_roles.count({
        where: { user_id: userId, roles: { is_active: true, scope: 'platform' } },
      })
    : 0;

  if (otherActiveOrgCount > 0 || platformRoleCount > 0) {
    throw new ApiError(
      403,
      'لا يمكن عرض أو إلغاء جلسات مستخدم ينتمي لأكثر من مؤسسة أو يحمل دوراً على مستوى المنصة من لوحة المؤسسة'
    );
  }
};

export const listUserSessions = async (
  organizationId: number,
  userIdInput: unknown,
  filters: SessionListFilters = {}
) => {
  const userId = parseId(userIdInput);
  if (!userId) throw new ApiError(400, 'معرّف المستخدم غير صالح');
  await assertTenantIsolatedSessionSubject(organizationId, userId);

  const page = Math.max(1, Number.parseInt(String(filters.page ?? ''), 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(filters.limit ?? ''), 10) || 20));
  const now = new Date();
  const where = { user_id: userId };

  const [sessions, total] = await Promise.all([
    prisma.user_sessions.findMany({
      where,
      orderBy: { last_activity_at: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        device_id: true,
        user_agent: true,
        ip_address: true,
        created_at: true,
        last_activity_at: true,
        expires_at: true,
        revoked_at: true,
        revocation_reason: true,
      },
    }),
    typeof (prisma as any).user_sessions?.count === 'function'
      ? prisma.user_sessions.count({ where })
      : Promise.resolve(0),
  ]);

  return {
    data: sessions.map((session) => {
      const status = session.revoked_at
        ? 'revoked'
        : session.expires_at <= now
          ? 'expired'
          : 'active';
      return {
        id: session.id,
        deviceId: session.device_id,
        userAgent: session.user_agent,
        ipAddress: session.ip_address,
        createdAt: session.created_at,
        lastActivityAt: session.last_activity_at,
        expiresAt: session.expires_at,
        revokedAt: session.revoked_at,
        revocationReason: session.revocation_reason,
        status,
      };
    }),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
};

export const revokeUserSession = async (
  organizationId: number,
  targetUserIdInput: unknown,
  sessionId: string,
  actorUserId: number
) => {
  const targetUserId = parseId(targetUserIdInput);
  if (!targetUserId) throw new ApiError(400, 'معرّف المستخدم غير صالح');
  try {
    await prisma.$transaction(async (tx) => {
      await assertTenantIsolatedSessionSubject(organizationId, targetUserId, tx);
      const session = await tx.user_sessions.findFirst({ where: { id: sessionId, user_id: targetUserId, revoked_at: null }, select: { id: true } });
      if (!session) throw new ApiError(404, 'الجلسة غير موجودة أو ألغيت سابقاً');
      await tx.user_sessions.update({
        where: { id: session.id },
        data: { revoked_at: new Date(), revoked_by_user_id: actorUserId, revocation_reason: 'administrator_revoked' },
      });
      await recordAuditEvent(tx, {
        organizationId,
        actorUserId,
        action: 'session.revoked',
        entityType: 'user_session',
        metadata: { userId: targetUserId, sessionId: session.id },
      });
    });
  } catch (error: unknown) {
    if (error instanceof ApiError && (error.details as any)?.code === 'SUPER_ADMIN_TENANT_FORBIDDEN') {
      await recordAuditEvent(prisma, {
        organizationId: null,
        actorUserId,
        action: 'super_admin.tenant_operation_blocked',
        entityType: 'user',
        entityId: targetUserId,
        metadata: { source: 'platform', operation: 'tenant.session.revoke', outcome: 'blocked', reason: 'SUPER_ADMIN_TENANT_FORBIDDEN', targetUserId },
      }).catch((e) => console.error('[sessionService] Failed to record blocked audit event:', e));
    }
    throw error;
  }
};

export const revokeAllUserSessions = async (organizationId: number, targetUserIdInput: unknown, actorUserId: number) => {
  const targetUserId = parseId(targetUserIdInput);
  if (!targetUserId) throw new ApiError(400, 'معرّف المستخدم غير صالح');
  try {
    return await prisma.$transaction(async (tx) => {
      await assertTenantIsolatedSessionSubject(organizationId, targetUserId, tx);
      const count = await revokeAllSessionsForUser(tx, targetUserId, actorUserId, 'administrator_revoked_all');
      await recordAuditEvent(tx, {
        organizationId,
        actorUserId,
        action: 'sessions.revoked_all',
        entityType: 'user',
        entityId: targetUserId,
        metadata: { userId: targetUserId, revokedCount: count },
      });
      return { revokedCount: count };
    });
  } catch (error: unknown) {
    if (error instanceof ApiError && (error.details as any)?.code === 'SUPER_ADMIN_TENANT_FORBIDDEN') {
      await recordAuditEvent(prisma, {
        organizationId: null,
        actorUserId,
        action: 'super_admin.tenant_operation_blocked',
        entityType: 'user',
        entityId: targetUserId,
        metadata: { source: 'platform', operation: 'tenant.session.revoke_all', outcome: 'blocked', reason: 'SUPER_ADMIN_TENANT_FORBIDDEN', targetUserId },
      }).catch((e) => console.error('[sessionService] Failed to record blocked audit event:', e));
    }
    throw error;
  }
};
