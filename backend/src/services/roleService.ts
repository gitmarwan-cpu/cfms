import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { recordAuditEvent } from './auditService';
import { consumeApprovedRequest } from './approvalService';
import { lockTenantOrganization } from './membershipService';
import { revokeAllSessionsForUsers } from './sessionService';
import { canDelegateTenantPermission, getEffectivePlatformPermissions, isPlatformPermission } from './rbacService';
import type { EffectivePermission, PermissionDenial } from './rbacService';
import { listPublishedTemplatesForTenant } from './tenantRoleTemplateService';

export type OrganizationId = string | number;
export type RoleId = string | number;

/** Minimal type accepted anywhere Prisma accepts a client/transaction client. */
type DbClient = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Role codes that power server-side authorization decisions. Several guards
 * (last-admin protection in membershipService/userRoleService/userAdminService,
 * auth middleware role checks) resolve roles by `code === 'admin'` within the
 * tenant scope. An organization-scoped role created with such a code would be
 * indistinguishable from the global system role inside that tenant and let its
 * holders pass every admin guard — so these codes are RESERVED and can never
 * be used for custom (organization-scoped) roles (Fix 2.3).
 */
const RESERVED_ROLE_CODES = ['admin', 'staff'] as const;

export interface RolePayload {
  code: string;
  nameAr: string;
  nameEn?: string | null;
  description?: string | null;
  permissionIds?: Array<string | number>;
}

export interface RoleUpdatePayload {
  nameAr?: string;
  nameEn?: string | null;
  description?: string | null;
  isActive?: boolean;
  permissionIds?: Array<string | number>;
}

export interface PermissionResponse {
  id: number;
  code: string;
  module: string;
  descriptionAr: string | null;
  createDate: Date;
  writeDate: Date;
  createUid: number | null;
  writeUid: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RoleResponse {
  id: number;
  code: string;
  organizationId: number | null;
  nameAr: string;
  nameEn: string | null;
  description: string | null;
  isSystem: boolean;
  isActive: boolean;
  scope: 'tenant' | 'platform';
  createDate: Date;
  writeDate: Date;
  createUid: number | null;
  writeUid: number | null;
  createdAt: Date;
  updatedAt: Date;
  permissions?: PermissionResponse[];
}

export interface AssignablePlatformRoleResponse {
  id: number;
  nameAr: string;
  nameEn: string | null;
  description: string | null;
}

const ROLE_SELECT = {
  id: true,
  code: true,
  organization_id: true,
  name_ar: true,
  name_en: true,
  description: true,
  is_system: true,
  is_active: true,
  scope: true,
  create_date: true,
  write_date: true,
  create_uid: true,
  write_uid: true,
} as const;

const ROLE_WITH_PERMISSIONS_SELECT = {
  ...ROLE_SELECT,
  role_permissions: {
    select: {
      permissions: {
        select: {
          id: true,
          code: true,
          module: true,
          description_ar: true,
          create_date: true,
          write_date: true,
          create_uid: true,
          write_uid: true,
        },
      },
    },
  },
} as const;

const toSafeInteger = (value: OrganizationId | RoleId): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (!/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

const mapPermission = (permission: any): PermissionResponse => ({
  id: permission.id,
  code: permission.code,
  module: permission.module,
  descriptionAr: permission.description_ar,
  createDate: permission.create_date,
  writeDate: permission.write_date,
  createUid: permission.create_uid,
  writeUid: permission.write_uid,
  createdAt: permission.create_date,
  updatedAt: permission.write_date,
});

const mapRole = (role: any): RoleResponse => ({
  id: role.id,
  code: role.code,
  organizationId: role.organization_id,
  nameAr: role.name_ar,
  nameEn: role.name_en,
  description: role.description,
  isSystem: role.is_system,
  isActive: role.is_active,
  scope: role.scope,
  createDate: role.create_date,
  writeDate: role.write_date,
  createUid: role.create_uid,
  writeUid: role.write_uid,
  createdAt: role.create_date,
  updatedAt: role.write_date,
  ...(role.role_permissions === undefined
    ? {}
    : { permissions: role.role_permissions.map((entry: any) => mapPermission(entry.permissions)) }),
});

const visibleRoleWhere = (organizationId: number) => ({
  scope: 'tenant' as const,
  OR: [{ organization_id: null }, { organization_id: organizationId }],
});

const loadRole = async (organizationId: number, id: number): Promise<RoleResponse> => {
  const role = await prisma.roles.findFirst({
    where: { id, ...visibleRoleWhere(organizationId) },
    select: ROLE_WITH_PERMISSIONS_SELECT,
  });
  if (!role) throw new ApiError(404, 'الدور غير موجود');
  return mapRole(role);
};

type PlatformPermissionRecord = { id: number; code: string; module: string };

const toPlatformActorId = (actorUserId: number | null | undefined): number => {
  const parsedActorUserId = actorUserId === undefined || actorUserId === null
    ? null
    : toSafeInteger(actorUserId);
  if (parsedActorUserId === null) throw new ApiError(403, 'مستخدم المنصة غير صالح');
  return parsedActorUserId;
};

const parsePlatformPermissionIds = (permissionIds: unknown): number[] => {
  if (!Array.isArray(permissionIds)) {
    throw new ApiError(422, 'يجب أن تكون قائمة معرّفات الصلاحيات قائمة');
  }

  const parsed = permissionIds.map((id) => toSafeInteger(id as RoleId));
  if (parsed.some((id) => id === null)) {
    throw new ApiError(422, 'تحتوي قائمة الصلاحيات على معرّف غير صالح');
  }

  const ids = parsed as number[];
  if (new Set(ids).size !== ids.length) {
    throw new ApiError(422, 'لا يمكن تكرار معرّفات الصلاحيات');
  }
  return ids;
};

const loadPlatformPermissions = async (
  client: DbClient,
  rawPermissionIds: unknown
): Promise<{ ids: number[]; permissions: PlatformPermissionRecord[] }> => {
  const ids = parsePlatformPermissionIds(rawPermissionIds);
  const permissions = await client.permissions.findMany({
    where: { id: { in: ids } },
    select: { id: true, code: true, module: true },
  });

  if (permissions.length !== ids.length) {
    throw new ApiError(422, 'تحتوي قائمة الصلاحيات على معرّف غير موجود');
  }
  if (!permissions.every(isPlatformPermission)) {
    throw new ApiError(403, 'لا يمكن منح صلاحيات غير خاصة بالمنصة لدور المنصة');
  }

  return { ids, permissions };
};

const getActorPlatformPermissionCodes = async (client: DbClient, actorUserId: number): Promise<Set<string>> =>
  new Set((await getEffectivePlatformPermissions(actorUserId, client)).map(({ code }) => code));

const assertPlatformPermissionSubset = (
  permissions: Array<{ code: string; module: string }>,
  actorPermissionCodes: Set<string>,
  errorMessage: string
): void => {
  if (!permissions.every(isPlatformPermission)) {
    throw new ApiError(403, 'الدور يحتوي صلاحيات غير صالحة للمنصة');
  }
  if (!permissions.every(({ code }) => actorPermissionCodes.has(code))) {
    throw new ApiError(403, errorMessage);
  }
};

const assertTenantRoleManagementScope = (
  actorPermissions: readonly EffectivePermission[] | undefined,
  organizationId: number,
  requiredCode: 'roles.create' | 'roles.update' | 'roles.delete',
  actorDenials: readonly PermissionDenial[] = []
): void => {
  if (!actorPermissions || !canDelegateTenantPermission(actorPermissions, organizationId, requiredCode, null, actorDenials)) {
    throw new ApiError(403, 'إدارة أدوار المستأجر تتطلب صلاحية كاملة على مستوى المؤسسة');
  }
};

const assertTenantPermissionSubset = async (
  client: DbClient,
  organizationId: number,
  rawPermissionIds: Array<string | number>,
  actorPermissions: readonly EffectivePermission[] | undefined,
  requiredCode: 'roles.create' | 'roles.update' | 'roles.delete',
  actorDenials: readonly PermissionDenial[] = []
): Promise<number[]> => {
  assertTenantRoleManagementScope(actorPermissions, organizationId, requiredCode, actorDenials);
  const ids = rawPermissionIds.map((id) => toSafeInteger(id));
  if (ids.some((id) => id === null) || new Set(ids).size !== ids.length) {
    throw new ApiError(422, 'تحتوي قائمة الصلاحيات على معرّف غير صالح أو مكرر');
  }
  const permissionIds = ids as number[];
  if (permissionIds.length === 0) return [];
  const permissions = await client.permissions.findMany({ where: { id: { in: permissionIds } }, select: { id: true, code: true, module: true } });
  if (permissions.length !== permissionIds.length || permissions.some(isPlatformPermission)) {
    throw new ApiError(403, 'لا يمكن منح صلاحيات غير خاصة بالمستأجر');
  }
  for (const permission of permissions) {
    const canDelegate = canDelegateTenantPermission(actorPermissions!, organizationId, permission.code, null, actorDenials);
    if (!canDelegate) throw new ApiError(403, 'لا يمكنك تضمين صلاحيات لا تملكها في دور');
  }
  return permissionIds;
};

/** Accepts any Prisma client/transaction client so callers can stay atomic. */
const replaceRolePermissions = async (
  client: DbClient,
  roleId: number,
  permissionIds: number[],
  isPlatformRole: boolean = false
): Promise<void> => {
  if (permissionIds.length === 0) {
    await client.role_permissions.deleteMany({ where: { role_id: roleId } });
    return;
  }
  const platformPermissionCount = await client.permissions.count({
    where: {
      id: { in: permissionIds },
      module: 'platform',
      code: { startsWith: 'platform.' },
    },
  });
  if (isPlatformRole) {
    if (platformPermissionCount !== permissionIds.length) {
      throw new ApiError(403, 'لا يمكن منح صلاحيات المستأجر لدور المنصة');
    }
  } else {
    if (platformPermissionCount > 0) {
      throw new ApiError(403, 'لا يمكن منح صلاحيات المنصة لدور مستأجر');
    }
  }
  await client.role_permissions.deleteMany({ where: { role_id: roleId } });
  await client.role_permissions.createMany({
    data: permissionIds.map((permission_id) => ({ role_id: roleId, permission_id, created_at: new Date() })),
    skipDuplicates: true,
  });
};

export const listRoles = async (organizationId: OrganizationId): Promise<RoleResponse[]> => {
  const parsedOrganizationId = toSafeInteger(organizationId);
  if (parsedOrganizationId === null) return [];

  const roles = await prisma.roles.findMany({
    where: visibleRoleWhere(parsedOrganizationId),
    orderBy: { id: 'asc' },
    select: ROLE_WITH_PERMISSIONS_SELECT,
  });
  return roles.map(mapRole);
};

export const getRoleById = async (organizationId: OrganizationId, id: RoleId): Promise<RoleResponse> => {
  const parsedOrganizationId = toSafeInteger(organizationId);
  const parsedId = toSafeInteger(id);
  if (parsedOrganizationId === null || parsedId === null) throw new ApiError(404, 'الدور غير موجود');
  return loadRole(parsedOrganizationId, parsedId);
};

export const createRole = async (
  organizationId: OrganizationId,
  payload: RolePayload,
  actorUserId?: number | null,
  actorPermissions?: readonly EffectivePermission[],
  actorDenials: readonly PermissionDenial[] = []
): Promise<RoleResponse> => {
  const parsedOrganizationId = toSafeInteger(organizationId);
  if (parsedOrganizationId === null) throw new ApiError(422, 'المؤسسة غير موجودة');
  if (RESERVED_ROLE_CODES.includes(payload.code as 'admin' | 'staff')) {
    // Reserved system codes: an org-scoped role with code 'admin'/'staff'
    // would shadow the global system role inside every code-based server-side
    // guard and enable privilege escalation (Fix 2.3).
    throw new ApiError(422, 'هذا الكود محجوز للأدوار النظامية ولا يمكن استخدامه لدور مخصص');
  }
  const now = new Date();
  // Role creation, permission grants and the audit row are one atomic unit inside
  // the tenant lock so duplicate-code checks and delegation checks are TOCTOU-safe.
  const created = await prisma.$transaction(async (tx) => {
    await lockTenantOrganization(tx, parsedOrganizationId);
    const existing = await tx.roles.findFirst({ where: { code: payload.code, organization_id: parsedOrganizationId } });
    if (existing) throw new ApiError(409, 'يوجد دور بنفس الكود مسبقاً في مؤسستك');
    assertTenantRoleManagementScope(actorPermissions, parsedOrganizationId, 'roles.create', actorDenials);
    const permissionIds = Array.isArray(payload.permissionIds)
      ? await assertTenantPermissionSubset(tx, parsedOrganizationId, payload.permissionIds, actorPermissions, 'roles.create', actorDenials)
      : [];
    const role = await tx.roles.create({
      data: {
        code: payload.code,
        name_ar: payload.nameAr,
        name_en: payload.nameEn,
        description: payload.description,
        is_system: false,
        is_active: true,
        organization_id: parsedOrganizationId,
        create_date: now,
        write_date: now,
        create_uid: actorUserId ?? null,
        write_uid: actorUserId ?? null,
      },
      select: ROLE_SELECT,
    });
    if (permissionIds.length) {
      await replaceRolePermissions(tx, role.id, permissionIds);
    }
    await recordAuditEvent(tx, {
      organizationId: parsedOrganizationId,
      actorUserId: actorUserId ?? null,
      action: 'role.created',
      entityType: 'role',
      entityId: role.id,
      metadata: { code: role.code },
    });
    return role;
  });
  return loadRole(parsedOrganizationId, created.id);
};

export const updateRole = async (
  organizationId: OrganizationId,
  id: RoleId,
  payload: RoleUpdatePayload,
  actorUserId?: number | null,
  actorPermissions?: readonly EffectivePermission[],
  actorDenials: readonly PermissionDenial[] = []
): Promise<RoleResponse> => {
  const parsedOrganizationId = toSafeInteger(organizationId);
  const parsedId = toSafeInteger(id);
  const role = parsedId
    ? await prisma.roles.findUnique({ where: { id: parsedId }, select: ROLE_SELECT })
    : null;
  if (!role || role.scope !== 'tenant' || (role.organization_id !== null && role.organization_id !== parsedOrganizationId)) {
    throw new ApiError(404, 'الدور غير موجود');
  }
  if (role.is_system || role.organization_id === null) {
    throw new ApiError(403, 'لا يمكن تعديل الأدوار النظامية أو القوالب المعيارية الأصلية');
  }

  const data: Record<string, unknown> = { write_date: new Date() };
  if (payload.nameAr !== undefined) data.name_ar = payload.nameAr;
  if (payload.nameEn !== undefined) data.name_en = payload.nameEn;
  if (payload.description !== undefined) data.description = payload.description;
  if (payload.isActive !== undefined) data.is_active = payload.isActive;

  // Role field updates and permission replacement are one atomic unit: the
  // delete-then-recreate permission swap must never leave a role with zero
  // permissions on a partial failure (Fix 2.4).
  await prisma.$transaction(async (tx) => {
    await lockTenantOrganization(tx, parsedOrganizationId as number);
    assertTenantRoleManagementScope(actorPermissions, parsedOrganizationId as number, 'roles.update', actorDenials);
    const currentPermissionIds = await tx.role_permissions.findMany({ where: { role_id: parsedId as number }, select: { permission_id: true } });
    await assertTenantPermissionSubset(tx, parsedOrganizationId as number, currentPermissionIds.map(({ permission_id }) => permission_id), actorPermissions, 'roles.update', actorDenials);
    const permissionIds = Array.isArray(payload.permissionIds)
      ? await assertTenantPermissionSubset(tx, parsedOrganizationId as number, payload.permissionIds, actorPermissions, 'roles.update', actorDenials)
      : null;
    await tx.roles.update({ where: { id: parsedId as number }, data: data as any });
    if (permissionIds !== null) {
      await replaceRolePermissions(tx, parsedId as number, permissionIds);
    }
    if (payload.isActive !== undefined || payload.permissionIds !== undefined) {
      const affectedAssignments = await tx.user_roles.findMany({
        where: { role_id: parsedId as number, organization_id: parsedOrganizationId as number },
        select: { user_id: true },
      });
      await revokeAllSessionsForUsers(
        tx,
        affectedAssignments.map((entry) => entry.user_id),
        actorUserId ?? null,
        'role_updated'
      );
    }
    await recordAuditEvent(tx, {
      organizationId: parsedOrganizationId,
      actorUserId: actorUserId ?? null,
      action: payload.isActive === false ? 'role.deactivated' : 'role.updated',
      entityType: 'role',
      entityId: parsedId,
      metadata: { fields: Object.keys(payload) },
    });
  });
  return loadRole(parsedOrganizationId as number, parsedId as number);
};

export const deleteRole = async (
  organizationId: OrganizationId,
  id: RoleId,
  actorUserId?: number | null,
  actorPermissions?: readonly EffectivePermission[],
  actorDenials: readonly PermissionDenial[] = []
): Promise<void> => {
  const parsedOrganizationId = toSafeInteger(organizationId);
  const parsedId = toSafeInteger(id);
  const role = parsedId ? await prisma.roles.findUnique({ where: { id: parsedId }, select: ROLE_SELECT }) : null;
  if (!role || role.scope !== 'tenant' || (role.organization_id !== null && role.organization_id !== parsedOrganizationId)) {
    throw new ApiError(404, 'الدور غير موجود');
  }
  if (role.is_system || role.organization_id === null) {
    throw new ApiError(403, 'لا يمكن حذف الأدوار النظامية أو القوالب المعيارية الأصلية');
  }

  // Role deletion, assignment check, and audit row are one atomic unit inside
  // the tenant lock so concurrent assignRole calls cannot be cascade-deleted.
  await prisma.$transaction(async (tx) => {
    await lockTenantOrganization(tx, parsedOrganizationId as number);
    const lockedRole = await tx.roles.findUnique({ where: { id: parsedId as number }, select: ROLE_SELECT });
    if (!lockedRole || lockedRole.scope !== 'tenant' || (lockedRole.organization_id !== null && lockedRole.organization_id !== parsedOrganizationId)) {
      throw new ApiError(404, 'الدور غير موجود');
    }
    if (lockedRole.is_system || lockedRole.organization_id === null) {
      throw new ApiError(403, 'لا يمكن حذف الأدوار النظامية أو القوالب المعيارية الأصلية');
    }
    assertTenantRoleManagementScope(actorPermissions, parsedOrganizationId as number, 'roles.delete', actorDenials);
    const currentPermissionIds = await tx.role_permissions.findMany({ where: { role_id: parsedId as number }, select: { permission_id: true } });
    await assertTenantPermissionSubset(tx, parsedOrganizationId as number, currentPermissionIds.map(({ permission_id }) => permission_id), actorPermissions, 'roles.delete', actorDenials);
    const assignmentsCount = await tx.user_roles.count({ where: { role_id: parsedId as number } });
    if (assignmentsCount > 0) {
      throw new ApiError(400, 'لا يمكن حذف دور مُسند حالياً لمستخدمين؛ ألغِ التعيينات أولاً');
    }
    await tx.roles.delete({ where: { id: parsedId as number } });
    await recordAuditEvent(tx, {
      organizationId: parsedOrganizationId,
      actorUserId: actorUserId ?? null,
      action: 'role.deleted',
      entityType: 'role',
      entityId: parsedId,
    });
  });
};

export const listPermissions = async (): Promise<PermissionResponse[]> => {
  const permissions = await prisma.permissions.findMany({
    where: {
      AND: [
        { module: { not: 'platform' } },
        { code: { not: { startsWith: 'platform.' } } },
      ],
    },
    orderBy: [{ module: 'asc' }, { code: 'asc' }],
  });
  return permissions.map(mapPermission);
};

export interface TenantRoleTemplateDefinition {
  key: string;
  nameAr: string;
  nameEn: string;
  description: string;
  recommendedScope: 'all' | 'department' | 'assigned';
  permissionCodes: readonly string[];
}

export const TENANT_ROLE_TEMPLATES: readonly TenantRoleTemplateDefinition[] = [
  {
    key: 'tenant_owner',
    nameAr: 'مالك المؤسسة',
    nameEn: 'Tenant Owner',
    description: 'إشراف كامل على المؤسسة وإداراتها وصلاحياتها وسجلات التدقيق',
    recommendedScope: 'all',
    permissionCodes: [
      'organization.view',
      'organization.manage',
      'reference_data.view',
      'reference_data.manage',
      'org_structure.view',
      'org_structure.manage',
      'users.view',
      'users.manage',
      'users.create',
      'users.update',
      'users.delete',
      'users.export',
      'roles.view',
      'roles.manage',
      'roles.create',
      'roles.update',
      'roles.delete',
      'roles.assign',
      'permissions.assign',
      'sessions.view',
      'sessions.revoke',
      'complaints.view_all',
      'complaints.view_own',
      'complaints.create',
      'complaints.assign',
      'complaints.transfer',
      'complaints.close',
      'complaints.reclassify',
      'complaints.escalate',
      'complaints.escalation.manage',
      'audit_logs.view',
      'audit_logs.export',
      'audit.view',
      'notifications.outbox.view',
    ],
  },
  {
    key: 'tenant_admin',
    nameAr: 'مدير المؤسسة',
    nameEn: 'Tenant Admin',
    description: 'إدارة المستخدمين والأدوار والهيكل التنظيمي والقوائم وإعدادات التصعيد',
    recommendedScope: 'all',
    permissionCodes: [
      'organization.view',
      'organization.manage',
      'reference_data.view',
      'reference_data.manage',
      'org_structure.view',
      'org_structure.manage',
      'users.view',
      'users.create',
      'users.update',
      'users.delete',
      'roles.view',
      'roles.create',
      'roles.update',
      'roles.delete',
      'roles.assign',
      'permissions.assign',
      'sessions.view',
      'sessions.revoke',
      'complaints.view_all',
      'complaints.create',
      'complaints.assign',
      'complaints.transfer',
      'complaints.close',
      'complaints.reclassify',
      'complaints.escalate',
      'complaints.escalation.manage',
      'audit_logs.view',
      'notifications.outbox.view',
    ],
  },
  {
    key: 'complaints_manager',
    nameAr: 'مدير الشكاوى',
    nameEn: 'Complaints Manager',
    description: 'متابعة جميع الشكاوى وتوزيعها وإسنادها وإغلاقها والتصعيد',
    recommendedScope: 'all',
    permissionCodes: [
      'organization.view',
      'reference_data.view',
      'org_structure.view',
      'complaints.view_all',
      'complaints.create',
      'complaints.assign',
      'complaints.transfer',
      'complaints.close',
      'complaints.reclassify',
      'complaints.escalate',
      'complaints.escalation.manage',
    ],
  },
  {
    key: 'department_supervisor',
    nameAr: 'مشرف القسم',
    nameEn: 'Department Supervisor',
    description: 'الإشراف على الحالات ضمن الوحدة التنظيمية المفوضة وتوزيعها ومراجعتها',
    recommendedScope: 'department',
    permissionCodes: [
      'organization.view',
      'reference_data.view',
      'org_structure.view',
      'complaints.view_all',
      'complaints.create',
      'complaints.assign',
      'complaints.transfer',
      'complaints.close',
      'complaints.escalate',
    ],
  },
  {
    key: 'agent',
    nameAr: 'موظف معالجة',
    nameEn: 'Agent',
    description: 'معالجة الحالات المسندة إليه والرد عليها وتحديثها ضمن نطاقه',
    recommendedScope: 'assigned',
    permissionCodes: [
      'organization.view',
      'reference_data.view',
      'org_structure.view',
      'complaints.view_own',
      'complaints.create',
    ],
  },
  {
    key: 'auditor',
    nameAr: 'مراقب / مدقق',
    nameEn: 'Auditor',
    description: 'اطلاع رقابي للقراءة فقط على سجلات التدقيق والإعدادات دون صلاحية التعديل أو التصدير التلقائي',
    recommendedScope: 'all',
    permissionCodes: [
      'organization.view',
      'reference_data.view',
      'org_structure.view',
      'users.view',
      'roles.view',
      'audit_logs.view',
      'notifications.outbox.view',
    ],
  },
  {
    key: 'reports_viewer',
    nameAr: 'عارض التقارير',
    nameEn: 'Reports Viewer',
    description: 'قالب مبدئي للوحات المؤشرات دون كشف محتوى الحالات الفردية',
    recommendedScope: 'all',
    permissionCodes: [
      'organization.view',
      'reference_data.view',
      'org_structure.view',
    ],
  },
];

export const listTenantRoleTemplates = async (organizationId?: number | null) =>
  listPublishedTemplatesForTenant(organizationId);

export const applyRoleTemplateToTenant = async (
  organizationId: OrganizationId,
  templateKey: string,
  payload: Partial<RolePayload> | undefined,
  actorUserId?: number | null,
  actorPermissions?: readonly EffectivePermission[],
  actorDenials: readonly PermissionDenial[] = []
): Promise<RoleResponse> => {
  const parsedOrganizationId = toSafeInteger(organizationId);
  if (!parsedOrganizationId) throw new ApiError(400, 'المؤسسة غير محددة');
  assertTenantRoleManagementScope(actorPermissions, parsedOrganizationId, 'roles.create', actorDenials);

  const key = (templateKey ?? '').trim().toLowerCase();
  if (!key) throw new ApiError(422, 'رمز القالب غير صالح');

  const publishedTemplates = await listPublishedTemplatesForTenant(parsedOrganizationId);
  const template = publishedTemplates.find((tpl) => tpl.key === key);
  if (!template) {
    throw new ApiError(404, 'قالب الدور المعياري غير منشور أو غير متاح لهذه المؤسسة');
  }

  const code = (payload?.code?.trim().toLowerCase() || `${template.key}_custom`);
  if (!/^[a-z0-9_]{2,60}$/.test(code)) {
    throw new ApiError(422, 'كود الدور يجب أن يحتوي أحرفاً إنجليزية صغيرة وأرقاماً و _ فقط (2-60)');
  }
  if (RESERVED_ROLE_CODES.includes(code as (typeof RESERVED_ROLE_CODES)[number])) {
    throw new ApiError(422, 'هذا الكود محجوز للأدوار النظامية ولا يمكن استخدامه لدور مخصص');
  }

  const nameAr = (payload?.nameAr !== undefined ? payload.nameAr : `${template.nameAr} (مخصص)`).trim();
  if (nameAr.length < 2 || nameAr.length > 100) {
    throw new ApiError(422, 'الاسم بالعربية مطلوب (2-100 حرف)');
  }

  const nameEn = payload?.nameEn !== undefined
    ? (payload.nameEn?.trim() || null)
    : (template.nameEn ? `${template.nameEn} Custom` : null);
  const description = payload?.description !== undefined
    ? (payload.description?.trim() || null)
    : template.description;

  const requestedPermissionIds = Array.isArray(payload?.permissionIds)
    ? payload.permissionIds
    : template.permissions
        .filter((perm) =>
          canDelegateTenantPermission(actorPermissions!, parsedOrganizationId, perm.code, null, actorDenials)
        )
        .map((perm) => perm.id);

  const now = new Date();
  const created = await prisma.$transaction(async (tx) => {
    await lockTenantOrganization(tx, parsedOrganizationId);
    const existing = await tx.roles.findFirst({ where: { code, organization_id: parsedOrganizationId } });
    if (existing) throw new ApiError(409, 'يوجد دور بنفس الكود مسبقاً في مؤسستك');
    assertTenantRoleManagementScope(actorPermissions, parsedOrganizationId, 'roles.create', actorDenials);
    const permissionIds = await assertTenantPermissionSubset(
      tx,
      parsedOrganizationId,
      requestedPermissionIds,
      actorPermissions,
      'roles.create',
      actorDenials
    );
    const role = await tx.roles.create({
      data: {
        code,
        name_ar: nameAr,
        name_en: nameEn,
        description,
        is_system: false,
        is_active: true,
        scope: 'tenant',
        organization_id: parsedOrganizationId,
        create_date: now,
        write_date: now,
        create_uid: actorUserId ?? null,
        write_uid: actorUserId ?? null,
      },
      select: ROLE_SELECT,
    });
    if (permissionIds.length) {
      await replaceRolePermissions(tx, role.id, permissionIds);
    }
    await recordAuditEvent(tx, {
      organizationId: parsedOrganizationId,
      actorUserId: actorUserId ?? null,
      action: 'role.created',
      entityType: 'role',
      entityId: role.id,
      metadata: { code: role.code, templateKey: template.key, templateVersion: template.version },
    });
    return role;
  });

  return loadRole(parsedOrganizationId, created.id);
};

export const listPlatformPermissions = async (): Promise<PermissionResponse[]> => {
  const permissions = await prisma.permissions.findMany({
    where: {
      module: 'platform',
      code: { startsWith: 'platform.' },
    },
    orderBy: [{ module: 'asc' }, { code: 'asc' }],
  });
  return permissions.map(mapPermission);
};


export const listPlatformRoles = async (): Promise<RoleResponse[]> => {
  const roles = await prisma.roles.findMany({
    where: { scope: 'platform', organization_id: null },
    orderBy: { id: 'asc' },
    select: ROLE_WITH_PERMISSIONS_SELECT,
  });
  return roles.map(mapRole);
};

/**
 * Returns only roles that the actor can grant without conferring a platform
 * permission the actor does not already possess.
 */
export const listAssignablePlatformRoles = async (actorUserId: number): Promise<AssignablePlatformRoleResponse[]> => {
  const actorPermissions = new Set(
    (await getEffectivePlatformPermissions(actorUserId)).map(({ code }) => code)
  );
  if (!actorPermissions.has('platform.users.manage')) {
    throw new ApiError(403, 'لا تملك صلاحية إدارة مستخدمي المنصة');
  }

  const roles = await prisma.roles.findMany({
    where: {
      scope: 'platform',
      organization_id: null,
      is_active: true,
    },
    orderBy: [{ name_ar: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      name_ar: true,
      name_en: true,
      description: true,
      role_permissions: {
        select: {
          permissions: { select: { code: true, module: true } },
        },
      },
    },
  });
  return roles
    .filter((role) => role.role_permissions.every(({ permissions }) =>
      isPlatformPermission(permissions) && actorPermissions.has(permissions.code)
    ))
    .map((role) => ({
      id: role.id,
      nameAr: role.name_ar,
      nameEn: role.name_en,
      description: role.description,
    }));
};

export const getPlatformRoleById = async (id: RoleId): Promise<RoleResponse> => {
  const parsedId = toSafeInteger(id);
  if (parsedId === null) throw new ApiError(404, 'الدور غير موجود');
  const role = await prisma.roles.findFirst({
    where: { id: parsedId, scope: 'platform', organization_id: null },
    select: ROLE_WITH_PERMISSIONS_SELECT,
  });
  if (!role) throw new ApiError(404, 'الدور غير موجود');
  return mapRole(role);
};

export const createPlatformRole = async (
  payload: RolePayload,
  actorUserId?: number | null
): Promise<RoleResponse> => {
  const parsedActorUserId = toPlatformActorId(actorUserId);

  if (RESERVED_ROLE_CODES.includes(payload.code as 'admin' | 'staff') || payload.code === 'platform_admin') {
    throw new ApiError(422, 'هذا الكود محجوز للأدوار النظامية ولا يمكن استخدامه لدور مخصص');
  }
  const existing = await prisma.roles.findFirst({ where: { code: payload.code, organization_id: null, scope: 'platform' } });
  if (existing) throw new ApiError(409, 'يوجد دور بنفس الكود مسبقاً في المنصة');

  const now = new Date();
  const created = await prisma.$transaction(async (tx) => {
    // §4.7 — Permission-subset enforcement for role creation.
    // Actor permissions are read inside the transaction for consistency.
    const actorPermissionCodes = await getActorPlatformPermissionCodes(tx, parsedActorUserId);

    let validatedPermissionIds: number[] = [];
    if (Array.isArray(payload.permissionIds) && payload.permissionIds.length) {
      // loadPlatformPermissions validates: duplicates, unknown IDs, non-platform.
      const { ids, permissions } = await loadPlatformPermissions(tx, payload.permissionIds);
      // §4.4 — Subset check: every requested permission must be held by actor.
      assertPlatformPermissionSubset(
        permissions,
        actorPermissionCodes,
        'لا يمكنك إنشاء دور يتضمن صلاحيات لا تملكها'
      );
      validatedPermissionIds = ids;
    }

    const role = await tx.roles.create({
      data: {
        code: payload.code,
        name_ar: payload.nameAr,
        name_en: payload.nameEn,
        description: payload.description,
        is_system: false,
        is_active: true,
        organization_id: null,
        scope: 'platform',
        create_date: now,
        write_date: now,
        create_uid: parsedActorUserId,
        write_uid: parsedActorUserId,
      },
      select: ROLE_SELECT,
    });
    if (validatedPermissionIds.length) {
      await replaceRolePermissions(tx, role.id, validatedPermissionIds, true);
    }
    await recordAuditEvent(tx, {
      organizationId: null,
      actorUserId: parsedActorUserId,
      action: 'platform_role.created',
      entityType: 'role',
      entityId: role.id,
      metadata: { code: role.code },
    });
    return role;
  });
  return getPlatformRoleById(created.id);
};

export interface PlatformRoleUpdateApprovalOptions {
  requireApproval?: boolean;
  approvalRequestId?: unknown;
  sessionId?: string | null;
}

export const buildPlatformRoleUpdateApprovalPayload = (payload: RoleUpdatePayload) => ({
  ...(payload.nameAr !== undefined ? { nameAr: payload.nameAr } : {}),
  ...(payload.nameEn !== undefined ? { nameEn: payload.nameEn } : {}),
  ...(payload.description !== undefined ? { description: payload.description } : {}),
  ...(payload.isActive !== undefined ? { isActive: payload.isActive } : {}),
  ...(payload.permissionIds !== undefined ? { permissionIds: payload.permissionIds } : {}),
});

export const updatePlatformRoleInTransaction = async (
  tx: DbClient,
  parsedId: number,
  payload: RoleUpdatePayload,
  parsedActorUserId: number,
  preloadedRole?: {
    id: number;
    code: string;
    name_ar: string;
    name_en: string | null;
    description: string | null;
    is_system: boolean;
    is_active: boolean;
    scope: string;
    organization_id: number | null;
  } | null
): Promise<void> => {
  const role = preloadedRole !== undefined
    ? preloadedRole
    : await tx.roles.findUnique({ where: { id: parsedId }, select: ROLE_SELECT });

  if (!role || role.scope !== 'platform' || role.organization_id !== null) {
    throw new ApiError(404, 'الدور غير موجود');
  }

  if (role.is_system) {
    if (payload.isActive === false) throw new ApiError(403, 'لا يمكن تعطيل الأدوار النظامية على مستوى المنصة');
    if (payload.permissionIds !== undefined) throw new ApiError(403, 'لا يمكن تعديل صلاحيات الأدوار النظامية على مستوى المنصة');
  }

  // §4.10 Guard D — Determine whether sensitive fields are present.
  // Sensitive guards trigger on field *presence*, not on value difference.
  const hasSensitivePermissionIds = payload.permissionIds !== undefined && !role.is_system;
  const hasSensitiveIsActive = payload.isActive !== undefined && !role.is_system;
  const requiresPermissionGuards = hasSensitivePermissionIds || hasSensitiveIsActive;

  const data: Record<string, unknown> = { write_date: new Date() };
  if (payload.nameAr !== undefined) data.name_ar = payload.nameAr;
  if (payload.nameEn !== undefined) data.name_en = payload.nameEn;
  if (payload.description !== undefined) data.description = payload.description;
  if (payload.isActive !== undefined && !role.is_system) data.is_active = payload.isActive;

  let validatedPermissionIds: number[] | null = null;

  if (requiresPermissionGuards) {
    // §4.9 — Actor's pre-operation effective Platform permission snapshot.
    // Aggregated from ALL active Platform Roles. Computed BEFORE mutation.
    const actorPermissionCodes = await getActorPlatformPermissionCodes(tx, parsedActorUserId);

    // §4.8 Guard C — Current-set check.
    // Load the role's current permissions directly from the database.
    const currentRolePermissions = await tx.role_permissions.findMany({
      where: { role_id: parsedId },
      select: { permissions: { select: { code: true, module: true } } },
    });
    const currentPermissions = currentRolePermissions.map(({ permissions }) => permissions);
    if (currentPermissions.length > 0) {
      assertPlatformPermissionSubset(
        currentPermissions,
        actorPermissionCodes,
        'لا تملك جميع صلاحيات الدور الحالية لتعديله'
      );
    }

    // §4.8 Final-set check + §4.10 permissionIds processing.
    if (hasSensitivePermissionIds) {
      if (Array.isArray(payload.permissionIds) && payload.permissionIds.length > 0) {
        const { ids, permissions } = await loadPlatformPermissions(tx, payload.permissionIds);
        assertPlatformPermissionSubset(
          permissions,
          actorPermissionCodes,
          'لا يمكنك تعيين صلاحيات لا تملكها'
        );
        validatedPermissionIds = ids;
      } else {
        // Empty array — explicit clear of all permissions.
        // Current-set was already validated above. Final set is empty ⊆ anything.
        validatedPermissionIds = [];
      }
    }
    // §4.10 isActive without permissionIds — current-set check already done above.
    // No final-set change needed; stored permissions remain intact.
  }

  await tx.roles.update({ where: { id: parsedId }, data: data as any });

  if (validatedPermissionIds !== null) {
    await replaceRolePermissions(tx, parsedId, validatedPermissionIds, true);
  }

  if (requiresPermissionGuards) {
    const affectedAssignments = await tx.user_platform_roles.findMany({
      where: { role_id: parsedId },
      select: { user_id: true },
    });
    await revokeAllSessionsForUsers(
      tx,
      affectedAssignments.map((entry) => entry.user_id),
      parsedActorUserId,
      'platform_role_updated'
    );
  }

  let action = 'platform_role.updated';
  if (payload.isActive === false && role.is_active === true) action = 'platform_role.deactivated';
  else if (payload.isActive === true && role.is_active === false) action = 'platform_role.activated';
  else if (payload.permissionIds !== undefined) action = 'platform_role.permissions_updated';

  await recordAuditEvent(tx, {
    organizationId: null,
    actorUserId: parsedActorUserId,
    action,
    entityType: 'role',
    entityId: parsedId,
    metadata: { fields: Object.keys(payload) },
  });
};

export const updatePlatformRole = async (
  id: RoleId,
  payload: RoleUpdatePayload,
  actorUserId?: number | null,
  approvalOptions?: PlatformRoleUpdateApprovalOptions
): Promise<RoleResponse> => {
  const parsedActorUserId = toPlatformActorId(actorUserId);
  const parsedId = toSafeInteger(id);
  const role = parsedId
    ? await prisma.roles.findUnique({ where: { id: parsedId }, select: ROLE_SELECT })
    : null;

  if (!role || role.scope !== 'platform' || role.organization_id !== null) {
    throw new ApiError(404, 'الدور غير موجود');
  }

  if (role.is_system) {
    if (payload.isActive === false) throw new ApiError(403, 'لا يمكن تعطيل الأدوار النظامية على مستوى المنصة');
    if (payload.permissionIds !== undefined) throw new ApiError(403, 'لا يمكن تعديل صلاحيات الأدوار النظامية على مستوى المنصة');
  }

  const hasSensitiveUpdate = !role.is_system && (payload.permissionIds !== undefined || payload.isActive !== undefined);

  await prisma.$transaction(async (tx) => {
    if (hasSensitiveUpdate && approvalOptions?.requireApproval) {
      await consumeApprovedRequest(tx, {
        approvalRequestId: approvalOptions.approvalRequestId,
        expectedAction: 'platform_role.update',
        expectedEntityType: 'role',
        expectedEntityId: parsedId as number,
        expectedPayload: buildPlatformRoleUpdateApprovalPayload(payload),
        executorUserId: parsedActorUserId,
        sessionId: approvalOptions.sessionId,
      });
    }
    await updatePlatformRoleInTransaction(tx, parsedId as number, payload, parsedActorUserId, role);
  });
  return getPlatformRoleById(parsedId as number);
};
