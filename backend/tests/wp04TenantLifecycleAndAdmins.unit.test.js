'use strict';

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const SESSION_ID = '77777777-7777-4777-8777-777777777777';
const now = new Date('2026-11-29T10:00:00.000Z');

const mockTx = {
  $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
  organizations: {
    findFirst: jest.fn(),
    update: jest.fn(),
  },
  roles: {
    findFirst: jest.fn(),
  },
  users: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
  },
  user_platform_roles: {
    count: jest.fn(),
  },
  user_organizations: {
    findFirst: jest.fn(),
    count: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  user_roles: {
    findFirst: jest.fn(),
    create: jest.fn(),
  },
  audit_logs: {
    create: jest.fn().mockResolvedValue({ id: 8001 }),
  },
};

const mockPrisma = {
  users: { findUnique: jest.fn() },
  user_sessions: { findFirst: jest.fn(), update: jest.fn() },
  user_roles: { findMany: jest.fn(), count: jest.fn() },
  user_permission_overrides: { findMany: jest.fn() },
  user_platform_roles: { findMany: jest.fn() },
  organizations: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
  },
  user_organizations: {
    count: jest.fn(),
  },
  roles: {
    count: jest.fn(),
  },
  platform_settings: {
    findUnique: jest.fn().mockResolvedValue(null),
  },
  $transaction: jest.fn((cb) => cb(mockTx)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const platformTenantRoutes = require('../src/routes/platformTenantRoutes').default;
const { errorHandler } = require('../src/middlewares/errorHandler');

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/platform', platformTenantRoutes);
  app.use(errorHandler);
  return app;
};

const signToken = (userId) =>
  jwt.sign({ sub: String(userId), jti: SESSION_ID }, process.env.JWT_SECRET, { expiresIn: '1h' });

const mockActor = ({ id, isSuperAdmin = false, platformPerms = [] }) => {
  mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.users.findUnique.mockResolvedValue({
    id,
    full_name: 'Platform Admin',
    email: 'pa@cfms.local',
    is_active: true,
    is_super_admin: isSuperAdmin,
    create_date: now,
    write_date: now,
    create_uid: null,
    write_uid: null,
    primary_organization_node_id: null,
    default_organization_id: null,
  });
  mockPrisma.user_roles.findMany.mockResolvedValue([]);
  mockPrisma.user_permission_overrides.findMany.mockResolvedValue([]);
  mockPrisma.user_platform_roles.findMany.mockResolvedValue(
    platformPerms.length > 0
      ? [
          {
            roles: {
              code: 'platform_admin',
              scope: 'platform',
              role_permissions: platformPerms.map((code) => ({ permissions: { code, module: 'platform' } })),
            },
          },
        ]
      : []
  );
};

describe('WP-04D — Tenant Summary, Settings Update & Tenant Administrators Management', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation((cb) => cb(mockTx));
  });

  it('requires platform.tenant.lifecycle for summary, update, and admin assignment', async () => {
    mockActor({ id: 5, platformPerms: ['platform.users.manage'] });

    const summaryRes = await request(buildApp())
      .get('/api/platform/tenants/7/summary')
      .set('Authorization', `Bearer ${signToken(5)}`);
    expect(summaryRes.status).toBe(403);

    const updateRes = await request(buildApp())
      .patch('/api/platform/tenants/7')
      .set('Authorization', `Bearer ${signToken(5)}`)
      .send({ legalName: 'Updated Org' });
    expect(updateRes.status).toBe(403);

    const adminRes = await request(buildApp())
      .post('/api/platform/tenants/7/admins')
      .set('Authorization', `Bearer ${signToken(5)}`)
      .send({ mode: 'existing_user', userId: 20 });
    expect(adminRes.status).toBe(403);
  });

  it('rejects editing an archived tenant (409)', async () => {
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockPrisma.organizations.findFirst.mockResolvedValue({
      id: 7,
      country_id: 1,
      governorate_id: null,
      district_id: null,
      lifecycle_status: 'archived',
    });

    const res = await request(buildApp())
      .patch('/api/platform/tenants/7')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ legalName: 'Cannot Edit Archived' });

    expect(res.status).toBe(409);
  });

  it('returns tenant operations summary and administrator list', async () => {
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockPrisma.organizations.findFirst.mockResolvedValue({ id: 7 });
    mockPrisma.user_organizations.count
      .mockResolvedValueOnce(15)
      .mockResolvedValueOnce(12);
    mockPrisma.organizations.count.mockResolvedValue(4);
    mockPrisma.roles.count.mockResolvedValue(2);
    mockPrisma.user_roles.findMany.mockImplementation(async ({ where }) => {
      if (where?.organization_id === 7) {
        return [
          {
            id: 100,
            role_id: 3,
            organization_node_id: null,
            roles: { code: 'tenant_owner', name_ar: 'مالك المؤسسة', is_active: true },
            users: {
              id: 21,
              full_name: 'Owner One',
              email: 'owner@org7.local',
              is_active: true,
              user_organizations: [{ id: 51, is_active: true, is_primary: true }],
              user_sessions: [{ created_at: now }],
            },
          },
        ];
      }
      return [];
    });

    const res = await request(buildApp())
      .get('/api/platform/tenants/7/summary')
      .set('Authorization', `Bearer ${signToken(1)}`);

    expect(res.status).toBe(200);
    expect(res.body.data.metrics).toEqual({
      totalMemberships: 15,
      activeMemberships: 12,
      orgNodesCount: 4,
      customRolesCount: 2,
      activeAdminsCount: 1,
    });
    expect(res.body.data.administrators).toHaveLength(1);
    expect(res.body.data.administrators[0].email).toBe('owner@org7.local');
  });

  it('blocks assigning a Super Admin or platform-role user as tenant administrator', async () => {
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });

    mockTx.organizations.findFirst.mockResolvedValue({ id: 7, lifecycle_status: 'active', deleted_at: null });
    mockTx.roles.findFirst.mockResolvedValue({ id: 3, code: 'tenant_owner', name_ar: 'مالك المؤسسة' });

    // 1. Target is Super Admin -> 403 SUPER_ADMIN_TENANT_FORBIDDEN
    mockTx.users.findUnique.mockResolvedValue({
      id: 99,
      full_name: 'Other SA',
      email: 'sa2@cfms.local',
      is_active: true,
      is_super_admin: true,
    });
    const saRes = await request(buildApp())
      .post('/api/platform/tenants/7/admins')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ mode: 'existing_user', userId: 99, roleCode: 'tenant_owner' });
    expect(saRes.status).toBe(403);
    expect(saRes.body.details?.code).toBe('SUPER_ADMIN_TENANT_FORBIDDEN');

    // 2. Target holds platform roles -> 403
    mockTx.users.findUnique.mockResolvedValue({
      id: 88,
      full_name: 'Platform Staff',
      email: 'ops@cfms.local',
      is_active: true,
      is_super_admin: false,
    });
    mockTx.user_platform_roles.count.mockResolvedValue(1);
    const platformHolderRes = await request(buildApp())
      .post('/api/platform/tenants/7/admins')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ mode: 'existing_user', userId: 88, roleCode: 'tenant_admin' });
    expect(platformHolderRes.status).toBe(403);
  });

  it('creates a new tenant admin with membership, role, and platform audit event', async () => {
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockTx.organizations.findFirst.mockResolvedValue({ id: 7, lifecycle_status: 'active', deleted_at: null });
    mockTx.roles.findFirst.mockResolvedValue({ id: 4, code: 'tenant_admin', name_ar: 'مدير المؤسسة' });
    mockTx.users.findFirst.mockResolvedValue(null);
    mockTx.users.create.mockResolvedValue({
      id: 301,
      full_name: 'New Tenant Admin',
      email: 'newadmin@org7.local',
      is_active: true,
      is_super_admin: false,
    });
    mockTx.user_organizations.findFirst.mockResolvedValue(null);
    mockTx.user_organizations.count.mockResolvedValue(0);
    mockTx.user_roles.findFirst.mockResolvedValue(null);

    const res = await request(buildApp())
      .post('/api/platform/tenants/7/admins')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        mode: 'new_user',
        fullName: 'New Tenant Admin',
        email: 'newadmin@org7.local',
        password: 'StrongPassword1',
        roleCode: 'tenant_admin',
      });

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      id: 301,
      fullName: 'New Tenant Admin',
      email: 'newadmin@org7.local',
      roleCode: 'tenant_admin',
    });
    expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organization_id: 7,
          actor_user_id: 1,
          action: 'tenant.admin_assigned',
          metadata: expect.objectContaining({ source: 'platform', roleCode: 'tenant_admin', targetUserId: 301 }),
        }),
      })
    );
  });

  it('updates non-archived tenant settings and records platform-originated audit event', async () => {
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockPrisma.organizations.findFirst
      .mockResolvedValueOnce({
        id: 7,
        country_id: null,
        governorate_id: null,
        district_id: null,
        lifecycle_status: 'active',
      })
      .mockResolvedValueOnce({
        id: 7,
        legal_name: 'Updated Tenant Name',
        short_name: 'UTN',
        slug: 'org-7',
        country_id: null,
        governorate_id: null,
        district_id: null,
        is_active: true,
        lifecycle_status: 'active',
        status_changed_at: now,
        status_reason: null,
        create_date: now,
        description: 'Updated desc',
        phone: null,
        email: 'contact@org7.local',
        website: 'https://org7.local',
        default_language: 'ar',
        timezone: 'Asia/Aden',
        anonymous_complaints_policy: 'optional',
        write_date: now,
        status_changed_by_user_id: null,
        deleted_at: null,
        parent_id: null,
        root_organization_id: null,
        org_unit_type_id: null,
        country_ref: null,
        governorates: null,
        districts: null,
        status_changed_by: null,
      });

    const res = await request(buildApp())
      .patch('/api/platform/tenants/7')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        legalName: 'Updated Tenant Name',
        shortName: 'UTN',
        email: 'contact@org7.local',
        website: 'https://org7.local',
        anonymousComplaintsPolicy: 'optional',
      });

    expect(res.status).toBe(200);
    expect(res.body.data.legalName).toBe('Updated Tenant Name');
    expect(mockTx.organizations.update).toHaveBeenCalledTimes(1);
    expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organization_id: 7,
          actor_user_id: 1,
          action: 'organization.updated',
          metadata: expect.objectContaining({ source: 'platform' }),
        }),
      })
    );
  });
});
