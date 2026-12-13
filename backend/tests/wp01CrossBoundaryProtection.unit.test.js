/**
 * WP-01 Regression Suite: Critical Cross-Boundary Security Remediation (F-01)
 *
 * Verifies that tenant-scoped user administration cannot reset passwords or
 * modify login email addresses of users holding active platform roles
 * (including platform_admin) or multiple active tenant memberships, while
 * preserving legitimate single-tenant operations, transactional session
 * revocation, and audit logging.
 */

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const mockTx = {
  $queryRaw: jest.fn(),
  organizations: { findFirst: jest.fn() },
  users: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
  user_organizations: { findFirst: jest.fn(), findMany: jest.fn() },
  user_platform_roles: { findFirst: jest.fn(), count: jest.fn() },
  user_sessions: { updateMany: jest.fn() },
};

const mockPrisma = {
  users: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
  user_organizations: { findFirst: jest.fn(), findMany: jest.fn() },
  user_roles: { findMany: jest.fn() },
  user_platform_roles: { findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn() },
  user_permission_overrides: { findMany: jest.fn() },
  user_sessions: { findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  organizations: { findFirst: jest.fn() },
  $transaction: jest.fn((cb) => cb(mockTx)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(501),
}));

const bcrypt = require('bcryptjs');
const passwordService = require('../src/services/passwordService');
const userAdminService = require('../src/services/userAdminService');
const { recordAuditEvent } = require('../src/services/auditService');
const userRoutes = require('../src/routes/userRoutes').default;
const { errorHandler } = require('../src/middlewares/errorHandler');

const ORG_ID = 10;
const ACTOR_USER_ID = 200;
const TARGET_USER_ID = 300;
const SESSION_ID = '11111111-1111-4111-8111-111111111111';

const buildTargetUserRow = (overrides = {}) => ({
  id: TARGET_USER_ID,
  full_name: 'Target User',
  email: 'target@tenant.local',
  is_active: true,
  create_date: new Date('2026-01-01T00:00:00Z'),
  write_date: new Date('2026-01-02T00:00:00Z'),
  create_uid: null,
  write_uid: ACTOR_USER_ID,
  default_organization_id: ORG_ID,
  primary_organization_node_id: null,
  primary_organization_node: null,
  ...overrides,
});

const resetTransactionMocks = () => {
  mockTx.$queryRaw.mockReset().mockResolvedValue([{ id: 1 }]);
  mockTx.organizations.findFirst.mockReset().mockResolvedValue(null);
  mockTx.users.findUnique.mockReset().mockResolvedValue({
    id: TARGET_USER_ID,
    email: 'target@tenant.local',
  });
  mockTx.users.findFirst.mockReset().mockResolvedValue(null);
  mockTx.users.update.mockReset().mockImplementation(async ({ data }) =>
    buildTargetUserRow({
      full_name: data.full_name ?? 'Target User',
      email: data.email ?? 'target@tenant.local',
    })
  );
  mockTx.user_organizations.findFirst.mockReset().mockResolvedValue({ id: 901 });
  mockTx.user_organizations.findMany.mockReset().mockResolvedValue([]);
  mockTx.user_platform_roles.findFirst.mockReset().mockResolvedValue(null);
  mockTx.user_platform_roles.count.mockReset().mockResolvedValue(0);
  mockTx.user_sessions.updateMany.mockReset().mockResolvedValue({ count: 2 });
  mockPrisma.$transaction.mockReset().mockImplementation((cb) => cb(mockTx));
};

const createRouteApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/users', userRoutes);
  app.use(errorHandler);
  return app;
};

const signActorToken = (userId = ACTOR_USER_ID) =>
  jwt.sign({ sub: String(userId), jti: SESSION_ID }, process.env.JWT_SECRET, { expiresIn: '1h' });

const setupRouteActorMocks = ({
  organizationId = ORG_ID,
  roleGrants = [
    {
      organization_id: ORG_ID,
      organization_node_id: null,
      roles: {
        code: 'tenant_admin',
        scope: 'tenant',
        role_permissions: [
          { permissions: { code: 'users.manage', module: 'users' } },
          { permissions: { code: 'users.update', module: 'users' } },
        ],
      },
    },
    {
      organization_id: ORG_ID,
      organization_node_id: null,
      roles: {
        code: 'support_supervisor',
        scope: 'tenant',
        role_permissions: [{ permissions: { code: 'users.view', module: 'users' } }],
      },
    },
  ],
  overrides = [
    {
      organization_id: ORG_ID,
      organization_node_id: null,
      effect: 'grant',
      permissions: { code: 'users.manage' },
    },
    {
      organization_id: ORG_ID,
      organization_node_id: null,
      effect: 'grant',
      permissions: { code: 'users.update' },
    },
  ],
  allowedOrganizationIds = [ORG_ID],
} = {}) => {
  mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.users.findUnique.mockResolvedValue({
    id: ACTOR_USER_ID,
    full_name: 'Tenant Admin',
    email: 'admin@tenant.local',
    is_active: true,
    create_date: new Date('2026-01-01T00:00:00Z'),
    write_date: new Date('2026-01-01T00:00:00Z'),
    create_uid: null,
    write_uid: null,
    primary_organization_node_id: null,
    default_organization_id: organizationId,
  });
  mockPrisma.user_roles.findMany.mockResolvedValue(roleGrants);
  mockPrisma.user_permission_overrides.findMany.mockResolvedValue(overrides);
  mockPrisma.user_platform_roles.findMany.mockResolvedValue([]);
  mockPrisma.user_organizations.findFirst.mockImplementation(async ({ where }) => {
    const requestedOrgId = where?.organization_id;
    if (allowedOrganizationIds.includes(requestedOrgId)) {
      return { organization_id: requestedOrgId };
    }
    return null;
  });
};

describe('WP-01 — Cross-Boundary Security Remediation (F-01)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetTransactionMocks();
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 1. Password Reset Tests (Service Layer)
  // ───────────────────────────────────────────────────────────────────────────
  describe('passwordService.adminResetUserPassword', () => {
    it('rejects resetting the password of a platform_admin user who is a member of the tenant', async () => {
      mockTx.user_platform_roles.findFirst.mockResolvedValue({ id: 77 });

      await expect(
        passwordService.adminResetUserPassword(ORG_ID, ACTOR_USER_ID, TARGET_USER_ID, 'NewPass123')
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'PLATFORM_ADMIN_TENANT_PASSWORD_RESET_FORBIDDEN' },
      });

      expect(mockTx.users.update).not.toHaveBeenCalled();
      expect(mockTx.user_sessions.updateMany).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
    });

    it('rejects resetting the password of a user with an active non-admin platform role', async () => {
      mockTx.user_platform_roles.findFirst.mockResolvedValue(null);
      mockTx.user_platform_roles.count.mockResolvedValue(1);

      await expect(
        passwordService.adminResetUserPassword(ORG_ID, ACTOR_USER_ID, TARGET_USER_ID, 'NewPass123')
      ).rejects.toMatchObject({
        statusCode: 403,
      });

      expect(mockTx.users.update).not.toHaveBeenCalled();
      expect(mockTx.user_sessions.updateMany).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
    });

    it('rejects resetting the password of a user with active memberships in multiple tenants', async () => {
      mockTx.user_organizations.findMany.mockResolvedValue([{ id: 902 }]);

      await expect(
        passwordService.adminResetUserPassword(ORG_ID, ACTOR_USER_ID, TARGET_USER_ID, 'NewPass123')
      ).rejects.toMatchObject({
        statusCode: 403,
      });

      expect(mockTx.users.update).not.toHaveBeenCalled();
      expect(mockTx.user_sessions.updateMany).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
    });

    it('rejects resetting the password of a user without an active membership in the acting tenant', async () => {
      mockTx.user_organizations.findFirst.mockResolvedValue(null);

      await expect(
        passwordService.adminResetUserPassword(ORG_ID, ACTOR_USER_ID, TARGET_USER_ID, 'NewPass123')
      ).rejects.toMatchObject({
        statusCode: 404,
      });

      expect(mockTx.users.update).not.toHaveBeenCalled();
      expect(mockTx.user_sessions.updateMany).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
    });

    it('succeeds for an eligible single-tenant user, revokes sessions, and records audit inside the transaction', async () => {
      await passwordService.adminResetUserPassword(ORG_ID, ACTOR_USER_ID, TARGET_USER_ID, 'NewPass123');

      expect(mockTx.users.update).toHaveBeenCalledTimes(1);
      const updateCall = mockTx.users.update.mock.calls[0][0];
      expect(updateCall.where).toEqual({ id: TARGET_USER_ID });
      expect(typeof updateCall.data.password_hash).toBe('string');
      expect(await bcrypt.compare('NewPass123', updateCall.data.password_hash)).toBe(true);

      expect(mockTx.user_sessions.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { user_id: TARGET_USER_ID, revoked_at: null },
          data: expect.objectContaining({
            revoked_by_user_id: ACTOR_USER_ID,
            revocation_reason: 'password_reset',
          }),
        })
      );
      expect(recordAuditEvent).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          organizationId: ORG_ID,
          actorUserId: ACTOR_USER_ID,
          action: 'user.password_reset',
          entityType: 'user',
          entityId: TARGET_USER_ID,
        })
      );
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 2. Email Update Tests (Service Layer)
  // ───────────────────────────────────────────────────────────────────────────
  describe('userAdminService.updateUser', () => {
    it('rejects updating email of a platform_admin user who is a member of the tenant', async () => {
      mockTx.user_platform_roles.findFirst.mockResolvedValue({ id: 88 });

      await expect(
        userAdminService.updateUser(
          ORG_ID,
          TARGET_USER_ID,
          { email: 'hijacked@evil.local' },
          ACTOR_USER_ID
        )
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'PLATFORM_ADMIN_TENANT_IDENTITY_UPDATE_FORBIDDEN' },
      });

      expect(mockTx.users.update).not.toHaveBeenCalled();
      expect(mockTx.user_sessions.updateMany).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
    });

    it('rejects updating email of a user holding an active non-admin platform role', async () => {
      mockTx.user_platform_roles.findFirst.mockResolvedValue(null);
      mockTx.user_platform_roles.count.mockResolvedValue(1);

      await expect(
        userAdminService.updateUser(
          ORG_ID,
          TARGET_USER_ID,
          { email: 'hijacked@evil.local' },
          ACTOR_USER_ID
        )
      ).rejects.toMatchObject({
        statusCode: 403,
      });

      expect(mockTx.users.update).not.toHaveBeenCalled();
      expect(mockTx.user_sessions.updateMany).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
    });

    it('rejects updating email of a user with active memberships in multiple tenants', async () => {
      mockTx.user_organizations.findMany.mockResolvedValue([{ id: 903 }]);

      await expect(
        userAdminService.updateUser(
          ORG_ID,
          TARGET_USER_ID,
          { email: 'hijacked@evil.local' },
          ACTOR_USER_ID
        )
      ).rejects.toMatchObject({
        statusCode: 403,
      });

      expect(mockTx.users.update).not.toHaveBeenCalled();
      expect(mockTx.user_sessions.updateMany).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
    });

    it('succeeds updating email for an eligible single-tenant user, revokes sessions, and records audit', async () => {
      const updated = await userAdminService.updateUser(
        ORG_ID,
        TARGET_USER_ID,
        { email: 'renamed@tenant.local', fullName: 'Renamed User' },
        ACTOR_USER_ID
      );

      expect(updated.email).toBe('renamed@tenant.local');
      expect(mockTx.users.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: TARGET_USER_ID },
          data: expect.objectContaining({
            email: 'renamed@tenant.local',
            full_name: 'Renamed User',
          }),
        })
      );
      expect(mockTx.user_sessions.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { user_id: TARGET_USER_ID, revoked_at: null },
          data: expect.objectContaining({
            revoked_by_user_id: ACTOR_USER_ID,
            revocation_reason: 'email_changed',
          }),
        })
      );
      expect(recordAuditEvent).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          organizationId: ORG_ID,
          actorUserId: ACTOR_USER_ID,
          action: 'user.updated',
          entityType: 'user',
          entityId: TARGET_USER_ID,
        })
      );
    });

    it('allows non-email tenant profile updates (fullName) without revoking sessions', async () => {
      mockTx.user_platform_roles.count.mockResolvedValue(1);
      mockTx.user_organizations.findMany.mockResolvedValue([{ id: 903 }]);

      const updated = await userAdminService.updateUser(
        ORG_ID,
        TARGET_USER_ID,
        { fullName: 'Updated Display Name' },
        ACTOR_USER_ID
      );

      expect(updated.fullName).toBe('Updated Display Name');
      expect(mockTx.users.update).toHaveBeenCalledTimes(1);
      expect(mockTx.user_sessions.updateMany).not.toHaveBeenCalled();
      expect(recordAuditEvent).toHaveBeenCalledTimes(1);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 3. Route-Level & Authorization Bypass Security Regression Tests
  // ───────────────────────────────────────────────────────────────────────────
  describe('Express route enforcement & bypass prevention', () => {
    it('blocks legacy users.manage + multiple roles + direct grant overrides from resetting a platform-role user password', async () => {
      setupRouteActorMocks();
      mockTx.user_platform_roles.findFirst.mockResolvedValue({ id: 77 });
      const app = createRouteApp();

      const res = await request(app)
        .post(`/api/users/${TARGET_USER_ID}/reset-password`)
        .set('Authorization', `Bearer ${signActorToken()}`)
        .send({ newPassword: 'NewPass123' });

      expect(res.status).toBe(403);
      expect(res.body.details?.code).toBe('PLATFORM_ADMIN_TENANT_PASSWORD_RESET_FORBIDDEN');
      expect(mockTx.users.update).not.toHaveBeenCalled();
      expect(mockTx.user_sessions.updateMany).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
    });

    it('blocks legacy users.manage + multiple roles + direct grant overrides from changing email of a multi-tenant user', async () => {
      setupRouteActorMocks();
      mockTx.user_organizations.findMany.mockResolvedValue([{ id: 909 }]);
      const app = createRouteApp();

      const res = await request(app)
        .put(`/api/users/${TARGET_USER_ID}`)
        .set('Authorization', `Bearer ${signActorToken()}`)
        .send({ email: 'attacker@evil.local' });

      expect(res.status).toBe(403);
      expect(mockTx.users.update).not.toHaveBeenCalled();
      expect(mockTx.user_sessions.updateMany).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
    });

    it('blocks users lacking users.manage / users.update at route authorization middleware', async () => {
      setupRouteActorMocks({
        roleGrants: [
          {
            organization_id: ORG_ID,
            organization_node_id: null,
            roles: {
              code: 'viewer',
              scope: 'tenant',
              role_permissions: [{ permissions: { code: 'users.view', module: 'users' } }],
            },
          },
        ],
        overrides: [],
      });
      const app = createRouteApp();

      const resetRes = await request(app)
        .post(`/api/users/${TARGET_USER_ID}/reset-password`)
        .set('Authorization', `Bearer ${signActorToken()}`)
        .send({ newPassword: 'NewPass123' });

      const emailRes = await request(app)
        .put(`/api/users/${TARGET_USER_ID}`)
        .set('Authorization', `Bearer ${signActorToken()}`)
        .send({ email: 'new@tenant.local' });

      expect(resetRes.status).toBe(403);
      expect(emailRes.status).toBe(403);
      expect(mockTx.users.update).not.toHaveBeenCalled();
    });

    it('blocks cross-tenant x-organization-id spoofing at tenant resolution before reaching user admin handlers', async () => {
      setupRouteActorMocks({ allowedOrganizationIds: [ORG_ID] });
      const app = createRouteApp();

      const res = await request(app)
        .post(`/api/users/${TARGET_USER_ID}/reset-password`)
        .set('Authorization', `Bearer ${signActorToken()}`)
        .set('x-organization-id', '999')
        .send({ newPassword: 'NewPass123' });

      expect(res.status).toBe(403);
      expect(mockTx.users.update).not.toHaveBeenCalled();
    });

    it('allows authorized tenant admin to reset password and update email for an eligible single-tenant user via API routes', async () => {
      setupRouteActorMocks();
      const app = createRouteApp();

      const resetRes = await request(app)
        .post(`/api/users/${TARGET_USER_ID}/reset-password`)
        .set('Authorization', `Bearer ${signActorToken()}`)
        .send({ newPassword: 'NewPass123' });

      expect(resetRes.status).toBe(200);
      expect(resetRes.body.success).toBe(true);

      const emailRes = await request(app)
        .put(`/api/users/${TARGET_USER_ID}`)
        .set('Authorization', `Bearer ${signActorToken()}`)
        .send({ email: 'updated@tenant.local' });

      expect(emailRes.status).toBe(200);
      expect(emailRes.body.success).toBe(true);
      expect(emailRes.body.data.email).toBe('updated@tenant.local');
    });
  });
});
