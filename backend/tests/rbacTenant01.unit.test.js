'use strict';

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const mockTx = {
  $queryRaw: jest.fn(),
  users: { findUnique: jest.fn(), create: jest.fn() },
  roles: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
  permissions: { findMany: jest.fn(), count: jest.fn() },
  role_permissions: { findMany: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
  organizations: { findFirst: jest.fn() },
  user_organizations: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), count: jest.fn() },
  user_roles: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
  user_platform_roles: { findMany: jest.fn() },
  user_permission_overrides: { findMany: jest.fn() },
  user_sessions: { findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  platform_settings: { findUnique: jest.fn(), upsert: jest.fn() },
};

const mockPrisma = {
  users: { findUnique: jest.fn(), create: jest.fn() },
  roles: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
  permissions: { findMany: jest.fn(), count: jest.fn() },
  role_permissions: { findMany: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
  organizations: { findFirst: jest.fn() },
  user_organizations: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), count: jest.fn() },
  user_roles: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() },
  user_platform_roles: { findMany: jest.fn() },
  user_permission_overrides: { findMany: jest.fn() },
  user_sessions: { findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  platform_settings: { findUnique: jest.fn(), upsert: jest.fn() },
  $transaction: jest.fn((cb) => cb(mockTx)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(1),
  withAuditOrigin: (metadata, context) =>
    context?.origin === 'platform' ? { ...metadata, source: 'platform' } : metadata,
}));

const roleRoutes = require('../src/routes/roleRoutes').default;
const { errorHandler } = require('../src/middlewares/errorHandler');
const userRoleService = require('../src/services/userRoleService');
const authService = require('../src/services/authService');

const SESSION_ID = '44444444-4444-4444-8444-444444444444';
const signToken = (userId) =>
  jwt.sign({ sub: String(userId), jti: SESSION_ID }, process.env.JWT_SECRET, { expiresIn: '1h' });

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/roles', roleRoutes);
  app.use(errorHandler);
  return app;
};

describe('RBAC-TENANT-01 Self-Modification, TOCTOU Locking & Role Templates', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation((cb) => cb(mockTx));
    mockTx.$queryRaw.mockResolvedValue([{ id: 7 }]);
    mockTx.users.findUnique.mockResolvedValue({ id: 20, is_super_admin: false, is_active: true });
    mockTx.user_sessions.updateMany.mockResolvedValue({ count: 0 });
  });

  it('userRoleService.assignRole verifies role permissions & delegation INSIDE the tenant-locked transaction (anti-TOCTOU)', async () => {
    // Role read outside tx must never happen; tx.roles.findFirst sees elevated permission
    mockTx.roles.findFirst.mockResolvedValue({
      id: 30,
      code: 'custom_elevated',
      is_active: true,
      scope: 'tenant',
      role_permissions: [{ permissions: { code: 'users.delete' } }],
    });

    await expect(
      userRoleService.assignRole(
        7,
        { userId: 20, roleId: 30 },
        10,
        undefined,
        [
          { code: 'roles.assign', organizationId: 7, orgUnitId: null },
          { code: 'users.view', organizationId: 7, orgUnitId: null },
        ],
        []
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    expect(mockPrisma.roles.findFirst).not.toHaveBeenCalled();
    expect(mockTx.roles.findFirst).toHaveBeenCalledTimes(1);
    expect(mockTx.$queryRaw).toHaveBeenCalled();
    expect(mockTx.user_roles.create).not.toHaveBeenCalled();
  });

  it('blocks self-modification in changeRole and revokeRole', async () => {
    await expect(
      userRoleService.changeRole(
        7,
        10,
        55,
        { roleId: 30 },
        10,
        undefined,
        [{ code: 'roles.assign', organizationId: 7, orgUnitId: null }],
        []
      )
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();

    mockTx.user_roles.findFirst.mockResolvedValue({
      id: 55,
      role_id: 30,
      user_id: 10,
      organization_node_id: null,
    });
    await expect(
      userRoleService.revokeRole(
        7,
        55,
        10,
        [{ code: 'roles.assign', organizationId: 7, orgUnitId: null }],
        []
      )
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(mockTx.user_roles.delete).not.toHaveBeenCalled();
  });

  it('authService.register locks tenant and checks nodes & role delegation inside $transaction (anti-TOCTOU)', async () => {
    mockTx.organizations.findFirst.mockResolvedValue({ id: 41 });
    mockTx.users.findUnique.mockResolvedValue(null);
    mockTx.roles.findFirst.mockResolvedValue({
      id: 30,
      role_permissions: [{ permissions: { code: 'complaints.close' } }],
    });

    await expect(
      authService.register(
        7,
        {
          email: 'new-staff@org7.local',
          password: 'StrongPassword1',
          fullName: 'New Staff',
          roleCode: 'custom_closer',
          organizationNodeIds: [41],
          primaryOrganizationNodeId: 41,
        },
        [{ code: 'users.create', organizationId: 7, orgUnitId: 41 }],
        []
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // Node query was executed inside tx, not outside tx
    expect(mockPrisma.organizations.findFirst).not.toHaveBeenCalled();
    expect(mockTx.organizations.findFirst).toHaveBeenCalledTimes(1);
    expect(mockTx.users.create).not.toHaveBeenCalled();
  });

  it('GET /api/roles/templates returns tenant-only role templates respecting least-privilege separation', async () => {
    mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
    mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
    mockPrisma.users.findUnique.mockResolvedValue({
      id: 10,
      full_name: 'Tenant Admin',
      email: 'admin@org7.local',
      is_active: true,
      is_super_admin: false,
      create_date: new Date(),
      write_date: new Date(),
      default_organization_id: 7,
      primary_organization_node_id: null,
    });
    mockPrisma.user_organizations.findFirst.mockResolvedValue({ organization_id: 7 });
    mockPrisma.user_roles.findMany.mockResolvedValue([
      {
        organization_id: 7,
        organization_node_id: null,
        roles: {
          code: 'admin',
          scope: 'tenant',
          role_permissions: [{ permissions: { code: 'roles.view', module: 'users' } }],
        },
      },
    ]);
    mockPrisma.user_permission_overrides.findMany.mockResolvedValue([]);
    mockPrisma.user_platform_roles.findMany.mockResolvedValue([]);
    mockPrisma.platform_settings.findUnique.mockResolvedValue(null);

    const now = new Date();
    mockPrisma.permissions.findMany.mockResolvedValue([
      'organization.view',
      'reference_data.view',
      'org_structure.view',
      'complaints.view_all',
      'complaints.view_own',
      'complaints.escalation.manage',
      'audit_logs.view',
      'audit_logs.export',
    ].map((code, idx) => ({
      id: idx + 1,
      code,
      module: code.split('.')[0],
      description_ar: code,
      create_date: now,
      write_date: now,
      create_uid: null,
      write_uid: null,
    })));

    const res = await request(buildApp())
      .get('/api/roles/templates')
      .set('Authorization', `Bearer ${signToken(10)}`);

    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThanOrEqual(7);
    for (const template of res.body.data) {
      expect(template.permissions.some((p) => p.code.startsWith('platform.'))).toBe(false);
    }

    const auditor = res.body.data.find((t) => t.key === 'auditor');
    expect(auditor.permissions.map((p) => p.code)).toContain('audit_logs.view');
    expect(auditor.permissions.map((p) => p.code)).not.toContain('audit_logs.export');

    const reportsViewer = res.body.data.find((t) => t.key === 'reports_viewer');
    expect(reportsViewer.permissions.map((p) => p.code)).not.toContain('complaints.view_all');
  });
});
