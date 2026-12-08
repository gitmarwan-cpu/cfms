import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';

type RbacClient = typeof prisma | Prisma.TransactionClient;

export interface EffectivePermission {
  code: string;
  organizationId: number;
  orgUnitId: number | null;
  /** Node exceptions applied to an otherwise usable grant. */
  deniedOrgUnitIds?: number[];
}

export interface PermissionDenial {
  code: string;
  organizationId: number;
  /** `null` = tenant-wide denial; positive integer = node-scoped denial. */
  orgUnitId: number | null;
}

export interface EffectivePermissionProfile {
  permissions: EffectivePermission[];
  denials: PermissionDenial[];
}

export interface EffectivePlatformPermission {
  code: string;
}

/** Platform authority is never inferred from only a code or only a module. */
export const isPlatformPermission = (permission: { code: string; module: string }): boolean =>
  permission.module === 'platform' && permission.code.startsWith('platform.');

/**
 * Delegation authority is capability- and scope-based, not a string equality
 * check.  The legacy management permissions remain a deliberately narrow
 * compatibility parent for their established module operations; they never
 * cross into the platform namespace or another tenant.
 *
 * Explicit denials on `targetCode` itself (or on the delegating grant) always
 * block delegation at the denied scope — including preventing a node-level
 * denial from being bypassed via tenant-wide (`null`) delegation or via a
 * legacy parent permission.
 */
export const canDelegateTenantPermission = (
  grants: readonly EffectivePermission[],
  organizationId: number,
  targetCode: string,
  targetNodeId: number | null,
  denials: readonly PermissionDenial[] = []
): boolean => {
  if (targetCode.startsWith('platform.')) return false;

  const hasBlockingDenial = denials.some((denial) => {
    if (denial.organizationId !== organizationId || denial.code !== targetCode) return false;
    if (denial.orgUnitId === null) return true;
    if (targetNodeId === null) return true;
    return denial.orgUnitId === targetNodeId;
  });
  if (hasBlockingDenial) return false;

  return grants.some((grant) => {
    if (grant.organizationId !== organizationId) return false;
    if (grant.orgUnitId !== null && grant.orgUnitId !== targetNodeId) return false;
    if (targetNodeId === null && (grant.deniedOrgUnitIds?.length ?? 0) > 0) return false;
    if (targetNodeId !== null && grant.deniedOrgUnitIds?.includes(targetNodeId)) return false;

    if (grant.code === targetCode) return true;
    if (grant.code === 'users.manage') {
      return targetCode.startsWith('users.') || targetCode === 'roles.assign'
        || targetCode === 'permissions.assign' || targetCode.startsWith('sessions.');
    }
    if (grant.code === 'roles.manage') return targetCode.startsWith('roles.');
    if (grant.code === 'audit.view') return targetCode.startsWith('audit_logs.');
    return false;
  });
};

interface AssignmentRole {
  code: string;
  permissions: Array<{ code: string; module: string }>;
}

interface DirectAssignment {
  role: AssignmentRole;
  organizationId: number;
  orgUnitId: number | null;
}

const ROLE_ASSIGNMENT_SELECT = {
  organization_id: true,
  organization_node_id: true,
  roles: {
    select: {
      code: true,
      scope: true,
      role_permissions: { select: { permissions: { select: { code: true, module: true } } } },
    },
  },
} as const;

const getUserRoleAssignments = async (userId: number): Promise<DirectAssignment[]> => {
  const assignments = await prisma.user_roles.findMany({
    where: { user_id: userId, roles: { is_active: true, scope: 'tenant' } },
    select: ROLE_ASSIGNMENT_SELECT,
  });

  return assignments.map((assignment) => ({
    organizationId: assignment.organization_id,
    orgUnitId: assignment.organization_node_id,
    role: {
      code: assignment.roles.code,
      permissions: assignment.roles.role_permissions.map(({ permissions }) => permissions),
    },
  }));
};

const PLATFORM_ROLE_ASSIGNMENT_SELECT = {
  roles: {
    select: {
      code: true,
      scope: true,
      role_permissions: { select: { permissions: { select: { code: true, module: true } } } },
    },
  },
} as const;

const getUserPlatformRoleAssignments = async (userId: number, client: RbacClient = prisma) => client.user_platform_roles.findMany({
  where: {
    user_id: userId,
    roles: { is_active: true, scope: 'platform', organization_id: null },
  },
  select: PLATFORM_ROLE_ASSIGNMENT_SELECT,
});

export const getEffectiveRoleCodes = async (userId: number): Promise<string[]> => {
  const directAssignments = await getUserRoleAssignments(userId);
  return [...new Set(directAssignments.map(({ role }) => role.code))];
};

export const getEffectivePermissionProfile = async (
  userId: number,
  client: RbacClient = prisma
): Promise<EffectivePermissionProfile> => {
  const directAssignments = await client.user_roles.findMany({
    where: { user_id: userId, roles: { is_active: true, scope: 'tenant' } },
    select: ROLE_ASSIGNMENT_SELECT,
  });
  const now = new Date();
  const overrides = typeof (client as any).user_permission_overrides?.findMany === 'function'
    ? await client.user_permission_overrides.findMany({
        where: {
          user_id: userId,
          revoked_at: null,
          OR: [{ expires_at: null }, { expires_at: { gt: now } }],
          permissions: { module: { not: 'platform' }, code: { not: { startsWith: 'platform.' } } },
        },
        select: {
          organization_id: true,
          organization_node_id: true,
          effect: true,
          permissions: { select: { code: true } },
        },
      })
    : [];

  const tenantDenials = new Set<string>();
  const nodeDenials = new Map<string, Set<number>>();
  const denials: PermissionDenial[] = [];
  const directGrants: EffectivePermission[] = [];
  for (const override of overrides) {
    const key = `${override.organization_id}:${override.permissions.code}`;
    if (override.effect === 'deny') {
      denials.push({
        code: override.permissions.code,
        organizationId: override.organization_id,
        orgUnitId: override.organization_node_id,
      });
      if (override.organization_node_id === null) tenantDenials.add(key);
      else {
        const denied = nodeDenials.get(key) ?? new Set<number>();
        denied.add(override.organization_node_id);
        nodeDenials.set(key, denied);
      }
      continue;
    }
    directGrants.push({
      code: override.permissions.code,
      organizationId: override.organization_id,
      orgUnitId: override.organization_node_id,
    });
  }

  const roleGrants = directAssignments.flatMap((assignment) =>
    assignment.roles.role_permissions
      .filter(({ permissions }) => permissions.module !== 'platform' && !permissions.code.startsWith('platform.'))
      .map(({ permissions }) => ({
        code: permissions.code,
        organizationId: assignment.organization_id,
        orgUnitId: assignment.organization_node_id,
      }))
  );

  const permissions = [...roleGrants, ...directGrants]
    .filter((permission) => !tenantDenials.has(`${permission.organizationId}:${permission.code}`))
    .filter((permission) => permission.orgUnitId === null
      || !nodeDenials.get(`${permission.organizationId}:${permission.code}`)?.has(permission.orgUnitId))
    .map((permission) => {
      if (permission.orgUnitId !== null) return permission;
      const denied = nodeDenials.get(`${permission.organizationId}:${permission.code}`);
      return denied && denied.size > 0
        ? { ...permission, deniedOrgUnitIds: [...denied] }
        : permission;
    });

  return { permissions, denials };
};

export const getEffectivePermissions = async (
  userId: number,
  client: RbacClient = prisma
): Promise<EffectivePermission[]> => (await getEffectivePermissionProfile(userId, client)).permissions;

export const getEffectivePlatformRoleCodes = async (userId: number, client: RbacClient = prisma): Promise<string[]> => {
  const assignments = await getUserPlatformRoleAssignments(userId, client);
  return [...new Set(assignments.map(({ roles }) => roles.code))];
};

export const getEffectivePlatformPermissions = async (
  userId: number,
  client: RbacClient = prisma
): Promise<EffectivePlatformPermission[]> => {
  const [userRecord, assignments] = await Promise.all([
    typeof (client as any).users?.findUnique === 'function'
      ? client.users.findUnique({
          where: { id: userId },
          select: { is_active: true, is_super_admin: true },
        })
      : Promise.resolve(null),
    getUserPlatformRoleAssignments(userId, client),
  ]);

  const roleCodes = assignments.flatMap(({ roles }) =>
    roles.role_permissions
      .filter(({ permissions }) => isPlatformPermission(permissions))
      .map(({ permissions }) => permissions.code)
  );

  if (userRecord?.is_active && Boolean((userRecord as any).is_super_admin)) {
    const allPlatformPermissions = typeof (client as any).permissions?.findMany === 'function'
      ? await client.permissions.findMany({
          where: { module: 'platform', code: { startsWith: 'platform.' } },
          select: { code: true },
        })
      : [];
    const merged = new Set([
      ...roleCodes,
      ...allPlatformPermissions.map(({ code }: { code: string }) => code),
    ]);
    return [...merged].map((code) => ({ code }));
  }

  return [...new Set(roleCodes)].map((code) => ({ code }));
};

export const userHasPermission = async (
  userId: number,
  permissionCode: string,
  orgUnitId: number | null = null
): Promise<boolean> => {
  const permissions = await getEffectivePermissions(userId);
  return permissions.some((permission) => {
    if (permission.code !== permissionCode) return false;
    if (orgUnitId === null) return permission.orgUnitId === null && (permission.deniedOrgUnitIds?.length ?? 0) === 0;
    if (permission.deniedOrgUnitIds?.includes(orgUnitId)) return false;
    return permission.orgUnitId === null || permission.orgUnitId === orgUnitId;
  });
};

/**
 * Resolves active tenant-wide users from the same RBAC graph used by request
 * authorization (including direct permission grants and excluding explicit
 * denials). Node-scoped role/grant assignments are excluded because this
 * helper is only for tenant-level recipient policies.
 */
export const findTenantWideUsersWithPermissions = async (
  client: RbacClient,
  organizationId: number,
  permissionCodes: string[],
  matchMode: 'any' | 'all'
): Promise<number[]> => {
  if (permissionCodes.length === 0) return [];
  const now = new Date();
  const activeTenantUserFilter = {
    is_active: true,
    user_organizations: {
      some: { organization_id: organizationId, is_active: true },
    },
  };

  const assignments = await client.user_roles.findMany({
    where: {
      organization_id: organizationId,
      organization_node_id: null,
      users: activeTenantUserFilter,
      roles: {
        is_active: true,
        scope: 'tenant',
        OR: [{ organization_id: organizationId }, { organization_id: null }],
        role_permissions: {
          some: {
            permissions: {
              AND: [
                { code: { in: permissionCodes } },
                { module: { not: 'platform' } },
                { code: { not: { startsWith: 'platform.' } } },
              ],
            },
          },
        },
      },
    },
    select: {
      user_id: true,
      roles: {
        select: {
          role_permissions: {
            select: { permissions: { select: { code: true } } },
          },
        },
      },
    },
  });

  const overrides = typeof (client as any).user_permission_overrides?.findMany === 'function'
    ? await client.user_permission_overrides.findMany({
        where: {
          organization_id: organizationId,
          revoked_at: null,
          OR: [{ expires_at: null }, { expires_at: { gt: now } }],
          users: activeTenantUserFilter,
          permissions: {
            AND: [
              { code: { in: permissionCodes } },
              { module: { not: 'platform' } },
              { code: { not: { startsWith: 'platform.' } } },
            ],
          },
        },
        select: {
          user_id: true,
          effect: true,
          organization_node_id: true,
          permissions: { select: { code: true } },
        },
      })
    : [];

  const permissionsByUser = new Map<number, Set<string>>();
  const deniedByUser = new Map<number, Set<string>>();

  for (const assignment of assignments) {
    const granted = permissionsByUser.get(assignment.user_id) || new Set<string>();
    for (const entry of assignment.roles.role_permissions) granted.add(entry.permissions.code);
    permissionsByUser.set(assignment.user_id, granted);
  }

  for (const override of overrides) {
    if (override.effect === 'deny') {
      const denied = deniedByUser.get(override.user_id) || new Set<string>();
      denied.add(override.permissions.code);
      deniedByUser.set(override.user_id, denied);
      continue;
    }
    if (override.organization_node_id === null) {
      const granted = permissionsByUser.get(override.user_id) || new Set<string>();
      granted.add(override.permissions.code);
      permissionsByUser.set(override.user_id, granted);
    }
  }

  return [...permissionsByUser.entries()]
    .filter(([userId, granted]) => {
      const denied = deniedByUser.get(userId);
      const effectiveCheck = (code: string) => granted.has(code) && !denied?.has(code);
      return matchMode === 'any'
        ? permissionCodes.some(effectiveCheck)
        : permissionCodes.every(effectiveCheck);
    })
    .map(([userId]) => userId);
};

/**
 * Evaluates effective tenant-scoped permission grants and denials for one or more
 * active tenant members at a specific organizational scope (`orgUnitId === null`
 * means tenant-wide; a positive integer matches exact-node or tenant-wide grants
 * unless explicitly denied). Batches DB queries to avoid N+1 lookups.
 */
export const filterUsersWithEffectiveTenantPermissionAtScope = async (
  client: RbacClient,
  organizationId: number,
  userIds: readonly number[],
  permissionCodes: readonly string[],
  orgUnitId: number | null
): Promise<Set<number>> => {
  const uniqueUserIds = [...new Set(userIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  const targetCodes = [...new Set(permissionCodes.filter((code) => code && !code.startsWith('platform.')))];
  if (uniqueUserIds.length === 0 || targetCodes.length === 0) return new Set<number>();

  const activeUsers = typeof (client as any).users?.findMany === 'function'
    ? await client.users.findMany({
        where: {
          id: { in: uniqueUserIds },
          is_active: true,
          user_organizations: { some: { organization_id: organizationId, is_active: true } },
        },
        select: { id: true },
      })
    : (
        await Promise.all(
          uniqueUserIds.map((id) =>
            client.users.findFirst({
              where: {
                id,
                is_active: true,
                user_organizations: { some: { organization_id: organizationId, is_active: true } },
              },
              select: { id: true },
            })
          )
        )
      ).filter((user): user is { id: number } => Boolean(user));

  const activeUserIds = activeUsers.map((user) => user.id);
  if (activeUserIds.length === 0) return new Set<number>();

  const now = new Date();
  const scopeFilter = orgUnitId === null
    ? { organization_node_id: null }
    : { OR: [{ organization_node_id: orgUnitId }, { organization_node_id: null }] };

  const assignments = await client.user_roles.findMany({
    where: {
      organization_id: organizationId,
      user_id: { in: activeUserIds },
      ...scopeFilter,
      roles: {
        is_active: true,
        scope: 'tenant',
        OR: [{ organization_id: organizationId }, { organization_id: null }],
        role_permissions: {
          some: {
            permissions: {
              AND: [
                { code: { in: targetCodes } },
                { module: { not: 'platform' } },
                { code: { not: { startsWith: 'platform.' } } },
              ],
            },
          },
        },
      },
    },
    select: {
      user_id: true,
      roles: {
        select: {
          role_permissions: {
            select: { permissions: { select: { code: true } } },
          },
        },
      },
    },
  });

  const overrides = typeof (client as any).user_permission_overrides?.findMany === 'function'
    ? await client.user_permission_overrides.findMany({
        where: {
          organization_id: organizationId,
          user_id: { in: activeUserIds },
          revoked_at: null,
          OR: [{ expires_at: null }, { expires_at: { gt: now } }],
          permissions: {
            AND: [
              { code: { in: targetCodes } },
              { module: { not: 'platform' } },
              { code: { not: { startsWith: 'platform.' } } },
            ],
          },
        },
        select: {
          user_id: true,
          effect: true,
          organization_node_id: true,
          permissions: { select: { code: true } },
        },
      })
    : [];

  const targetCodeSet = new Set(targetCodes);
  const grantedByUser = new Map<number, Set<string>>();
  const deniedByUser = new Map<number, Set<string>>();

  for (const assignment of assignments) {
    const granted = grantedByUser.get(assignment.user_id) || new Set<string>();
    for (const entry of assignment.roles.role_permissions) {
      if (targetCodeSet.has(entry.permissions.code)) granted.add(entry.permissions.code);
    }
    grantedByUser.set(assignment.user_id, granted);
  }

  for (const override of overrides) {
    const code = override.permissions.code;
    if (!targetCodeSet.has(code)) continue;
    if (override.effect === 'deny') {
      const blocksTargetScope =
        override.organization_node_id === null
        || orgUnitId === null
        || override.organization_node_id === orgUnitId;
      if (blocksTargetScope) {
        const denied = deniedByUser.get(override.user_id) || new Set<string>();
        denied.add(code);
        deniedByUser.set(override.user_id, denied);
      }
      continue;
    }
    if (override.organization_node_id === null || (orgUnitId !== null && override.organization_node_id === orgUnitId)) {
      const granted = grantedByUser.get(override.user_id) || new Set<string>();
      granted.add(code);
      grantedByUser.set(override.user_id, granted);
    }
  }

  const eligible = new Set<number>();
  for (const userId of activeUserIds) {
    const granted = grantedByUser.get(userId);
    if (!granted || granted.size === 0) continue;
    const denied = deniedByUser.get(userId);
    if ([...granted].some((code) => !denied?.has(code))) {
      eligible.add(userId);
    }
  }
  return eligible;
};

export const userHasEffectiveTenantPermissionAtScope = async (
  client: RbacClient,
  organizationId: number,
  userId: number,
  permissionCodes: readonly string[],
  orgUnitId: number | null
): Promise<boolean> => {
  const matched = await filterUsersWithEffectiveTenantPermissionAtScope(
    client,
    organizationId,
    [userId],
    permissionCodes,
    orgUnitId
  );
  return matched.has(userId);
};

export { getUserRoleAssignments };
