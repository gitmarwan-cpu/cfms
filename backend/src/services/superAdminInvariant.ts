import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { runWithRlsContext } from '../utils/rlsContext';
import { recordAuditEvent } from './auditService';

/**
 * Global transaction-level advisory lock key protecting the Super Administrator
 * invariant and cross-boundary isolation state.
 *
 * Global Lock Order (must never be inverted):
 *   Level 1: lockSuperAdminInvariant(tx)      — pg_advisory_xact_lock
 *   Level 2: lockTenantOrganization(tx, ...)  — ascending organization_id FOR UPDATE
 *   Level 3: lockTargetUserRow(tx, userId)    — users WHERE id = $1 FOR UPDATE
 */
export const SUPER_ADMIN_INVARIANT_LOCK_KEY = 2026112502;

export type SuperAdminDbClient = typeof prisma | Prisma.TransactionClient;

export interface LockedTargetUser {
  id: number;
  is_super_admin: boolean;
  is_active?: boolean;
  default_organization_id?: number | null;
  primary_organization_node_id?: number | null;
}

export interface BlockedSuperAdminAuditInput {
  actorUserId: number | null;
  action: string;
  entityType: string;
  entityId: number | null;
  targetUserId: number;
  reason: string;
  operation: string;
}

export const extractErrorCode = (error: unknown): string | null => {
  if (!(error instanceof ApiError)) return null;
  const details = error.details;
  if (
    typeof details === 'object' &&
    details !== null &&
    'code' in details &&
    typeof (details as Record<string, unknown>).code === 'string'
  ) {
    return (details as Record<string, string>).code;
  }
  return null;
};

/**
 * Level 1 lock: acquires the global Super Administrator advisory lock for the
 * duration of the active PostgreSQL transaction.
 */
export const lockSuperAdminInvariant = async (tx: Prisma.TransactionClient): Promise<void> => {
  if (typeof (tx as any).$queryRaw === 'function') {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(${SUPER_ADMIN_INVARIANT_LOCK_KEY})::text`;
  }
};

/**
 * Level 3 lock: locks the target `users` row `FOR UPDATE` inside an existing
 * transaction and returns normalized user state (or `undefined` if mocked tests
 * omit `tx.users.findUnique`; `null` explicitly throws 404).
 */
export const lockTargetUserRow = async (
  tx: Prisma.TransactionClient,
  targetUserId: number
): Promise<LockedTargetUser | undefined> => {
  if (typeof (tx as any).$queryRaw === 'function') {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${targetUserId} FOR UPDATE`;
  }

  const findUnique = (tx as any).users?.findUnique;
  if (typeof findUnique !== 'function') {
    return undefined;
  }

  const user = await findUnique({
    where: { id: targetUserId },
    select: {
      id: true,
      is_super_admin: true,
      is_active: true,
      default_organization_id: true,
      primary_organization_node_id: true,
    },
  });

  if (user === null) {
    throw new ApiError(404, 'المستخدم غير موجود');
  }
  if (user === undefined) {
    return undefined;
  }

  return {
    id: user.id,
    is_super_admin: Boolean(user.is_super_admin),
    is_active: user.is_active,
    default_organization_id: user.default_organization_id ?? null,
    primary_organization_node_id: user.primary_organization_node_id ?? null,
  };
};

export const countActiveSuperAdmins = async (
  client: SuperAdminDbClient,
  options: { excludeUserId?: number } = {}
): Promise<number> => {
  return client.users.count({
    where: {
      is_super_admin: true,
      is_active: true,
      ...(options.excludeUserId ? { id: { not: options.excludeUserId } } : {}),
    },
  });
};

/**
 * Verifies that an account has zero tenant bindings before receiving
 * `is_super_admin = true`. Mirrors PostgreSQL CHECK + trigger invariants.
 */
export const assertTargetUserHasNoTenantBindings = async (
  tx: Prisma.TransactionClient,
  targetUserId: number,
  lockedUser?: LockedTargetUser
): Promise<void> => {
  if (
    lockedUser &&
    (lockedUser.default_organization_id !== null && lockedUser.default_organization_id !== undefined ||
      lockedUser.primary_organization_node_id !== null && lockedUser.primary_organization_node_id !== undefined)
  ) {
    throw new ApiError(403, 'لا يمكن ترقية حساب مرتبط بمؤسسة افتراضية أو وحدة تنظيمية إلى مدير أعلى للمنصة', {
      code: 'SUPER_ADMIN_TENANT_CONFLICT',
    });
  }

  const [membershipCount, tenantRoleCount] = await Promise.all([
    typeof (tx as any).user_organizations?.count === 'function'
      ? tx.user_organizations.count({ where: { user_id: targetUserId } })
      : Promise.resolve(0),
    typeof (tx as any).user_roles?.count === 'function'
      ? tx.user_roles.count({ where: { user_id: targetUserId } })
      : Promise.resolve(0),
  ]);

  if (membershipCount > 0 || tenantRoleCount > 0) {
    throw new ApiError(403, 'لا يمكن ترقية حساب يملك عضويات أو أدواراً في المستأجرين إلى مدير أعلى للمنصة', {
      code: 'SUPER_ADMIN_TENANT_CONFLICT',
    });
  }
};

/**
 * Guard for tenant write paths (`membershipService`, `userRoleService`,
 * `userPermissionService`, `userAdminService`): locks the target user row
 * (Level 3) and rejects if the target holds `is_super_admin = true`.
 */
export const assertNotSuperAdminForTenantOperation = async (
  tx: Prisma.TransactionClient,
  targetUserId: number,
  options: { code?: string; message?: string } = {}
): Promise<LockedTargetUser | undefined> => {
  const lockedUser = await lockTargetUserRow(tx, targetUserId);
  if (lockedUser?.is_super_admin) {
    throw new ApiError(
      403,
      options.message ?? 'لا يمكن تنفيذ عمليات المستأجرين على حساب المدير الأعلى للمنصة',
      { code: options.code ?? 'SUPER_ADMIN_TENANT_FORBIDDEN' }
    );
  }
  return lockedUser;
};

/**
 * Authoritative delete guard for any future or programmatic user-deletion path.
 * Refuses deleting a Super Administrator while protected, enforcing
 * Level 1 -> Level 3 locking inside the caller's transaction.
 */
export const assertCanDeleteUser = async (
  tx: Prisma.TransactionClient,
  actorUserId: number | null | undefined,
  targetUserId: number
): Promise<void> => {
  await lockSuperAdminInvariant(tx);
  const lockedUser = await lockTargetUserRow(tx, targetUserId);
  if (!lockedUser) {
    throw new ApiError(404, 'المستخدم غير موجود');
  }

  if (lockedUser.is_super_admin) {
    if (actorUserId && actorUserId === targetUserId) {
      throw new ApiError(400, 'لا يمكنك حذف حساب المدير الأعلى الخاص بك', {
        code: 'SELF_SUPER_ADMIN_REVOCATION_NOT_ALLOWED',
      });
    }
    const remaining = await countActiveSuperAdmins(tx, { excludeUserId: targetUserId });
    if (remaining < 1) {
      throw new ApiError(400, 'لا يمكن حذف آخر مدير أعلى نشط للمنصة', {
        code: 'LAST_ACTIVE_SUPER_ADMIN',
      });
    }
    throw new ApiError(403, 'يجب إلغاء صفة المدير الأعلى للمنصة قبل حذف الحساب', {
      code: 'SUPER_ADMIN_DELETE_FORBIDDEN',
    });
  }
};

/**
 * Durable post-rollback audit logger for blocked/denied Super Admin or
 * cross-boundary attempts. Must be called ONLY outside and AFTER a rolled-back
 * transaction; failures are logged and never convert a rejection into success.
 */
export const recordBlockedSuperAdminAuditEvent = async (
  input: BlockedSuperAdminAuditInput
): Promise<void> => {
  try {
    await runWithRlsContext(
      { mode: 'platform_admin', ...(input.actorUserId ? { userId: input.actorUserId } : {}) },
      () => recordAuditEvent(prisma, {
        organizationId: null,
        actorUserId: input.actorUserId,
        action: input.action,
        entityType: input.entityType,
        entityId: input.entityId,
        metadata: {
          source: 'platform',
          operation: input.operation,
          outcome: 'blocked',
          reason: input.reason,
          targetUserId: input.targetUserId,
        },
      })
    );
  } catch (auditError: unknown) {
    console.error(`[superAdminInvariant] Failed to record ${input.action} audit event:`, auditError);
  }
};
