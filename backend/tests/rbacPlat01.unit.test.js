'use strict';

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const mockTx = {
  $queryRaw: jest.fn(),
  users: { findUnique: jest.fn(), findFirst: jest.fn(), count: jest.fn(), update: jest.fn() },
  roles: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
  permissions: { findMany: jest.fn() },
  role_permissions: { findMany: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
  user_roles: { findMany: jest.fn() },
  user_organizations: { findMany: jest.fn() },
  user_platform_roles: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), delete: jest.fn() },
  user_permission_overrides: { findMany: jest.fn() },
  user_sessions: { findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
};

const mockPrisma = {
  ...mockTx,
  roles: { ...mockTx.roles, findMany: jest.fn() },
  $transaction: jest.fn((cb) => cb(mockTx)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(1),
  withAuditOrigin: (metadata, context) =>
    context?.origin === 'platform' ? { ...metadata, source: 'platform' } : metadata,
}));

const platformRoleRoutes = require('../src/routes/platformRoleRoutes').default;
const { errorHandler } = require('../src/middlewares/errorHandler');
const platformUserService = require('../src/services/platformUserService');
const { recordAuditEvent } = require('../src/services/auditService');

const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const signToken = (userId) =>
  jwt.sign({ sub: String(userId), jti: SESSION_ID }, process.env.JWT_SECRET, { expiresIn: '1h' });

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/platform/roles', platformRoleRoutes);
  app.use(errorHandler);
  return app;
};

describe('RBAC-PLAT-01 Platform Role Creation & Self-Modification Controls', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation((cb) => cb(mockTx));
    mockTx.$queryRaw.mockResolvedValue([{ id: 1 }]);
    mockTx.user_sessions.updateMany.mockResolvedValue({ count: 0 });
    mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
    mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
    mockPrisma.user_roles.findMany.mockResolvedValue([]);
    mockPrisma.user_permission_overrides.findMany.mockResolvedValue([]);
  });

  it('denies POST and PUT /api/platform/roles to ordinary platform_admin (is_super_admin=false)', async () => {
    mockPrisma.users.findUnique.mockResolvedValue({
      id: 10,
      full_name: 'Ordinary Platform Admin',
      email: 'plat@cfms.local',
      is_active: true,
      is_super_admin: false,
      create_date: new Date(),
      write_date: new Date(),
      default_organization_id: null,
    });
    mockPrisma.user_platform_roles.findMany.mockResolvedValue([
      {
        roles: {
          code: 'platform_admin',
          scope: 'platform',
          role_permissions: [
            { permissions: { code: 'platform.roles.manage', module: 'platform' } },
          ],
        },
      },
    ]);

    const app = buildApp();
    const token = signToken(10);

    // Listing remains permitted for platform.roles.manage
    mockPrisma.roles.findMany.mockResolvedValue([]);
    const listRes = await request(app).get('/api/platform/roles').set('Authorization', `Bearer ${token}`);
    expect(listRes.status).toBe(200);

    // Creating a platform role requires active Super Admin
    const createRes = await request(app)
      .post('/api/platform/roles')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: 'custom_support', nameAr: 'دعم', permissionIds: [] });
    expect(createRes.status).toBe(403);
    expect(createRes.body.details?.code).toBe('PROTECTED_SUPER_ADMIN_REQUIRED');

    // Updating platform role permissions requires active Super Admin
    const updateRes = await request(app)
      .put('/api/platform/roles/5')
      .set('Authorization', `Bearer ${token}`)
      .send({ nameAr: 'محدث' });
    expect(updateRes.status).toBe(403);
    expect(updateRes.body.details?.code).toBe('PROTECTED_SUPER_ADMIN_REQUIRED');
  });

  it('permits active Super Admin to manage platform role permissions via /api/platform/roles', async () => {
    mockPrisma.users.findUnique.mockResolvedValue({
      id: 1,
      full_name: 'Super Admin',
      email: 'sa@cfms.local',
      is_active: true,
      is_super_admin: true,
      create_date: new Date(),
      write_date: new Date(),
      default_organization_id: null,
    });
    mockPrisma.user_platform_roles.findMany.mockResolvedValue([]);
    mockPrisma.permissions.findMany.mockResolvedValue([
      { code: 'platform.roles.manage', module: 'platform' },
    ]);
    mockTx.users.findUnique.mockResolvedValue({ id: 1, is_active: true, is_super_admin: true });
    mockTx.user_platform_roles.findMany.mockResolvedValue([]);
    mockTx.permissions.findMany.mockResolvedValue([{ code: 'platform.roles.manage', module: 'platform' }]);
    mockPrisma.roles.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 25,
        code: 'support_tier1',
        name_ar: 'دعم فني',
        name_en: 'Support Tier 1',
        description: null,
        is_system: false,
        is_active: true,
        scope: 'platform',
        organization_id: null,
        create_date: new Date(),
        write_date: new Date(),
        create_uid: 1,
        write_uid: 1,
        role_permissions: [],
      });
    mockTx.roles.create.mockResolvedValue({
      id: 25,
      code: 'support_tier1',
      name_ar: 'دعم فني',
      scope: 'platform',
      organization_id: null,
    });

    const app = buildApp();
    const createRes = await request(app)
      .post('/api/platform/roles')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ code: 'support_tier1', nameAr: 'دعم فني', permissionIds: [] });

    expect(createRes.status).toBe(201);
    expect(createRes.body.data.code).toBe('support_tier1');
  });

  it('blocks self-assignment and self-revocation of platform roles', async () => {
    await expect(platformUserService.assignPlatformRole(10, 5, 10)).rejects.toMatchObject({
      statusCode: 403,
      details: { code: 'SELF_PLATFORM_ROLE_MODIFICATION_NOT_ALLOWED' },
    });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(recordAuditEvent).toHaveBeenCalledWith(
      mockPrisma,
      expect.objectContaining({
        organizationId: null,
        actorUserId: 10,
        action: 'platform_role.self_mutation_blocked',
        metadata: expect.objectContaining({ reason: 'SELF_PLATFORM_ROLE_MODIFICATION_NOT_ALLOWED' }),
      })
    );

    jest.clearAllMocks();
    await expect(platformUserService.revokePlatformRole(10, 5, 10)).rejects.toMatchObject({
      statusCode: 403,
      details: { code: 'SELF_PLATFORM_ROLE_MODIFICATION_NOT_ALLOWED' },
    });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(recordAuditEvent).toHaveBeenCalledWith(
      mockPrisma,
      expect.objectContaining({
        organizationId: null,
        actorUserId: 10,
        action: 'platform_role.self_mutation_blocked',
      })
    );
  });
});
