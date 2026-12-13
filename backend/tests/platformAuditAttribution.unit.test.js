'use strict';

const mockPrisma = {
  audit_logs: { findMany: jest.fn(), count: jest.fn() },
  user_organizations: { findFirst: jest.fn() },
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/tenantLifecycleService', () => ({ assertActiveTenant: jest.fn() }));
jest.mock('../src/services/membershipService', () => ({
  addMembership: jest.fn(),
  removeMembership: jest.fn(),
  setPrimaryMembership: jest.fn(),
}));
jest.mock('../src/services/userRoleService', () => ({
  assignRole: jest.fn(),
  changeRole: jest.fn(),
}));

const prisma = require('../src/prisma/client').default;
const membershipService = require('../src/services/membershipService');
const userRoleService = require('../src/services/userRoleService');
const { assertActiveTenant } = require('../src/services/tenantLifecycleService');
const platformMembershipService = require('../src/services/platformMembershipService.ts');
const { listPlatformAuditLogs } = require('../src/services/auditService.ts');

describe('platform audit attribution', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    assertActiveTenant.mockResolvedValue(undefined);
    prisma.user_organizations.findFirst.mockResolvedValue({ id: 91 });
    prisma.audit_logs.findMany.mockResolvedValue([]);
    prisma.audit_logs.count.mockResolvedValue(0);
    membershipService.addMembership.mockResolvedValue({ id: 91 });
    membershipService.removeMembership.mockResolvedValue({ id: 91 });
    membershipService.setPrimaryMembership.mockResolvedValue({ id: 91 });
    userRoleService.assignRole.mockResolvedValue({ id: 92 });
    userRoleService.changeRole.mockResolvedValue({ id: 92 });
  });

  // ─── C.9 / C.10 — explicit platform context forwarding ───────────────────

  it('passes explicit server-controlled platform origin through every supported platform membership and role mutation', async () => {
    await platformMembershipService.addMembership(7, 55, 44);
    await platformMembershipService.removeMembership(7, 55, 44);
    await platformMembershipService.setPrimaryMembership(7, 55, 44);
    await platformMembershipService.assignRole(7, 55, { roleId: 8 }, 44);
    await platformMembershipService.changeRole(7, 55, 92, { roleId: 9, organizationNodeId: 10 }, 44);

    const platformOrigin = { origin: 'platform' };
    expect(membershipService.addMembership).toHaveBeenCalledWith(7, 44, 55, platformOrigin);
    expect(membershipService.removeMembership).toHaveBeenCalledWith(7, 44, 91, platformOrigin);
    expect(membershipService.setPrimaryMembership).toHaveBeenCalledWith(7, 44, 91, platformOrigin);
    expect(userRoleService.assignRole).toHaveBeenCalledWith(
      7,
      { userId: 55, roleId: 8, organizationNodeId: undefined },
      44,
      platformOrigin
    );
    expect(userRoleService.changeRole).toHaveBeenCalledWith(
      7,
      55,
      92,
      { roleId: 9, organizationNodeId: 10 },
      44,
      platformOrigin
    );
  });

  // ─── D.11-13 — F-08 query invariants ─────────────────────────────────────

  it('preserves the F-08 no-filter and selected-organization query boundaries', async () => {
    await listPlatformAuditLogs();
    const noFilterWhere = prisma.audit_logs.findMany.mock.calls[0][0].where;
    expect(noFilterWhere).toEqual({ organization_id: null });

    jest.clearAllMocks();
    prisma.audit_logs.findMany.mockResolvedValue([]);
    prisma.audit_logs.count.mockResolvedValue(0);
    await listPlatformAuditLogs({ organizationId: 7 });

    const filteredWhere = prisma.audit_logs.findMany.mock.calls[0][0].where;
    expect(filteredWhere).toEqual({
      organization_id: 7,
      OR: [
        { metadata: { path: ['source'], equals: 'platform' } },
        { action: { in: ['organization.created', 'organization.lifecycle.changed'] } },
      ],
    });
    expect(prisma.audit_logs.count.mock.calls[0][0].where).toEqual(filteredWhere);
  });

  // ─── D.14 — tenant-internal events excluded from platform-source branch ──

  it('demonstrates that the platform-source OR branch does not match tenant-internal actions and that the lifecycle-event branch remains intact', async () => {
    jest.clearAllMocks();
    prisma.audit_logs.findMany.mockResolvedValue([]);
    prisma.audit_logs.count.mockResolvedValue(0);
    await listPlatformAuditLogs({ organizationId: 7 });

    const filteredWhere = prisma.audit_logs.findMany.mock.calls[0][0].where;

    // The filter must contain exactly two OR branches.
    expect(filteredWhere.OR).toHaveLength(2);

    const [platformSourceBranch, lifecycleBranch] = filteredWhere.OR;

    // Branch 1: matches only events whose metadata.source === 'platform'.
    // A tenant-internal event (e.g. membership.granted without platform source)
    // would carry metadata.source === undefined — not 'platform' — so it cannot
    // satisfy this branch. We assert the branch targets the exact JSON path
    // and value that withAuditOrigin writes for platform-originated events.
    expect(platformSourceBranch).toEqual({
      metadata: { path: ['source'], equals: 'platform' },
    });

    // Branch 2: matches only the two organisation lifecycle actions. These are
    // recorded with organization_id set (not null) but without metadata.source,
    // so they would be excluded by Branch 1. The lifecycle branch keeps them
    // visible in the platform audit view without widening the filter to
    // arbitrary tenant-internal events.
    expect(lifecycleBranch).toEqual({
      action: { in: ['organization.created', 'organization.lifecycle.changed'] },
    });

    // Confirm that a hypothetical tenant-internal action (e.g. complaint.assigned)
    // is NOT listed in the lifecycle branch's allowlist — the closed set of
    // allowed lifecycle actions does not contain arbitrary tenant events.
    const allowedLifecycleActions = lifecycleBranch.action.in;
    const tenantInternalExamples = [
      'complaint.assigned',
      'complaint.status_changed',
      'membership.granted',
      'user_role.assigned',
    ];
    for (const action of tenantInternalExamples) {
      expect(allowedLifecycleActions).not.toContain(action);
    }
  });
});
