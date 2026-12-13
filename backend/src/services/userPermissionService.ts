import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { recordAuditEvent } from './auditService';
import { revokeAllSessionsForUser } from './sessionService';
import type { EffectivePermission, PermissionDenial } from './rbacService';
import { canDelegateTenantPermission } from './rbacService';
import { countActiveAdmins, isEssentialTenantAdminPermission, lockTenantOrganization } from './membershipService';
import {
  assertNotSuperAdminForTenantOperation,
  extractErrorCode,
  lockSuperAdminInvariant,
  lockTargetUserRow,
  recordBlockedSuperAdminAuditEvent,
} from './superAdminInvariant';

type DbClient = typeof prisma | Prisma.TransactionClient;
type OverrideEffect = 'grant' | 'deny';

const parseId = (value: unknown): number | null => {
  if (typeof value === 'boolean') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const parseOptionalNodeId = (value: unknown): number | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') throw new ApiError(422, 'معرّف العقدة التنظيمية غير صالح');
  const parsed = typeof value === 'number' ? value : (typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : null);
  if (!parsed || !Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ApiError(422, 'معرّف العقدة التنظيمية غير صالح');
  }
  return parsed;
};

const parseExpiry = (value: unknown, referenceNow: Date = new Date()): Date | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new ApiError(422, 'تاريخ انتهاء الصلاحية غير صالح');
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed <= referenceNow) throw new ApiError(422, 'تاريخ انتهاء الصلاحية يجب أن يكون مستقبلياً');
  return parsed;
};

const assertDelegableScope = (
  actorPermissions: readonly EffectivePermission[],
  organizationId: number,
  permissionCode: string,
  targetNodeId: number | null,
  actorDenials: readonly PermissionDenial[] = []
): void => {
  const mayAdministerOverrides = canDelegateTenantPermission(
    actorPermissions, organizationId, 'permissions.assign', targetNodeId, actorDenials
  );
  if (!mayAdministerOverrides) {
    throw new ApiError(403, 'لا تملك صلاحية إدارة الصلاحيات الفردية ضمن هذا النطاق');
  }
  const allowed = canDelegateTenantPermission(actorPermissions, organizationId, permissionCode, targetNodeId, actorDenials);
  if (!allowed) {
    throw new ApiError(403, 'لا يمكنك تفويض صلاحية لا تملكها ضمن هذا النطاق');
  }
};

const assertActiveMembership = async (client: DbClient, organizationId: number, userId: number): Promise<void> => {
  const membership = await client.user_organizations.findFirst({
    where: { organization_id: organizationId, user_id: userId, is_active: true, users: { is_active: true } },
    select: { id: true },
  });
  if (!membership) throw new ApiError(404, 'المستخدم غير موجود أو غير مفعّل ضمن مؤسستك');
};

const assertNodeInTenant = async (client: DbClient, organizationId: number, nodeId: number | null): Promise<void> => {
  if (nodeId === null) return;
  const node = await client.organizations.findFirst({
    where: { id: nodeId, is_active: true, deleted_at: null, OR: [{ id: organizationId }, { root_organization_id: organizationId }] },
    select: { id: true },
  });
  if (!node) throw new ApiError(404, 'الوحدة التنظيمية غير موجودة أو غير مفعّلة ضمن مؤسستك');
};

export interface PermissionOverridePayload {
  permissionId: unknown;
  effect: OverrideEffect;
  organizationNodeId?: unknown;
  expiresAt?: unknown;
}

export const listUserPermissionOverrides = async (organizationId: number, userIdInput: unknown) => {
  const userId = parseId(userIdInput);
  if (!userId) throw new ApiError(400, 'معرّف المستخدم غير صالح');
  await assertActiveMembership(prisma, organizationId, userId);
  const rows = await prisma.user_permission_overrides.findMany({
    where: { user_id: userId, organization_id: organizationId },
    orderBy: { create_date: 'desc' },
    select: {
      id: true, effect: true, organization_node_id: true, expires_at: true, revoked_at: true,
      permissions: { select: { id: true, code: true, module: true, description_ar: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    effect: row.effect,
    organizationNodeId: row.organization_node_id,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    permission: { id: row.permissions.id, code: row.permissions.code, module: row.permissions.module, descriptionAr: row.permissions.description_ar },
  }));
};

export const setUserPermissionOverride = async (
  organizationId: number,
  targetUserIdInput: unknown,
  payload: PermissionOverridePayload,
  actorUserId: number,
  actorPermissions: readonly EffectivePermission[],
  actorDenials: readonly PermissionDenial[] = []
) => {
  const targetUserId = parseId(targetUserIdInput);
  const permissionId = parseId(payload.permissionId);
  const organizationNodeId = parseOptionalNodeId(payload.organizationNodeId);
  if (!targetUserId || !permissionId) {
    throw new ApiError(422, 'بيانات الصلاحية الفردية غير صالحة');
  }
  if (targetUserId === actorUserId) throw new ApiError(403, 'لا يمكنك منح أو رفض صلاحياتك بنفسك');
  if (payload.effect !== 'grant' && payload.effect !== 'deny') throw new ApiError(422, 'نوع الصلاحية الفردية غير صالح');
  parseExpiry(payload.expiresAt);

  try {
    return await prisma.$transaction(async (tx) => {
      await lockSuperAdminInvariant(tx);
      await lockTenantOrganization(tx, organizationId);
      await assertNotSuperAdminForTenantOperation(tx, targetUserId, {
        code: 'SUPER_ADMIN_TENANT_FORBIDDEN',
        message: 'لا يمكن تعيين صلاحيات فردية لحساب المدير الأعلى للمنصة',
      });
      const now = new Date();
    const expiresAt = parseExpiry(payload.expiresAt, now);

    await assertActiveMembership(tx, organizationId, targetUserId);
    await assertNodeInTenant(tx, organizationId, organizationNodeId);
    const permission = await tx.permissions.findUnique({ where: { id: permissionId }, select: { id: true, code: true, module: true } });
    if (!permission || permission.module === 'platform' || permission.code.startsWith('platform.')) {
      throw new ApiError(404, 'الصلاحية غير موجودة ضمن المستأجر');
    }
    assertDelegableScope(actorPermissions, organizationId, permission.code, organizationNodeId, actorDenials);

    // A direct denial can strip an active tenant-wide administrator of an
    // essential permission just as effectively as removing their role.
    if (payload.effect === 'deny') {
      const isTargetTenantAdmin = await tx.user_roles.findFirst({
        where: {
          user_id: targetUserId,
          organization_id: organizationId,
          organization_node_id: null,
          roles: { code: 'admin', scope: 'tenant', is_active: true },
          users: { is_active: true, user_organizations: { some: { organization_id: organizationId, is_active: true } } },
        },
        select: { id: true },
      });
      if (isTargetTenantAdmin) {
        const remainingAdmins = await countActiveAdmins(tx, organizationId, { excludeUserId: targetUserId });
        if (remainingAdmins < 1 && (isEssentialTenantAdminPermission(permission.code) || (await countActiveAdmins(tx, organizationId)) <= 1)) {
          throw new ApiError(400, 'لا يمكن تقييد صلاحيات آخر مدير نشط في هذه المؤسسة');
        }
      }
    }

    // Supersede a previous live override for the same permission/scope; rows
    // are revoked rather than deleted so the tenant audit trail remains intact.
    await tx.user_permission_overrides.updateMany({
      where: { user_id: targetUserId, permission_id: permissionId, organization_id: organizationId, organization_node_id: organizationNodeId, revoked_at: null },
      data: { revoked_at: now, revoked_by_user_id: actorUserId, write_date: now, write_uid: actorUserId },
    });
    const created = await tx.user_permission_overrides.create({
      data: {
        user_id: targetUserId, permission_id: permissionId, organization_id: organizationId, organization_node_id: organizationNodeId,
        effect: payload.effect, expires_at: expiresAt, create_date: now, write_date: now, create_uid: actorUserId, write_uid: actorUserId,
      },
      select: { id: true },
    });
    await revokeAllSessionsForUser(tx, targetUserId, actorUserId, 'permissions_changed');
      await recordAuditEvent(tx, {
        organizationId, actorUserId, action: payload.effect === 'grant' ? 'user_permission.granted' : 'user_permission.denied', entityType: 'user_permission_override', entityId: created.id,
        metadata: { userId: targetUserId, permissionId, permissionCode: permission.code, organizationNodeId, expiresAt: expiresAt?.toISOString() ?? null },
      });
      return { id: created.id };
    });
  } catch (error: unknown) {
    if (extractErrorCode(error) === 'SUPER_ADMIN_TENANT_FORBIDDEN') {
      await recordBlockedSuperAdminAuditEvent({
        actorUserId,
        action: 'super_admin.tenant_override_blocked',
        entityType: 'user',
        entityId: targetUserId,
        targetUserId,
        reason: 'SUPER_ADMIN_TENANT_FORBIDDEN',
        operation: 'tenant.permission_override.set',
      });
    }
    throw error;
  }
};

export const revokeUserPermissionOverride = async (
  organizationId: number,
  overrideIdInput: unknown,
  actorUserId: number,
  actorPermissions: readonly EffectivePermission[],
  actorDenials: readonly PermissionDenial[] = []
) => {
  const overrideId = parseId(overrideIdInput);
  if (!overrideId) throw new ApiError(400, 'معرّف الصلاحية الفردية غير صالح');
  await prisma.$transaction(async (tx) => {
    await lockSuperAdminInvariant(tx);
    await lockTenantOrganization(tx, organizationId);
    const override = await tx.user_permission_overrides.findFirst({
      where: { id: overrideId, organization_id: organizationId, revoked_at: null },
      select: { id: true, user_id: true, permission_id: true, organization_node_id: true, permissions: { select: { code: true } } },
    });
    if (!override) throw new ApiError(404, 'الصلاحية الفردية غير موجودة أو ألغيت سابقاً');
    await lockTargetUserRow(tx, override.user_id);
    if (override.user_id === actorUserId) {
      throw new ApiError(403, 'لا يمكنك إلغاء صلاحياتك الفردية بنفسك');
    }
    assertDelegableScope(actorPermissions, organizationId, override.permissions.code, override.organization_node_id, actorDenials);
    const now = new Date();
    const updated = await tx.user_permission_overrides.updateMany({
      where: { id: override.id, organization_id: organizationId, revoked_at: null },
      data: { revoked_at: now, revoked_by_user_id: actorUserId, write_date: now, write_uid: actorUserId },
    });
    if (updated.count !== 1) {
      throw new ApiError(404, 'الصلاحية الفردية غير موجودة أو ألغيت سابقاً');
    }
    await revokeAllSessionsForUser(tx, override.user_id, actorUserId, 'permissions_changed');
    await recordAuditEvent(tx, { organizationId, actorUserId, action: 'user_permission.revoked', entityType: 'user_permission_override', entityId: override.id, metadata: { userId: override.user_id, permissionId: override.permission_id } });
  });
};

export { assertDelegableScope };
