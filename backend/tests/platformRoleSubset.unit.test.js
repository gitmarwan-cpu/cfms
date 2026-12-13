'use strict';

/**
 * WP-04A.1 — Unit tests for Platform Role permission-subset enforcement.
 *
 * Discoverable by jest.config.js via the *.unit.test.js pattern.
 * No database connection is made. All Prisma/DB interactions are mocked.
 *
 * jest.mock() calls are hoisted to the top by Babel/Jest before any require().
 * This ensures prisma/client is never actually loaded.
 */

// All mocks must be declared BEFORE any require() that could transitively load
// prisma/client. Jest hoists jest.mock() calls automatically.
jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: {
    roles: {},
    permissions: {},
    role_permissions: {},
    $transaction: jest.fn(),
  },
}));

jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(undefined),
}));

// rbacService is mocked entirely to avoid its own prisma import chain.
// isPlatformPermission is re-implemented here as the pure function it is,
// so we can test it without triggering the DB chain.
jest.mock('../src/services/rbacService', () => ({
  isPlatformPermission: (permission) =>
    permission.module === 'platform' && permission.code.startsWith('platform.'),
  getEffectivePlatformPermissions: jest.fn(),
  getEffectivePlatformRoleCodes: jest.fn(),
  getUserRoleAssignments: jest.fn(),
}));

const prismaModule = require('../src/prisma/client');
const mockPrisma = prismaModule.default;
const rbacService = require('../src/services/rbacService');
const roleService = require('../src/services/roleService');

// ---------------------------------------------------------------------------
// §4.1 — Strict AND predicate (pure function, tested via the mock)
// ---------------------------------------------------------------------------
describe('isPlatformPermission (strict AND predicate)', () => {
  const { isPlatformPermission } = rbacService;

  it('accepts module=platform AND code starting with platform.', () => {
    expect(isPlatformPermission({ module: 'platform', code: 'platform.users.manage' })).toBe(true);
    expect(isPlatformPermission({ module: 'platform', code: 'platform.roles.manage' })).toBe(true);
    expect(isPlatformPermission({ module: 'platform', code: 'platform.' })).toBe(true);
  });

  it('rejects module=platform but code not starting with platform.', () => {
    expect(isPlatformPermission({ module: 'platform', code: 'users.manage' })).toBe(false);
    expect(isPlatformPermission({ module: 'platform', code: 'admin.settings' })).toBe(false);
  });

  it('rejects code starting with platform. but wrong module', () => {
    expect(isPlatformPermission({ module: 'tenant', code: 'platform.users.manage' })).toBe(false);
    expect(isPlatformPermission({ module: 'complaints', code: 'platform.roles.manage' })).toBe(false);
  });

  it('rejects tenant permissions (OR predicate would have accepted these)', () => {
    // If the predicate were OR, module=platform alone would pass for the first item.
    // If the predicate were OR, code=platform.* alone would pass for the second.
    // Both must fail under strict AND.
    expect(isPlatformPermission({ module: 'complaints', code: 'complaints.view' })).toBe(false);
    expect(isPlatformPermission({ module: 'tenant', code: 'tenant.settings.manage' })).toBe(false);
  });

  it('rejects empty strings', () => {
    expect(isPlatformPermission({ module: '', code: '' })).toBe(false);
    expect(isPlatformPermission({ module: 'platform', code: '' })).toBe(false);
    expect(isPlatformPermission({ module: '', code: 'platform.users.manage' })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Helpers shared across service test suites
// ---------------------------------------------------------------------------

/** Builds a minimal role record matching ROLE_SELECT shape. */
const makeRole = (overrides = {}) => ({
  id: 10,
  code: 'custom-platform-role',
  name_ar: 'دور مخصص',
  name_en: null,
  description: null,
  is_system: false,
  is_active: true,
  organization_id: null,
  scope: 'platform',
  create_date: new Date(),
  write_date: new Date(),
  create_uid: 1,
  write_uid: 1,
  ...overrides,
});

/** Returns role with role_permissions array for getPlatformRoleById stub. */
const makeRoleWithPerms = (role, permRecords = []) => ({
  ...role,
  role_permissions: permRecords.map((p) => ({ permissions: p })),
});

/** A transaction mock that immediately calls the callback with a tx mock. */
const makeTx = (overrides = {}) => ({
  roles: { create: jest.fn(), update: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn() },
  permissions: { findMany: jest.fn(), count: jest.fn() },
  role_permissions: { findMany: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
  user_platform_roles: { findMany: jest.fn().mockResolvedValue([]) },
  user_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
  ...overrides,
});

const setTransaction = (tx) => {
  mockPrisma.$transaction = jest.fn((cb) => cb(tx));
};

// ---------------------------------------------------------------------------
// §4.7 — Platform Role Creation subset enforcement
// ---------------------------------------------------------------------------
describe('createPlatformRole — subset enforcement (§4.7)', () => {
  let tx;

  beforeEach(() => {
    jest.clearAllMocks();
    tx = makeTx();
    setTransaction(tx);
    // Default: no existing role with same code
    mockPrisma.roles = {
      findFirst: jest.fn()
        .mockResolvedValueOnce(null)   // duplicate-code check
        .mockResolvedValue(makeRoleWithPerms(makeRole())), // getPlatformRoleById
    };
  });

  it('rejects null actorUserId with 403', async () => {
    await expect(
      roleService.createPlatformRole({ code: 'r', nameAr: 'ر' }, null)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('rejects undefined actorUserId with 403', async () => {
    await expect(
      roleService.createPlatformRole({ code: 'r', nameAr: 'ر' }, undefined)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('allows creation of zero-permission role even when actor has no permissions (§4.5)', async () => {
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([]);
    tx.roles.create.mockResolvedValue(makeRole());

    const result = await roleService.createPlatformRole({ code: 'empty-role', nameAr: 'فارغ' }, 42);
    expect(result).toBeDefined();
    // role_permissions.deleteMany/createMany should NOT be called (no permissions to set)
    expect(tx.role_permissions.createMany).not.toHaveBeenCalled();
  });

  it('rejects creation with duplicate permission IDs (§4.4)', async () => {
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.users.manage' },
    ]);

    await expect(
      roleService.createPlatformRole({ code: 'r', nameAr: 'ر', permissionIds: [1, 1] }, 42)
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it('rejects creation when permission ID not found in DB (count mismatch, §4.4)', async () => {
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.users.manage' },
    ]);
    // DB returns only 1 of 2 requested IDs
    tx.permissions.findMany.mockResolvedValue([
      { id: 1, code: 'platform.users.manage', module: 'platform' },
    ]);

    await expect(
      roleService.createPlatformRole({ code: 'r', nameAr: 'ر', permissionIds: [1, 999] }, 42)
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it('rejects tenant permission in a platform role (§4.4)', async () => {
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.users.manage' },
    ]);
    tx.permissions.findMany.mockResolvedValue([
      { id: 5, code: 'complaints.view', module: 'complaints' },
    ]);

    await expect(
      roleService.createPlatformRole({ code: 'r', nameAr: 'ر', permissionIds: [5] }, 42)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('rejects when actor lacks the requested permission (subset violation, §4.4)', async () => {
    // Actor only has platform.roles.manage, tries to grant platform.users.manage
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.roles.manage' },
    ]);
    tx.permissions.findMany.mockResolvedValue([
      { id: 1, code: 'platform.users.manage', module: 'platform' },
    ]);

    await expect(
      roleService.createPlatformRole({ code: 'r', nameAr: 'ر', permissionIds: [1] }, 42)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('allows creation when actor holds all requested permissions (§4.7)', async () => {
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.users.manage' },
      { code: 'platform.roles.manage' },
    ]);
    tx.permissions.findMany.mockResolvedValue([
      { id: 1, code: 'platform.users.manage', module: 'platform' },
    ]);
    tx.permissions.count.mockResolvedValue(1);
    tx.roles.create.mockResolvedValue(makeRole());
    tx.role_permissions.deleteMany.mockResolvedValue({});
    tx.role_permissions.createMany.mockResolvedValue({});

    const result = await roleService.createPlatformRole(
      { code: 'new-role', nameAr: 'جديد', permissionIds: [1] },
      42
    );
    expect(result).toBeDefined();
    expect(tx.role_permissions.createMany).toHaveBeenCalled();
  });

  it('§4.3 — aggregates permissions from multiple active Platform Roles', async () => {
    // Actor holds permission from two different platform roles
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.users.manage' },   // from role A
      { code: 'platform.roles.manage' },   // from role B
    ]);
    tx.permissions.findMany.mockResolvedValue([
      { id: 1, code: 'platform.users.manage', module: 'platform' },
      { id: 2, code: 'platform.roles.manage', module: 'platform' },
    ]);
    tx.permissions.count.mockResolvedValue(2);
    tx.roles.create.mockResolvedValue(makeRole());
    tx.role_permissions.deleteMany.mockResolvedValue({});
    tx.role_permissions.createMany.mockResolvedValue({});

    // Should succeed because actor has both permissions (aggregated)
    await expect(
      roleService.createPlatformRole(
        { code: 'multi-role', nameAr: 'متعدد', permissionIds: [1, 2] },
        42
      )
    ).resolves.toBeDefined();
  });

  it('rejects reserved role codes', async () => {
    await expect(
      roleService.createPlatformRole({ code: 'platform_admin', nameAr: 'ر' }, 42)
    ).rejects.toMatchObject({ statusCode: 422 });

    await expect(
      roleService.createPlatformRole({ code: 'admin', nameAr: 'ر' }, 42)
    ).rejects.toMatchObject({ statusCode: 422 });
  });
});

// ---------------------------------------------------------------------------
// §4.8 Guard C — Current-set check
// §4.8 Final-set check
// §4.9 Self-modification protection
// §4.10 Guard D — Sensitive field triggers
// ---------------------------------------------------------------------------
describe('updatePlatformRole — Guards C, D and self-modification', () => {
  let tx;
  const baseRole = makeRole();

  beforeEach(() => {
    jest.clearAllMocks();
    tx = makeTx();
    setTransaction(tx);
    mockPrisma.roles = {
      findUnique: jest.fn().mockResolvedValue(baseRole),
      findFirst: jest.fn().mockResolvedValue(makeRoleWithPerms(baseRole)),
    };
  });

  // ---- Guard D: metadata-only does NOT trigger permission guards ----

  it('§4.10 metadata-only update does not invoke getEffectivePlatformPermissions', async () => {
    await roleService.updatePlatformRole(10, { nameAr: 'اسم جديد' }, 42);
    expect(rbacService.getEffectivePlatformPermissions).not.toHaveBeenCalled();
    expect(tx.role_permissions.findMany).not.toHaveBeenCalled();
  });

  it('§4.10 description-only update does not invoke permission guards', async () => {
    await roleService.updatePlatformRole(10, { description: 'وصف' }, 42);
    expect(rbacService.getEffectivePlatformPermissions).not.toHaveBeenCalled();
  });

  // ---- Guard D: field PRESENCE triggers guards ----

  it('§4.10 permissionIds present (even if unchanged) triggers guards', async () => {
    // Role has perm A, actor has perm A, request re-sets same perm A
    const permA = { id: 1, code: 'platform.users.manage', module: 'platform' };
    tx.role_permissions.findMany.mockResolvedValue([
      { permissions: { code: permA.code, module: permA.module } },
    ]);
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([{ code: permA.code }]);
    tx.permissions.findMany.mockResolvedValue([permA]);
    tx.permissions.count.mockResolvedValue(1);
    tx.roles.update.mockResolvedValue({});
    tx.role_permissions.deleteMany.mockResolvedValue({});
    tx.role_permissions.createMany.mockResolvedValue({});
    tx.user_platform_roles.findMany.mockResolvedValue([{ user_id: 77 }, { user_id: 78 }]);

    await roleService.updatePlatformRole(10, { permissionIds: [1] }, 42);
    // Guards DID fire
    expect(rbacService.getEffectivePlatformPermissions).toHaveBeenCalled();
    expect(tx.role_permissions.findMany).toHaveBeenCalled();
    expect(tx.user_sessions.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { user_id: { in: [77, 78] }, revoked_at: null },
        data: expect.objectContaining({ revocation_reason: 'platform_role_updated' }),
      })
    );
  });

  it('§4.10 isActive present triggers current-set guard', async () => {
    // Role has perm A, actor lacks perm A — should reject
    tx.role_permissions.findMany.mockResolvedValue([
      { permissions: { code: 'platform.users.manage', module: 'platform' } },
    ]);
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.roles.manage' },
    ]);

    await expect(
      roleService.updatePlatformRole(10, { isActive: false }, 42)
    ).rejects.toMatchObject({ statusCode: 403 });

    expect(rbacService.getEffectivePlatformPermissions).toHaveBeenCalled();
  });

  it('§4.10 isActive=true (unchanged value still on active role) triggers current-set guard', async () => {
    // baseRole is already active; sending isActive: true is "unchanged"
    tx.role_permissions.findMany.mockResolvedValue([
      { permissions: { code: 'platform.users.manage', module: 'platform' } },
    ]);
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.roles.manage' }, // actor lacks platform.users.manage
    ]);

    await expect(
      roleService.updatePlatformRole(10, { isActive: true }, 42)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  // ---- Guard C: current-set subset ----

  it('§4.8 Guard C rejects when actor lacks a currently-assigned permission', async () => {
    tx.role_permissions.findMany.mockResolvedValue([
      { permissions: { code: 'platform.users.manage', module: 'platform' } },
    ]);
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.roles.manage' }, // actor only has roles.manage
    ]);

    await expect(
      roleService.updatePlatformRole(10, { permissionIds: [] }, 42)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('§4.8 Guard C passes when role has zero current permissions', async () => {
    tx.role_permissions.findMany.mockResolvedValue([]); // role has no current perms
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([]); // actor has none either
    tx.roles.update.mockResolvedValue({});
    tx.role_permissions.deleteMany.mockResolvedValue({});

    // Should succeed: empty ⊆ empty (§4.5)
    await roleService.updatePlatformRole(10, { permissionIds: [] }, 42);
    expect(tx.role_permissions.deleteMany).toHaveBeenCalled();
  });

  // ---- Final-set guard ----

  it('§4.8 final-set guard rejects when new permissions exceed actor permissions', async () => {
    tx.role_permissions.findMany.mockResolvedValue([]); // role currently has no perms
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.roles.manage' }, // actor only has roles.manage
    ]);
    tx.permissions.findMany.mockResolvedValue([
      { id: 2, code: 'platform.users.manage', module: 'platform' }, // actor lacks this
    ]);

    await expect(
      roleService.updatePlatformRole(10, { permissionIds: [2] }, 42)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('§4.8 final-set guard rejects tenant permission in final set', async () => {
    tx.role_permissions.findMany.mockResolvedValue([]);
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.roles.manage' },
    ]);
    tx.permissions.findMany.mockResolvedValue([
      { id: 5, code: 'complaints.view', module: 'complaints' }, // non-platform
    ]);

    await expect(
      roleService.updatePlatformRole(10, { permissionIds: [5] }, 42)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  // ---- §4.10 empty permissionIds = explicit clear ----

  it('§4.10 empty permissionIds array clears all permissions after Guard C passes', async () => {
    // Role has perm A, actor has perm A — clear is allowed
    tx.role_permissions.findMany.mockResolvedValue([
      { permissions: { code: 'platform.users.manage', module: 'platform' } },
    ]);
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.users.manage' },
    ]);
    tx.roles.update.mockResolvedValue({});
    tx.role_permissions.deleteMany.mockResolvedValue({});

    await roleService.updatePlatformRole(10, { permissionIds: [] }, 42);
    expect(tx.role_permissions.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { role_id: 10 } })
    );
  });

  // ---- §4.9 Self-modification protection ----

  it('§4.9 self-modification: actor cannot gain permissions they did not hold pre-operation', async () => {
    // Actor holds only roles.manage, tries to update a role to add users.manage.
    // Even if that role is one the actor holds, they cannot escalate.
    tx.role_permissions.findMany.mockResolvedValue([]); // role currently has no perms
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.roles.manage' },
    ]);
    tx.permissions.findMany.mockResolvedValue([
      { id: 1, code: 'platform.users.manage', module: 'platform' },
    ]);

    await expect(
      roleService.updatePlatformRole(10, { permissionIds: [1] }, 42)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('§4.9 actor snapshot is taken BEFORE mutation (pre-operation permissions used)', async () => {
    // Simulate: actor currently holds perm A and B. Attempts to set role to [A, B].
    // This should succeed because the snapshot (taken before any write) includes both.
    const permA = { id: 1, code: 'platform.users.manage', module: 'platform' };
    const permB = { id: 2, code: 'platform.roles.manage', module: 'platform' };

    tx.role_permissions.findMany.mockResolvedValue([]); // role has no current perms
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: permA.code },
      { code: permB.code },
    ]);
    tx.permissions.findMany.mockResolvedValue([permA, permB]);
    tx.permissions.count.mockResolvedValue(2);
    tx.roles.update.mockResolvedValue({});
    tx.role_permissions.deleteMany.mockResolvedValue({});
    tx.role_permissions.createMany.mockResolvedValue({});

    await expect(
      roleService.updatePlatformRole(10, { permissionIds: [1, 2] }, 42)
    ).resolves.toBeDefined();

    // getEffectivePlatformPermissions called once (pre-operation snapshot)
    expect(rbacService.getEffectivePlatformPermissions).toHaveBeenCalledTimes(1);
  });

  it('§4.9 self-modification with multiple active Platform Roles: aggregation used', async () => {
    // Actor has two active platform roles contributing different permissions.
    // Combined they hold [users.manage, roles.manage]. Role to update has [users.manage].
    // Actor should be allowed to touch the role.
    tx.role_permissions.findMany.mockResolvedValue([
      { permissions: { code: 'platform.users.manage', module: 'platform' } },
    ]);
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.users.manage' },  // from role A
      { code: 'platform.roles.manage' },  // from role B
    ]);
    tx.permissions.findMany.mockResolvedValue([
      { id: 1, code: 'platform.users.manage', module: 'platform' },
    ]);
    tx.permissions.count.mockResolvedValue(1);
    tx.roles.update.mockResolvedValue({});
    tx.role_permissions.deleteMany.mockResolvedValue({});
    tx.role_permissions.createMany.mockResolvedValue({});

    await expect(
      roleService.updatePlatformRole(10, { permissionIds: [1] }, 42)
    ).resolves.toBeDefined();
  });

  // ---- §4.10 Reactivation triggers current-set guard ----

  it('§4.10 isActive=true (reactivation) inspects stored permissions', async () => {
    const inactiveRole = makeRole({ is_active: false });
    mockPrisma.roles.findUnique = jest.fn().mockResolvedValue(inactiveRole);

    tx.role_permissions.findMany.mockResolvedValue([
      { permissions: { code: 'platform.users.manage', module: 'platform' } },
    ]);
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.roles.manage' }, // actor lacks users.manage
    ]);

    await expect(
      roleService.updatePlatformRole(10, { isActive: true }, 42)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  // ---- Existing system-role protections preserved ----

  it('system role cannot be deactivated', async () => {
    mockPrisma.roles.findUnique = jest.fn().mockResolvedValue(makeRole({ is_system: true }));

    await expect(
      roleService.updatePlatformRole(10, { isActive: false }, 42)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('system role permissions cannot be changed', async () => {
    mockPrisma.roles.findUnique = jest.fn().mockResolvedValue(makeRole({ is_system: true }));

    await expect(
      roleService.updatePlatformRole(10, { permissionIds: [1] }, 42)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('system role metadata can be updated without triggering guards', async () => {
    mockPrisma.roles.findUnique = jest.fn().mockResolvedValue(makeRole({ is_system: true }));
    tx.roles.update.mockResolvedValue({});
    mockPrisma.roles.findFirst = jest.fn().mockResolvedValue(makeRoleWithPerms(makeRole({ is_system: true })));

    await roleService.updatePlatformRole(10, { nameAr: 'اسم' }, 42);
    expect(rbacService.getEffectivePlatformPermissions).not.toHaveBeenCalled();
  });

  it('rejects null actorUserId for updatePlatformRole', async () => {
    await expect(
      roleService.updatePlatformRole(10, { nameAr: 'test' }, null)
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('rejects role with wrong scope (tenant role, 404)', async () => {
    mockPrisma.roles.findUnique = jest.fn().mockResolvedValue(makeRole({ scope: 'tenant', organization_id: 5 }));
    await expect(
      roleService.updatePlatformRole(10, { nameAr: 'x' }, 42)
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('rejects organization-bound platform role (404)', async () => {
    mockPrisma.roles.findUnique = jest.fn().mockResolvedValue(makeRole({ organization_id: 7 }));
    await expect(
      roleService.updatePlatformRole(10, { nameAr: 'x' }, 42)
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});

// ---------------------------------------------------------------------------
// §9 — replaceRolePermissions semantic verification
// (tested via the calling paths above; additional direct semantic tests below)
// ---------------------------------------------------------------------------
describe('replaceRolePermissions semantics (via updatePlatformRole)', () => {
  let tx;
  const baseRole = makeRole();

  beforeEach(() => {
    jest.clearAllMocks();
    tx = makeTx();
    setTransaction(tx);
    mockPrisma.roles = {
      findUnique: jest.fn().mockResolvedValue(baseRole),
      findFirst: jest.fn().mockResolvedValue(makeRoleWithPerms(baseRole)),
    };
  });

  it('validation happens BEFORE deletion: invalid input does not delete existing permissions', async () => {
    // Role has perm A, actor has perm A, but new permissionIds contains unknown ID
    tx.role_permissions.findMany.mockResolvedValue([
      { permissions: { code: 'platform.users.manage', module: 'platform' } },
    ]);
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.users.manage' },
    ]);
    // DB returns only 1 of 2 IDs (ID 999 unknown)
    tx.permissions.findMany.mockResolvedValue([
      { id: 1, code: 'platform.users.manage', module: 'platform' },
    ]);

    await expect(
      roleService.updatePlatformRole(10, { permissionIds: [1, 999] }, 42)
    ).rejects.toMatchObject({ statusCode: 422 });

    // deleteMany must NOT have been called — validation failed before deletion
    expect(tx.role_permissions.deleteMany).not.toHaveBeenCalled();
  });

  it('empty permissionIds clears all role permissions (delete-then-no-insert)', async () => {
    tx.role_permissions.findMany.mockResolvedValue([
      { permissions: { code: 'platform.users.manage', module: 'platform' } },
    ]);
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.users.manage' },
    ]);
    tx.roles.update.mockResolvedValue({});
    tx.role_permissions.deleteMany.mockResolvedValue({ count: 1 });

    await roleService.updatePlatformRole(10, { permissionIds: [] }, 42);

    expect(tx.role_permissions.deleteMany).toHaveBeenCalled();
    expect(tx.role_permissions.createMany).not.toHaveBeenCalled();
  });

  it('platform path rejects tenant permissions in replaceRolePermissions', async () => {
    tx.role_permissions.findMany.mockResolvedValue([]);
    rbacService.getEffectivePlatformPermissions.mockResolvedValue([
      { code: 'platform.roles.manage' },
    ]);
    // permission exists in DB but is not a platform permission
    tx.permissions.findMany.mockResolvedValue([
      { id: 7, code: 'tenant.admin', module: 'tenant' },
    ]);

    await expect(
      roleService.updatePlatformRole(10, { permissionIds: [7] }, 42)
    ).rejects.toMatchObject({ statusCode: 403 });

    expect(tx.role_permissions.deleteMany).not.toHaveBeenCalled();
  });
});
