/**
 * Security Remediation Regression Unit Tests
 *
 * Covers Section 11 scenarios that can be verified deterministically without a live PostgreSQL DB:
 * - Delegation & explicit deny precedence (node denials, legacy parent bypass prevention, revokeRole, self-revocation)
 * - Validation & service rejection of invalid organizationNodeId (0, -1, false)
 * - Last active tenant administrator protection (lock acquisition, tenant-wide vs branch scope, essential permission denials, changeRole downgrade)
 * - Session management & JWT jti validation (strict UUID 401, logout revocation, password reset revocation, cross-tenant/platform isolation, pagination)
 * - Effective permission enforcement in reports, notifications/tenant-wide lookup, user creation scope, and complaint assignee filtering
 */

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: {
    organizations: { findUnique: jest.fn(), findFirst: jest.fn() },
    users: { findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn(), update: jest.fn() },
    roles: { findFirst: jest.fn(), findUnique: jest.fn() },
    permissions: { findUnique: jest.fn(), findMany: jest.fn() },
    user_roles: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
    user_organizations: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn(), update: jest.fn(), delete: jest.fn() },
    user_platform_roles: { findFirst: jest.fn(), count: jest.fn() },
    user_permission_overrides: { findFirst: jest.fn(), findMany: jest.fn(), upsert: jest.fn(), update: jest.fn() },
    user_sessions: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    password_reset_tokens: { findFirst: jest.fn(), update: jest.fn() },
    complaints: { count: jest.fn(), groupBy: jest.fn() },
    audit_logs: { create: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
  },
}));

jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(1),
}));

const crypto = require('crypto');
const { validationResult } = require('express-validator');
const mockPrisma = require('../src/prisma/client').default;
const {
  canDelegateTenantPermission,
  findTenantWideUsersWithPermissions,
} = require('../src/services/rbacService');
const {
  assignRole,
  changeRole,
  revokeRole,
} = require('../src/services/userRoleService');
const {
  setUserPermissionOverride,
  revokeUserPermissionOverride,
} = require('../src/services/userPermissionService');
const {
  assignRoleValidation,
  userPermissionOverrideValidation,
} = require('../src/validations/userRoleValidation');
const {
  countActiveAdmins,
  lockTenantOrganization,
} = require('../src/services/membershipService');
const {
  validateSession,
  revokeCurrentSession,
  listUserSessions,
  revokeUserSession,
} = require('../src/services/sessionService');
const { resetPasswordWithToken } = require('../src/services/passwordRecoveryService');
const { getComplaintSummary } = require('../src/services/reportService');
const { resolveCreatorAuthorizedNodeIds } = require('../src/services/authService');
const { listComplaintAssignees } = require('../src/services/userAdminService');

const runValidation = async (chains, body) => {
  const req = { body, params: { userId: '20' }, query: {} };
  for (const chain of chains) {
    await chain.run(req);
  }
  return validationResult(req);
};

describe('Security Remediation Regression Suite', () => {
  let mockTx;

  beforeEach(() => {
    jest.clearAllMocks();
    mockTx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 7 }]),
      organizations: { findFirst: jest.fn().mockResolvedValue({ id: 7 }) },
      users: { findUnique: jest.fn(), update: jest.fn() },
      roles: { findFirst: jest.fn(), findUnique: jest.fn() },
      permissions: { findUnique: jest.fn() },
      user_roles: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
      user_organizations: {
        findFirst: jest.fn().mockResolvedValue({ id: 1, user_id: 20, organization_id: 7, is_active: true }),
        count: jest.fn().mockResolvedValue(1),
      },
      user_permission_overrides: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn(), update: jest.fn() },
      user_sessions: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      password_reset_tokens: { findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    mockPrisma.$transaction.mockImplementation((cb) => cb(mockTx));
  });

  describe('1. Delegation & Explicit Deny Precedence', () => {
    it('blocks tenant-wide delegation when actor has a node-level denial on the target permission', () => {
      const grants = [{ code: 'roles.assign', organizationId: 7, orgUnitId: null, deniedOrgUnitIds: [12] }];
      const denials = [{ code: 'roles.assign', organizationId: 7, orgUnitId: 12 }];

      expect(canDelegateTenantPermission(grants, 7, 'roles.assign', null, denials)).toBe(false);
      expect(canDelegateTenantPermission(grants, 7, 'roles.assign', 12, denials)).toBe(false);
      expect(canDelegateTenantPermission(grants, 7, 'roles.assign', 15, denials)).toBe(true);
    });

    it('prevents legacy parent permissions (users.manage, roles.manage, audit.view) from bypassing explicit child denials', () => {
      const grants = [
        { code: 'users.manage', organizationId: 7, orgUnitId: null },
        { code: 'roles.manage', organizationId: 7, orgUnitId: null },
        { code: 'audit.view', organizationId: 7, orgUnitId: null },
      ];
      const denials = [
        { code: 'users.delete', organizationId: 7, orgUnitId: null },
        { code: 'roles.assign', organizationId: 7, orgUnitId: 9 },
        { code: 'audit_logs.view', organizationId: 7, orgUnitId: null },
      ];

      expect(canDelegateTenantPermission(grants, 7, 'users.delete', null, denials)).toBe(false);
      expect(canDelegateTenantPermission(grants, 7, 'users.create', null, denials)).toBe(true);
      expect(canDelegateTenantPermission(grants, 7, 'roles.assign', null, denials)).toBe(false);
      expect(canDelegateTenantPermission(grants, 7, 'roles.assign', 9, denials)).toBe(false);
      expect(canDelegateTenantPermission(grants, 7, 'roles.assign', 10, denials)).toBe(true);
      expect(canDelegateTenantPermission(grants, 7, 'audit_logs.view', null, denials)).toBe(false);
    });

    it('blocks revokeRole when actor lacks delegation authority or scope for the assigned role', async () => {
      mockTx.user_roles.findFirst.mockResolvedValue({
        id: 55,
        role_id: 3,
        user_id: 20,
        organization_node_id: null,
      });
      mockTx.roles.findUnique.mockResolvedValue({
        code: 'branch_manager',
        role_permissions: [{ permissions: { code: 'users.delete' } }],
      });

      const branchActorGrants = [{ code: 'roles.assign', organizationId: 7, orgUnitId: 12 }, { code: 'users.delete', organizationId: 7, orgUnitId: 12 }];

      await expect(revokeRole(7, 55, 99, branchActorGrants, [])).rejects.toMatchObject({ statusCode: 403 });
      expect(mockTx.user_roles.delete).not.toHaveBeenCalled();
    });

    it('blocks self-revocation of a denied permission override', async () => {
      mockTx.user_permission_overrides.findFirst.mockResolvedValue({
        id: 88,
        user_id: 99,
        permission_id: 5,
        organization_node_id: null,
        permissions: { code: 'users.delete' },
      });

      const actorGrants = [{ code: 'permissions.assign', organizationId: 7, orgUnitId: null }, { code: 'users.delete', organizationId: 7, orgUnitId: null }];

      await expect(revokeUserPermissionOverride(7, 88, 99, actorGrants, [])).rejects.toMatchObject({ statusCode: 403 });
      expect(mockTx.user_permission_overrides.update).not.toHaveBeenCalled();
    });
  });

  describe('2. Input Validation & Node ID Rejection', () => {
    it('rejects organizationNodeId: 0, -1, and false in validation middleware while allowing null or positive IDs', async () => {
      for (const badNodeId of [0, -1, false]) {
        const assignRes = await runValidation(assignRoleValidation, { roleId: 2, organizationNodeId: badNodeId });
        expect(assignRes.isEmpty()).toBe(false);

        const overrideRes = await runValidation(userPermissionOverrideValidation, {
          permissionId: 2,
          effect: 'grant',
          organizationNodeId: badNodeId,
        });
        expect(overrideRes.isEmpty()).toBe(false);
      }

      const validNull = await runValidation(assignRoleValidation, { roleId: 2, organizationNodeId: null });
      expect(validNull.isEmpty()).toBe(true);

      const validPositive = await runValidation(assignRoleValidation, { roleId: 2, organizationNodeId: 12 });
      expect(validPositive.isEmpty()).toBe(true);
    });

    it('rejects invalid organizationNodeId (0, -1, false) in assignRole and setUserPermissionOverride services', async () => {
      mockPrisma.users.findUnique.mockResolvedValue({ id: 20, is_active: true });
      mockPrisma.roles.findFirst.mockResolvedValue({
        id: 2,
        code: 'staff',
        is_active: true,
        scope: 'tenant',
        role_permissions: [],
      });
      const grants = [{ code: 'roles.assign', organizationId: 7, orgUnitId: null }, { code: 'permissions.assign', organizationId: 7, orgUnitId: null }];
      for (const badNodeId of [0, -1, false]) {
        await expect(
          assignRole(7, { userId: 20, roleId: 2, organizationNodeId: badNodeId }, 99, undefined, grants, [])
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(
          setUserPermissionOverride(7, 20, { permissionId: 2, effect: 'grant', organizationNodeId: badNodeId }, 99, grants, [])
        ).rejects.toMatchObject({ statusCode: 422 });
      }
    });
  });

  describe('3. Last Active Tenant Administrator Protection', () => {
    it('acquires tenant organization lock via SELECT FOR UPDATE', async () => {
      await lockTenantOrganization(mockTx, 7);
      expect(mockTx.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('countActiveAdmins excludes branch-scoped admins and admins with active essential permission denials', async () => {
      mockTx.user_roles.findMany.mockResolvedValue([
        { user_id: 10 }, // active tenant-wide admin without denials
        { user_id: 11 }, // active tenant-wide admin WITH essential permission denial
      ]);
      mockTx.user_permission_overrides.findMany.mockResolvedValue([
        { user_id: 11, permissions: { code: 'roles.assign' } },
      ]);

      const count = await countActiveAdmins(mockTx, 7);
      expect(count).toBe(1);
      expect(mockTx.user_roles.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organization_id: 7,
            organization_node_id: null,
          }),
        })
      );
    });

    it('blocks denying an essential admin permission on the last eligible tenant-wide admin', async () => {
      mockTx.permissions.findUnique.mockResolvedValue({ id: 4, code: 'roles.assign', module: 'roles' });
      mockTx.user_roles.findFirst.mockResolvedValue({ id: 31 }); // target is tenant-wide admin
      mockTx.user_roles.findMany.mockResolvedValue([{ user_id: 20 }]); // only target is eligible (excludeUserId => 0)
      mockTx.user_organizations.count.mockResolvedValue(0);

      const grants = [
        { code: 'permissions.assign', organizationId: 7, orgUnitId: null },
        { code: 'roles.assign', organizationId: 7, orgUnitId: null },
      ];

      await expect(
        setUserPermissionOverride(7, 20, { permissionId: 4, effect: 'deny', organizationNodeId: null }, 99, grants, [])
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(mockTx.user_permission_overrides.upsert).not.toHaveBeenCalled();
    });

    it('blocks changeRole from downgrading the last tenant-wide admin to branch-scoped', async () => {
      mockTx.user_roles.findFirst.mockResolvedValue({
        id: 31,
        role_id: 1,
        user_id: 20,
        organization_node_id: null,
        roles: { code: 'admin', role_permissions: [{ permissions: { code: 'roles.assign' } }] },
      });
      mockTx.roles.findFirst.mockResolvedValue({
        id: 1,
        code: 'admin',
        name: 'Admin',
        role_permissions: [{ permissions: { code: 'roles.assign' } }],
      });
      mockTx.user_roles.findMany.mockResolvedValue([{ user_id: 20 }]); // excludeUserId: 20 => 0 remaining

      const grants = [{ code: 'roles.assign', organizationId: 7, orgUnitId: null }];

      await expect(changeRole(7, 31, 1, 12, 99, grants, [])).rejects.toMatchObject({ statusCode: 400 });
      expect(mockTx.user_roles.update).not.toHaveBeenCalled();
    });
  });

  describe('4. Session Management & JWT jti Binding', () => {
    it('rejects malformed non-UUID jti with 401 without querying the database', async () => {
      await expect(validateSession('not-a-uuid', 5)).rejects.toMatchObject({ statusCode: 401 });
      await expect(validateSession(undefined, 5)).rejects.toMatchObject({ statusCode: 401 });
      expect(mockPrisma.user_sessions.findFirst).not.toHaveBeenCalled();
    });

    it('revokes current session on logout with user_logout reason and auth.logout audit', async () => {
      const jti = '11111111-1111-4111-8111-111111111111';
      const result = await revokeCurrentSession(jti, 5, 7);
      expect(result).toEqual({ revoked: true });
      expect(mockTx.user_sessions.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: jti, user_id: 5, revoked_at: null },
          data: expect.objectContaining({ revocation_reason: 'user_logout' }),
        })
      );
    });

    it('revokes all user sessions inside resetPasswordWithToken transaction', async () => {
      const rawToken = crypto.randomBytes(32).toString('base64url');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      mockPrisma.password_reset_tokens.findFirst.mockResolvedValue({
        id: 9,
        user_id: 25,
        token_hash: tokenHash,
        expires_at: new Date(Date.now() + 60000),
      });
      mockTx.password_reset_tokens.findFirst.mockResolvedValue({ id: 9, user_id: 25 });

      await resetPasswordWithToken(rawToken, 'StrongPass123!');

      expect(mockTx.user_sessions.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { user_id: 25, revoked_at: null },
          data: expect.objectContaining({ revocation_reason: 'password_reset' }),
        })
      );
    });

    it('blocks cross-tenant and platform-user session listing/revocation with 403 and supports pagination', async () => {
      // Target belongs to current org AND another org => 403
      mockPrisma.user_organizations.findFirst.mockResolvedValue({ id: 1 });
      mockPrisma.user_organizations.count.mockResolvedValue(1);
      mockPrisma.user_platform_roles.count.mockResolvedValue(0);

      await expect(listUserSessions(7, 20, { page: 1, limit: 10 })).rejects.toMatchObject({ statusCode: 403 });
      await expect(revokeUserSession(7, 20, '11111111-1111-4111-8111-111111111111', 99)).rejects.toMatchObject({
        statusCode: 403,
      });

      // Single-tenant user => paginated response
      mockPrisma.user_organizations.count.mockResolvedValue(0);
      mockPrisma.user_sessions.findMany.mockResolvedValue([
        {
          id: '11111111-1111-4111-8111-111111111111',
          device_id: 'dev-1',
          user_agent: 'UA',
          ip_address: '127.0.0.1',
          created_at: new Date(),
          last_activity_at: new Date(),
          expires_at: new Date(Date.now() + 60000),
          revoked_at: null,
          revocation_reason: null,
        },
      ]);
      mockPrisma.user_sessions.count.mockResolvedValue(1);

      const page1 = await listUserSessions(7, 20, { page: 1, limit: 10 });
      expect(page1.pagination.total).toBe(1);
      expect(page1.data[0].status).toBe('active');
    });
  });

  describe('5. Effective Permission Enforcement (Reports, Notifications, User Creation, Assignees)', () => {
    it('excludes deniedNodeIds in reportService.getComplaintSummary', async () => {
      mockPrisma.organizations.findUnique.mockResolvedValue({ id: 7, root_organization_id: null });
      mockPrisma.complaints.count.mockResolvedValue(0);
      mockPrisma.complaints.groupBy.mockResolvedValue([]);
      mockPrisma.$queryRaw.mockResolvedValue([]);

      await getComplaintSummary(7, {}, { allowedNodeIds: null, deniedNodeIds: [12, 15] });

      expect(JSON.stringify(mockPrisma.complaints.count.mock.calls)).toContain('"notIn":[12,15]');
    });

    it('includes direct tenant-wide grants and excludes direct denials in findTenantWideUsersWithPermissions', async () => {
      mockPrisma.user_roles.findMany.mockResolvedValue([
        { user_id: 1, roles: { role_permissions: [{ permissions: { code: 'complaints.view_all' } }] } },
        { user_id: 2, roles: { role_permissions: [{ permissions: { code: 'complaints.view_all' } }] } },
      ]);
      mockPrisma.user_permission_overrides.findMany.mockResolvedValue([
        { user_id: 2, effect: 'deny', organization_node_id: null, permissions: { code: 'complaints.view_all' } },
        { user_id: 3, effect: 'grant', organization_node_id: null, permissions: { code: 'complaints.view_all' } },
      ]);

      const users = await findTenantWideUsersWithPermissions(mockPrisma, 7, ['complaints.view_all'], 'any');
      expect(users).toEqual([1, 3]);
    });

    it('resolveCreatorAuthorizedNodeIds supports users.create and excludes denied nodes', () => {
      const grants = [
        { code: 'users.create', organizationId: 7, orgUnitId: 12 },
        { code: 'users.create', organizationId: 7, orgUnitId: 15 },
      ];
      const denials = [{ code: 'users.create', organizationId: 7, orgUnitId: 15 }];

      expect(resolveCreatorAuthorizedNodeIds(grants, 7, denials)).toEqual([12]);
    });

    it('listComplaintAssignees queries both role grants and override grants while excluding active denials', async () => {
      mockPrisma.users.findMany.mockResolvedValue([]);
      mockPrisma.users.count.mockResolvedValue(0);

      await listComplaintAssignees(7, { page: 1, limit: 20 });

      const findManyArg = mockPrisma.users.findMany.mock.calls[0][0];
      expect(JSON.stringify(findManyArg.where)).toContain('user_permission_overrides');
      expect(JSON.stringify(findManyArg.where)).toContain('"effect":"grant"');
      expect(JSON.stringify(findManyArg.where)).toContain('"effect":"deny"');
    });
  });
});
