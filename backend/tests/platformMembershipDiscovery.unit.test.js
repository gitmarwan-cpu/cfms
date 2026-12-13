'use strict';

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: {
    user_organizations: { findMany: jest.fn(), count: jest.fn() },
    user_roles: { findMany: jest.fn() },
  },
}));

jest.mock('../src/services/tenantLifecycleService', () => ({
  assertActiveTenant: jest.fn(),
}));

const prisma = require('../src/prisma/client').default;
const { assertActiveTenant } = require('../src/services/tenantLifecycleService');
const { listTenantMemberships } = require('../src/services/platformMembershipDiscoveryService.ts');

const membership = {
  id: 11,
  user_id: 22,
  organization_id: 7,
  is_primary: true,
  is_active: true,
  create_date: new Date('2026-01-01T00:00:00.000Z'),
  write_date: new Date('2026-01-01T00:00:00.000Z'),
  users: { id: 22, full_name: 'مستخدم اختبار', email: 'member@example.test', is_active: true },
};

describe('platform membership discovery tenant-role disclosure', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    assertActiveTenant.mockResolvedValue({ id: 7 });
    prisma.user_organizations.findMany.mockResolvedValue([membership]);
    prisma.user_organizations.count.mockResolvedValue(1);
  });

  it('does not query or return tenant role assignments without the visibility permission', async () => {
    const result = await listTenantMemberships(7, {}, { includeTenantRoleAssignments: false });

    expect(prisma.user_roles.findMany).not.toHaveBeenCalled();
    expect(result.tenantRoleAssignmentsVisible).toBe(false);
    expect(result.data[0].tenantRoles).toEqual([]);
  });

  it('returns only assignment metadata and supported state when visibility is explicitly granted', async () => {
    prisma.user_roles.findMany.mockResolvedValue([{
      id: 31,
      user_id: 22,
      role_id: 9,
      organization_node_id: null,
      roles: {
        id: 9,
        code: 'case_worker',
        name_ar: 'موظف حالات',
        name_en: 'Case worker',
        scope: 'tenant',
        organization_id: null,
        is_active: false,
      },
      organization_node: null,
    }]);

    const result = await listTenantMemberships(7, {}, { includeTenantRoleAssignments: true });

    expect(prisma.user_roles.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ organization_id: 7, user_id: { in: [22] } }),
    }));
    expect(result.tenantRoleAssignmentsVisible).toBe(true);
    expect(result.data[0].tenantRoles).toEqual([expect.objectContaining({
      roleId: 9,
      assignmentState: 'role_inactive',
      role: expect.objectContaining({ isActive: false }),
    })]);
  });
});
