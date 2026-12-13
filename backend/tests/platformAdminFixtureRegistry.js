'use strict';

class FixtureCleanupBlockedError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'FixtureCleanupBlockedError';
    this.code = 'AUDIT_LOG_CLEANUP_BLOCKED';
    this.details = details;
  }
}

const normalizePositiveId = (value, label) => {
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid ${label} ID: ${String(value)}`);
  }
  return num;
};

/**
 * Exact-ID ownership registry and reversible cleanup coordinator for
 * platformAdminProtection.postgres.integration.test.js.
 *
 * Keeps shared postgresFixtureHarness.js parent-deletion safeguards intact
 * while ensuring all test-created rows and temporary active Super Admin
 * isolations are tracked by primary key and cleaned child-first.
 */
const createPlatformAdminFixtureRegistry = () => {
  const userIds = new Set();
  const organizationIds = new Set();
  const userOrganizationIds = new Set();
  const userRoleIds = new Set();
  const userPlatformRoleIds = new Set();
  const auditLogIds = new Set();
  const auditLogMeta = new Map();
  const restorableSuperAdmins = new Map();
  let cleanupInFlight = null;

  const registerUser = (user) => {
    if (user?.id !== undefined) userIds.add(normalizePositiveId(user.id, 'user'));
    return user;
  };

  const registerOrganization = (org) => {
    if (org?.id !== undefined) organizationIds.add(normalizePositiveId(org.id, 'organization'));
    return org;
  };

  const registerUserOrganization = (row) => {
    if (row?.id !== undefined) userOrganizationIds.add(normalizePositiveId(row.id, 'user_organization'));
    return row;
  };

  const registerUserRole = (row) => {
    if (row?.id !== undefined) userRoleIds.add(normalizePositiveId(row.id, 'user_role'));
    return row;
  };

  const registerUserPlatformRole = (row) => {
    if (row?.id !== undefined) userPlatformRoleIds.add(normalizePositiveId(row.id, 'user_platform_role'));
    return row;
  };

  const snapshotAndIsolateSuperAdmins = async (prisma, keepIds, timestampFn = () => new Date()) => {
    if (!Array.isArray(keepIds) || keepIds.length === 0) {
      throw new Error('isolateActiveSuperAdmins requires at least one active Super Admin ID');
    }
    const normalizedKeepIds = keepIds.map((id) => normalizePositiveId(id, 'keep user'));
    const excludedIds = Array.from(new Set([...normalizedKeepIds, ...userIds]));

    await prisma.$transaction(async (tx) => {
      const preExistingActive = await tx.users.findMany({
        where: {
          id: { notIn: excludedIds },
          is_super_admin: true,
          is_active: true,
        },
        select: { id: true, is_active: true, is_super_admin: true },
      });

      for (const existing of preExistingActive) {
        if (!restorableSuperAdmins.has(existing.id)) {
          restorableSuperAdmins.set(existing.id, {
            id: existing.id,
            is_active: existing.is_active,
            is_super_admin: existing.is_super_admin,
          });
        }
      }

      await tx.users.updateMany({
        where: {
          id: { notIn: normalizedKeepIds },
          is_super_admin: true,
          is_active: true,
        },
        data: {
          is_super_admin: false,
          is_active: false,
          write_date: timestampFn(),
        },
      });
    }, { isolationLevel: 'ReadCommitted' });
  };

  const collectOwnedChildren = async (applicationClient) => {
    const ownedUserList = Array.from(userIds);
    const ownedOrgList = Array.from(organizationIds);
    if (ownedUserList.length === 0 && ownedOrgList.length === 0) return;

    await applicationClient.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.rls_mode', 'platform_admin', true)`;

      if (ownedUserList.length > 0) {
        const uprRows = await tx.user_platform_roles.findMany({
          where: { user_id: { in: ownedUserList } },
          select: { id: true },
        });
        for (const row of uprRows) userPlatformRoleIds.add(normalizePositiveId(row.id, 'user_platform_role'));
      }

      const relFilter = [];
      if (ownedUserList.length > 0) relFilter.push({ user_id: { in: ownedUserList } });
      if (ownedOrgList.length > 0) relFilter.push({ organization_id: { in: ownedOrgList } });

      if (relFilter.length > 0) {
        const [urRows, uoRows] = await Promise.all([
          tx.user_roles.findMany({ where: { OR: relFilter }, select: { id: true } }),
          tx.user_organizations.findMany({ where: { OR: relFilter }, select: { id: true } }),
        ]);
        for (const row of urRows) userRoleIds.add(normalizePositiveId(row.id, 'user_role'));
        for (const row of uoRows) userOrganizationIds.add(normalizePositiveId(row.id, 'user_organization'));
      }

      const auditFilter = [];
      if (ownedUserList.length > 0) auditFilter.push({ actor_user_id: { in: ownedUserList } });
      if (ownedOrgList.length > 0) auditFilter.push({ organization_id: { in: ownedOrgList } });

      if (auditFilter.length > 0) {
        const platformAudits = await tx.audit_logs.findMany({
          where: { OR: auditFilter },
          select: { id: true, actor_user_id: true, organization_id: true },
        });
        for (const row of platformAudits) {
          const aid = Number(row.id);
          const actorId = row.actor_user_id !== null && row.actor_user_id !== undefined ? Number(row.actor_user_id) : null;
          const orgId = row.organization_id !== null && row.organization_id !== undefined ? Number(row.organization_id) : null;
          auditLogIds.add(aid);
          auditLogMeta.set(aid, {
            id: aid,
            actor_user_id: actorId,
            organization_id: orgId,
          });
        }
      }

      // Tenant-scoped audit_logs are hidden under app.rls_mode='platform_admin' when
      // metadata.source !== 'platform'. Query each owned org under tenant mode so
      // exact provenance IDs are never missed.
      for (const orgId of ownedOrgList) {
        await tx.$executeRaw`
          SELECT set_config('app.rls_mode', 'tenant', true),
                 set_config('app.current_organization_id', ${String(orgId)}, true)
        `;
        const tenantAudits = await tx.audit_logs.findMany({
          where: { organization_id: orgId },
          select: { id: true, actor_user_id: true, organization_id: true },
        });
        for (const row of tenantAudits) {
          const aid = Number(row.id);
          const actorId = row.actor_user_id !== null && row.actor_user_id !== undefined ? Number(row.actor_user_id) : null;
          const rowOrgId = row.organization_id !== null && row.organization_id !== undefined ? Number(row.organization_id) : null;
          auditLogIds.add(aid);
          auditLogMeta.set(aid, {
            id: aid,
            actor_user_id: actorId,
            organization_id: rowOrgId,
          });
        }
      }
    });
  };

  const restorePreExistingSuperAdmins = async (applicationClient) => {
    if (restorableSuperAdmins.size === 0) return 0;
    const entries = Array.from(restorableSuperAdmins.values());
    let restoredCount = 0;

    await applicationClient.$transaction(async (tx) => {
      for (const entry of entries) {
        await tx.users.updateMany({
          where: { id: entry.id },
          data: {
            is_active: entry.is_active,
            is_super_admin: entry.is_super_admin,
          },
        });
        restorableSuperAdmins.delete(entry.id);
        restoredCount += 1;
      }
    }, { isolationLevel: 'ReadCommitted' });

    return restoredCount;
  };

  const deactivateOwnedSuperAdmins = async (applicationClient) => {
    if (userIds.size === 0) return 0;
    const ownedUserList = Array.from(userIds);

    return applicationClient.$transaction(async (tx) => {
      const otherActiveCount = await tx.users.count({
        where: {
          id: { notIn: ownedUserList },
          is_active: true,
          is_super_admin: true,
        },
      });
      if (otherActiveCount === 0) {
        // Cannot demote/deactivate the sole remaining active SA via UPDATE because
        // users_last_active_super_admin_trg guards transitions when count drops to 0.
        return 0;
      }
      const res = await tx.users.updateMany({
        where: {
          id: { in: ownedUserList },
          OR: [{ is_active: true }, { is_super_admin: true }],
        },
        data: {
          is_active: false,
          is_super_admin: false,
        },
      });
      return res.count;
    }, { isolationLevel: 'ReadCommitted' });
  };

  const deleteOwnedAssignments = async (applicationClient) => {
    let uprDeleted = 0;
    let urDeleted = 0;
    const uprList = Array.from(userPlatformRoleIds);
    const urList = Array.from(userRoleIds);
    if (uprList.length === 0 && urList.length === 0) {
      return { uprDeleted, urDeleted };
    }

    await applicationClient.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.rls_mode', 'platform_admin', true)`;
      if (uprList.length > 0) {
        const res = await tx.user_platform_roles.deleteMany({
          where: { id: { in: uprList } },
        });
        uprDeleted = res.count;
        for (const id of uprList) userPlatformRoleIds.delete(id);
      }
      if (urList.length > 0) {
        const res = await tx.user_roles.deleteMany({
          where: { id: { in: urList } },
        });
        urDeleted = res.count;
        for (const id of urList) userRoleIds.delete(id);
      }
    });

    return { uprDeleted, urDeleted };
  };

  const runCleanupOnce = async ({ applicationClient, cleanupClient }) => {
    if (!applicationClient) throw new Error('applicationClient is required for fixture cleanup');
    if (!cleanupClient) throw new Error('cleanupClient is required for parent fixture cleanup');

    const summary = {
      restoredSuperAdmins: 0,
      deactivatedOwnedSuperAdmins: 0,
      deletedUserPlatformRoles: 0,
      deletedUserRoles: 0,
      deletedUsers: 0,
      deletedOrganizations: 0,
    };

    await collectOwnedChildren(applicationClient);
    summary.restoredSuperAdmins = await restorePreExistingSuperAdmins(applicationClient);
    summary.deactivatedOwnedSuperAdmins = await deactivateOwnedSuperAdmins(applicationClient);

    const assignmentResult = await deleteOwnedAssignments(applicationClient);
    summary.deletedUserPlatformRoles = assignmentResult.uprDeleted;
    summary.deletedUserRoles = assignmentResult.urDeleted;

    // Never issue DELETE against append-only audit_logs. Any test-created user or
    // organization referenced by audit_logs.actor_user_id / organization_id cannot
    // be deleted because ON DELETE SET NULL triggers AUDIT_LOG_IMMUTABLE.
    const blockedUserIds = new Set();
    const blockedOrgIds = new Set();
    for (const meta of auditLogMeta.values()) {
      if (meta.actor_user_id !== null && userIds.has(meta.actor_user_id)) {
        blockedUserIds.add(meta.actor_user_id);
      }
      if (meta.organization_id !== null && organizationIds.has(meta.organization_id)) {
        blockedOrgIds.add(meta.organization_id);
      }
    }

    const deletableUserIds = Array.from(userIds).filter((id) => !blockedUserIds.has(id));
    const deletableOrgIds = Array.from(organizationIds).filter((id) => !blockedOrgIds.has(id));

    if (deletableUserIds.length > 0 || deletableOrgIds.length > 0) {
      await cleanupClient.$transaction(async (tx) => {
        if (deletableUserIds.length > 0) {
          const res = await tx.users.deleteMany({
            where: { id: { in: deletableUserIds } },
          });
          summary.deletedUsers = res.count;
          for (const id of deletableUserIds) userIds.delete(id);
        }
        if (deletableOrgIds.length > 0) {
          const res = await tx.organizations.deleteMany({
            where: { id: { in: deletableOrgIds } },
          });
          summary.deletedOrganizations = res.count;
          for (const id of deletableOrgIds) organizationIds.delete(id);
        }
      });
    }

    if (auditLogIds.size > 0 || userIds.size > 0 || organizationIds.size > 0) {
      const details = {
        summary,
        remainingAuditLogIds: Array.from(auditLogIds).sort((a, b) => a - b),
        remainingUserIds: Array.from(userIds).sort((a, b) => a - b),
        remainingOrganizationIds: Array.from(organizationIds).sort((a, b) => a - b),
      };
      throw new FixtureCleanupBlockedError(
        `Owned integration fixture cleanup preserved ${details.remainingAuditLogIds.length} immutable audit_logs `
        + `and could not delete ${details.remainingUserIds.length} audit-pinned users and `
        + `${details.remainingOrganizationIds.length} audit-pinned organizations `
        + `(pre-existing Super Admins restored: ${summary.restoredSuperAdmins}; unblocked users/orgs deleted: `
        + `${summary.deletedUsers}/${summary.deletedOrganizations}).`,
        details
      );
    }

    userOrganizationIds.clear();
    return summary;
  };

  const cleanup = async (clients) => {
    if (cleanupInFlight) return cleanupInFlight;
    if (
      userIds.size === 0
      && organizationIds.size === 0
      && userOrganizationIds.size === 0
      && userRoleIds.size === 0
      && userPlatformRoleIds.size === 0
      && auditLogIds.size === 0
      && restorableSuperAdmins.size === 0
    ) {
      return {
        restoredSuperAdmins: 0,
        deactivatedOwnedSuperAdmins: 0,
        deletedUserPlatformRoles: 0,
        deletedUserRoles: 0,
        deletedUsers: 0,
        deletedOrganizations: 0,
      };
    }

    cleanupInFlight = runCleanupOnce(clients).finally(() => {
      cleanupInFlight = null;
    });
    return cleanupInFlight;
  };

  return {
    registerUser,
    registerOrganization,
    registerUserOrganization,
    registerUserRole,
    registerUserPlatformRole,
    snapshotAndIsolateSuperAdmins,
    cleanup,
    getSnapshot: () => ({
      userIds: Array.from(userIds),
      organizationIds: Array.from(organizationIds),
      userOrganizationIds: Array.from(userOrganizationIds),
      userRoleIds: Array.from(userRoleIds),
      userPlatformRoleIds: Array.from(userPlatformRoleIds),
      auditLogIds: Array.from(auditLogIds),
      restorableSuperAdminIds: Array.from(restorableSuperAdmins.keys()),
    }),
  };
};

module.exports = {
  FixtureCleanupBlockedError,
  createPlatformAdminFixtureRegistry,
};
