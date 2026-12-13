/**
 * WP-02 Unit & API Route Regression Suite: Protected Super Administrator Architecture
 */

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const mockTx = {
  $queryRaw: jest.fn(),
  users: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    count: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  roles: { findFirst: jest.fn(), findUnique: jest.fn() },
  permissions: { findMany: jest.fn() },
  user_roles: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn(), create: jest.fn(), delete: jest.fn() },
  user_organizations: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn(), create: jest.fn(), update: jest.fn() },
  user_platform_roles: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), count: jest.fn(), create: jest.fn(), delete: jest.fn() },
  user_permission_overrides: { findFirst: jest.fn(), findMany: jest.fn(), updateMany: jest.fn(), create: jest.fn() },
  user_sessions: { findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  organizations: { findFirst: jest.fn(), findUnique: jest.fn() },
};

const mockPrisma = {
  ...mockTx,
  $transaction: jest.fn((cb) => cb(mockTx)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(701),
  withAuditOrigin: (metadata, context) =>
    context?.origin === 'platform' ? { ...metadata, source: 'platform' } : metadata,
}));
jest.mock('../src/services/notificationService', () => ({
  createNotification: jest.fn().mockResolvedValue(undefined),
}));

const platformUserRoutes = require('../src/routes/platformUserRoutes').default;
const authRoutes = require('../src/routes/authRoutes').default;
const userRoutes = require('../src/routes/userRoutes').default;
const { errorHandler } = require('../src/middlewares/errorHandler');
const platformUserService = require('../src/services/platformUserService');
const membershipService = require('../src/services/membershipService');
const userRoleService = require('../src/services/userRoleService');
const userPermissionService = require('../src/services/userPermissionService');
const userAdminService = require('../src/services/userAdminService');
const sessionService = require('../src/services/sessionService');
const { assertCanDeleteUser } = require('../src/services/superAdminInvariant');
const { provisionInitialSuperAdmin } = require('../scripts/provisionSuperAdmin');
const { recordAuditEvent } = require('../src/services/auditService');

const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const signToken = (userId) =>
  jwt.sign({ sub: String(userId), jti: SESSION_ID }, process.env.JWT_SECRET, { expiresIn: '1h' });

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/platform', platformUserRoutes);
  app.use('/api/users', userRoutes);
  app.use(errorHandler);
  return app;
};

const fullUserRow = (overrides = {}) => ({
  id: 90,
  full_name: 'Dedicated Super Admin',
  email: 'super@platform.local',
  is_active: true,
  is_super_admin: true,
  create_date: new Date('2026-01-01T00:00:00Z'),
  write_date: new Date('2026-01-02T00:00:00Z'),
  create_uid: null,
  write_uid: 1,
  default_organization_id: null,
  primary_organization_node_id: null,
  primary_organization_node: null,
  ...overrides,
});

describe('WP-02 — Protected Super Administrator Architecture Unit & Route Suite', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTx.$queryRaw.mockResolvedValue([{ id: 1 }]);
    mockTx.user_sessions.updateMany.mockResolvedValue({ count: 1 });
    mockTx.user_organizations.count.mockResolvedValue(0);
    mockTx.user_organizations.findMany.mockResolvedValue([]);
    mockTx.user_roles.count.mockResolvedValue(0);
    mockTx.user_roles.findMany.mockResolvedValue([]);
    mockTx.user_platform_roles.findMany.mockResolvedValue([]);
    mockTx.user_permission_overrides.findMany.mockResolvedValue([]);
    mockTx.permissions.findMany.mockResolvedValue([]);
    mockTx.users.count.mockResolvedValue(0);
    mockPrisma.$transaction.mockImplementation((cb) => cb(mockTx));
  });

  describe('Auth, RBAC & strict platform/tenant separation', () => {
    it('resolves all active platform.* permissions for active is_super_admin with zero platform roles & zero memberships while denying tenant routes', async () => {
      const superAdminRow = fullUserRow({ id: 1 });
      mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
      mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
      mockPrisma.users.findUnique.mockResolvedValue(superAdminRow);
      mockPrisma.permissions.findMany.mockResolvedValue([
        { code: 'platform.users.manage' },
        { code: 'platform.roles.manage' },
        { code: 'platform.audit.view' },
      ]);
      mockPrisma.user_organizations.findMany.mockResolvedValue([]);

      const app = buildApp();
      const token = signToken(1);

      const meRes = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.data.isSuperAdmin).toBe(true);
      expect(meRes.body.data.platformRoleCodes).toEqual([]);
      expect(meRes.body.data.platformPermissions).toEqual([
        'platform.users.manage',
        'platform.roles.manage',
        'platform.audit.view',
      ]);
      expect(meRes.body.data.permissions).toEqual([]);
      expect(meRes.body.data.organizations).toEqual([]);

      // Tenant endpoint remains strictly forbidden (no tenant membership or inherited permission)
      mockPrisma.user_organizations.findFirst.mockResolvedValue(null);
      const tenantRes = await request(app)
        .get('/api/users')
        .set('Authorization', `Bearer ${token}`)
        .set('x-organization-id', '1');
      expect(tenantRes.status).toBe(403);
    });

    it('rejects ordinary platform_admin (is_super_admin=false) on PATCH /api/platform/users/:userId/super-admin with 403', async () => {
      mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
      mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
      mockPrisma.users.findUnique.mockResolvedValue(
        fullUserRow({ id: 4, is_super_admin: false, default_organization_id: 1 })
      );
      mockPrisma.user_platform_roles.findMany.mockResolvedValue([
        {
          roles: {
            code: 'platform_admin',
            scope: 'platform',
            role_permissions: [{ permissions: { code: 'platform.users.manage', module: 'platform' } }],
          },
        },
      ]);

      const app = buildApp();
      const res = await request(app)
        .patch('/api/platform/users/10/super-admin')
        .set('Authorization', `Bearer ${signToken(4)}`)
        .send({ isSuperAdmin: true });

      expect(res.status).toBe(403);
      expect(res.body.details?.code).toBe('PROTECTED_SUPER_ADMIN_REQUIRED');
    });
  });

  describe('Super Admin lifecycle, eligibility & durable blocked auditing', () => {
    it('allows active Super Admin to promote an eligible tenant-free user and writes atomic session revocation + audit', async () => {
      mockTx.users.findUnique
        .mockResolvedValueOnce({ id: 1, is_super_admin: true, is_active: true }) // actor
        .mockResolvedValueOnce(fullUserRow({ id: 50, is_super_admin: false })); // target
      mockTx.users.update.mockResolvedValue(fullUserRow({ id: 50, is_super_admin: true }));

      const res = await platformUserService.updateSuperAdminStatus(50, true, 1);

      expect(res.isSuperAdmin).toBe(true);
      expect(mockTx.user_sessions.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { user_id: 50, revoked_at: null },
          data: expect.objectContaining({ revocation_reason: 'super_admin_granted' }),
        })
      );
      expect(recordAuditEvent).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          organizationId: null,
          actorUserId: 1,
          action: 'super_admin.granted',
          entityId: 50,
        })
      );
    });

    it('blocks promoting any user who has tenant memberships or tenant roles (SUPER_ADMIN_TENANT_CONFLICT)', async () => {
      mockTx.users.findUnique
        .mockResolvedValueOnce({ id: 1, is_super_admin: true, is_active: true })
        .mockResolvedValueOnce(fullUserRow({ id: 4, is_super_admin: false, default_organization_id: null }));
      mockTx.user_organizations.count.mockResolvedValue(1);

      await expect(platformUserService.updateSuperAdminStatus(4, true, 1)).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'SUPER_ADMIN_TENANT_CONFLICT' },
      });
      expect(mockTx.users.update).not.toHaveBeenCalled();
      expect(recordAuditEvent).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          organizationId: null,
          action: 'super_admin.promotion_blocked',
          metadata: expect.objectContaining({ reason: 'SUPER_ADMIN_TENANT_CONFLICT', targetUserId: 4 }),
        })
      );
    });

    it('blocks revoking the last active Super Admin and preserves rejection even if blocked audit fails', async () => {
      mockTx.users.findUnique
        .mockResolvedValueOnce({ id: 1, is_super_admin: true, is_active: true })
        .mockResolvedValueOnce(fullUserRow({ id: 2, is_super_admin: true, is_active: true }));
      mockTx.users.count.mockResolvedValue(0);
      recordAuditEvent.mockRejectedValueOnce(new Error('audit unreachable'));

      await expect(platformUserService.updateSuperAdminStatus(2, false, 1)).rejects.toMatchObject({
        statusCode: 400,
        details: { code: 'LAST_ACTIVE_SUPER_ADMIN' },
      });
      expect(mockTx.users.update).not.toHaveBeenCalled();
    });

    it('prevents non-Super-Admin platform users from updating/activating/deactivating or assigning roles to a Super Admin', async () => {
      mockTx.users.findUnique
        .mockResolvedValueOnce(fullUserRow({ id: 1, is_super_admin: true })) // target
        .mockResolvedValueOnce(fullUserRow({ id: 4, is_super_admin: false })); // actor

      await expect(platformUserService.updateUser(1, { fullName: 'Hijacked' }, 4)).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'PROTECTED_SUPER_ADMIN_REQUIRED' },
      });
      expect(recordAuditEvent).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          organizationId: null,
          action: 'super_admin.update_blocked',
          metadata: expect.objectContaining({ reason: 'PROTECTED_SUPER_ADMIN_REQUIRED', targetUserId: 1 }),
        })
      );
    });

    it('blocks deleting a protected Super Admin account via assertCanDeleteUser', async () => {
      mockTx.users.findUnique.mockResolvedValue(fullUserRow({ id: 1, is_super_admin: true, is_active: true }));
      mockTx.users.count.mockResolvedValue(1);

      await expect(assertCanDeleteUser(mockTx, 2, 1)).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'SUPER_ADMIN_DELETE_FORBIDDEN' },
      });
    });
  });

  describe('Tenant isolation guards against Super Admin accounts', () => {
    it('blocks membershipService.addMembership, userRoleService.assignRole, userPermissionService.setUserPermissionOverride, and sessionService on Super Admin', async () => {
      mockPrisma.users.findUnique.mockResolvedValue({ id: 1, full_name: 'SA', is_super_admin: true });
      mockTx.users.findUnique.mockResolvedValue(fullUserRow({ id: 1, is_super_admin: true }));

      await expect(membershipService.addMembership(7, 4, 1)).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'SUPER_ADMIN_TENANT_FORBIDDEN' },
      });

      mockPrisma.roles.findFirst.mockResolvedValue({
        id: 1,
        code: 'staff',
        is_active: true,
        scope: 'tenant',
        role_permissions: [],
      });
      mockPrisma.user_organizations.findFirst.mockResolvedValue({ id: 99 });

      await expect(userRoleService.assignRole(7, { userId: 1, roleId: 1 }, 4, { origin: 'platform' })).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'SUPER_ADMIN_TENANT_FORBIDDEN' },
      });

      await expect(
        userPermissionService.setUserPermissionOverride(7, 1, { permissionId: 5, effect: 'grant' }, 4, [], [])
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'SUPER_ADMIN_TENANT_FORBIDDEN' },
      });

      await expect(sessionService.listUserSessions(7, 1)).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'SUPER_ADMIN_TENANT_FORBIDDEN' },
      });

      await expect(userAdminService.updateUser(7, 1, { fullName: 'Edited by Tenant' }, 4)).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'SUPER_ADMIN_TENANT_FORBIDDEN' },
      });
    });
  });

  describe('Initial Super Admin provisioning CLI helper (provisionInitialSuperAdmin)', () => {
    it('provisions a dedicated tenant-free Super Admin only when count is 0 and rejects duplicates/collisions', async () => {
      mockTx.users.count.mockResolvedValue(0);
      mockTx.users.findFirst.mockResolvedValue(null);
      mockTx.users.create.mockResolvedValue({
        id: 77,
        email: 'root@cfms.local',
        full_name: 'Initial Root',
        is_super_admin: true,
        is_active: true,
      });

      const created = await provisionInitialSuperAdmin(mockPrisma, {
        email: 'root@cfms.local',
        fullName: 'Initial Root',
        password: 'StrongPassword1',
      });
      expect(created.isSuperAdmin).toBe(true);
      expect(mockTx.users.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            is_super_admin: true,
            default_organization_id: null,
            primary_organization_node_id: null,
          }),
        })
      );
      expect(recordAuditEvent).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          organizationId: null,
          action: 'super_admin.bootstrap_provisioned',
          entityId: 77,
        })
      );

      // Fail closed if Super Admin already exists
      mockTx.users.count.mockResolvedValue(1);
      await expect(
        provisionInitialSuperAdmin(mockPrisma, {
          email: 'second@cfms.local',
          fullName: 'Second',
          password: 'StrongPassword1',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        details: { code: 'INITIAL_SUPER_ADMIN_ALREADY_EXISTS' },
      });

      // Fail closed on email collision with existing user
      mockTx.users.count.mockResolvedValue(0);
      mockTx.users.findFirst.mockResolvedValue({ id: 4 });
      await expect(
        provisionInitialSuperAdmin(mockPrisma, {
          email: 'user4@cfms.local',
          fullName: 'Collision',
          password: 'StrongPassword1',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        details: { code: 'SUPER_ADMIN_EMAIL_COLLISION' },
      });
    });
  });
});
