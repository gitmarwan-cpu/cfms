import bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { recordAuditEvent } from './auditService';
import { consumeApprovedRequest, persistExpiredApprovalRequest } from './approvalService';
import { MIN_SELF_ADMIN_REASON_LENGTH } from './governancePolicyRegistry';
import { assertRecentMfaVerificationInTx, RECENT_MFA_WINDOW_MS } from './mfaService';
import { countActiveAdmins, lockTenantOrganization } from './membershipService';
import { getEffectivePlatformPermissions, isPlatformPermission } from './rbacService';
import { revokeAllSessionsForUser } from './sessionService';
import { validatePasswordPolicy } from '../validations/passwordPolicy';
import {
  assertTargetUserHasNoTenantBindings,
  countActiveSuperAdmins,
  extractErrorCode,
  lockSuperAdminInvariant,
  lockTargetUserRow,
  recordBlockedSuperAdminAuditEvent,
} from './superAdminInvariant';

const assertActorAuthorizedForSuperAdminTarget = async (
  tx: Prisma.TransactionClient,
  actorUserId: number,
  targetIsSuperAdmin: boolean
): Promise<void> => {
  if (!targetIsSuperAdmin) return;
  const actor = await tx.users.findUnique({
    where: { id: actorUserId },
    select: { id: true, is_super_admin: true, is_active: true },
  });
  if (!actor || !actor.is_active || !Boolean((actor as any).is_super_admin)) {
    throw new ApiError(403, 'فقط المدير الأعلى النشط للمنصة يملك صلاحية تعديل حساب مدير أعلى محمي', {
      code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
    });
  }
};

export interface PlatformUserListFilters {
  page?: string | number;
  limit?: string | number;
  search?: string;
  isActive?: string;
}

export interface PlatformUserCreatePayload {
  fullName: string;
  email: string;
  password: string;
}

export interface PlatformUserProvisionPayload extends PlatformUserCreatePayload {
  roleId: unknown;
}

export interface PlatformUserUpdatePayload {
  fullName?: string;
  email?: string;
}

export interface MembershipUserOptionsFilters {
  page?: string | number;
  limit?: string | number;
  search?: string;
}

const USER_FIELDS = {
  id: true,
  full_name: true,
  email: true,
  is_active: true,
  is_super_admin: true,
  create_date: true,
  write_date: true,
  create_uid: true,
  write_uid: true,
  default_organization_id: true,
  primary_organization_node_id: true,
  primary_organization_node: {
    select: {
      id: true,
      legal_name: true,
      code: true,
    },
  },
} as const;

const MEMBERSHIP_USER_OPTION_FIELDS = {
  id: true,
  full_name: true,
  email: true,
} as const;

const PLATFORM_ROLE_ASSIGNMENT_SELECT = {
  id: true,
  user_id: true,
  role_id: true,
  create_date: true,
  write_date: true,
  roles: {
    select: {
      id: true,
      code: true,
      name_ar: true,
      name_en: true,
      scope: true,
      organization_id: true,
      is_active: true,
    },
  },
} as const;

const toPositiveInteger = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

type PlatformUserRecord = {
  id: number;
  full_name: string;
  email: string;
  is_active: boolean;
  is_super_admin?: boolean;
  create_date: Date;
  write_date: Date;
  create_uid: number | null;
  write_uid: number | null;
  default_organization_id: number | null;
  primary_organization_node_id: number | null;
  primary_organization_node: {
    id: number;
    legal_name: string;
    code: string | null;
  } | null;
};

type PlatformRoleAssignmentRecord = {
  id: number;
  user_id: number;
  role_id: number;
  create_date: Date;
  write_date: Date;
  roles: {
    id: number;
    code: string;
    name_ar: string;
    name_en: string | null;
    scope: string;
    organization_id: number | null;
    is_active: boolean;
  };
};

const mapUser = (user: PlatformUserRecord) => ({
  id: user.id,
  fullName: user.full_name,
  email: user.email,
  isActive: user.is_active,
  isSuperAdmin: Boolean(user.is_super_admin),
  createDate: user.create_date,
  writeDate: user.write_date,
  createUid: user.create_uid ?? null,
  writeUid: user.write_uid ?? null,
  defaultOrganizationId: user.default_organization_id ?? null,
  primaryOrganizationNodeId: user.primary_organization_node_id ?? null,
  primaryOrganizationNode: user.primary_organization_node
    ? {
        id: user.primary_organization_node.id,
        legalName: user.primary_organization_node.legal_name,
        code: user.primary_organization_node.code ?? null,
      }
    : null,
});

const normalizeCreatePayload = (payload: PlatformUserCreatePayload) => {
  const fullName = payload.fullName?.trim() ?? '';
  const email = payload.email?.trim().toLowerCase() ?? '';
  if (fullName.length < 2 || fullName.length > 150) throw new ApiError(422, 'الاسم الكامل يجب أن يكون بين 2 و 150 حرفاً');
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new ApiError(422, 'البريد الإلكتروني غير صالح');
  if (typeof payload.password !== 'string') throw new ApiError(422, 'كلمة المرور مطلوبة');
  const passwordResult = validatePasswordPolicy(payload.password);
  if (!passwordResult.valid) throw new ApiError(422, passwordResult.message ?? 'كلمة المرور غير صالحة');
  return { fullName, email, password: payload.password };
};

const isEmailUniqueConstraintError = (error: unknown): boolean => {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;

  const target = error.meta?.target;
  return target === 'email' || (Array.isArray(target) && target.length === 1 && target[0] === 'email');
};

const createPlatformUserInTransaction = async (
  tx: Prisma.TransactionClient,
  payload: ReturnType<typeof normalizeCreatePayload>,
  passwordHash: string,
  actorUserId: number
) => {
  const now = new Date();
  const created = await tx.users.create({
    data: {
      full_name: payload.fullName,
      email: payload.email,
      password_hash: passwordHash,
      is_active: true,
      is_super_admin: false,
      create_date: now,
      write_date: now,
      create_uid: actorUserId,
      write_uid: actorUserId,
    },
    select: USER_FIELDS,
  });
  await recordAuditEvent(tx, {
    organizationId: null,
    actorUserId,
    action: 'user.created',
    entityType: 'user',
    entityId: created.id,
    metadata: { source: 'platform' },
  });
  return created;
};

export const listUsers = async (filters: PlatformUserListFilters = {}) => {
  const page = Math.max(1, Number.parseInt(String(filters.page || ''), 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(filters.limit || ''), 10) || 20));
  const where: Prisma.usersWhereInput = {};

  if (filters.isActive === 'true') where.is_active = true;
  if (filters.isActive === 'false') where.is_active = false;
  if (filters.search && filters.search.trim()) {
    const term = filters.search.trim();
    where.OR = [
      { full_name: { contains: term, mode: 'insensitive' } },
      { email: { contains: term, mode: 'insensitive' } },
    ];
  }

  const [rows, total] = await Promise.all([
    prisma.users.findMany({
      where,
      select: {
        ...USER_FIELDS,
        user_organizations: { select: { organization_id: true, is_active: true } },
      },
      orderBy: { create_date: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.users.count({ where }),
  ]);

  return {
    data: rows.map((user) => ({
      ...mapUser(user),
      membershipCount: user.user_organizations.length,
      activeMembershipCount: user.user_organizations.filter((membership) => membership.is_active).length,
    })),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
};

export const listMembershipUserOptions = async (filters: MembershipUserOptionsFilters = {}) => {
  const page = Math.max(1, Number.parseInt(String(filters.page || ''), 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(filters.limit || ''), 10) || 20));
  const where: Prisma.usersWhereInput = {};

  if (filters.search && filters.search.trim()) {
    const term = filters.search.trim();
    where.OR = [
      { full_name: { contains: term, mode: 'insensitive' } },
      { email: { contains: term, mode: 'insensitive' } },
    ];
  }

  const [rows, total] = await Promise.all([
    prisma.users.findMany({
      where,
      select: MEMBERSHIP_USER_OPTION_FIELDS,
      orderBy: { create_date: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.users.count({ where }),
  ]);

  return {
    data: rows.map((user) => ({ id: user.id, fullName: user.full_name, email: user.email })),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
};

export interface PlatformUserDetailOptions {
  includeMembershipDetails?: boolean;
  includeTenantRoleAssignments?: boolean;
  includePlatformRoles?: boolean;
}

export const getUserById = async (
  userId: unknown,
  options: PlatformUserDetailOptions = {}
) => {
  const parsedUserId = toPositiveInteger(userId);
  if (!parsedUserId) throw new ApiError(400, 'معرّف المستخدم غير صالح');

  const user = await prisma.users.findUnique({ where: { id: parsedUserId }, select: USER_FIELDS });
  if (!user) throw new ApiError(404, 'المستخدم غير موجود');

  const [memberships, roles, platformRoles] = await Promise.all([
    options.includeMembershipDetails
      ? prisma.user_organizations.findMany({
      where: { user_id: parsedUserId },
      orderBy: { organization_id: 'asc' },
      select: {
        id: true,
        organization_id: true,
        is_primary: true,
        is_active: true,
        organizations: { select: { id: true, legal_name: true, slug: true, lifecycle_status: true } },
      },
        })
      : Promise.resolve([]),
    options.includeTenantRoleAssignments
      ? prisma.user_roles.findMany({
      where: { user_id: parsedUserId, roles: { scope: 'tenant' } },
      select: {
        id: true,
        role_id: true,
        organization_id: true,
        organization_node_id: true,
        roles: { select: { code: true, name_ar: true, name_en: true, scope: true, is_active: true } },
      },
      orderBy: { organization_id: 'asc' },
        })
      : Promise.resolve([]),
    options.includePlatformRoles
      ? prisma.user_platform_roles.findMany({
      where: { user_id: parsedUserId, roles: { scope: 'platform' } },
      select: { role_id: true, roles: { select: { code: true, name_ar: true, name_en: true, scope: true, is_active: true } } },
        })
      : Promise.resolve([]),
  ]);

  return {
    ...mapUser(user),
    membershipDetailsVisible: options.includeMembershipDetails === true,
    tenantRoleAssignmentsVisible: options.includeTenantRoleAssignments === true,
    memberships: memberships.map((membership) => ({
      id: membership.id,
      organizationId: membership.organization_id,
      isPrimary: membership.is_primary,
      isActive: membership.is_active,
      organization: membership.organizations,
    })),
    tenantRoles: roles.map((assignment) => ({
      id: assignment.id,
      roleId: assignment.role_id,
      organizationId: assignment.organization_id,
      organizationNodeId: assignment.organization_node_id,
      role: assignment.roles,
      assignmentState: assignment.roles.is_active ? 'active' : 'role_inactive',
    })),
    platformRoles: platformRoles.map((assignment) => ({
      roleId: assignment.role_id,
      role: assignment.roles,
      assignmentState: assignment.roles.is_active ? 'active' : 'role_inactive',
    })),
  };
};

export const createUser = async (payload: PlatformUserCreatePayload, actorUserId: number) => {
  const parsedActorUserId = toPositiveInteger(actorUserId);
  if (!parsedActorUserId) throw new ApiError(403, 'مستخدم المنصة غير صالح');
  const normalized = normalizeCreatePayload(payload);
  const passwordHash = await bcrypt.hash(normalized.password, 10);

  try {
    const user = await prisma.$transaction((tx) =>
      createPlatformUserInTransaction(tx, normalized, passwordHash, parsedActorUserId)
    );
    return mapUser(user);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ApiError(409, 'البريد الإلكتروني مستخدم بالفعل');
    }
    throw error;
  }
};

const assertUserId = (userId: unknown): number => {
  const parsedUserId = toPositiveInteger(userId);
  if (!parsedUserId) throw new ApiError(400, 'معرّف المستخدم غير صالح');
  return parsedUserId;
};

const mapPlatformRoleAssignment = (assignment: PlatformRoleAssignmentRecord) => ({
  id: assignment.id,
  userId: assignment.user_id,
  roleId: assignment.role_id,
  createDate: assignment.create_date,
  writeDate: assignment.write_date,
  role: {
    id: assignment.roles.id,
    code: assignment.roles.code,
    nameAr: assignment.roles.name_ar,
    nameEn: assignment.roles.name_en,
    scope: assignment.roles.scope,
    organizationId: assignment.roles.organization_id,
    isActive: assignment.roles.is_active,
  },
});

export const assignPlatformRoleInTransaction = async (
  tx: Prisma.TransactionClient,
  userId: number,
  roleId: number,
  actorUserId: number,
  options: { isNewUser?: boolean } = {}
) => {
  await lockSuperAdminInvariant(tx);

  const role = await tx.roles.findFirst({
    where: {
      id: roleId,
      is_active: true,
      scope: 'platform',
      organization_id: null,
    },
    select: {
      id: true,
      code: true,
      role_permissions: {
        select: { permissions: { select: { code: true, module: true } } },
      },
    },
  });
  if (!role) throw new ApiError(404, 'الدور غير موجود أو غير مفعّل ضمن المنصة');

  const user = options.isNewUser
    ? await tx.users.findUnique({
        where: { id: userId },
        select: { id: true, is_active: true, is_super_admin: true },
      })
    : await lockTargetUserRow(tx, userId);

  if (!user) throw new ApiError(404, 'المستخدم غير موجود');
  if (!user.is_active) {
    throw new ApiError(400, 'لا يمكن إسناد دور لمستخدم غير مفعّل', {
      code: 'USER_NOT_ACTIVE',
    });
  }

  await assertActorAuthorizedForSuperAdminTarget(tx, actorUserId, Boolean((user as any).is_super_admin));

  const targetPermissions = role.role_permissions.map(({ permissions }) => permissions);
  if (!targetPermissions.every(isPlatformPermission)) {
    throw new ApiError(403, 'الدور يحتوي صلاحيات غير صالحة للمنصة');
  }

  const actorPermissions = new Set(
    (await getEffectivePlatformPermissions(actorUserId, tx)).map(({ code }) => code)
  );
  if (!targetPermissions.every(({ code }) => actorPermissions.has(code))) {
    throw new ApiError(403, 'لا يمكنك إسناد دور يتضمن صلاحيات لا تملكها');
  }

  const existing = await tx.user_platform_roles.findUnique({
    where: { user_id_role_id: { user_id: userId, role_id: roleId } },
    select: { id: true },
  });
  if (existing) throw new ApiError(409, 'هذا الدور مسند للمستخدم بالفعل');

  const now = new Date();
  const created = await tx.user_platform_roles.create({
    data: {
      user_id: userId,
      role_id: roleId,
      create_date: now,
      write_date: now,
      create_uid: actorUserId,
      write_uid: actorUserId,
    },
    select: PLATFORM_ROLE_ASSIGNMENT_SELECT,
  });

  await recordAuditEvent(tx, {
    organizationId: null,
    actorUserId,
    action: 'platform_role.assigned',
    entityType: 'user_platform_role',
    entityId: created.id,
    metadata: {
      source: 'platform',
      userId,
      roleId,
      roleCode: role.code,
    },
  });
  await revokeAllSessionsForUser(tx, userId, actorUserId, 'platform_roles_changed');

  return created;
};

export interface PlatformApprovalOptions {
  requireApproval?: boolean;
  approvalRequestId?: unknown;
  sessionId?: string | null;
}

export interface PlatformSecondarySuperAdminProvisionPayload extends PlatformUserCreatePayload {
  reason: string;
}

export const assignPlatformRole = async (
  userId: unknown,
  roleId: unknown,
  actorUserId: number,
  approvalOptions?: PlatformApprovalOptions
) => {
  const parsedUserId = assertUserId(userId);
  const parsedRoleId = assertUserId(roleId);
  const parsedActorUserId = assertUserId(actorUserId);

  if (parsedUserId === parsedActorUserId) {
    await recordBlockedSuperAdminAuditEvent({
      actorUserId: parsedActorUserId,
      action: 'platform_role.self_mutation_blocked',
      entityType: 'user',
      entityId: parsedUserId,
      targetUserId: parsedUserId,
      reason: 'SELF_PLATFORM_ROLE_MODIFICATION_NOT_ALLOWED',
      operation: 'platform.role.assign',
    });
    throw new ApiError(403, 'لا يمكنك إسناد أدوار المنصة لنفسك', {
      code: 'SELF_PLATFORM_ROLE_MODIFICATION_NOT_ALLOWED',
    });
  }

  try {
    const assignment = await prisma.$transaction(async (tx) => {
      if (approvalOptions?.requireApproval) {
        await lockSuperAdminInvariant(tx);
        await consumeApprovedRequest(tx, {
          approvalRequestId: approvalOptions.approvalRequestId,
          expectedAction: 'platform_user.role_change',
          expectedEntityType: 'user',
          expectedEntityId: parsedUserId,
          expectedPayload: { operation: 'assign', roleId: parsedRoleId },
          executorUserId: parsedActorUserId,
          sessionId: approvalOptions.sessionId,
        });
      }
      return assignPlatformRoleInTransaction(tx, parsedUserId, parsedRoleId, parsedActorUserId);
    });

    return mapPlatformRoleAssignment(assignment);
  } catch (error) {
    if (extractErrorCode(error) === 'FOUR_EYES_EXPIRED' && approvalOptions?.approvalRequestId) {
      const reqId = toPositiveInteger(approvalOptions.approvalRequestId);
      if (reqId) await persistExpiredApprovalRequest(reqId);
    }
    if (extractErrorCode(error) === 'PROTECTED_SUPER_ADMIN_REQUIRED') {
      await recordBlockedSuperAdminAuditEvent({
        actorUserId: parsedActorUserId,
        action: 'super_admin.role_mutation_blocked',
        entityType: 'user',
        entityId: parsedUserId,
        targetUserId: parsedUserId,
        reason: 'PROTECTED_SUPER_ADMIN_REQUIRED',
        operation: 'platform.role.assign',
      });
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ApiError(409, 'هذا الدور مسند للمستخدم بالفعل');
    }
    throw error;
  }
};

export const provisionPlatformUser = async (
  payload: PlatformUserProvisionPayload,
  actorUserId: number
) => {
  const parsedActorUserId = toPositiveInteger(actorUserId);
  if (!parsedActorUserId) throw new ApiError(403, 'مستخدم المنصة غير صالح');
  const parsedRoleId = assertUserId(payload.roleId);
  const normalized = normalizeCreatePayload(payload);
  const passwordHash = await bcrypt.hash(normalized.password, 10);

  try {
    const result = await prisma.$transaction(async (tx) => {
      await lockSuperAdminInvariant(tx);
      const user = await createPlatformUserInTransaction(tx, normalized, passwordHash, parsedActorUserId);
      const assignment = await assignPlatformRoleInTransaction(tx, user.id, parsedRoleId, parsedActorUserId, {
        isNewUser: true,
      });
      return { user, assignment };
    });

    return {
      user: mapUser(result.user),
      platformRole: mapPlatformRoleAssignment(result.assignment),
    };
  } catch (error) {
    if (isEmailUniqueConstraintError(error)) {
      throw new ApiError(409, 'البريد الإلكتروني مستخدم بالفعل');
    }
    throw error;
  }
};

export const revokePlatformRoleInTransaction = async (
  tx: Prisma.TransactionClient,
  parsedUserId: number,
  parsedRoleId: number,
  parsedActorUserId: number
): Promise<void> => {
  if (parsedUserId === parsedActorUserId) {
    throw new ApiError(403, 'لا يمكنك سحب أدوار المنصة من نفسك', {
      code: 'SELF_PLATFORM_ROLE_MODIFICATION_NOT_ALLOWED',
    });
  }
  await lockSuperAdminInvariant(tx);
  const lockedTarget = await lockTargetUserRow(tx, parsedUserId);
  if (!lockedTarget) throw new ApiError(404, 'المستخدم غير موجود');

  await assertActorAuthorizedForSuperAdminTarget(tx, parsedActorUserId, lockedTarget.is_super_admin);

  const assignment = await tx.user_platform_roles.findFirst({
    where: {
      user_id: parsedUserId,
      role_id: parsedRoleId,
      roles: { scope: 'platform', organization_id: null },
    },
    select: {
      ...PLATFORM_ROLE_ASSIGNMENT_SELECT,
    },
  });
  if (!assignment) throw new ApiError(404, 'تعيين دور المنصة غير موجود');

  await tx.user_platform_roles.delete({ where: { id: assignment.id } });
  await revokeAllSessionsForUser(tx, parsedUserId, parsedActorUserId, 'platform_roles_changed');

  await recordAuditEvent(tx, {
    organizationId: null,
    actorUserId: parsedActorUserId,
    action: 'platform_role.revoked',
    entityType: 'user_platform_role',
    entityId: assignment.id,
    metadata: {
      source: 'platform',
      userId: parsedUserId,
      roleId: parsedRoleId,
      roleCode: assignment.roles.code,
    },
  });
};

export const revokePlatformRole = async (
  userId: unknown,
  roleId: unknown,
  actorUserId: number,
  approvalOptions?: PlatformApprovalOptions
): Promise<void> => {
  const parsedUserId = assertUserId(userId);
  const parsedRoleId = assertUserId(roleId);
  const parsedActorUserId = assertUserId(actorUserId);

  if (parsedUserId === parsedActorUserId) {
    await recordBlockedSuperAdminAuditEvent({
      actorUserId: parsedActorUserId,
      action: 'platform_role.self_mutation_blocked',
      entityType: 'user_platform_role',
      entityId: parsedRoleId,
      targetUserId: parsedUserId,
      reason: 'SELF_PLATFORM_ROLE_MODIFICATION_NOT_ALLOWED',
      operation: 'platform.role.revoke',
    });
    throw new ApiError(403, 'لا يمكنك سحب أدوار المنصة من نفسك', {
      code: 'SELF_PLATFORM_ROLE_MODIFICATION_NOT_ALLOWED',
    });
  }

  try {
    await prisma.$transaction(async (tx) => {
      if (approvalOptions?.requireApproval) {
        await lockSuperAdminInvariant(tx);
        await consumeApprovedRequest(tx, {
          approvalRequestId: approvalOptions.approvalRequestId,
          expectedAction: 'platform_user.role_change',
          expectedEntityType: 'user',
          expectedEntityId: parsedUserId,
          expectedPayload: { operation: 'revoke', roleId: parsedRoleId },
          executorUserId: parsedActorUserId,
          sessionId: approvalOptions.sessionId,
        });
      }
      await revokePlatformRoleInTransaction(tx, parsedUserId, parsedRoleId, parsedActorUserId);
    });
  } catch (error: unknown) {
    if (extractErrorCode(error) === 'FOUR_EYES_EXPIRED' && approvalOptions?.approvalRequestId) {
      const reqId = toPositiveInteger(approvalOptions.approvalRequestId);
      if (reqId) await persistExpiredApprovalRequest(reqId);
    }
    if (extractErrorCode(error) === 'PROTECTED_SUPER_ADMIN_REQUIRED') {
      await recordBlockedSuperAdminAuditEvent({
        actorUserId: parsedActorUserId,
        action: 'super_admin.role_mutation_blocked',
        entityType: 'user_platform_role',
        entityId: parsedRoleId,
        targetUserId: parsedUserId,
        reason: 'PROTECTED_SUPER_ADMIN_REQUIRED',
        operation: 'platform.role.revoke',
      });
    }
    throw error;
  }
};

export const deactivateUser = async (userId: unknown, actorUserId: number) => {
  const parsedUserId = assertUserId(userId);
  const parsedActorUserId = assertUserId(actorUserId);
  if (parsedUserId === parsedActorUserId) {
    await recordBlockedSuperAdminAuditEvent({
      actorUserId: parsedActorUserId,
      action: 'user.deactivation_blocked',
      entityType: 'user',
      entityId: parsedUserId,
      targetUserId: parsedUserId,
      reason: 'SELF_DEACTIVATION_NOT_ALLOWED',
      operation: 'platform.user.deactivate',
    });
    throw new ApiError(400, 'لا يمكنك إلغاء تفعيل حسابك بنفسك', {
      code: 'SELF_DEACTIVATION_NOT_ALLOWED',
    });
  }

  try {
    return await prisma.$transaction(async (tx) => {
      await lockSuperAdminInvariant(tx);

      const initialMemberships = await tx.user_organizations.findMany({
        where: { user_id: parsedUserId, is_active: true },
        select: { organization_id: true },
      });
      const membershipOrgIds = [...new Set(initialMemberships.map((membership) => membership.organization_id))].sort((a, b) => a - b);
      for (const organizationId of membershipOrgIds) {
        await lockTenantOrganization(tx, organizationId);
      }

      const targetUser = await lockTargetUserRow(tx, parsedUserId);
      if (!targetUser) throw new ApiError(404, 'المستخدم غير موجود');
      if (!targetUser.is_active) throw new ApiError(400, 'المستخدم غير مفعّل أصلاً');

      await assertActorAuthorizedForSuperAdminTarget(tx, parsedActorUserId, targetUser.is_super_admin);

      if (targetUser.is_super_admin) {
        const activeSuperAdmins = await countActiveSuperAdmins(tx, { excludeUserId: parsedUserId });
        if (activeSuperAdmins < 1) {
          throw new ApiError(400, 'لا يمكن إلغاء تفعيل آخر مدير أعلى نشط للمنصة', {
            code: 'LAST_ACTIVE_SUPER_ADMIN',
          });
        }
      }

      const activeOrgIds = membershipOrgIds;
      const adminAssignments = activeOrgIds.length > 0
        ? await tx.user_roles.findMany({
            where: {
              user_id: parsedUserId,
              organization_id: { in: activeOrgIds },
              organization_node_id: null,
              roles: { code: 'admin', scope: 'tenant', is_active: true },
            },
            select: { organization_id: true },
          })
        : [];
      const adminOrgIds = [...new Set(adminAssignments.map((assignment) => assignment.organization_id))].sort((a, b) => a - b);
      for (const organizationId of adminOrgIds) {
        if ((await countActiveAdmins(tx, organizationId, { excludeUserId: parsedUserId })) < 1) {
          throw new ApiError(400, 'لا يمكن إلغاء تفعيل المستخدم لأنه آخر مدير نشط في إحدى المؤسسات');
        }
      }

      const updated = await tx.users.update({
        where: { id: parsedUserId },
        data: { is_active: false, write_date: new Date(), write_uid: parsedActorUserId },
        select: USER_FIELDS,
      });
      await revokeAllSessionsForUser(tx, parsedUserId, parsedActorUserId, 'account_deactivated');
      await recordAuditEvent(tx, {
        organizationId: null,
        actorUserId: parsedActorUserId,
        action: 'user.deactivated',
        entityType: 'user',
        entityId: parsedUserId,
        metadata: { source: 'platform' },
      });
      return mapUser(updated);
    });
  } catch (error: unknown) {
    const code = extractErrorCode(error);
    if (code === 'LAST_ACTIVE_SUPER_ADMIN' || code === 'PROTECTED_SUPER_ADMIN_REQUIRED') {
      await recordBlockedSuperAdminAuditEvent({
        actorUserId: parsedActorUserId,
        action: 'user.deactivation_blocked',
        entityType: 'user',
        entityId: parsedUserId,
        targetUserId: parsedUserId,
        reason: code,
        operation: 'platform.user.deactivate',
      });
    }
    throw error;
  }
};

export const activateUser = async (userId: unknown, actorUserId: number) => {
  const parsedUserId = assertUserId(userId);
  const parsedActorUserId = assertUserId(actorUserId);

  try {
    return await prisma.$transaction(async (tx) => {
      await lockSuperAdminInvariant(tx);
      const targetUser = await lockTargetUserRow(tx, parsedUserId);
      if (!targetUser) throw new ApiError(404, 'المستخدم غير موجود');
      if (targetUser.is_active) throw new ApiError(400, 'المستخدم مفعّل بالفعل');

      await assertActorAuthorizedForSuperAdminTarget(tx, parsedActorUserId, targetUser.is_super_admin);

      const updated = await tx.users.update({
        where: { id: parsedUserId },
        data: { is_active: true, write_date: new Date(), write_uid: parsedActorUserId },
        select: USER_FIELDS,
      });
      await recordAuditEvent(tx, {
        organizationId: null,
        actorUserId: parsedActorUserId,
        action: 'user.activated',
        entityType: 'user',
        entityId: parsedUserId,
        metadata: { source: 'platform' },
      });
      return mapUser(updated);
    });
  } catch (error: unknown) {
    if (extractErrorCode(error) === 'PROTECTED_SUPER_ADMIN_REQUIRED') {
      await recordBlockedSuperAdminAuditEvent({
        actorUserId: parsedActorUserId,
        action: 'super_admin.update_blocked',
        entityType: 'user',
        entityId: parsedUserId,
        targetUserId: parsedUserId,
        reason: 'PROTECTED_SUPER_ADMIN_REQUIRED',
        operation: 'platform.user.activate',
      });
    }
    throw error;
  }
};

export const updateUser = async (
  userId: unknown,
  payload: PlatformUserUpdatePayload,
  actorUserId: number
) => {
  const parsedUserId = assertUserId(userId);
  const parsedActorUserId = assertUserId(actorUserId);

  try {
    return await prisma.$transaction(async (tx) => {
      await lockSuperAdminInvariant(tx);
      const targetUser = await lockTargetUserRow(tx, parsedUserId);
      if (!targetUser) throw new ApiError(404, 'المستخدم غير موجود');

      await assertActorAuthorizedForSuperAdminTarget(tx, parsedActorUserId, targetUser.is_super_admin);

      const data: Prisma.usersUncheckedUpdateInput = { write_date: new Date(), write_uid: parsedActorUserId };
      const updatedFields: Record<string, unknown> = {};

      if (payload.fullName !== undefined) {
        const trimmedName = payload.fullName.trim();
        if (trimmedName.length < 2 || trimmedName.length > 150) {
          throw new ApiError(422, 'الاسم الكامل يجب أن يكون بين 2 و 150 حرفاً');
        }
        data.full_name = trimmedName;
        updatedFields.fullName = trimmedName;
      }

      if (payload.email !== undefined) {
        const trimmedEmail = payload.email.trim().toLowerCase();
        if (!/^\S+@\S+\.\S+$/.test(trimmedEmail)) {
          throw new ApiError(422, 'البريد الإلكتروني غير صالح');
        }
        const existing = await tx.users.findFirst({
          where: { email: trimmedEmail, id: { not: parsedUserId } },
          select: { id: true },
        });
        if (existing) throw new ApiError(409, 'البريد الإلكتروني مستخدم بالفعل');
        data.email = trimmedEmail;
        updatedFields.email = trimmedEmail;
      }

      const updated = await tx.users.update({
        where: { id: parsedUserId },
        data,
        select: USER_FIELDS,
      });

      if (payload.email !== undefined) {
        await revokeAllSessionsForUser(tx, parsedUserId, parsedActorUserId, 'email_changed');
      }

      await recordAuditEvent(tx, {
        organizationId: null,
        actorUserId: parsedActorUserId,
        action: 'user.updated',
        entityType: 'user',
        entityId: parsedUserId,
        metadata: { source: 'platform', fields: Object.keys(updatedFields) },
      });

      return mapUser(updated);
    });
  } catch (error: unknown) {
    if (extractErrorCode(error) === 'PROTECTED_SUPER_ADMIN_REQUIRED') {
      await recordBlockedSuperAdminAuditEvent({
        actorUserId: parsedActorUserId,
        action: 'super_admin.update_blocked',
        entityType: 'user',
        entityId: parsedUserId,
        targetUserId: parsedUserId,
        reason: 'PROTECTED_SUPER_ADMIN_REQUIRED',
        operation: 'platform.user.update',
      });
    }
    throw error;
  }
};

export const updateSuperAdminStatusInTransaction = async (
  tx: Prisma.TransactionClient,
  parsedUserId: number,
  isSuperAdmin: boolean,
  parsedActorUserId: number
) => {
  if (!isSuperAdmin && parsedUserId === parsedActorUserId) {
    throw new ApiError(400, 'لا يمكنك إلغاء صفة المدير الأعلى عن حسابك بنفسك', {
      code: 'SELF_SUPER_ADMIN_REVOCATION_NOT_ALLOWED',
    });
  }

  await lockSuperAdminInvariant(tx);

  const actor = await tx.users.findUnique({
    where: { id: parsedActorUserId },
    select: { id: true, is_super_admin: true, is_active: true },
  });
  if (!actor || !actor.is_active || !Boolean((actor as any).is_super_admin)) {
    throw new ApiError(403, 'فقط المدير الأعلى النشط للمنصة يملك صلاحية إدارة صفة المدير الأعلى', {
      code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
    });
  }

  const targetUser = await lockTargetUserRow(tx, parsedUserId);
  if (!targetUser) throw new ApiError(404, 'المستخدم غير موجود');

  if (isSuperAdmin) {
    if (!targetUser.is_active) {
      throw new ApiError(400, 'لا يمكن ترقية مستخدم معطّل إلى مدير أعلى للمنصة', {
        code: 'USER_NOT_ACTIVE',
      });
    }
    if (targetUser.is_super_admin) {
      throw new ApiError(409, 'المستخدم يحمل صفة المدير الأعلى للمنصة بالفعل');
    }
    await assertTargetUserHasNoTenantBindings(tx, parsedUserId, targetUser);
  } else {
    if (!targetUser.is_super_admin) {
      throw new ApiError(400, 'المستخدم لا يحمل صفة المدير الأعلى للمنصة');
    }
    if (targetUser.is_active) {
      const remaining = await countActiveSuperAdmins(tx, { excludeUserId: parsedUserId });
      if (remaining < 1) {
        throw new ApiError(400, 'لا يمكن إلغاء صفة آخر مدير أعلى نشط للمنصة', {
          code: 'LAST_ACTIVE_SUPER_ADMIN',
        });
      }
    }
  }

  const updated = await tx.users.update({
    where: { id: parsedUserId },
    data: {
      is_super_admin: isSuperAdmin,
      write_date: new Date(),
      write_uid: parsedActorUserId,
    },
    select: USER_FIELDS,
  });

  await revokeAllSessionsForUser(
    tx,
    parsedUserId,
    parsedActorUserId,
    isSuperAdmin ? 'super_admin_granted' : 'super_admin_revoked'
  );

  await recordAuditEvent(tx, {
    organizationId: null,
    actorUserId: parsedActorUserId,
    action: isSuperAdmin ? 'super_admin.granted' : 'super_admin.revoked',
    entityType: 'user',
    entityId: parsedUserId,
    metadata: {
      source: 'platform',
      operation: isSuperAdmin ? 'platform.super_admin.grant' : 'platform.super_admin.revoke',
      outcome: 'success',
      targetUserId: parsedUserId,
      previousIsSuperAdmin: targetUser.is_super_admin,
      nextIsSuperAdmin: isSuperAdmin,
    },
  });

  return mapUser(updated);
};

export const updateSuperAdminStatus = async (
  userId: unknown,
  isSuperAdmin: unknown,
  actorUserId: number,
  approvalOptions?: PlatformApprovalOptions
) => {
  const parsedUserId = assertUserId(userId);
  const parsedActorUserId = assertUserId(actorUserId);
  if (typeof isSuperAdmin !== 'boolean') {
    throw new ApiError(422, 'قيمة isSuperAdmin غير صالحة');
  }

  if (!isSuperAdmin && parsedUserId === parsedActorUserId) {
    await recordBlockedSuperAdminAuditEvent({
      actorUserId: parsedActorUserId,
      action: 'super_admin.demotion_blocked',
      entityType: 'user',
      entityId: parsedUserId,
      targetUserId: parsedUserId,
      reason: 'SELF_SUPER_ADMIN_REVOCATION_NOT_ALLOWED',
      operation: 'platform.super_admin.revoke',
    });
    throw new ApiError(400, 'لا يمكنك إلغاء صفة المدير الأعلى عن حسابك بنفسك', {
      code: 'SELF_SUPER_ADMIN_REVOCATION_NOT_ALLOWED',
    });
  }

  try {
    return await prisma.$transaction(async (tx) => {
      if (approvalOptions?.requireApproval) {
        await lockSuperAdminInvariant(tx);
        await consumeApprovedRequest(tx, {
          approvalRequestId: approvalOptions.approvalRequestId,
          expectedAction: 'super_admin.status_change',
          expectedEntityType: 'user',
          expectedEntityId: parsedUserId,
          expectedPayload: { isSuperAdmin },
          executorUserId: parsedActorUserId,
          sessionId: approvalOptions.sessionId,
        });
      }
      return updateSuperAdminStatusInTransaction(tx, parsedUserId, isSuperAdmin, parsedActorUserId);
    });
  } catch (error: unknown) {
    const code = extractErrorCode(error);
    if (code === 'FOUR_EYES_EXPIRED' && approvalOptions?.approvalRequestId) {
      const reqId = toPositiveInteger(approvalOptions.approvalRequestId);
      if (reqId) await persistExpiredApprovalRequest(reqId);
    }
    if (
      code === 'LAST_ACTIVE_SUPER_ADMIN' ||
      code === 'PROTECTED_SUPER_ADMIN_REQUIRED' ||
      code === 'SUPER_ADMIN_TENANT_CONFLICT'
    ) {
      await recordBlockedSuperAdminAuditEvent({
        actorUserId: parsedActorUserId,
        action: isSuperAdmin ? 'super_admin.promotion_blocked' : 'super_admin.demotion_blocked',
        entityType: 'user',
        entityId: parsedUserId,
        targetUserId: parsedUserId,
        reason: code,
        operation: isSuperAdmin ? 'platform.super_admin.grant' : 'platform.super_admin.revoke',
      });
    }
    throw error;
  }
};

/**
 * Safe, monitored provisioning path allowing the sole active Super Admin to
 * create a dedicated second Super Administrator account without a Four-Eyes
 * deadlock when no second Super Admin exists yet.
 *
 * Strictly requires:
 * - Active Super Admin caller under Level 1 advisory lock
 * - Exactly 1 active Super Admin currently in the system
 * - Recent MFA step-up verification (<= 10 minutes)
 * - Mandatory documented reason (>= 10 characters)
 * - Dedicated non-colliding email and password policy compliance
 */
export const provisionSecondarySuperAdmin = async (
  payload: PlatformSecondarySuperAdminProvisionPayload,
  actorUserId: number,
  options: { sessionId?: string | null } = {}
) => {
  const parsedActorUserId = assertUserId(actorUserId);
  const normalized = normalizeCreatePayload(payload);
  const trimmedReason = typeof payload.reason === 'string' ? payload.reason.trim() : '';
  if (trimmedReason.length < MIN_SELF_ADMIN_REASON_LENGTH || trimmedReason.length > 500) {
    throw new ApiError(
      422,
      `يتطلب إنشاء حساب مدير أعلى ثانٍ سبباً موثقاً بين ${MIN_SELF_ADMIN_REASON_LENGTH} و 500 حرف`,
      { code: 'GOVERNANCE_SELF_ADMIN_REASON_REQUIRED' }
    );
  }

  const passwordHash = await bcrypt.hash(normalized.password, 10);

  try {
    const created = await prisma.$transaction(async (tx) => {
      await lockSuperAdminInvariant(tx);

      const actor = await tx.users.findUnique({
        where: { id: parsedActorUserId },
        select: { id: true, is_active: true, is_super_admin: true },
      });
      if (!actor || !actor.is_active || !Boolean(actor.is_super_admin)) {
        throw new ApiError(403, 'فقط المدير الأعلى النشط للمنصة يملك صلاحية تهيئة مدير أعلى ثانٍ', {
          code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
        });
      }

      const activeSuperAdmins = await countActiveSuperAdmins(tx);
      if (activeSuperAdmins === 0) {
        throw new ApiError(409, 'يجب تهيئة المدير الأعلى الأول عبر مسار CLI المخصص أولاً', {
          code: 'INITIAL_SUPER_ADMIN_BOOTSTRAP_REQUIRED',
        });
      }
      if (activeSuperAdmins > 1) {
        throw new ApiError(
          409,
          'يوجد أكثر من مدير أعلى نشط بالفعل؛ يجب استخدام مسار الموافقة المزدوجة (Four-Eyes) لمنح صفة المدير الأعلى',
          { code: 'FOUR_EYES_REQUIRED_MULTIPLE_SUPER_ADMINS' }
        );
      }

      const mfaVerifiedAt = await assertRecentMfaVerificationInTx(
        tx,
        options.sessionId,
        parsedActorUserId,
        RECENT_MFA_WINDOW_MS
      );

      const existingEmail = await tx.users.findFirst({
        where: { email: { equals: normalized.email, mode: 'insensitive' } },
        select: { id: true },
      });
      if (existingEmail) {
        throw new ApiError(409, 'البريد الإلكتروني مستخدم بالفعل؛ يجب تخصيص حساب مستقل للمدير الأعلى', {
          code: 'SUPER_ADMIN_EMAIL_COLLISION',
        });
      }

      const now = new Date();
      const user = await tx.users.create({
        data: {
          full_name: normalized.fullName,
          email: normalized.email,
          password_hash: passwordHash,
          is_active: true,
          is_super_admin: true,
          default_organization_id: null,
          primary_organization_node_id: null,
          create_date: now,
          write_date: now,
          create_uid: parsedActorUserId,
          write_uid: parsedActorUserId,
        },
        select: USER_FIELDS,
      });

      await recordAuditEvent(tx, {
        organizationId: null,
        actorUserId: parsedActorUserId,
        action: 'super_admin.secondary_provisioned',
        entityType: 'user',
        entityId: user.id,
        metadata: {
          source: 'platform',
          method: 'sole_super_admin_bootstrap',
          outcome: 'success',
          targetUserId: user.id,
          reason: trimmedReason,
          mfaVerifiedAt: mfaVerifiedAt.toISOString(),
        },
      });

      return user;
    });

    return mapUser(created);
  } catch (error: unknown) {
    const code = extractErrorCode(error);
    if (
      code === 'PROTECTED_SUPER_ADMIN_REQUIRED'
      || code === 'FOUR_EYES_REQUIRED_MULTIPLE_SUPER_ADMINS'
      || code === 'MFA_ENROLLMENT_REQUIRED'
      || code === 'MFA_STEP_UP_REQUIRED'
    ) {
      await recordBlockedSuperAdminAuditEvent({
        actorUserId: parsedActorUserId,
        action: 'super_admin.secondary_provision_blocked',
        entityType: 'user',
        entityId: null,
        targetUserId: parsedActorUserId,
        reason: code,
        operation: 'platform.super_admin.secondary_provision',
      });
    }
    if (isEmailUniqueConstraintError(error)) {
      throw new ApiError(409, 'البريد الإلكتروني مستخدم بالفعل؛ يجب تخصيص حساب مستقل للمدير الأعلى', {
        code: 'SUPER_ADMIN_EMAIL_COLLISION',
      });
    }
    throw error;
  }
};
