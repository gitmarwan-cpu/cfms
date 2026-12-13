import type { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { recordAuditEvent } from './auditService';
import { countActiveAdmins, lockTenantOrganization } from './membershipService';
import { revokeAllSessionsForUser } from './sessionService';
import {
  assertNotSuperAdminForTenantOperation,
  extractErrorCode,
  lockSuperAdminInvariant,
  lockTargetUserRow,
  recordBlockedSuperAdminAuditEvent,
} from './superAdminInvariant';

/**
 * Backend User Administration service.
 *
 * Tenant scope always comes from `organizationId` resolved by
 * `resolveAuthenticatedTenant` — never from request body/query.
 *
 * Canonical hierarchy: `users.primary_organization_node_id` references the
 * unified `organizations` hierarchy. Legacy `org_units` are NOT used by any
 * new user-management functionality.
 *
 * Tenant membership is established through `user_organizations` — the
 * authoritative many-to-many join between users and organizations.
 * A user is "in" an organization iff a `user_organizations` row exists
 * linking that user to that organization.
 */

export interface UserListFilters {
  page?: string | number;
  limit?: string | number;
  search?: string;
  isActive?: string;
}

export interface UserUpdatePayload {
  fullName?: string;
  email?: string;
  primaryOrganizationNodeId?: number | string | null;
}

export interface TenantIsolationGuardOptions {
  platformAdminCode?: string;
  platformAdminMessage?: string;
  crossTenantOrPlatformMessage?: string;
}

const USER_NOT_FOUND = 'المستخدم غير موجود ضمن مؤسستك';

const USER_SAFE_SELECT = {
  id: true,
  full_name: true,
  email: true,
  is_active: true,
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
      short_name: true,
      code: true,
      parent_id: true,
      root_organization_id: true,
      org_unit_type_id: true,
      is_active: true,
    },
  },
} as const;

type SelectedUser = Prisma.usersGetPayload<{ select: typeof USER_SAFE_SELECT }>;

const toPositiveInteger = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

const mapUser = (user: SelectedUser) => ({
  id: user.id,
  fullName: user.full_name,
  email: user.email,
  isActive: user.is_active,
  createDate: user.create_date,
  writeDate: user.write_date,
  createUid: user.create_uid,
  writeUid: user.write_uid,
  createdAt: user.create_date,
  updatedAt: user.write_date,
  defaultOrganizationId: user.default_organization_id,
  primaryOrganizationNodeId: user.primary_organization_node_id,
  primaryOrganizationNode: user.primary_organization_node
    ? {
        id: user.primary_organization_node.id,
        legalName: user.primary_organization_node.legal_name,
        shortName: user.primary_organization_node.short_name,
        code: user.primary_organization_node.code,
        isActive: user.primary_organization_node.is_active,
      }
    : null,
});

/**
 * Returns the membership row for a user in the given organization,
 * or null if the user is not a member.
 *
 * Uses `user_organizations` — the authoritative tenant membership table.
 */
const getMembership = (parsedOrganizationId: number, parsedUserId: number) =>
  prisma.user_organizations.findFirst({
    where: { user_id: parsedUserId, organization_id: parsedOrganizationId, is_active: true },
    select: { user_id: true },
  });

/**
 * Authoritative cross-boundary guard for tenant-scoped mutations of shared
 * user accounts. Acquires the platform-admin role lock, tenant lock, and user
 * row lock inside the caller's transaction so concurrent platform role grants
 * or additional tenant memberships cannot race past the boundary check.
 */
export const assertTenantIsolatedAccountTarget = async (
  tx: Prisma.TransactionClient,
  organizationId: number,
  targetUserId: number,
  options: TenantIsolationGuardOptions = {}
): Promise<void> => {
  await lockSuperAdminInvariant(tx);
  await lockTenantOrganization(tx, organizationId);
  await assertNotSuperAdminForTenantOperation(tx, targetUserId, {
    code: 'SUPER_ADMIN_TENANT_FORBIDDEN',
    message: 'لا يمكن تنفيذ عمليات المستأجرين على حساب المدير الأعلى للمنصة',
  });

  const currentMembership = await tx.user_organizations.findFirst({
    where: { user_id: targetUserId, organization_id: organizationId, is_active: true },
    select: { id: true },
  });
  if (!currentMembership) {
    throw new ApiError(404, USER_NOT_FOUND);
  }

  const platformAdminAssignment = await tx.user_platform_roles.findFirst({
    where: {
      user_id: targetUserId,
      roles: { code: 'platform_admin', scope: 'platform' },
    },
    select: { id: true },
  });
  if (platformAdminAssignment) {
    throw new ApiError(
      403,
      options.platformAdminMessage ?? 'لا يمكن تعديل حساب يحمل دوراً على مستوى المنصة من خلال لوحة إدارة المؤسسة',
      ...(options.platformAdminCode ? [{ code: options.platformAdminCode }] : [])
    );
  }

  let hasOtherActiveOrg: boolean;
  if (typeof (tx as any).$queryRaw === 'function') {
    const rows = await (tx as any).$queryRaw`
      SELECT public.cfms_user_has_other_active_org(${targetUserId}::integer, ${organizationId}::integer) AS has_other_org
    `;
    if (Array.isArray(rows) && rows[0] && typeof rows[0].has_other_org === 'boolean') {
      hasOtherActiveOrg = rows[0].has_other_org;
    } else {
      const otherActiveOrgs = await tx.user_organizations.findMany({
        where: { user_id: targetUserId, organization_id: { not: organizationId }, is_active: true },
        select: { id: true },
        take: 1,
      });
      hasOtherActiveOrg = otherActiveOrgs.length > 0;
    }
  } else {
    const otherActiveOrgs = await tx.user_organizations.findMany({
      where: { user_id: targetUserId, organization_id: { not: organizationId }, is_active: true },
      select: { id: true },
      take: 1,
    });
    hasOtherActiveOrg = otherActiveOrgs.length > 0;
  }

  const activePlatformRoleCount = await tx.user_platform_roles.count({
    where: { user_id: targetUserId, roles: { is_active: true, scope: 'platform' } },
  });
  if (hasOtherActiveOrg || activePlatformRoleCount > 0) {
    throw new ApiError(
      403,
      options.crossTenantOrPlatformMessage
        ?? 'لا يمكن تنفيذ هذه العملية على حساب ينتمي لأكثر من مؤسسة أو يحمل دوراً على مستوى المنصة من لوحة إدارة المؤسسة'
    );
  }
};

// ─── List Users ────────────────────────────────────────────────────────────────

export const listUsers = async (organizationId: number, filters: UserListFilters = {}) => {
  const page = Math.max(1, Number.parseInt(String(filters.page || ''), 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(filters.limit || ''), 10) || 20));

  const where: Prisma.usersWhereInput = {
    // Only users with an ACTIVE membership row in this organization are
    // tenant members; soft-revoked memberships must hide the user here
    // (mirrors getMyOrganizations in authService.ts).
    user_organizations: { some: { organization_id: organizationId, is_active: true } },
  };

  // Active/inactive filter
  if (filters.isActive === 'true') {
    where.is_active = true;
  } else if (filters.isActive === 'false') {
    where.is_active = false;
  }

  // Search by full_name or email (case-insensitive)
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
      select: USER_SAFE_SELECT,
      orderBy: { create_date: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.users.count({ where }),
  ]);

  const userIds = rows.map((u) => u.id);
  const lastLoginByUserId = new Map<number, Date>();
  if (userIds.length > 0 && typeof (prisma as any).user_sessions?.findMany === 'function') {
    const sessions = await prisma.user_sessions.findMany({
      where: { user_id: { in: userIds } },
      orderBy: { created_at: 'desc' },
      select: { user_id: true, created_at: true },
    });
    for (const s of sessions) {
      if (!lastLoginByUserId.has(s.user_id)) {
        lastLoginByUserId.set(s.user_id, s.created_at);
      }
    }
  }

  return {
    data: rows.map((user) => ({
      ...mapUser(user),
      lastLoginAt: lastLoginByUserId.get(user.id) ?? null,
    })),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
};

// ─── Complaint assignment candidates ──────────────────────────────────────────

export interface ComplaintAssigneeFilters {
  organizationNodeId?: unknown;
  page?: string | number;
  limit?: string | number;
  search?: string;
}

/**
 * Lists active tenant members who have an active role granting complaint visibility
 * in the selected node (or a tenant-wide role). It intentionally does not return
 * users merely because they are members of the tenant.
 */
export const listComplaintAssignees = async (
  organizationId: number,
  filters: ComplaintAssigneeFilters = {}
) => {
  const rawNodeId = filters.organizationNodeId;
  const organizationNodeId = rawNodeId === undefined || rawNodeId === null || rawNodeId === ''
    ? null
    : toPositiveInteger(rawNodeId);
  if (rawNodeId !== undefined && rawNodeId !== null && rawNodeId !== '' && !organizationNodeId) {
    throw new ApiError(400, 'الوحدة التنظيمية المحددة غير صالحة');
  }

  if (organizationNodeId !== null) {
    const node = await prisma.organizations.findFirst({
      where: {
        id: organizationNodeId,
        is_active: true,
        deleted_at: null,
        OR: [{ id: organizationId }, { root_organization_id: organizationId }],
      },
      select: { id: true },
    });
    if (!node) throw new ApiError(404, 'الوحدة التنظيمية غير موجودة ضمن مؤسستك أو غير نشطة');
  }

  const page = Math.max(1, Number.parseInt(String(filters.page || ''), 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(String(filters.limit || ''), 10) || 50));
  const search = filters.search?.trim();
  const now = new Date();
  const scopeFilter = organizationNodeId === null
    ? { organization_node_id: null }
    : { OR: [{ organization_node_id: organizationNodeId }, { organization_node_id: null }] };
  const activeOverrideWindow = {
    revoked_at: null,
    OR: [{ expires_at: null }, { expires_at: { gt: now } }],
  };
  const permissionEligibilityClauses: Prisma.usersWhereInput[] = ['complaints.view_own', 'complaints.view_all'].map((code) => ({
    AND: [
      {
        OR: [
          {
            user_roles: {
              some: {
                organization_id: organizationId,
                ...scopeFilter,
                roles: {
                  is_active: true,
                  scope: 'tenant',
                  OR: [{ organization_id: organizationId }, { organization_id: null }],
                  role_permissions: { some: { permissions: { code } } },
                },
              },
            },
          },
          {
            user_permission_overrides: {
              some: {
                organization_id: organizationId,
                ...scopeFilter,
                effect: 'grant',
                ...activeOverrideWindow,
                permissions: { code },
              },
            },
          },
        ],
      },
      {
        user_permission_overrides: {
          none: {
            organization_id: organizationId,
            ...scopeFilter,
            effect: 'deny',
            ...activeOverrideWindow,
            permissions: { code },
          },
        },
      },
    ],
  }));
  const where: Prisma.usersWhereInput = {
    is_active: true,
    user_organizations: { some: { organization_id: organizationId, is_active: true } },
    AND: [
      { OR: permissionEligibilityClauses },
      ...(search ? [{
        OR: [
          { full_name: { contains: search, mode: 'insensitive' as const } },
          { email: { contains: search, mode: 'insensitive' as const } },
        ],
      }] : []),
    ],
  };

  const [users, total] = await Promise.all([
    prisma.users.findMany({
      where,
      select: { id: true, full_name: true, email: true, primary_organization_node_id: true },
      orderBy: [{ full_name: 'asc' }, { id: 'asc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.users.count({ where }),
  ]);

  return {
    data: users.map((user) => ({
      id: user.id,
      fullName: user.full_name,
      email: user.email,
      primaryOrganizationNodeId: user.primary_organization_node_id,
    })),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
};

// ─── Get User By ID ────────────────────────────────────────────────────────────

export const getUserById = async (organizationId: number, userId: unknown) => {
  const parsedUserId = toPositiveInteger(userId);
  if (!parsedUserId) throw new ApiError(400, 'معرّف المستخدم غير صالح');

  const membership = await getMembership(organizationId, parsedUserId);
  if (!membership) throw new ApiError(404, USER_NOT_FOUND);

  const user = await prisma.users.findUnique({
    where: { id: parsedUserId },
    select: USER_SAFE_SELECT,
  });
  if (!user) throw new ApiError(404, USER_NOT_FOUND);

  let lastLoginAt: Date | null = null;
  if (typeof (prisma as any).user_sessions?.findFirst === 'function') {
    const latestSession = await prisma.user_sessions.findFirst({
      where: { user_id: parsedUserId },
      orderBy: { created_at: 'desc' },
      select: { created_at: true },
    });
    lastLoginAt = latestSession?.created_at ?? null;
  }

  return {
    ...mapUser(user),
    lastLoginAt,
  };
};

// ─── Update User ───────────────────────────────────────────────────────────────

export const updateUser = async (
  organizationId: number,
  userId: unknown,
  payload: UserUpdatePayload,
  actorUserId?: number | null
) => {
  const parsedUserId = toPositiveInteger(userId);
  if (!parsedUserId) throw new ApiError(400, 'معرّف المستخدم غير صالح');

  let trimmedName: string | undefined;
  if (payload.fullName !== undefined) {
    trimmedName = payload.fullName.trim();
    if (trimmedName.length < 2 || trimmedName.length > 150) {
      throw new ApiError(400, 'الاسم الكامل يجب أن يكون بين 2 و 150 حرفاً');
    }
  }

  let trimmedEmail: string | undefined;
  if (payload.email !== undefined) {
    trimmedEmail = payload.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      throw new ApiError(400, 'البريد الإلكتروني غير صالح');
    }
  }

  let requestedNodeId: number | null | undefined;
  if (payload.primaryOrganizationNodeId !== undefined) {
    if (payload.primaryOrganizationNodeId === null || payload.primaryOrganizationNodeId === '') {
      requestedNodeId = null;
    } else {
      const parsedNodeId = toPositiveInteger(payload.primaryOrganizationNodeId);
      if (!parsedNodeId) throw new ApiError(400, 'معرّف العقدة التنظيمية غير صالح');
      requestedNodeId = parsedNodeId;
    }
  }

  let updated;
  try {
    updated = await prisma.$transaction(async (tx) => {
      if (trimmedEmail !== undefined) {
        await assertTenantIsolatedAccountTarget(tx, organizationId, parsedUserId, {
          platformAdminCode: 'PLATFORM_ADMIN_TENANT_IDENTITY_UPDATE_FORBIDDEN',
          platformAdminMessage: 'لا يمكن تعديل البريد الإلكتروني لحساب يحمل دوراً على مستوى المنصة من خلال لوحة إدارة المؤسسة',
          crossTenantOrPlatformMessage:
            'لا يمكن تعديل البريد الإلكتروني لحساب ينتمي لأكثر من مؤسسة أو يحمل دوراً على مستوى المنصة من لوحة إدارة المؤسسة',
        });
      } else {
        await lockSuperAdminInvariant(tx);
        await lockTenantOrganization(tx, organizationId);
        await assertNotSuperAdminForTenantOperation(tx, parsedUserId, {
          code: 'SUPER_ADMIN_TENANT_FORBIDDEN',
          message: 'لا يمكن تعديل بيانات المدير الأعلى للمنصة من خلال لوحة إدارة المؤسسة',
        });
        const currentMembership = await tx.user_organizations.findFirst({
          where: { user_id: parsedUserId, organization_id: organizationId, is_active: true },
          select: { user_id: true },
        });
        if (!currentMembership) throw new ApiError(404, USER_NOT_FOUND);
      }

      const existingUser = await tx.users.findUnique({
        where: { id: parsedUserId },
        select: { id: true, email: true },
      });
      if (!existingUser) throw new ApiError(404, USER_NOT_FOUND);

      const data: Prisma.usersUpdateInput = { write_date: new Date() };
      if (trimmedName !== undefined) {
        data.full_name = trimmedName;
      }

      let emailChanged = false;
      if (trimmedEmail !== undefined) {
        // Check for email uniqueness (excluding current user)
        const existing = await tx.users.findFirst({
          where: { email: trimmedEmail, id: { not: parsedUserId } },
          select: { id: true },
        });
        if (existing) throw new ApiError(409, 'البريد الإلكتروني مستخدم بالفعل');
        data.email = trimmedEmail;
        emailChanged = trimmedEmail !== existingUser.email?.toLowerCase();
      }

      if (requestedNodeId === null) {
        // Clear the assignment
        data.primary_organization_node = { disconnect: true };
      } else if (requestedNodeId !== undefined) {
        // Validate that the node belongs to the authenticated tenant (root_organization_id check)
        const node = await tx.organizations.findFirst({
          where: {
            id: requestedNodeId,
            is_active: true,
            deleted_at: null,
            OR: [
              { id: organizationId },
              { root_organization_id: organizationId },
              { parent_id: organizationId },
            ],
          },
          select: { id: true },
        });
        if (!node) throw new ApiError(404, 'العقدة التنظيمية غير موجودة ضمن مؤسستك أو غير مفعّلة');
        data.primary_organization_node = { connect: { id: requestedNodeId } };
      }

      const updatedUser = await tx.users.update({
        where: { id: parsedUserId },
        data,
        select: USER_SAFE_SELECT,
      });

      if (emailChanged) {
        await revokeAllSessionsForUser(tx, parsedUserId, actorUserId ?? null, 'email_changed');
      }

      await recordAuditEvent(tx, {
        organizationId,
        actorUserId: actorUserId ?? null,
        action: 'user.updated',
        entityType: 'user',
        entityId: parsedUserId,
        metadata: { fields: Object.keys(payload) },
      });

      return updatedUser;
    });
  } catch (error: unknown) {
    if (extractErrorCode(error) === 'SUPER_ADMIN_TENANT_FORBIDDEN') {
      await recordBlockedSuperAdminAuditEvent({
        actorUserId: actorUserId ?? null,
        action: 'super_admin.tenant_operation_blocked',
        entityType: 'user',
        entityId: parsedUserId,
        targetUserId: parsedUserId,
        reason: 'SUPER_ADMIN_TENANT_FORBIDDEN',
        operation: 'tenant.user.update',
      });
    }
    throw error;
  }

  return mapUser(updated);
};

// ─── Deactivate User ───────────────────────────────────────────────────────────

/**
 * Deactivates a user (soft disable). Refuses to deactivate the last admin of
 * an organization to prevent lockout — mirrors the last-admin protection in
 * `userRoleService.revokeRole`.
 */
export const deactivateUser = async (
  organizationId: number,
  userId: unknown,
  actorUserId?: number | null
) => {
  const parsedUserId = toPositiveInteger(userId);
  if (!parsedUserId) throw new ApiError(400, 'معرّف المستخدم غير صالح');

  // Prevent self-deactivation locking out the session (optional guard)
  if (actorUserId && parsedUserId === actorUserId) {
    throw new ApiError(400, 'لا يمكنك إلغاء تفعيل حسابك بنفسك');
  }

  // Deactivation + isolation + last-admin check + audit must succeed or fail together inside
  // Level 1 -> Level 2 -> Level 3 locks so concurrent admin mutations cannot slip in.
  let updated;
  try {
    updated = await prisma.$transaction(async (tx) => {
      await assertTenantIsolatedAccountTarget(tx, organizationId, parsedUserId, {
        platformAdminCode: 'PLATFORM_ADMIN_TENANT_DEACTIVATION_FORBIDDEN',
        platformAdminMessage: 'لا يمكن إلغاء تفعيل حساب يحمل دوراً على مستوى المنصة من خلال لوحة إدارة المؤسسة',
        crossTenantOrPlatformMessage:
          'لا يمكن إلغاء تفعيل حساب ينتمي لأكثر من مؤسسة أو يحمل دوراً على مستوى المنصة من لوحة إدارة المؤسسة',
      });

      const user = (await tx.users.findUnique({
        where: { id: parsedUserId },
        select: { id: true, is_active: true },
      })) ?? (await prisma.users.findUnique({
        where: { id: parsedUserId },
        select: { id: true, is_active: true },
      }));
      if (!user) throw new ApiError(404, USER_NOT_FOUND);
      if (!user.is_active) throw new ApiError(400, 'المستخدم غير مفعّل أصلاً');

      const isTargetTenantAdmin = await tx.user_roles.findFirst({
        where: {
          user_id: parsedUserId,
          organization_id: organizationId,
          organization_node_id: null,
          roles: { code: 'admin', scope: 'tenant', is_active: true },
        },
        select: { id: true },
      });

      if (isTargetTenantAdmin) {
        const remainingAdmins = await countActiveAdmins(tx, organizationId, { excludeUserId: parsedUserId });
        if (remainingAdmins < 1) {
          throw new ApiError(400, 'لا يمكن إلغاء تفعيل آخر مدير نشط في هذه المؤسسة');
        }
      }

      const deactivated = await tx.users.update({
        where: { id: parsedUserId },
        data: { is_active: false, write_date: new Date() },
        select: USER_SAFE_SELECT,
      });
      await revokeAllSessionsForUser(tx, parsedUserId, actorUserId ?? null, 'account_deactivated');

      await recordAuditEvent(tx, {
        organizationId,
        actorUserId: actorUserId ?? null,
        action: 'user.deactivated',
        entityType: 'user',
        entityId: parsedUserId,
      });

      return deactivated;
    });
  } catch (error: unknown) {
    if (extractErrorCode(error) === 'SUPER_ADMIN_TENANT_FORBIDDEN') {
      await recordBlockedSuperAdminAuditEvent({
        actorUserId: actorUserId ?? null,
        action: 'super_admin.tenant_operation_blocked',
        entityType: 'user',
        entityId: parsedUserId,
        targetUserId: parsedUserId,
        reason: 'SUPER_ADMIN_TENANT_FORBIDDEN',
        operation: 'tenant.user.deactivate',
      });
    }
    throw error;
  }

  return mapUser(updated);
};

// ─── Activate User ─────────────────────────────────────────────────────────────

export const activateUser = async (
  organizationId: number,
  userId: unknown,
  actorUserId?: number | null
) => {
  const parsedUserId = toPositiveInteger(userId);
  if (!parsedUserId) throw new ApiError(400, 'معرّف المستخدم غير صالح');

  let updated;
  try {
    updated = await prisma.$transaction(async (tx) => {
      await lockSuperAdminInvariant(tx);
      await lockTenantOrganization(tx, organizationId);
      await assertNotSuperAdminForTenantOperation(tx, parsedUserId, {
        code: 'SUPER_ADMIN_TENANT_FORBIDDEN',
        message: 'لا يمكن تفعيل حساب المدير الأعلى للمنصة من لوحة إدارة المؤسسة',
      });

      const membership = await tx.user_organizations.findFirst({
        where: { user_id: parsedUserId, organization_id: organizationId, is_active: true },
        select: { user_id: true },
      });
      if (!membership) throw new ApiError(404, USER_NOT_FOUND);

      const user = await tx.users.findUnique({
        where: { id: parsedUserId },
        select: { id: true, is_active: true },
      });
      if (!user) throw new ApiError(404, USER_NOT_FOUND);
      if (user.is_active) throw new ApiError(400, 'المستخدم مفعّل بالفعل');

      const activated = await tx.users.update({
        where: { id: parsedUserId },
        data: { is_active: true, write_date: new Date() },
        select: USER_SAFE_SELECT,
      });

      await recordAuditEvent(tx, {
        organizationId,
        actorUserId: actorUserId ?? null,
        action: 'user.activated',
        entityType: 'user',
        entityId: parsedUserId,
      });

      return activated;
    });
  } catch (error: unknown) {
    if (extractErrorCode(error) === 'SUPER_ADMIN_TENANT_FORBIDDEN') {
      await recordBlockedSuperAdminAuditEvent({
        actorUserId: actorUserId ?? null,
        action: 'super_admin.tenant_operation_blocked',
        entityType: 'user',
        entityId: parsedUserId,
        targetUserId: parsedUserId,
        reason: 'SUPER_ADMIN_TENANT_FORBIDDEN',
        operation: 'tenant.user.activate',
      });
    }
    throw error;
  }

  return mapUser(updated);
};
