'use strict';

const {
  FixtureCleanupBlockedError,
  createPlatformAdminFixtureRegistry,
} = require('./platformAdminFixtureRegistry');

const createMockClients = ({
  initialUsers = [],
  initialOrgs = [],
  initialUos = [],
  initialUrs = [],
  initialUprs = [],
  initialAudits = [],
} = {}) => {
  const ops = [];
  const state = {
    users: new Map(initialUsers.map((r) => [r.id, { ...r }])),
    organizations: new Map(initialOrgs.map((r) => [r.id, { ...r }])),
    user_organizations: new Map(initialUos.map((r) => [r.id, { ...r }])),
    user_roles: new Map(initialUrs.map((r) => [r.id, { ...r }])),
    user_platform_roles: new Map(initialUprs.map((r) => [r.id, { ...r }])),
    audit_logs: new Map(initialAudits.map((r) => [r.id, { ...r }])),
    rlsMode: '',
    currentOrgId: null,
  };

  const makeTx = (roleName) => ({
    $executeRaw: jest.fn(async (strings, ...values) => {
      const sql = strings.join('?');
      if (sql.includes("'platform_admin'")) {
        state.rlsMode = 'platform_admin';
        state.currentOrgId = null;
      } else if (sql.includes("'tenant'")) {
        state.rlsMode = 'tenant';
        state.currentOrgId = Number(values[0]);
      }
      return 1;
    }),
    users: {
      findMany: jest.fn(async ({ where }) => {
        return Array.from(state.users.values()).filter((u) => {
          if (where?.id?.notIn && where.id.notIn.includes(u.id)) return false;
          if (where?.is_super_admin !== undefined && u.is_super_admin !== where.is_super_admin) return false;
          if (where?.is_active !== undefined && u.is_active !== where.is_active) return false;
          return true;
        });
      }),
      count: jest.fn(async ({ where }) => {
        return Array.from(state.users.values()).filter((u) => {
          if (where?.id?.notIn && where.id.notIn.includes(u.id)) return false;
          if (where?.is_active !== undefined && u.is_active !== where.is_active) return false;
          if (where?.is_super_admin !== undefined && u.is_super_admin !== where.is_super_admin) return false;
          return true;
        }).length;
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        let count = 0;
        for (const u of state.users.values()) {
          if (where?.id?.notIn && where.id.notIn.includes(u.id)) continue;
          if (where?.id?.in && !where.id.in.includes(u.id)) continue;
          if (typeof where?.id === 'number' && u.id !== where.id) continue;
          if (where?.is_super_admin !== undefined && u.is_super_admin !== where.is_super_admin) continue;
          if (where?.is_active !== undefined && u.is_active !== where.is_active) continue;
          if (where?.OR && !where.OR.some((c) => (c.is_active !== undefined && u.is_active === c.is_active) || (c.is_super_admin !== undefined && u.is_super_admin === c.is_super_admin))) continue;
          Object.assign(u, data);
          count += 1;
        }
        ops.push({ role: roleName, op: 'users.updateMany', count, data });
        return { count };
      }),
      deleteMany: jest.fn(async ({ where }) => {
        const ids = where?.id?.in || [];
        let count = 0;
        for (const id of ids) {
          if (!state.users.has(id)) continue;
          const pinnedAudit = Array.from(state.audit_logs.values()).find((a) => a.actor_user_id === id);
          if (pinnedAudit) {
            throw new Error('AUDIT_LOG_IMMUTABLE: audit_logs records are append-only and cannot be updated');
          }
          state.users.delete(id);
          for (const [uoId, uo] of state.user_organizations) {
            if (uo.user_id === id) state.user_organizations.delete(uoId);
          }
          count += 1;
        }
        ops.push({ role: roleName, op: 'users.deleteMany', ids: [...ids], count });
        return { count };
      }),
    },
    organizations: {
      deleteMany: jest.fn(async ({ where }) => {
        const ids = where?.id?.in || [];
        let count = 0;
        for (const id of ids) {
          if (!state.organizations.has(id)) continue;
          const pinnedAudit = Array.from(state.audit_logs.values()).find((a) => a.organization_id === id);
          if (pinnedAudit) {
            throw new Error('AUDIT_LOG_IMMUTABLE: audit_logs records are append-only and cannot be updated');
          }
          state.organizations.delete(id);
          for (const [uoId, uo] of state.user_organizations) {
            if (uo.organization_id === id) state.user_organizations.delete(uoId);
          }
          count += 1;
        }
        ops.push({ role: roleName, op: 'organizations.deleteMany', ids: [...ids], count });
        return { count };
      }),
    },
    user_platform_roles: {
      findMany: jest.fn(async ({ where }) => Array.from(state.user_platform_roles.values()).filter((r) => where.user_id.in.includes(r.user_id))),
      deleteMany: jest.fn(async ({ where }) => {
        const ids = where?.id?.in || [];
        let count = 0;
        for (const id of ids) {
          if (state.user_platform_roles.delete(id)) count += 1;
        }
        ops.push({ role: roleName, op: 'user_platform_roles.deleteMany', ids: [...ids], count });
        return { count };
      }),
    },
    user_roles: {
      findMany: jest.fn(async ({ where }) => Array.from(state.user_roles.values()).filter((r) =>
        where.OR.some((c) => (c.user_id && c.user_id.in.includes(r.user_id)) || (c.organization_id && c.organization_id.in.includes(r.organization_id)))
      )),
      deleteMany: jest.fn(async ({ where }) => {
        const ids = where?.id?.in || [];
        let count = 0;
        for (const id of ids) {
          if (state.user_roles.delete(id)) count += 1;
        }
        ops.push({ role: roleName, op: 'user_roles.deleteMany', ids: [...ids], count });
        return { count };
      }),
    },
    user_organizations: {
      findMany: jest.fn(async ({ where }) => Array.from(state.user_organizations.values()).filter((r) =>
        where.OR.some((c) => (c.user_id && c.user_id.in.includes(r.user_id)) || (c.organization_id && c.organization_id.in.includes(r.organization_id)))
      )),
    },
    audit_logs: {
      findMany: jest.fn(async ({ where }) => {
        return Array.from(state.audit_logs.values()).filter((r) => {
          if (state.rlsMode === 'platform_admin') {
            const visible = r.organization_id === null || r.source === 'platform';
            if (!visible) return false;
          } else if (state.rlsMode === 'tenant') {
            if (r.organization_id !== state.currentOrgId) return false;
          } else {
            return false;
          }
          if (where?.organization_id !== undefined) return r.organization_id === where.organization_id;
          if (where?.OR) {
            return where.OR.some((c) =>
              (c.actor_user_id && c.actor_user_id.in.includes(r.actor_user_id))
              || (c.organization_id && c.organization_id.in.includes(r.organization_id))
            );
          }
          return true;
        });
      }),
      deleteMany: jest.fn(async () => {
        throw new Error('FORBIDDEN: audit_logs.deleteMany must never be invoked');
      }),
    },
  });

  const makeClient = (roleName) => ({
    $transaction: jest.fn(async (cb) => cb(makeTx(roleName))),
  });

  return {
    ops,
    state,
    applicationClient: makeClient('cfms_app'),
    cleanupClient: makeClient('cfms_test_admin'),
  };
};

describe('platformAdminFixtureRegistry — audit-safe & ordered exact-ID lifecycle', () => {
  it('restores pre-existing active Super Admins before deactivating/deleting non-audit fixtures idempotently without touching audit_logs', async () => {
    const registry = createPlatformAdminFixtureRegistry();
    const { ops, state, applicationClient, cleanupClient } = createMockClients({
      initialUsers: [
        { id: 10, is_active: true, is_super_admin: true, email: 'pre-existing@cfms.local' },
        { id: 101, is_active: true, is_super_admin: true, email: 'test-sa@cfms.local' },
        { id: 102, is_active: true, is_super_admin: false, email: 'test-tenant@cfms.local' },
      ],
      initialOrgs: [
        { id: 5, legal_name: 'Pre-existing Org' },
        { id: 50, legal_name: 'Test Org' },
      ],
      initialUos: [{ id: 201, user_id: 102, organization_id: 50 }],
      initialUrs: [{ id: 301, user_id: 102, organization_id: 50 }],
      initialUprs: [{ id: 401, user_id: 102 }],
      initialAudits: [],
    });

    registry.registerUser({ id: 101 });
    registry.registerUser({ id: 102 });
    registry.registerOrganization({ id: 50 });

    await registry.snapshotAndIsolateSuperAdmins(applicationClient, [101]);
    expect(state.users.get(10)).toMatchObject({ is_active: false, is_super_admin: false });
    expect(registry.getSnapshot().restorableSuperAdminIds).toEqual([10]);

    const first = await registry.cleanup({ applicationClient, cleanupClient });
    expect(first).toEqual({
      restoredSuperAdmins: 1,
      deactivatedOwnedSuperAdmins: 2,
      deletedUserPlatformRoles: 1,
      deletedUserRoles: 1,
      deletedUsers: 2,
      deletedOrganizations: 1,
    });

    expect(state.users.get(10)).toMatchObject({ is_active: true, is_super_admin: true });
    expect(state.organizations.has(5)).toBe(true);
    expect(state.users.has(101)).toBe(false);
    expect(state.users.has(102)).toBe(false);
    expect(state.organizations.has(50)).toBe(false);
    expect(state.user_organizations.size).toBe(0);
    expect(state.user_roles.size).toBe(0);
    expect(state.user_platform_roles.size).toBe(0);

    expect(ops.map((o) => o.op)).toEqual([
      'users.updateMany', // snapshotAndIsolateSuperAdmins
      'users.updateMany', // restorePreExistingSuperAdmins
      'users.updateMany', // deactivateOwnedSuperAdmins
      'user_platform_roles.deleteMany',
      'user_roles.deleteMany',
      'users.deleteMany',
      'organizations.deleteMany',
    ]);

    // Second call is an idempotent no-op
    const second = await registry.cleanup({ applicationClient, cleanupClient });
    expect(second.deletedUsers).toBe(0);
    expect(second.restoredSuperAdmins).toBe(0);
  });

  it('preserves immutable platform and tenant audit_logs without deleting them, cleans unblocked records, restores pre-existing SAs, and fails closed', async () => {
    const registry = createPlatformAdminFixtureRegistry();
    const { ops, state, applicationClient, cleanupClient } = createMockClients({
      initialUsers: [
        { id: 10, is_active: true, is_super_admin: true, email: 'pre@cfms.local' },
        { id: 201, is_active: true, is_super_admin: true, email: 'actor-sa@cfms.local' },
        { id: 202, is_active: true, is_super_admin: true, email: 'clean-sa@cfms.local' },
        { id: 203, is_active: true, is_super_admin: false, email: 'tenant-actor@cfms.local' },
      ],
      initialOrgs: [
        { id: 60, legal_name: 'Audit-Pinned Org' },
        { id: 61, legal_name: 'Unblocked Org' },
      ],
      initialAudits: [
        { id: 701, actor_user_id: 201, organization_id: null, source: 'platform' },
        { id: 702, actor_user_id: 203, organization_id: 60, source: 'tenant' },
      ],
    });

    registry.registerUser({ id: 201 });
    registry.registerUser({ id: 202 });
    registry.registerUser({ id: 203 });
    registry.registerOrganization({ id: 60 });
    registry.registerOrganization({ id: 61 });

    await registry.snapshotAndIsolateSuperAdmins(applicationClient, [201, 202]);

    await expect(
      registry.cleanup({ applicationClient, cleanupClient })
    ).rejects.toMatchObject({
      name: 'FixtureCleanupBlockedError',
      code: 'AUDIT_LOG_CLEANUP_BLOCKED',
      details: {
        remainingAuditLogIds: [701, 702],
        remainingUserIds: [201, 203],
        remainingOrganizationIds: [60],
      },
    });

    // audit_logs.deleteMany was NEVER invoked
    expect(ops.some((o) => o.op === 'audit_logs.deleteMany')).toBe(false);
    expect(state.audit_logs.size).toBe(2);

    // Pre-existing SA restored; surviving pinned test SA deactivated; unblocked user & org deleted!
    expect(state.users.get(10)).toMatchObject({ is_active: true, is_super_admin: true });
    expect(state.users.get(201)).toMatchObject({ is_active: false, is_super_admin: false });
    expect(state.users.has(202)).toBe(false);
    expect(state.organizations.has(61)).toBe(false);
    expect(state.organizations.has(60)).toBe(true);
  });

  it('skips UPDATE demotion safely when no other active Super Admin exists (sole SA deleted cleanly via DELETE)', async () => {
    const registry = createPlatformAdminFixtureRegistry();
    const { state, applicationClient, cleanupClient } = createMockClients({
      initialUsers: [{ id: 301, is_active: true, is_super_admin: true, email: 'sole@cfms.local' }],
      initialAudits: [],
    });

    registry.registerUser({ id: 301 });
    const summary = await registry.cleanup({ applicationClient, cleanupClient });

    expect(summary.deactivatedOwnedSuperAdmins).toBe(0);
    expect(summary.deletedUsers).toBe(1);
    expect(state.users.size).toBe(0);
  });
});
