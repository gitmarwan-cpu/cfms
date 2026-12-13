import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { recordAuditEvent, withAuditOrigin, type AuditOriginContext } from './auditService';
import { countActiveAdmins, lockTenantOrganization } from './membershipService';
import { revokeAllSessionsForUser } from './sessionService';
import type { EffectivePermission, PermissionDenial } from './rbacService';
import { canDelegateTenantPermission } from './rbacService';
import {
  assertNotSuperAdminForTenantOperation,
  extractErrorCode,
  lockSuperAdminInvariant,
  lockTargetUserRow,
  recordBlockedSuperAdminAuditEvent,
} from './superAdminInvariant';

export type OrganizationId = string | number;
export type UserId = string | number;
export type RoleId = string | number;
export type UserRoleId = string | number;

const toSafeInteger = (value: string | number): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (!/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

const optionalId = (value: string | number | null | undefined): number | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') throw new ApiError(400, 'معرّف العقدة التنظيمية غير صالح');
  const parsed = toSafeInteger(value);
  if (parsed === null) throw new ApiError(400, 'معرّف العقدة التنظيمية غير صالح');
  return parsed;
};

const USER_ROLE_SELECT = {
  id: true,
  user_id: true,
  role_id: true,
  organization_id: true,
  organization_node_id: true,
  create_date: true,
  write_date: true,
  create_uid: true,
  write_uid: true,
  roles: { select: { id: true, code: true, name_ar: true, name_en: true, scope: true } },
  organization_node: { select: { id: true, legal_name: true, short_name: true, code: true } },
} as const;

const mapUserRole = (entry: any) => ({
  id: entry.id,
  userId: entry.user_id,
  roleId: entry.role_id,
  organizationId: entry.organization_id,
  organizationNodeId: entry.organization_node_id,
  createDate: entry.create_date,
  writeDate: entry.write_date,
  createUid: entry.create_uid,
  writeUid: entry.write_uid,
  createdAt: entry.create_date,
  updatedAt: entry.write_date,
  role: {
    id: entry.roles.id,
    code: entry.roles.code,
    nameAr: entry.roles.name_ar,
    nameEn: entry.roles.name_en,
  },
  organizationNode: entry.organization_node
    ? {
        id: entry.organization_node.id,
        legalName: entry.organization_node.legal_name,
        shortName: entry.organization_node.short_name,
        code: entry.organization_node.code,
      }
    : null,
});

const assertRoleDelegation = (
  actorPermissions: readonly EffectivePermission[] | undefined,
  organizationId: number,
  targetNodeId: number | null,
  rolePermissions: Array<{ code: string }>,
  actorDenials: readonly PermissionDenial[] = []
): void => {
  if (!actorPermissions || !canDelegateTenantPermission(actorPermissions, organizationId, 'roles.assign', targetNodeId, actorDenials)) {
    throw new ApiError(403, 'لا تملك صلاحية إسناد أو إلغاء الأدوار ضمن هذا النطاق');
  }
  for (const rolePermission of rolePermissions) {
    if (!canDelegateTenantPermission(actorPermissions, organizationId, rolePermission.code, targetNodeId, actorDenials)) {
      throw new ApiError(403, 'لا يمكنك إسناد أو إلغاء دور يتضمن صلاحيات لا تملكها ضمن هذا النطاق');
    }
  }
};

export const listUserRoles = async (organizationId: OrganizationId, userId: UserId) => {
  const parsedOrganizationId = toSafeInteger(organizationId);
  const parsedUserId = toSafeInteger(userId);
  const membership = parsedOrganizationId && parsedUserId
    ? await prisma.user_organizations.findFirst({ where: { user_id: parsedUserId, organization_id: parsedOrganizationId } })
    : null;
  if (!membership) throw new ApiError(404, 'المستخدم غير موجود ضمن مؤسستك');

  const entries = await prisma.user_roles.findMany({
    where: { user_id: parsedUserId as number, organization_id: parsedOrganizationId as number },
    select: USER_ROLE_SELECT,
  });
  return entries.map(mapUserRole);
};

export const assignRole = async (
  organizationId: OrganizationId,
  payload: { userId: UserId; roleId: RoleId; organizationNodeId?: string | number | null },
  authUserId?: number | null,
  auditContext?: AuditOriginContext,
  actorPermissions?: readonly EffectivePermission[],
  actorDenials: readonly PermissionDenial[] = []
) => {
  const parsedOrganizationId = toSafeInteger(organizationId);
  const parsedUserId = toSafeInteger(payload.userId);
  const parsedRoleId = toSafeInteger(payload.roleId);
  const parsedOrganizationNodeId = optionalId(payload.organizationNodeId);
  if (!parsedOrganizationId || !parsedUserId || !parsedRoleId) {
    throw new ApiError(400, 'معرّف المستخدم أو الدور غير صالح');
  }
  if (authUserId === parsedUserId && auditContext?.origin !== 'platform') {
    throw new ApiError(403, 'لا يمكنك إسناد دور لنفسك');
  }

  const now = new Date();
  // Create + role/membership/delegation validation + audit must succeed or fail together inside Level 1 -> Level 2 -> Level 3 locks (anti-TOCTOU).
  try {
    const created = await prisma.$transaction(async (tx) => {
      await lockSuperAdminInvariant(tx);
      await lockTenantOrganization(tx, parsedOrganizationId);
      await assertNotSuperAdminForTenantOperation(tx, parsedUserId, {
        code: 'SUPER_ADMIN_TENANT_FORBIDDEN',
        message: 'لا يمكن إسناد دور مستأجر لحساب المدير الأعلى للمنصة',
      });

      const role = await tx.roles.findFirst({
        where: {
          id: parsedRoleId,
          scope: 'tenant',
          OR: [{ organization_id: null }, { organization_id: parsedOrganizationId }],
        },
        select: { id: true, code: true, is_active: true, scope: true, role_permissions: { select: { permissions: { select: { code: true } } } } },
      });
      if (!role || !role.is_active) throw new ApiError(404, 'الدور غير موجود أو غير مفعّل ضمن مؤسستك');

      if (auditContext?.origin !== 'platform') {
        assertRoleDelegation(actorPermissions, parsedOrganizationId, parsedOrganizationNodeId, role.role_permissions.map(({ permissions }) => permissions), actorDenials);
      }

      const membership = await tx.user_organizations.findFirst({
        where: { user_id: parsedUserId, organization_id: parsedOrganizationId, is_active: true },
        select: { id: true },
      });
      if (!membership) throw new ApiError(400, 'لا يمكن إسناد دور لمستخدم غير عضو في هذه المؤسسة؛ أضفه كعضو أولاً');

      if (parsedOrganizationNodeId !== null) {
        const node = await tx.organizations.findFirst({
          where: {
            id: parsedOrganizationNodeId,
            is_active: true,
            deleted_at: null,
            OR: [{ id: parsedOrganizationId }, { root_organization_id: parsedOrganizationId }],
          },
          select: { id: true },
        });
        if (!node) throw new ApiError(404, 'الوحدة التنظيمية غير موجودة أو غير مفعّلة ضمن مؤسستك');
      }

      const existing = await tx.user_roles.findFirst({
      where: {
        user_id: parsedUserId,
        role_id: parsedRoleId,
        organization_id: parsedOrganizationId,
        organization_node_id: parsedOrganizationNodeId,
      },
      select: { id: true },
    });
    if (existing) throw new ApiError(409, 'هذا التعيين موجود بالفعل');

    const createdRow = await tx.user_roles.create({
      data: {
        user_id: parsedUserId,
        role_id: parsedRoleId,
        organization_id: parsedOrganizationId,
        organization_node_id: parsedOrganizationNodeId,
        create_date: now,
        write_date: now,
        create_uid: authUserId || null,
        write_uid: authUserId || null,
      },
      select: USER_ROLE_SELECT,
    });

    await recordAuditEvent(tx, {
      organizationId: parsedOrganizationId,
      actorUserId: authUserId ?? null,
      action: 'user_role.assigned',
      entityType: 'user_role',
      entityId: createdRow.id,
      metadata: withAuditOrigin({
        userId: parsedUserId,
        roleId: parsedRoleId,
        roleCode: role.code,
        organizationNodeId: parsedOrganizationNodeId,
      }, auditContext),
    });
    await revokeAllSessionsForUser(tx, parsedUserId, authUserId ?? null, 'roles_changed');

      return createdRow;
    });
    return mapUserRole(created);
  } catch (error: unknown) {
    if (extractErrorCode(error) === 'SUPER_ADMIN_TENANT_FORBIDDEN' && parsedUserId) {
      await recordBlockedSuperAdminAuditEvent({
        actorUserId: authUserId ?? null,
        action: 'super_admin.tenant_role_blocked',
        entityType: 'user',
        entityId: parsedUserId,
        targetUserId: parsedUserId,
        reason: 'SUPER_ADMIN_TENANT_FORBIDDEN',
        operation: 'tenant.role.assign',
      });
    }
    throw error;
  }
};

export const changeRole = async (
  organizationId: OrganizationId,
  userId: UserId,
  userRoleId: UserRoleId,
  payload: { roleId: RoleId; organizationNodeId?: string | number | null },
  authUserId?: number | null,
  auditContext?: AuditOriginContext,
  actorPermissions?: readonly EffectivePermission[],
  actorDenials: readonly PermissionDenial[] = []
) => {
  const parsedOrganizationId = toSafeInteger(organizationId);
  const parsedUserId = toSafeInteger(userId);
  const parsedUserRoleId = toSafeInteger(userRoleId);
  const parsedRoleId = toSafeInteger(payload.roleId);
  if (!parsedOrganizationId || !parsedUserId || !parsedUserRoleId || !parsedRoleId) {
    throw new ApiError(400, 'معرّف المستخدم أو الدور غير صالح');
  }
  if (authUserId === parsedUserId && auditContext?.origin !== 'platform') {
    throw new ApiError(403, 'لا يمكنك تغيير أدوارك بنفسك');
  }
  const parsedOrganizationNodeId = optionalId(payload.organizationNodeId);

  try {
    const changed = await prisma.$transaction(async (tx) => {
      await lockSuperAdminInvariant(tx);
      await lockTenantOrganization(tx, parsedOrganizationId);
      await assertNotSuperAdminForTenantOperation(tx, parsedUserId, {
        code: 'SUPER_ADMIN_TENANT_FORBIDDEN',
        message: 'لا يمكن تغيير دور مستأجر لحساب المدير الأعلى للمنصة',
      });

      const assignment = await tx.user_roles.findFirst({
      where: { id: parsedUserRoleId, user_id: parsedUserId, organization_id: parsedOrganizationId },
      select: {
        id: true,
        user_id: true,
        role_id: true,
        organization_node_id: true,
        roles: { select: { code: true, role_permissions: { select: { permissions: { select: { code: true } } } } } },
      },
    });
    if (!assignment) throw new ApiError(404, 'تعيين الدور غير موجود ضمن المؤسسة');

    const role = await tx.roles.findFirst({
      where: {
        id: parsedRoleId,
        is_active: true,
        scope: 'tenant',
        OR: [{ organization_id: null }, { organization_id: parsedOrganizationId }],
      },
      select: { id: true, code: true, scope: true, role_permissions: { select: { permissions: { select: { code: true } } } } },
    });
    if (!role) throw new ApiError(404, 'الدور غير موجود أو غير مفعّل ضمن المؤسسة');
    if (auditContext?.origin !== 'platform') {
      assertRoleDelegation(actorPermissions, parsedOrganizationId, assignment.organization_node_id, (assignment.roles.role_permissions ?? []).map(({ permissions }) => permissions), actorDenials);
      assertRoleDelegation(actorPermissions, parsedOrganizationId, parsedOrganizationNodeId, role.role_permissions.map(({ permissions }) => permissions), actorDenials);
    }

    const membership = await tx.user_organizations.findFirst({
      where: { user_id: parsedUserId, organization_id: parsedOrganizationId, is_active: true },
      select: { id: true },
    });
    if (!membership) throw new ApiError(400, 'لا يمكن إسناد دور لمستخدم غير عضو نشط في هذه المؤسسة');

    if (parsedOrganizationNodeId !== null) {
      const node = await tx.organizations.findFirst({
        where: {
          id: parsedOrganizationNodeId,
          is_active: true,
          deleted_at: null,
          OR: [{ id: parsedOrganizationId }, { root_organization_id: parsedOrganizationId }],
        },
        select: { id: true },
      });
      if (!node) throw new ApiError(404, 'الوحدة التنظيمية غير موجودة أو غير مفعّلة ضمن المؤسسة');
    }

    if (assignment.role_id === role.id && assignment.organization_node_id === parsedOrganizationNodeId) {
      throw new ApiError(409, 'هذا التعيين موجود بالفعل');
    }

    if (assignment.roles.code === 'admin' && assignment.organization_node_id === null && (role.code !== 'admin' || parsedOrganizationNodeId !== null)) {
      const remainingAdmins = await countActiveAdmins(tx, parsedOrganizationId, { excludeUserId: parsedUserId });
      if (remainingAdmins < 1) throw new ApiError(400, 'لا يمكن تغيير دور آخر مدير نشط في هذه المؤسسة');
    }

    const now = new Date();
    const updated = await tx.user_roles.update({
      where: { id: assignment.id },
      data: {
        role_id: role.id,
        organization_node_id: parsedOrganizationNodeId,
        write_date: now,
        write_uid: authUserId ?? null,
      },
      select: USER_ROLE_SELECT,
    });

    await recordAuditEvent(tx, {
      organizationId: parsedOrganizationId,
      actorUserId: authUserId ?? null,
      action: 'user_role.changed',
      entityType: 'user_role',
      entityId: updated.id,
      metadata: withAuditOrigin({
        userId: parsedUserId,
        previousRoleId: assignment.role_id,
        previousRoleCode: assignment.roles.code,
        roleId: role.id,
        roleCode: role.code,
        organizationNodeId: parsedOrganizationNodeId,
      }, auditContext),
    });
      await revokeAllSessionsForUser(tx, parsedUserId, authUserId ?? null, 'roles_changed');

      return updated;
    });

    return mapUserRole(changed);
  } catch (error: unknown) {
    if (extractErrorCode(error) === 'SUPER_ADMIN_TENANT_FORBIDDEN') {
      await recordBlockedSuperAdminAuditEvent({
        actorUserId: authUserId ?? null,
        action: 'super_admin.tenant_role_blocked',
        entityType: 'user',
        entityId: parsedUserId,
        targetUserId: parsedUserId,
        reason: 'SUPER_ADMIN_TENANT_FORBIDDEN',
        operation: 'tenant.role.change',
      });
    }
    throw error;
  }
};

export const revokeRole = async (
  organizationId: OrganizationId,
  userRoleId: UserRoleId,
  actorUserId?: number | null,
  actorPermissions?: readonly EffectivePermission[],
  actorDenials: readonly PermissionDenial[] = []
): Promise<void> => {
  const parsedOrganizationId = toSafeInteger(organizationId);
  const parsedUserRoleId = toSafeInteger(userRoleId);

  await prisma.$transaction(async (tx) => {
    await lockSuperAdminInvariant(tx);
    if (parsedOrganizationId) {
      await lockTenantOrganization(tx, parsedOrganizationId);
    }
    const userRole = parsedOrganizationId && parsedUserRoleId
      ? await tx.user_roles.findFirst({
          where: { id: parsedUserRoleId, organization_id: parsedOrganizationId },
          select: { id: true, role_id: true, user_id: true, organization_node_id: true },
        })
      : null;
    if (!userRole) throw new ApiError(404, 'تعيين الدور غير موجود ضمن مؤسستك');
    if (actorUserId && actorUserId === userRole.user_id) {
      throw new ApiError(403, 'لا يمكنك إلغاء أدوارك بنفسك');
    }
    await lockTargetUserRow(tx, userRole.user_id);

    const role = await tx.roles.findUnique({
      where: { id: userRole.role_id },
      select: { code: true, role_permissions: { select: { permissions: { select: { code: true } } } } },
    });
    assertRoleDelegation(
      actorPermissions,
      parsedOrganizationId as number,
      userRole.organization_node_id,
      role?.role_permissions?.map(({ permissions }) => permissions) ?? [],
      actorDenials
    );

    if (role?.code === 'admin' && userRole.organization_node_id === null) {
      const remainingActiveAdmins = await countActiveAdmins(tx, parsedOrganizationId as number, { excludeUserId: userRole.user_id });
      if (remainingActiveAdmins < 1) throw new ApiError(400, 'لا يمكن إلغاء آخر مدير في هذه المؤسسة');
    }

    await tx.user_roles.delete({ where: { id: userRole.id } });

    await recordAuditEvent(tx, {
      organizationId: parsedOrganizationId as number,
      actorUserId: actorUserId ?? null,
      action: 'user_role.revoked',
      entityType: 'user_role',
      entityId: userRole.id,
      metadata: {
        userId: userRole.user_id,
        roleId: userRole.role_id,
        roleCode: role?.code ?? null,
      },
    });
    await revokeAllSessionsForUser(tx, userRole.user_id, actorUserId ?? null, 'roles_changed');
  });
};
