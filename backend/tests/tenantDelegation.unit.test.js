'use strict';

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: {} }));

const { canDelegateTenantPermission } = require('../src/services/rbacService.ts');

describe('tenant permission delegation authority', () => {
  it('allows legacy user management only for its defined tenant child capabilities', () => {
    const grants = [{ code: 'users.manage', organizationId: 7, orgUnitId: null }];
    expect(canDelegateTenantPermission(grants, 7, 'users.create', null)).toBe(true);
    expect(canDelegateTenantPermission(grants, 7, 'roles.assign', null)).toBe(true);
    expect(canDelegateTenantPermission(grants, 7, 'permissions.assign', null)).toBe(true);
    expect(canDelegateTenantPermission(grants, 7, 'platform.users.manage', null)).toBe(false);
  });

  it('does not let a branch grant authorize another branch or a tenant-wide delegation', () => {
    const grants = [{ code: 'complaints.view_all', organizationId: 7, orgUnitId: 41 }];
    expect(canDelegateTenantPermission(grants, 7, 'complaints.view_all', 41)).toBe(true);
    expect(canDelegateTenantPermission(grants, 7, 'complaints.view_all', 42)).toBe(false);
    expect(canDelegateTenantPermission(grants, 7, 'complaints.view_all', null)).toBe(false);
  });

  it('does not cross tenant boundaries even when permission names match', () => {
    const grants = [{ code: 'roles.manage', organizationId: 7, orgUnitId: null }];
    expect(canDelegateTenantPermission(grants, 8, 'roles.create', null)).toBe(false);
  });
});
