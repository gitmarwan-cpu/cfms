import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { getEffectivePlatformPermissions, getEffectivePlatformRoleCodes, getEffectiveRoleCodes } from './rbacService';
import { canDelegateTenantPermission, type PermissionDenial } from './rbacService';
import { recordAuditEvent } from './auditService';
import { validatePasswordPolicy } from '../validations/passwordPolicy';
import { getValidatedJwtSecret } from '../middlewares/auth';
import { createSession, SESSION_TTL_MS, type SessionContext } from './sessionService';
import { lockTenantOrganization } from './membershipService';
import { runWithRlsContext } from '../utils/rlsContext';

export interface RegisterPayload {
  email: string;
  password: string;
  fullName: string;
  roleCode?: string;
  defaultOrganizationId?: number | string | null;
  /** Organization nodes to assign to the new user. Each node becomes a separate
   *  node-scoped role assignment. Empty/absent → tenant-wide role (existing behaviour). */
  organizationNodeIds?: number[];
  /** The user's default/landing node. Must be one of organizationNodeIds when provided. */
  primaryOrganizationNodeId?: number | null;
}

export interface UserResponse {
  id: number;
  fullName: string;
  email: string;
  isActive: boolean;
  isSuperAdmin: boolean;
  createDate: Date;
  writeDate: Date;
  createUid: number | null;
  writeUid: number | null;
  createdAt: Date;
  updatedAt: Date;
  primaryOrganizationNodeId: number | null;
  defaultOrganizationId: number | null;
}

const USER_WITH_PASSWORD_SELECT = {
  id: true,
  full_name: true,
  email: true,
  password_hash: true,
  is_active: true,
  is_super_admin: true,
  create_date: true,
  write_date: true,
  create_uid: true,
  write_uid: true,
  primary_organization_node_id: true,
  default_organization_id: true,
} as const;

const USER_SAFE_SELECT = {
  id: true,
  full_name: true,
  email: true,
  is_active: true,
  is_super_admin: true,
  create_date: true,
  write_date: true,
  create_uid: true,
  write_uid: true,
  primary_organization_node_id: true,
  default_organization_id: true,
} as const;

const toSafeInteger = (value: string | number | null | undefined): number | null => {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (!/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

const mapUser = (user: any): UserResponse => ({
  id: user.id,
  fullName: user.full_name,
  email: user.email,
  isActive: user.is_active,
  isSuperAdmin: Boolean(user.is_super_admin),
  createDate: user.create_date,
  writeDate: user.write_date,
  createUid: user.create_uid ?? null,
  writeUid: user.write_uid ?? null,
  createdAt: user.create_date,
  updatedAt: user.write_date,
  primaryOrganizationNodeId: user.primary_organization_node_id ?? null,
  defaultOrganizationId: user.default_organization_id,
});

const recordSuccessfulLoginEvent = async (
  user: {
    id: number;
    default_organization_id: number | null;
    is_super_admin?: boolean;
  },
  sessionContext: SessionContext = {}
): Promise<void> => {
  try {
    const isSuperAdmin = Boolean(user.is_super_admin);
    await recordAuditEvent(prisma, {
      organizationId: isSuperAdmin ? null : user.default_organization_id,
      actorUserId: user.id,
      action: 'auth.login.succeeded',
      entityType: 'user',
      entityId: user.id,
      ipAddress: sessionContext.ipAddress ?? null,
      metadata: isSuperAdmin ? { result: 'success', source: 'platform' } : { result: 'success' },
    });
  } catch {
    // Authentication must not fail because an audit write is temporarily unavailable.
  }
};

const recordFailedLoginEvent = async (
  user: {
    id: number;
    is_active: boolean;
    default_organization_id: number | null;
    is_super_admin?: boolean;
  } | null,
  reason: 'unknown_account' | 'inactive_account' | 'invalid_credentials',
  sessionContext: SessionContext = {}
): Promise<void> => {
  try {
    const isSuperAdmin = Boolean(user?.is_super_admin);
    const organizationId = user && !isSuperAdmin ? user.default_organization_id : null;
    await recordAuditEvent(prisma, {
      organizationId,
      actorUserId: null,
      action: 'auth.login.failed',
      entityType: user ? 'user' : 'auth',
      entityId: user ? user.id : null,
      ipAddress: sessionContext.ipAddress ?? null,
      metadata: {
        result: 'failure',
        reason,
        ...(organizationId === null ? { source: 'platform' } : {}),
      },
    });
  } catch {
    // Failed-login audit failure must never alter the generic 401 response or leak existence.
  }
};

export const generateToken = async (user: { id: number }, sessionContext: SessionContext = {}): Promise<string> => {
  const secret = getValidatedJwtSecret();
  const roleCodes = await getEffectiveRoleCodes(user.id);
  const session = await createSession(user.id, sessionContext);
  return jwt.sign({ sub: user.id, roles: roleCodes, jti: session.id }, secret, {
    expiresIn: Math.floor(SESSION_TTL_MS / 1000),
  });
};

export const login = async (email: string, password: string, sessionContext: SessionContext = {}) => {
  const user = await prisma.users.findUnique({ where: { email }, select: USER_WITH_PASSWORD_SELECT });
  if (!user) {
    await runWithRlsContext({ mode: 'auth_anonymous' }, () =>
      recordFailedLoginEvent(null, 'unknown_account', sessionContext)
    );
    throw new ApiError(401, 'البريد الإلكتروني أو كلمة المرور غير صحيحة');
  }
  if (!user.is_active) {
    await runWithRlsContext({ mode: 'auth_user', userId: user.id }, () =>
      recordFailedLoginEvent(user, 'inactive_account', sessionContext)
    );
    throw new ApiError(401, 'البريد الإلكتروني أو كلمة المرور غير صحيحة');
  }

  const isMatch = await bcrypt.compare(password, user.password_hash);
  if (!isMatch) {
    await runWithRlsContext({ mode: 'auth_user', userId: user.id }, () =>
      recordFailedLoginEvent(user, 'invalid_credentials', sessionContext)
    );
    throw new ApiError(401, 'البريد الإلكتروني أو كلمة المرور غير صحيحة');
  }

  return runWithRlsContext({ mode: 'auth_user', userId: user.id }, async () => {
    const token = await generateToken(user, sessionContext);
    const [roleCodes, platformRoleCodes, platformPermissions] = await Promise.all([
      getEffectiveRoleCodes(user.id),
      getEffectivePlatformRoleCodes(user.id),
      getEffectivePlatformPermissions(user.id),
    ]);
    await recordSuccessfulLoginEvent(
      {
        id: user.id,
        default_organization_id: user.default_organization_id,
        is_super_admin: Boolean((user as any).is_super_admin),
      },
      sessionContext
    );
    return {
      token,
      user: {
        ...mapUser(user),
        roleCodes,
        platformRoleCodes,
        platformPermissions: platformPermissions.map(({ code }) => code),
      },
    };
  });
};

/**
 * Derives the set of organization node IDs the creator is authorized to assign.
 *
 * Returns `'all'` when the creator holds a tenant-wide `users.manage` grant
 * (`orgUnitId === null`) — they may assign any active node in the tenant.
 * Returns an array of specific node IDs when the creator's `users.manage`
 * grants are all node-scoped.
 *
 * Never relies on client-supplied data — uses only trusted `req.user.permissions`.
 */
export const resolveCreatorAuthorizedNodeIds = (
  creatorPermissions: ReadonlyArray<{ code: string; organizationId: number; orgUnitId: number | null; deniedOrgUnitIds?: number[] }>,
  tenantOrganizationId: number,
  creatorDenials: readonly PermissionDenial[] = []
): 'all' | number[] => {
  if (canDelegateTenantPermission(creatorPermissions, tenantOrganizationId, 'users.create', null, creatorDenials)) {
    return 'all';
  }
  const nodeIds = creatorPermissions
    .filter((p) => (p.code === 'users.create' || p.code === 'users.manage') && p.organizationId === tenantOrganizationId)
    .map((p) => p.orgUnitId)
    .filter((id): id is number => id !== null && canDelegateTenantPermission(creatorPermissions, tenantOrganizationId, 'users.create', id, creatorDenials));
  return [...new Set(nodeIds)];
};

const assertRoleCanBeDelegated = (
  creatorPermissions: ReadonlyArray<{ code: string; organizationId: number; orgUnitId: number | null; deniedOrgUnitIds?: number[] }>,
  organizationId: number,
  nodeIds: number[],
  rolePermissions: Array<{ permissions: { code: string } }>,
  creatorDenials: readonly PermissionDenial[] = []
): void => {
  const targetScopes = nodeIds.length ? nodeIds : [null];
  for (const targetScope of targetScopes) {
    if (!canDelegateTenantPermission(creatorPermissions, organizationId, 'users.create', targetScope, creatorDenials)) {
      throw new ApiError(403, 'لا تملك صلاحية إنشاء مستخدم ضمن هذا النطاق');
    }
    for (const { permissions } of rolePermissions) {
      const canDelegate = canDelegateTenantPermission(creatorPermissions, organizationId, permissions.code, targetScope, creatorDenials);
      if (!canDelegate) throw new ApiError(403, 'لا يمكنك إنشاء مستخدم بدور يتضمن صلاحيات لا تملكها ضمن هذا النطاق');
    }
  }
};

export const register = async (
  organizationId: string | number,
  payload: RegisterPayload,
  creatorPermissions: ReadonlyArray<{ code: string; organizationId: number; orgUnitId: number | null; deniedOrgUnitIds?: number[] }> = [],
  creatorDenials: readonly PermissionDenial[] = []
): Promise<UserResponse> => {
  const parsedOrganizationId = toSafeInteger(organizationId);
  if (parsedOrganizationId === null) throw new ApiError(400, 'المؤسسة غير موجودة');

  // Single source of truth for the password policy (shared with the password
  // change/reset endpoints). authValidation.ts mirrors this rule set for
  // HTTP-level validation — keep the two in sync by construction.
  validatePasswordPolicy(payload.password);

  // ── Node assignment validation ────────────────────────────────────────────
  if (payload.organizationNodeIds !== undefined && payload.organizationNodeIds !== null) {
    if (!Array.isArray(payload.organizationNodeIds)) {
      throw new ApiError(400, 'organizationNodeIds يجب أن يكون مصفوفة');
    }
    for (const item of payload.organizationNodeIds) {
      if (typeof item !== 'number' || !Number.isSafeInteger(item) || item <= 0) {
        throw new ApiError(400, 'كل معرّف عقدة يجب أن يكون عدداً صحيحاً موجباً');
      }
    }
  }

  let parsedPrimaryNodeId: number | null = null;
  if (payload.primaryOrganizationNodeId !== undefined && payload.primaryOrganizationNodeId !== null) {
    parsedPrimaryNodeId = toSafeInteger(payload.primaryOrganizationNodeId);
    if (parsedPrimaryNodeId === null) {
      throw new ApiError(400, 'معرّف العقدة الافتراضية يجب أن يكون عدداً صحيحاً موجباً');
    }
  }

  const rawNodeIds = Array.isArray(payload.organizationNodeIds) ? payload.organizationNodeIds : [];
  const uniqueNodeIds = [...new Set(rawNodeIds)];

  if (uniqueNodeIds.length > 0) {
    if (parsedPrimaryNodeId === null) {
      throw new ApiError(400, 'يجب تحديد عقدة تنظيمية افتراضية من ضمن العقد المحددة');
    }
    if (!uniqueNodeIds.includes(parsedPrimaryNodeId)) {
      throw new ApiError(400, 'العقدة التنظيمية الافتراضية يجب أن تكون ضمن العقد المحددة');
    }
  } else {
    if (parsedPrimaryNodeId !== null) {
      throw new ApiError(400, 'لا يمكن تحديد عقدة افتراضية دون تحديد عقدة تنظيمية أولاً');
    }
  }

  if (uniqueNodeIds.length > 0) {
    for (const nodeId of uniqueNodeIds) {
      if (!canDelegateTenantPermission(creatorPermissions, parsedOrganizationId, 'users.create', nodeId, creatorDenials)) {
        throw new ApiError(403, `الوحدة التنظيمية ${nodeId} خارج نطاق صلاحياتك`);
      }
    }
  }

  const passwordHash = await bcrypt.hash(payload.password, 10);

  try {
    const user = await prisma.$transaction(async (tx) => {
      await lockTenantOrganization(tx, parsedOrganizationId);

      if (uniqueNodeIds.length > 0) {
        // Re-verify active node membership inside the tenant-locked transaction to prevent TOCTOU.
        for (const nodeId of uniqueNodeIds) {
          const node = await tx.organizations.findFirst({
            where: {
              id: nodeId,
              is_active: true,
              deleted_at: null,
              OR: [{ id: parsedOrganizationId }, { root_organization_id: parsedOrganizationId }],
            },
            select: { id: true },
          });
          if (!node) {
            throw new ApiError(404, `الوحدة التنظيمية ${nodeId} غير موجودة أو غير مفعّلة ضمن مؤسستك`);
          }
        }
      }

      const existing = await tx.users.findUnique({ where: { email: payload.email }, select: { id: true } });
      if (existing) throw new ApiError(409, 'البريد الإلكتروني مستخدم بالفعل');

      const role = await tx.roles.findFirst({
        where: {
          code: payload.roleCode || 'staff',
          is_active: true,
          scope: 'tenant',
          OR: [{ organization_id: null }, { organization_id: parsedOrganizationId }],
        },
        select: { id: true, role_permissions: { select: { permissions: { select: { code: true } } } } },
      });
      if (!role) throw new ApiError(400, 'الدور المحدد غير موجود أو غير مفعّل ضمن مؤسستك');
      assertRoleCanBeDelegated(creatorPermissions, parsedOrganizationId, uniqueNodeIds, role.role_permissions, creatorDenials);

      const now = new Date();
      const createdUser = await tx.users.create({
        data: {
          full_name: payload.fullName,
          email: payload.email,
          password_hash: passwordHash,
          is_active: true,
          default_organization_id: parsedOrganizationId,
          // Set primary_organization_node_id when a valid default node was supplied
          ...(parsedPrimaryNodeId !== null ? { primary_organization_node_id: parsedPrimaryNodeId } : {}),
          create_date: now,
          write_date: now,
        },
        select: USER_SAFE_SELECT,
      });

      await tx.user_organizations.create({
        data: {
          user_id: createdUser.id,
          organization_id: parsedOrganizationId,
          is_primary: true,
          is_active: true,
          create_date: now,
          write_date: now,
        },
      });

      if (uniqueNodeIds.length > 0) {
        // Node = WHERE the role applies: create one scoped role row per selected node.
        // This preserves the semantic: Role = WHAT, Node = WHERE.
        for (const nodeId of uniqueNodeIds) {
          await tx.user_roles.create({
            data: {
              user_id: createdUser.id,
              role_id: role.id,
              organization_id: parsedOrganizationId,
              organization_node_id: nodeId,
              create_date: now,
              write_date: now,
            },
          });
        }
      } else {
        // No nodes selected → tenant-wide role (existing behaviour preserved)
        await tx.user_roles.create({
          data: {
            user_id: createdUser.id,
            role_id: role.id,
            organization_id: parsedOrganizationId,
            create_date: now,
            write_date: now,
          },
        });
      }

      return createdUser;
    });

    return mapUser(user);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ApiError(409, 'البريد الإلكتروني مستخدم بالفعل');
    }
    throw error;
  }
};

export interface MembershipOrganization {
  id: number;
  name: string;
  shortName: string | null;
  slug: string;
  logoUrl: string | null;
  isPrimary: boolean;
}

/**
 * Active organization memberships for the authenticated user — the payload
 * behind the admin organization switcher. Mirrors the exact acceptance
 * criteria of `resolveAuthenticatedTenant` (membership `is_active: true`), so
 * the UI can only ever offer organizations the backend will actually accept
 * in the `X-Organization-Id` header. Tenant isolation stays server-side.
 */
export const getMyOrganizations = async (userId: number): Promise<MembershipOrganization[]> => {
  const memberships = await prisma.user_organizations.findMany({
    where: {
      user_id: userId,
      is_active: true,
      organizations: {
        is_active: true,
        deleted_at: null,
        parent_id: null,
        lifecycle_status: 'active',
      },
    },
    select: {
      is_primary: true,
      organizations: { select: { id: true, legal_name: true, short_name: true, slug: true, logo_url: true } },
    },
    orderBy: [{ is_primary: 'desc' }, { organization_id: 'asc' }],
  });

  return memberships.map((membership) => ({
    id: membership.organizations.id,
    name: membership.organizations.legal_name,
    shortName: membership.organizations.short_name,
    slug: membership.organizations.slug,
    logoUrl: membership.organizations.logo_url ?? null,
    isPrimary: membership.is_primary,
  }));
};
