'use strict';

const mockPrisma = {
  users: { findUnique: jest.fn(), update: jest.fn() },
  roles: { findFirst: jest.fn() },
  organizations: { findUnique: jest.fn() },
  user_organizations: { findFirst: jest.fn() },
  user_roles: { findFirst: jest.fn() },
  $transaction: jest.fn(),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/notificationService', () => ({ createNotification: jest.fn() }));

const prisma = require('../src/prisma/client').default;
const membershipService = require('../src/services/membershipService.ts');
const userRoleService = require('../src/services/userRoleService.ts');

const now = new Date('2026-11-21T00:00:00.000Z');
const membershipRow = {
  id: 91,
  user_id: 55,
  organization_id: 7,
  is_primary: false,
  is_active: true,
  create_date: now,
  write_date: now,
  create_uid: 44,
  write_uid: 44,
  organizations: { id: 7, legal_name: 'Tenant Seven', short_name: 'T7' },
};
const roleRow = {
  id: 92,
  user_id: 55,
  role_id: 8,
  organization_id: 7,
  organization_node_id: null,
  create_date: now,
  write_date: now,
  create_uid: 44,
  write_uid: 44,
  roles: { id: 8, code: 'staff', name_ar: 'موظف', name_en: 'Staff', scope: 'tenant' },
  organization_node: null,
};

const createTransaction = () => ({
  $queryRaw: jest.fn().mockResolvedValue([{ id: 7 }]),
  audit_logs: { create: jest.fn().mockResolvedValue({ id: 1001 }) },
  users: { update: jest.fn(), findUnique: jest.fn() },
  user_organizations: {
    findFirst: jest.fn().mockResolvedValue(null),
    count: jest.fn().mockResolvedValue(1),
    create: jest.fn().mockResolvedValue(membershipRow),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  user_roles: {
    findFirst: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue(roleRow),
    update: jest.fn(),
  },
  roles: { findFirst: jest.fn() },
  organizations: { findFirst: jest.fn() },
  user_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
});

describe('audit origin metadata written by shared tenant services', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.users.findUnique.mockResolvedValue({ id: 55, full_name: 'Target User' });
    prisma.organizations.findUnique.mockResolvedValue({ legal_name: 'Tenant Seven' });
  });

  // ─── A.1 / A.4 — membership grant (new, not reactivation) ─────────────────

  it('writes platform source for a platform-originated membership grant and leaves the tenant default unmarked', async () => {
    const platformTx = createTransaction();
    prisma.$transaction.mockImplementation((callback) => callback(platformTx));

    await membershipService.addMembership(7, 44, 55, { origin: 'platform' });
    expect(platformTx.audit_logs.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        organization_id: 7,
        actor_user_id: 44,
        action: 'membership.granted',
        metadata: expect.objectContaining({ userId: 55, source: 'platform' }),
      }),
    }));

    const tenantTx = createTransaction();
    prisma.$transaction.mockImplementation((callback) => callback(tenantTx));
    await membershipService.addMembership(7, 44, 55);

    const tenantMetadata = tenantTx.audit_logs.create.mock.calls[0][0].data.metadata;
    expect(tenantMetadata).toMatchObject({ userId: 55, reactivated: false });
    expect(tenantMetadata.source).toBeUndefined();
  });

  // ─── A.1 — membership reactivation writes platform source ─────────────────

  it('writes platform source for a platform-originated membership reactivation and preserves existing metadata fields', async () => {
    // Set up the transaction so the existing-inactive-row branch fires:
    // user_organizations.findFirst returns an inactive existing row.
    const platformTx = createTransaction();
    const inactiveRow = {
      id: 91,
      user_id: 55,
      organization_id: 7,
      is_active: false,
      is_primary: false,
    };
    // findFirst returns inactive membership → reactivation path
    platformTx.user_organizations.findFirst.mockResolvedValue(inactiveRow);
    // count of other active memberships → 1 (user has another active, so not the only one;
    // shouldBecomePrimary = false when otherActiveCount > 0)
    platformTx.user_organizations.count.mockResolvedValue(1);
    // update returns the reactivated membership row
    platformTx.user_organizations.update.mockResolvedValue({
      ...membershipRow,
      is_active: true,
      is_primary: false,
    });

    prisma.$transaction.mockImplementation((callback) => callback(platformTx));

    await membershipService.addMembership(7, 44, 55, { origin: 'platform' });

    expect(platformTx.audit_logs.create).toHaveBeenCalledOnce
      ? expect(platformTx.audit_logs.create).toHaveBeenCalledOnce()
      : expect(platformTx.audit_logs.create).toHaveBeenCalledTimes(1);

    const auditCall = platformTx.audit_logs.create.mock.calls[0][0];
    expect(auditCall.data.action).toBe('membership.granted');
    expect(auditCall.data.organization_id).toBe(7);
    expect(auditCall.data.actor_user_id).toBe(44);

    // Platform source must be present
    expect(auditCall.data.metadata).toMatchObject({
      userId: 55,
      reactivated: true,
      source: 'platform',
    });

    // ─── Tenant-originated reactivation must NOT receive platform source ───

    const tenantTx = createTransaction();
    tenantTx.user_organizations.findFirst.mockResolvedValue(inactiveRow);
    tenantTx.user_organizations.count.mockResolvedValue(1);
    tenantTx.user_organizations.update.mockResolvedValue({
      ...membershipRow,
      is_active: true,
      is_primary: false,
    });
    prisma.$transaction.mockImplementation((callback) => callback(tenantTx));

    await membershipService.addMembership(7, 44, 55);

    const tenantMetadata = tenantTx.audit_logs.create.mock.calls[0][0].data.metadata;
    // Existing fields remain present
    expect(tenantMetadata).toMatchObject({ userId: 55, reactivated: true });
    // Platform source must be absent
    expect(tenantMetadata.source).toBeUndefined();
  });

  // ─── A.2 — membership revocation writes platform source ───────────────────

  it('writes platform source for a platform-originated membership revocation and preserves existing metadata fields', async () => {
    const platformTx = createTransaction();
    // findFirst returns the membership to be revoked (is_active: true, correct org)
    platformTx.user_organizations.findFirst.mockResolvedValue({
      id: 91,
      user_id: 55,
      organization_id: 7,
      is_active: true,
      is_primary: false,
    });
    // count of OTHER active memberships → 2 (passes last-membership invariant)
    platformTx.user_organizations.count.mockResolvedValue(2);
    // No admin role → skip last-admin guard
    platformTx.user_roles.findFirst.mockResolvedValue(null);
    // update returns the soft-deleted membership
    platformTx.user_organizations.update.mockResolvedValue({
      ...membershipRow,
      is_active: false,
    });

    prisma.$transaction.mockImplementation((callback) => callback(platformTx));

    await membershipService.removeMembership(7, 44, 91, { origin: 'platform' });

    const auditCall = platformTx.audit_logs.create.mock.calls[0][0];
    expect(auditCall.data.action).toBe('membership.revoked');
    expect(auditCall.data.organization_id).toBe(7);
    expect(auditCall.data.actor_user_id).toBe(44);

    // Platform source must be present alongside existing metadata fields
    expect(auditCall.data.metadata).toMatchObject({
      userId: 55,
      wasPrimary: false,
      source: 'platform',
    });

    // ─── Tenant-originated revocation must NOT receive platform source ────

    const tenantTx = createTransaction();
    tenantTx.user_organizations.findFirst.mockResolvedValue({
      id: 91,
      user_id: 55,
      organization_id: 7,
      is_active: true,
      is_primary: false,
    });
    tenantTx.user_organizations.count.mockResolvedValue(2);
    tenantTx.user_roles.findFirst.mockResolvedValue(null);
    tenantTx.user_organizations.update.mockResolvedValue({
      ...membershipRow,
      is_active: false,
    });
    prisma.$transaction.mockImplementation((callback) => callback(tenantTx));

    await membershipService.removeMembership(7, 44, 91);

    const tenantMetadata = tenantTx.audit_logs.create.mock.calls[0][0].data.metadata;
    // Existing fields must be present
    expect(tenantMetadata).toMatchObject({ userId: 55, wasPrimary: false });
    // Platform source must be absent
    expect(tenantMetadata.source).toBeUndefined();
  });

  // ─── A.3 — primary membership change writes platform source ───────────────

  it('writes platform source for a platform-originated primary membership change and preserves existing metadata fields', async () => {
    const platformTx = createTransaction();
    // findFirst returns an active, non-primary membership
    platformTx.user_organizations.findFirst.mockResolvedValue({
      id: 91,
      user_id: 55,
      organization_id: 7,
      is_active: true,
      is_primary: false,
    });
    // users.findUnique returns a user whose default org is different (not already primary)
    platformTx.users.findUnique.mockResolvedValue({
      id: 55,
      default_organization_id: 99,
    });
    // updateMany (unset primary on other orgs) — no meaningful return
    platformTx.user_organizations.updateMany.mockResolvedValue({ count: 0 });
    // update returns the now-primary membership
    platformTx.user_organizations.update.mockResolvedValue({
      ...membershipRow,
      is_primary: true,
    });
    // users.update (syncDefaultOrganization)
    platformTx.users.update.mockResolvedValue({ id: 55 });

    prisma.$transaction.mockImplementation((callback) => callback(platformTx));

    await membershipService.setPrimaryMembership(7, 44, 91, { origin: 'platform' });

    const auditCall = platformTx.audit_logs.create.mock.calls[0][0];
    expect(auditCall.data.action).toBe('membership.primary_changed');
    expect(auditCall.data.organization_id).toBe(7);
    expect(auditCall.data.actor_user_id).toBe(44);

    // Platform source must be present alongside existing metadata fields
    expect(auditCall.data.metadata).toMatchObject({
      userId: 55,
      from: 99,
      to: 7,
      source: 'platform',
    });

    // ─── Tenant-originated primary change must NOT receive platform source ──

    const tenantTx = createTransaction();
    tenantTx.user_organizations.findFirst.mockResolvedValue({
      id: 91,
      user_id: 55,
      organization_id: 7,
      is_active: true,
      is_primary: false,
    });
    tenantTx.users.findUnique.mockResolvedValue({
      id: 55,
      default_organization_id: 99,
    });
    tenantTx.user_organizations.updateMany.mockResolvedValue({ count: 0 });
    tenantTx.user_organizations.update.mockResolvedValue({
      ...membershipRow,
      is_primary: true,
    });
    tenantTx.users.update.mockResolvedValue({ id: 55 });
    prisma.$transaction.mockImplementation((callback) => callback(tenantTx));

    await membershipService.setPrimaryMembership(7, 44, 91);

    const tenantMetadata = tenantTx.audit_logs.create.mock.calls[0][0].data.metadata;
    // Existing fields must be present
    expect(tenantMetadata).toMatchObject({ userId: 55, from: 99, to: 7 });
    // Platform source must be absent
    expect(tenantMetadata.source).toBeUndefined();
  });

  // ─── B.6-8 — role change writes platform source ───────────────────────────

  it('writes platform source for a platform-originated role change and leaves the tenant default unmarked, with existing metadata fields preserved', async () => {
    const existingAssignment = {
      id: 92,
      user_id: 55,
      role_id: 8,
      organization_node_id: null,
      roles: { code: 'staff' },
    };
    const newRole = { id: 9, code: 'senior_staff', scope: 'tenant', role_permissions: [] };

    // The updated user_role row returned by tx.user_roles.update
    const updatedRoleRow = {
      ...roleRow,
      id: 92,
      role_id: 9,
      roles: { id: 9, code: 'senior_staff', name_ar: 'موظف أول', name_en: 'Senior Staff', scope: 'tenant' },
    };

    const platformTx = createTransaction();
    platformTx.user_roles.findFirst.mockResolvedValue(existingAssignment);
    platformTx.roles.findFirst.mockResolvedValue(newRole);
    // Active membership check passes
    platformTx.user_organizations.findFirst.mockResolvedValue({ id: 91 });
    platformTx.user_roles.update.mockResolvedValue(updatedRoleRow);

    prisma.$transaction.mockImplementation((callback) => callback(platformTx));

    await userRoleService.changeRole(7, 55, 92, { roleId: 9 }, 44, { origin: 'platform' });

    const auditCall = platformTx.audit_logs.create.mock.calls[0][0];
    expect(auditCall.data.action).toBe('user_role.changed');
    expect(auditCall.data.organization_id).toBe(7);
    expect(auditCall.data.actor_user_id).toBe(44);

    // Platform source must be present alongside existing role-change metadata fields
    expect(auditCall.data.metadata).toMatchObject({
      userId: 55,
      previousRoleId: 8,
      previousRoleCode: 'staff',
      roleId: 9,
      roleCode: 'senior_staff',
      source: 'platform',
    });

    // ─── Tenant-originated role change must NOT receive platform source ────

    const tenantTx = createTransaction();
    tenantTx.user_roles.findFirst.mockResolvedValue(existingAssignment);
    tenantTx.roles.findFirst.mockResolvedValue(newRole);
    tenantTx.user_organizations.findFirst.mockResolvedValue({ id: 91 });
    tenantTx.user_roles.update.mockResolvedValue(updatedRoleRow);
    prisma.$transaction.mockImplementation((callback) => callback(tenantTx));

    await userRoleService.changeRole(7, 55, 92, { roleId: 9 }, 44, undefined, [
      { code: 'roles.assign', organizationId: 7, orgUnitId: null },
    ]);

    const tenantMetadata = tenantTx.audit_logs.create.mock.calls[0][0].data.metadata;
    // Existing metadata fields must be present
    expect(tenantMetadata).toMatchObject({
      userId: 55,
      previousRoleId: 8,
      previousRoleCode: 'staff',
      roleId: 9,
      roleCode: 'senior_staff',
    });
    // Platform source must be absent
    expect(tenantMetadata.source).toBeUndefined();
  });

  // ─── B.6-8 — role assignment writes platform source (existing test, preserved) ─

  it('writes platform source for a platform-originated role assignment and leaves the tenant default unmarked', async () => {
    prisma.roles.findFirst.mockResolvedValue({ id: 8, code: 'staff', is_active: true, scope: 'tenant', role_permissions: [] });
    prisma.user_organizations.findFirst.mockResolvedValue({ id: 91 });
    prisma.user_roles.findFirst.mockResolvedValue(null);

    const platformTx = createTransaction();
    platformTx.roles.findFirst.mockResolvedValue({ id: 8, code: 'staff', is_active: true, scope: 'tenant', role_permissions: [] });
    platformTx.user_organizations.findFirst.mockResolvedValue({ id: 91 });
    platformTx.user_roles.findFirst.mockResolvedValue(null);
    platformTx.users.findUnique.mockResolvedValue({ id: 55, is_super_admin: false });
    prisma.$transaction.mockImplementation((callback) => callback(platformTx));
    await userRoleService.assignRole(7, { userId: 55, roleId: 8 }, 44, { origin: 'platform' });

    expect(platformTx.audit_logs.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        organization_id: 7,
        actor_user_id: 44,
        action: 'user_role.assigned',
        metadata: expect.objectContaining({ userId: 55, roleId: 8, source: 'platform' }),
      }),
    }));

    const tenantTx = createTransaction();
    tenantTx.roles.findFirst.mockResolvedValue({ id: 8, code: 'staff', is_active: true, scope: 'tenant', role_permissions: [] });
    tenantTx.user_organizations.findFirst.mockResolvedValue({ id: 91 });
    tenantTx.user_roles.findFirst.mockResolvedValue(null);
    tenantTx.users.findUnique.mockResolvedValue({ id: 55, is_super_admin: false });
    prisma.$transaction.mockImplementation((callback) => callback(tenantTx));
    await userRoleService.assignRole(7, { userId: 55, roleId: 8 }, 44, undefined, [
      { code: 'roles.assign', organizationId: 7, orgUnitId: null },
    ]);

    const tenantMetadata = tenantTx.audit_logs.create.mock.calls[0][0].data.metadata;
    expect(tenantMetadata).toMatchObject({ userId: 55, roleId: 8 });
    expect(tenantMetadata.source).toBeUndefined();
  });
});
