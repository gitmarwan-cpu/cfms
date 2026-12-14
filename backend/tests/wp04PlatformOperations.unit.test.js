'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const SESSION_ID = '55555555-5555-4555-8555-555555555555';

const mockTx = {
  $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
  $executeRaw: jest.fn().mockResolvedValue(1),
  organizations: {
    findUnique: jest.fn().mockResolvedValue({ id: 7, deleted_at: null }),
    findFirst: jest.fn(),
    update: jest.fn(),
  },
  users: {
    findUnique: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
  },
  roles: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  permissions: {
    findMany: jest.fn(),
    count: jest.fn(),
  },
  role_permissions: {
    findMany: jest.fn(),
    deleteMany: jest.fn(),
    createMany: jest.fn(),
  },
  user_organizations: {
    count: jest.fn(),
  },
  user_roles: {
    count: jest.fn(),
  },
  user_platform_roles: {
    findMany: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    delete: jest.fn(),
  },
  user_sessions: {
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  approval_requests: {
    create: jest.fn(),
    findUnique: jest.fn(),
    updateMany: jest.fn(),
  },
  audit_logs: {
    create: jest.fn().mockResolvedValue({ id: 9001 }),
  },
};

const mockPrisma = {
  users: {
    findUnique: jest.fn(),
    count: jest.fn(),
    aggregate: jest.fn(),
  },
  organizations: {
    groupBy: jest.fn(),
    count: jest.fn(),
  },
  user_organizations: {
    count: jest.fn(),
    findFirst: jest.fn(),
  },
  user_roles: {
    findMany: jest.fn(),
  },
  user_platform_roles: {
    findMany: jest.fn(),
  },
  user_permission_overrides: {
    findMany: jest.fn(),
  },
  roles: {
    count: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
  },
  permissions: {
    findMany: jest.fn(),
    count: jest.fn(),
  },
  user_sessions: {
    findFirst: jest.fn(),
    update: jest.fn(),
    count: jest.fn(),
  },
  approval_requests: {
    count: jest.fn(),
    findMany: jest.fn(),
    findUnique: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  audit_logs: {
    count: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn().mockResolvedValue({ id: 9002 }),
  },
  platform_settings: {
    findUnique: jest.fn(),
  },
  $transaction: jest.fn((cb) => cb(mockTx)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const platformDashboardRoutes = require('../src/routes/platformDashboardRoutes').default;
const platformTenantRoutes = require('../src/routes/platformTenantRoutes').default;
const platformUserRoutes = require('../src/routes/platformUserRoutes').default;
const platformRoleRoutes = require('../src/routes/platformRoleRoutes').default;
const { computeApprovalPayloadHash } = require('../src/services/approvalService.ts');
const { errorHandler } = require('../src/middlewares/errorHandler');

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/platform', platformDashboardRoutes);
  app.use('/api/platform', platformTenantRoutes);
  app.use('/api/platform', platformUserRoutes);
  app.use('/api/platform/roles', platformRoleRoutes);
  app.use(errorHandler);
  return app;
};

const signToken = (userId) =>
  jwt.sign({ sub: String(userId), jti: SESSION_ID }, process.env.JWT_SECRET, { expiresIn: '1h' });

const mockActor = ({ id, isSuperAdmin = false, platformPerms = [], tenantPerms = [] }) => {
  const actorRow = {
    id,
    full_name: `User ${id}`,
    email: `user${id}@cfms.local`,
    is_active: true,
    is_super_admin: isSuperAdmin,
    create_date: new Date(),
    write_date: new Date(),
    create_uid: null,
    write_uid: null,
    primary_organization_node_id: null,
    default_organization_id: isSuperAdmin ? null : 1,
  };
  const platformRoleRows = platformPerms.length > 0
    ? [
        {
          roles: {
            code: 'platform_operator',
            scope: 'platform',
            role_permissions: platformPerms.map((code) => ({ permissions: { code, module: 'platform' } })),
          },
        },
      ]
    : [];
  mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.users.findUnique.mockResolvedValue(actorRow);
  mockTx.users.findUnique.mockResolvedValue(actorRow);
  mockPrisma.user_roles.findMany.mockResolvedValue(
    tenantPerms.length > 0
      ? [
          {
            organization_id: 1,
            organization_node_id: null,
            roles: {
              code: 'admin',
              scope: 'tenant',
              role_permissions: tenantPerms.map((code) => ({ permissions: { code, module: 'complaints' } })),
            },
          },
        ]
      : []
  );
  mockPrisma.user_permission_overrides.findMany.mockResolvedValue([]);
  mockPrisma.user_platform_roles.findMany.mockResolvedValue(platformRoleRows);
  mockTx.user_platform_roles.findMany.mockResolvedValue(platformRoleRows);
  mockTx.permissions.findMany.mockResolvedValue(platformPerms.map((code) => ({ code })));
};

describe('WP-04B & WP-04F — Platform Dashboard, Metrics, Four-Eyes Approvals & Impersonation Guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation((cb) => cb(mockTx));
    mockPrisma.platform_settings.findUnique.mockResolvedValue(null);
    mockPrisma.permissions.findMany.mockResolvedValue([]);
    mockTx.$queryRaw.mockResolvedValue([{ id: 1 }]);
    mockTx.organizations.findUnique.mockResolvedValue({ id: 7, deleted_at: null });
    mockTx.user_sessions.updateMany.mockResolvedValue({ count: 0 });
    mockTx.audit_logs.create.mockResolvedValue({ id: 9001 });
    mockTx.approval_requests.findUnique.mockReset();
    mockTx.users.findUnique.mockReset();
    mockTx.organizations.findFirst.mockReset();
  });

  it('returns aggregated-only platform dashboard with small-group suppression and no complaint content', async () => {
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });

    mockPrisma.organizations.groupBy.mockResolvedValue([
      { lifecycle_status: 'active', _count: { _all: 8 } },
      { lifecycle_status: 'suspended', _count: { _all: 2 } },
      { lifecycle_status: 'provisioning', _count: { _all: 1 } },
    ]);
    mockPrisma.organizations.count
      .mockResolvedValueOnce(11)
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(24);
    mockPrisma.users.count
      .mockResolvedValueOnce(50)
      .mockResolvedValueOnce(45)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(1);
    mockPrisma.user_organizations.count
      .mockResolvedValueOnce(40)
      .mockResolvedValueOnce(44);
    mockPrisma.user_roles.findMany.mockImplementation(async ({ where }) => {
      if (where?.roles?.code?.in) {
        return [{ user_id: 10 }, { user_id: 11 }];
      }
      return [];
    });
    mockPrisma.user_platform_roles.findMany.mockImplementation(async ({ where }) => {
      if (where?.users) {
        return [{ user_id: 2 }];
      }
      return [
        {
          roles: {
            code: 'platform_operator',
            scope: 'platform',
            role_permissions: [{ permissions: { code: 'platform.tenant.lifecycle', module: 'platform' } }],
          },
        },
      ];
    });
    mockPrisma.roles.count
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(5)
      .mockResolvedValueOnce(8);
    mockPrisma.user_sessions.count
      .mockResolvedValueOnce(12)
      .mockResolvedValueOnce(30);
    mockPrisma.approval_requests.count
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0);
    mockPrisma.audit_logs.count
      .mockResolvedValueOnce(6) // authFailures24h
      .mockResolvedValueOnce(0); // listPlatformAuditLogs total
    mockPrisma.audit_logs.findMany.mockResolvedValue([]);

    const res = await request(buildApp())
      .get('/api/platform/dashboard')
      .set('Authorization', `Bearer ${signToken(1)}`);

    expect(res.status).toBe(200);
    expect(res.body.data.privacyPolicy).toEqual({
      aggregationOnly: true,
      complaintContentExposed: false,
      smallGroupSuppressionThreshold: 5,
    });
    expect(res.body.data.organizations.total).toBe(11);
    expect(res.body.data.organizations.suppressedByStatus).toEqual(
      expect.arrayContaining([
        { key: 'active', count: 8, suppressed: false },
        { key: 'suspended', count: null, suppressed: true },
        { key: 'provisioning', count: null, suppressed: true },
        { key: 'deactivated', count: 0, suppressed: false },
      ])
    );
    expect(res.body.data.alerts.map((a) => a.id)).toEqual(
      expect.arrayContaining([
        'pending_approvals',
        'super_admin_mfa_missing',
        'suspended_tenants',
        'provisioning_tenants',
        'auth_failures_24h',
      ])
    );
    expect(mockPrisma.audit_logs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organization_id: null,
          actor_user_id: 1,
          action: 'platform.metrics.viewed',
        }),
      })
    );
  });

  it('rejects tenant-only users from GET /api/platform/dashboard and GET /api/platform/metrics with 403', async () => {
    mockActor({ id: 9, isSuperAdmin: false, tenantPerms: ['complaints.view_all', 'users.view'] });

    const dashRes = await request(buildApp())
      .get('/api/platform/dashboard')
      .set('Authorization', `Bearer ${signToken(9)}`);
    expect(dashRes.status).toBe(403);

    const metricsRes = await request(buildApp())
      .get('/api/platform/metrics')
      .set('Authorization', `Bearer ${signToken(9)}`);
    expect(metricsRes.status).toBe(403);
  });

  it('enforces Super Admin authority and Four-Eyes separation on approval endpoints', async () => {
    // Ordinary platform operator cannot create requests outside their permissions (e.g. platform_role.update)
    mockActor({ id: 3, isSuperAdmin: false, platformPerms: ['platform.tenant.lifecycle'] });
    const forbiddenCreate = await request(buildApp())
      .post('/api/platform/approvals')
      .set('Authorization', `Bearer ${signToken(3)}`)
      .send({ action: 'platform_role.update', entityType: 'role', entityId: 12, payload: { nameAr: 'تعديل غير مصرح' } });
    expect(forbiddenCreate.status).toBe(403);

    // Super Admin #1 creates approval request
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockTx.approval_requests.create.mockResolvedValue({
      id: 42,
      action: 'tenant.archive',
      organization_id: 7,
      entity_type: 'organization',
      entity_id: 7,
      status: 'pending',
      requested_by_user_id: 1,
    });
    const createdRes = await request(buildApp())
      .post('/api/platform/approvals')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        action: 'tenant.archive',
        organizationId: 7,
        entityType: 'organization',
        entityId: 7,
        payload: { reason: 'End of contract' },
      });
    expect(createdRes.status).toBe(201);
    expect(createdRes.body.data.id).toBe(42);

    // Self-approval by Super Admin #1 is rejected (403 FOUR_EYES_SELF_APPROVAL_FORBIDDEN)
    mockTx.approval_requests.findUnique.mockResolvedValue({
      id: 42,
      action: 'tenant.archive',
      organization_id: 7,
      entity_type: 'organization',
      entity_id: 7,
      payload_hash: 'abc',
      requested_by_user_id: 1,
      status: 'pending',
      expires_at: new Date(Date.now() + 60_000),
    });
    const selfApproveRes = await request(buildApp())
      .post('/api/platform/approvals/42/approve')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(selfApproveRes.status).toBe(403);

    // Super Admin #2 approves cleanly
    mockActor({ id: 2, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockTx.approval_requests.updateMany.mockResolvedValue({ count: 1 });
    mockTx.approval_requests.findUnique
      .mockResolvedValueOnce({
        id: 42,
        action: 'tenant.archive',
        organization_id: 7,
        entity_type: 'organization',
        entity_id: 7,
        payload_hash: 'abc',
        requested_by_user_id: 1,
        status: 'pending',
        expires_at: new Date(Date.now() + 60_000),
      })
      .mockResolvedValueOnce({
        id: 42,
        status: 'approved',
        requested_by_user_id: 1,
        approved_by_user_id: 2,
      });

    const approveRes = await request(buildApp())
      .post('/api/platform/approvals/42/approve')
      .set('Authorization', `Bearer ${signToken(2)}`);
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.data.status).toBe('approved');
  });

  it('keeps impersonation fail-closed (available: false, POST returns 503 IMPERSONATION_UNAVAILABLE) even for Super Admin', async () => {
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.users.manage'] });

    const statusRes = await request(buildApp())
      .get('/api/platform/impersonation/status')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.available).toBe(false);
    expect(statusRes.body.data.code).toBe('IMPERSONATION_UNAVAILABLE');
    expect(statusRes.body.data.requiredControls).toMatchObject({
      minReasonLength: 10,
      ticketRequired: true,
      recentMfaMinutes: 10,
      maxDurationMinutes: 30,
      notifyTenantOwner: true,
    });

    const startRes = await request(buildApp())
      .post('/api/platform/impersonation/start')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        targetUserId: 50,
        reason: 'Investigating urgent production incident',
        ticketId: 'SUP-1234',
        durationMinutes: 15,
      });
    expect(startRes.status).toBe(503);
    expect(startRes.body.details?.code || startRes.body.code).toBe('IMPERSONATION_UNAVAILABLE');
  });

  it('returns small-group-suppressed metrics from GET /api/platform/metrics and records audit log', async () => {
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockPrisma.organizations.groupBy.mockResolvedValue([
      { lifecycle_status: 'active', _count: { _all: 6 } },
      { lifecycle_status: 'archived', _count: { _all: 3 } },
    ]);
    mockPrisma.users.aggregate.mockResolvedValue({ _count: { _all: 25 } });
    mockPrisma.organizations.count.mockResolvedValue(6);

    const res = await request(buildApp())
      .get('/api/platform/metrics')
      .set('Authorization', `Bearer ${signToken(1)}`);

    expect(res.status).toBe(200);
    expect(res.body.data.privacyPolicy.aggregationOnly).toBe(true);
    expect(res.body.data.organizations.byLifecycleStatus).toEqual([
      { key: 'active', count: 6, suppressed: false },
      { key: 'archived', count: null, suppressed: true },
    ]);
    expect(mockPrisma.audit_logs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'platform.metrics.viewed',
          entity_type: 'platform_metrics',
        }),
      })
    );
  });

  it('enforces Four-Eyes rules on reject and cancel approval endpoints', async () => {
    const futureExpiry = new Date(Date.now() + 60_000);
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockTx.approval_requests.findUnique.mockResolvedValue({
      id: 77,
      action: 'tenant.archive',
      organization_id: 7,
      requested_by_user_id: 1,
      status: 'pending',
      expires_at: futureExpiry,
    });

    const selfRejectRes = await request(buildApp())
      .post('/api/platform/approvals/77/reject')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ reason: 'self reject' });
    expect(selfRejectRes.status).toBe(403);

    // Other Super Admin cannot cancel requester's approval
    mockActor({ id: 2, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    const foreignCancelRes = await request(buildApp())
      .post('/api/platform/approvals/77/cancel')
      .set('Authorization', `Bearer ${signToken(2)}`);
    expect(foreignCancelRes.status).toBe(403);

    // Requester #1 cancels their own request cleanly
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockTx.approval_requests.updateMany.mockResolvedValue({ count: 1 });
    mockTx.approval_requests.findUnique
      .mockResolvedValueOnce({
        id: 77,
        action: 'tenant.archive',
        organization_id: 7,
        requested_by_user_id: 1,
        status: 'pending',
        expires_at: futureExpiry,
      })
      .mockResolvedValueOnce({
        id: 77,
        status: 'cancelled',
        requested_by_user_id: 1,
      });

    const cancelRes = await request(buildApp())
      .post('/api/platform/approvals/77/cancel')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.status).toBe('cancelled');
  });

  it('validates approval creation payloads and listing filters with 422/404 instead of 500', async () => {
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });

    const invalidFilterRes = await request(buildApp())
      .get('/api/platform/approvals')
      .query({ status: 'bogus_status' })
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(invalidFilterRes.status).toBe(422);

    const invalidActionFilterRes = await request(buildApp())
      .get('/api/platform/approvals')
      .query({ action: 'bogus.action' })
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(invalidActionFilterRes.status).toBe(422);

    const invalidTtlRes = await request(buildApp())
      .post('/api/platform/approvals')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        action: 'tenant.archive',
        organizationId: 7,
        entityType: 'organization',
        entityId: 7,
        payload: { reason: 'check' },
        ttlHours: 'not-a-number',
      });
    expect(invalidTtlRes.status).toBe(422);

    const invalidEntityTypeRes = await request(buildApp())
      .post('/api/platform/approvals')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        action: 'tenant.archive',
        entityType: { nested: true },
        payload: { reason: 'check' },
      });
    expect(invalidEntityTypeRes.status).toBe(422);

    const invalidReasonRes = await request(buildApp())
      .post('/api/platform/approvals')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        action: 'tenant.archive',
        entityType: 'organization',
        reason: 12345,
        payload: { reason: 'check' },
      });
    expect(invalidReasonRes.status).toBe(422);

    mockTx.organizations.findUnique.mockResolvedValueOnce(null);
    const missingOrgRes = await request(buildApp())
      .post('/api/platform/approvals')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        action: 'tenant.archive',
        organizationId: 999999,
        entityType: 'organization',
        entityId: 999999,
        payload: { reason: 'check' },
      });
    expect(missingOrgRes.status).toBe(404);
  });

  it('expires overdue pending requests on reject/cancel and allows requester cancellation of unexecuted approved requests', async () => {
    const expiredAt = new Date(Date.now() - 60_000);
    const futureAt = new Date(Date.now() + 60_000);

    // Non-requester rejecting an expired pending request transitions it to expired and returns 410
    mockActor({ id: 2, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockTx.approval_requests.findUnique.mockResolvedValueOnce({
      id: 88,
      action: 'tenant.archive',
      organization_id: 7,
      requested_by_user_id: 1,
      status: 'pending',
      expires_at: expiredAt,
    });
    mockTx.approval_requests.updateMany.mockResolvedValueOnce({ count: 1 });

    const expiredRejectRes = await request(buildApp())
      .post('/api/platform/approvals/88/reject')
      .set('Authorization', `Bearer ${signToken(2)}`)
      .send({ reason: 'too late' });
    expect(expiredRejectRes.status).toBe(410);
    expect(expiredRejectRes.body.details?.code || expiredRejectRes.body.code).toBe('FOUR_EYES_EXPIRED');
    expect(mockTx.approval_requests.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 88, status: 'pending' },
        data: expect.objectContaining({ status: 'expired' }),
      })
    );

    // Requester cancelling an expired pending request transitions it to expired and returns 410
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockTx.approval_requests.findUnique.mockResolvedValueOnce({
      id: 89,
      action: 'tenant.archive',
      organization_id: 7,
      requested_by_user_id: 1,
      status: 'pending',
      expires_at: expiredAt,
    });
    mockTx.approval_requests.updateMany.mockResolvedValueOnce({ count: 1 });

    const expiredCancelRes = await request(buildApp())
      .post('/api/platform/approvals/89/cancel')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(expiredCancelRes.status).toBe(410);
    expect(expiredCancelRes.body.details?.code || expiredCancelRes.body.code).toBe('FOUR_EYES_EXPIRED');

    // Requester can cancel an unexecuted approved request cleanly
    mockTx.approval_requests.findUnique
      .mockResolvedValueOnce({
        id: 90,
        action: 'tenant.archive',
        organization_id: 7,
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: futureAt,
      })
      .mockResolvedValueOnce({
        id: 90,
        status: 'cancelled',
        requested_by_user_id: 1,
        approved_by_user_id: 2,
      });
    mockTx.approval_requests.updateMany.mockResolvedValueOnce({ count: 1 });

    const cancelApprovedRes = await request(buildApp())
      .post('/api/platform/approvals/90/cancel')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(cancelApprovedRes.status).toBe(200);
    expect(cancelApprovedRes.body.data.status).toBe('cancelled');
  });

  it('rejects unauthenticated requests on dashboard, metrics, and approval routes with 401', async () => {
    const app = buildApp();
    for (const reqPromise of [
      request(app).get('/api/platform/dashboard'),
      request(app).get('/api/platform/metrics'),
      request(app).get('/api/platform/approvals'),
      request(app).post('/api/platform/approvals/1/execute'),
    ]) {
      const res = await reqPromise;
      expect(res.status).toBe(401);
    }
  });

  it('returns payloadSnapshot on GET /api/platform/approvals for reviewer visibility without complaint content', async () => {
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockPrisma.approval_requests.findMany.mockResolvedValue([
      {
        id: 101,
        action: 'super_admin.status_change',
        organization_id: null,
        entity_type: 'user',
        entity_id: 50,
        payload_snapshot: { isSuperAdmin: true },
        reason: 'Promote backup operator',
        status: 'pending',
        expires_at: new Date('2026-12-06T12:00:00Z'),
        resolved_at: null,
        executed_at: null,
        created_at: new Date('2026-12-05T12:00:00Z'),
        requested_by_user_id: 1,
        approved_by_user_id: null,
        rejected_by_user_id: null,
        requester: { id: 1, full_name: 'SA One', email: 'sa1@cfms.local' },
        approver: null,
        rejecter: null,
      },
    ]);

    const res = await request(buildApp())
      .get('/api/platform/approvals')
      .set('Authorization', `Bearer ${signToken(1)}`);

    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({
      id: 101,
      action: 'super_admin.status_change',
      payloadSnapshot: { isSuperAdmin: true },
    });
    expect(res.body.data[0]).not.toHaveProperty('complaints');
  });

  it('blocks direct API bypass across sensitive operations without an approved Four-Eyes request', async () => {
    mockActor({
      id: 1,
      isSuperAdmin: true,
      platformPerms: [
        'platform.tenant.lifecycle',
        'platform.users.manage',
        'platform.roles.manage',
      ],
    });
    mockPrisma.permissions.findMany.mockResolvedValue([
      { code: 'platform.tenant.lifecycle' },
      { code: 'platform.users.manage' },
      { code: 'platform.roles.manage' },
    ]);

    const app = buildApp();

    // 1. Archive tenant without approvalRequestId -> 403 FOUR_EYES_APPROVAL_REQUIRED
    const archiveBypass = await request(app)
      .patch('/api/platform/tenants/7/archive')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ reason: 'Direct archive bypass' });
    expect(archiveBypass.status).toBe(403);
    expect(archiveBypass.body.details?.code).toBe('FOUR_EYES_APPROVAL_REQUIRED');
    expect(mockTx.organizations.update).not.toHaveBeenCalled();

    // 2. Super Admin status change without approvalRequestId -> 403 FOUR_EYES_APPROVAL_REQUIRED
    const superAdminBypass = await request(app)
      .patch('/api/platform/users/50/super-admin')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ isSuperAdmin: true });
    expect(superAdminBypass.status).toBe(403);
    expect(superAdminBypass.body.details?.code).toBe('FOUR_EYES_APPROVAL_REQUIRED');
    expect(mockTx.users.update).not.toHaveBeenCalled();

    // 3. Assign platform role without approvalRequestId -> 403 FOUR_EYES_APPROVAL_REQUIRED
    const assignRoleBypass = await request(app)
      .post('/api/platform/users/50/platform-roles')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ roleId: 3 });
    expect(assignRoleBypass.status).toBe(403);
    expect(assignRoleBypass.body.details?.code).toBe('FOUR_EYES_APPROVAL_REQUIRED');
    expect(mockTx.user_platform_roles.create).not.toHaveBeenCalled();

    // 4. Revoke platform role without approvalRequestId -> 403 FOUR_EYES_APPROVAL_REQUIRED
    const revokeRoleBypass = await request(app)
      .delete('/api/platform/users/50/platform-roles/3')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(revokeRoleBypass.status).toBe(403);
    expect(revokeRoleBypass.body.details?.code).toBe('FOUR_EYES_APPROVAL_REQUIRED');
    expect(mockTx.user_platform_roles.delete).not.toHaveBeenCalled();

    // 5. Update platform role permissions/isActive without approvalRequestId -> 403 FOUR_EYES_APPROVAL_REQUIRED
    mockPrisma.roles.findUnique.mockResolvedValue({
      id: 12,
      code: 'custom_platform_ops',
      name_ar: 'تشغيل',
      name_en: 'Ops',
      description: null,
      is_system: false,
      is_active: true,
      scope: 'platform',
      organization_id: null,
    });
    const rolePermBypass = await request(app)
      .put('/api/platform/roles/12')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ permissionIds: [1] });
    expect(rolePermBypass.status).toBe(403);
    expect(rolePermBypass.body.details?.code).toBe('FOUR_EYES_APPROVAL_REQUIRED');
    expect(mockTx.roles.update).not.toHaveBeenCalled();

    // 6. Metadata-only platform role label edit still succeeds without Four-Eyes
    mockPrisma.roles.findFirst.mockResolvedValue({
      id: 12,
      code: 'custom_platform_ops',
      name_ar: 'تشغيل محدّث',
      name_en: 'Ops',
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
    const metadataEdit = await request(app)
      .put('/api/platform/roles/12')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ nameAr: 'تشغيل محدّث' });
    expect(metadataEdit.status).toBe(200);
    expect(mockTx.roles.update).toHaveBeenCalledTimes(1);
  });

  it('executes approved Four-Eyes requests atomically via POST /api/platform/approvals/:id/execute and enforces state/authority/rollback', async () => {
    const app = buildApp();
    const futureExpiry = new Date(Date.now() + 60_000);

    // Ordinary platform operator cannot execute approvals (403)
    mockActor({ id: 3, isSuperAdmin: false, platformPerms: ['platform.tenant.lifecycle'] });
    const nonSaExecute = await request(app)
      .post('/api/platform/approvals/200/execute')
      .set('Authorization', `Bearer ${signToken(3)}`);
    expect(nonSaExecute.status).toBe(403);

    // Super Admin #1 executes an approved tenant.archive request
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockPrisma.permissions.findMany.mockResolvedValue([{ code: 'platform.tenant.lifecycle' }]);
    mockTx.permissions.findMany.mockResolvedValue([{ code: 'platform.tenant.lifecycle' }]);
    mockTx.user_platform_roles.findMany.mockResolvedValue([]);
    const archivePayload = { reason: 'Approved contract closure' };
    mockTx.users.findUnique.mockResolvedValue({ id: 1, is_active: true, is_super_admin: true });
    mockTx.approval_requests.findUnique
      .mockResolvedValueOnce({
        id: 200,
        action: 'tenant.archive',
        organization_id: 7,
        entity_type: 'organization',
        entity_id: 7,
        payload_hash: computeApprovalPayloadHash(archivePayload),
        payload_snapshot: archivePayload,
        reason: 'Archive org 7',
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: futureExpiry,
      })
      .mockResolvedValueOnce({
        id: 200,
        action: 'tenant.archive',
        organization_id: 7,
        entity_type: 'organization',
        entity_id: 7,
        payload_hash: computeApprovalPayloadHash(archivePayload),
        payload_snapshot: archivePayload,
        reason: 'Archive org 7',
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: futureExpiry,
      })
      .mockResolvedValueOnce({
        id: 200,
        status: 'executed',
        action: 'tenant.archive',
        executed_at: new Date(),
      });
    mockTx.approval_requests.updateMany.mockResolvedValue({ count: 1 });
    mockTx.organizations.findFirst.mockResolvedValue({ id: 7, lifecycle_status: 'deactivated' });
    mockTx.organizations.update.mockResolvedValue({
      id: 7,
      lifecycle_status: 'archived',
      is_active: false,
      status_changed_at: new Date(),
      status_changed_by_user_id: 1,
      status_reason: 'Approved contract closure',
    });

    const execArchiveRes = await request(app)
      .post('/api/platform/approvals/200/execute')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(execArchiveRes.status).toBe(200);
    expect(execArchiveRes.body.data.status).toBe('executed');
    expect(mockTx.organizations.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 7 },
        data: expect.objectContaining({ lifecycle_status: 'archived', is_active: false }),
      })
    );
    expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'approval_request.executed' }),
      })
    );
    expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'organization.lifecycle.changed' }),
      })
    );

    // Replay of already-executed request returns 409 FOUR_EYES_INVALID_STATE
    mockTx.approval_requests.findUnique.mockResolvedValueOnce({
      id: 200,
      status: 'executed',
      action: 'tenant.archive',
      requested_by_user_id: 1,
      approved_by_user_id: 2,
      expires_at: futureExpiry,
    });
    const replayRes = await request(app)
      .post('/api/platform/approvals/200/execute')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(replayRes.status).toBe(409);
    expect(replayRes.body.details?.code).toBe('FOUR_EYES_INVALID_STATE');

    // Domain failure inside transaction (e.g. active tenant cannot jump straight to archived) aborts and keeps transaction consistent
    mockTx.organizations.update.mockClear();
    mockTx.approval_requests.findUnique
      .mockResolvedValueOnce({
        id: 201,
        action: 'tenant.archive',
        organization_id: 7,
        entity_type: 'organization',
        entity_id: 7,
        payload_hash: computeApprovalPayloadHash(archivePayload),
        payload_snapshot: archivePayload,
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: futureExpiry,
      })
      .mockResolvedValueOnce({
        id: 201,
        action: 'tenant.archive',
        organization_id: 7,
        entity_type: 'organization',
        entity_id: 7,
        payload_hash: computeApprovalPayloadHash(archivePayload),
        payload_snapshot: archivePayload,
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: futureExpiry,
      });
    mockTx.organizations.findFirst.mockResolvedValueOnce({ id: 7, lifecycle_status: 'active' });

    const failedExecRes = await request(app)
      .post('/api/platform/approvals/201/execute')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(failedExecRes.status).toBe(409);
    expect(mockTx.organizations.update).not.toHaveBeenCalled();

    // Deferred action fails cleanly with 501 FOUR_EYES_EXECUTION_NOT_IMPLEMENTED before consuming approval
    mockTx.approval_requests.updateMany.mockClear();
    mockTx.audit_logs.create.mockClear();
    const deletePayload = { reason: 'Permanent deletion deferred' };
    mockTx.approval_requests.findUnique.mockResolvedValueOnce({
      id: 202,
      action: 'tenant.delete',
      organization_id: 7,
      entity_type: 'organization',
      entity_id: 7,
      payload_hash: computeApprovalPayloadHash(deletePayload),
      payload_snapshot: deletePayload,
      requested_by_user_id: 1,
      approved_by_user_id: 2,
      status: 'approved',
      expires_at: futureExpiry,
    });
    const unimplementedRes = await request(app)
      .post('/api/platform/approvals/202/execute')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(unimplementedRes.status).toBe(501);
    expect(unimplementedRes.body.details?.code).toBe('FOUR_EYES_EXECUTION_NOT_IMPLEMENTED');
    expect(mockTx.approval_requests.updateMany).not.toHaveBeenCalled();
    expect(mockTx.audit_logs.create).not.toHaveBeenCalled();
  });

  it('executes approved super_admin.status_change and platform_user.role_change via /approvals/:id/execute and allows direct endpoints only with matching bound approvalRequestId', async () => {
    const app = buildApp();
    const futureExpiry = new Date(Date.now() + 60_000);
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.users.manage'] });
    mockPrisma.permissions.findMany.mockResolvedValue([{ code: 'platform.users.manage' }]);

    // 1. super_admin.status_change via execute endpoint
    const saPayload = { isSuperAdmin: true };
    mockTx.users.findUnique
      .mockResolvedValueOnce({ id: 1, is_active: true, is_super_admin: true }) // executor check in executeApprovalRequest
      .mockResolvedValueOnce({ id: 1, is_active: true, is_super_admin: true }) // actor check in updateSuperAdminStatusInTransaction
      .mockResolvedValueOnce({
        id: 50,
        full_name: 'Target SA',
        email: 'target@cfms.local',
        is_active: true,
        is_super_admin: false,
        create_date: new Date(),
        write_date: new Date(),
        default_organization_id: null,
        primary_organization_node_id: null,
        primary_organization_node: null,
      });
    mockTx.user_organizations.count.mockResolvedValue(0);
    mockTx.user_roles.count.mockResolvedValue(0);
    mockTx.users.update.mockResolvedValue({
      id: 50,
      full_name: 'Target SA',
      email: 'target@cfms.local',
      is_active: true,
      is_super_admin: true,
      create_date: new Date(),
      write_date: new Date(),
      default_organization_id: null,
      primary_organization_node_id: null,
      primary_organization_node: null,
    });
    mockTx.approval_requests.updateMany.mockResolvedValue({ count: 1 });
    mockTx.approval_requests.findUnique
      .mockResolvedValueOnce({
        id: 301,
        action: 'super_admin.status_change',
        organization_id: null,
        entity_type: 'user',
        entity_id: 50,
        payload_hash: computeApprovalPayloadHash(saPayload),
        payload_snapshot: saPayload,
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: futureExpiry,
      })
      .mockResolvedValueOnce({
        id: 301,
        action: 'super_admin.status_change',
        organization_id: null,
        entity_type: 'user',
        entity_id: 50,
        payload_hash: computeApprovalPayloadHash(saPayload),
        payload_snapshot: saPayload,
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: futureExpiry,
      })
      .mockResolvedValueOnce({ id: 301, status: 'executed', action: 'super_admin.status_change' });

    const saExecRes = await request(app)
      .post('/api/platform/approvals/301/execute')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(saExecRes.status).toBe(200);
    expect(saExecRes.body.data.status).toBe('executed');
    expect(mockTx.users.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 50 }, data: expect.objectContaining({ is_super_admin: true }) })
    );

    // 2. Direct endpoint succeeds ONLY when bound approvalRequestId matches action/entity/payload
    const assignPayload = { operation: 'assign', roleId: 3 };
    mockTx.approval_requests.findUnique.mockResolvedValueOnce({
      id: 302,
      action: 'platform_user.role_change',
      organization_id: null,
      entity_type: 'user',
      entity_id: 50,
      payload_hash: computeApprovalPayloadHash(assignPayload),
      payload_snapshot: assignPayload,
      requested_by_user_id: 1,
      approved_by_user_id: 2,
      status: 'approved',
      expires_at: futureExpiry,
    });
    mockTx.roles.findFirst.mockResolvedValueOnce({
      id: 3,
      code: 'platform_auditor',
      role_permissions: [],
    });
    mockTx.users.findUnique
      .mockResolvedValueOnce({ id: 50, is_active: true, is_super_admin: false })
      .mockResolvedValueOnce({ is_active: true, is_super_admin: true });
    mockTx.user_platform_roles.findMany.mockResolvedValue([]);
    mockTx.permissions.findMany.mockResolvedValue([{ code: 'platform.users.manage' }]);
    mockTx.user_platform_roles.findUnique.mockResolvedValueOnce(null);
    mockTx.user_platform_roles.create.mockResolvedValueOnce({
      id: 88,
      user_id: 50,
      role_id: 3,
      create_date: new Date(),
      write_date: new Date(),
      roles: {
        id: 3,
        code: 'platform_auditor',
        name_ar: 'مدقق منصة',
        name_en: 'Platform Auditor',
        scope: 'platform',
        organization_id: null,
        is_active: true,
      },
    });

    const directWithApprovalRes = await request(app)
      .post('/api/platform/users/50/platform-roles')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ roleId: 3, approvalRequestId: 302 });
    expect(directWithApprovalRes.status).toBe(201);
    expect(mockTx.user_platform_roles.create).toHaveBeenCalledTimes(1);

    // 3. platform_role.update via /approvals/:id/execute updates permissions atomically
    const roleUpdatePayload = { nameAr: 'مشغل محدث', permissionIds: [1], isActive: true };
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.roles.manage'] });
    mockPrisma.permissions.findMany.mockResolvedValue([{ id: 1, code: 'platform.roles.manage', module: 'platform' }]);
    mockTx.users.findUnique
      .mockResolvedValueOnce({ id: 1, is_active: true, is_super_admin: true }) // executor check
      .mockResolvedValueOnce({ is_active: true, is_super_admin: true }); // getActorPlatformPermissionCodes
    mockTx.approval_requests.findUnique
      .mockResolvedValueOnce({
        id: 303,
        action: 'platform_role.update',
        organization_id: null,
        entity_type: 'role',
        entity_id: 12,
        payload_hash: computeApprovalPayloadHash(roleUpdatePayload),
        payload_snapshot: roleUpdatePayload,
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: futureExpiry,
      })
      .mockResolvedValueOnce({
        id: 303,
        action: 'platform_role.update',
        organization_id: null,
        entity_type: 'role',
        entity_id: 12,
        payload_hash: computeApprovalPayloadHash(roleUpdatePayload),
        payload_snapshot: roleUpdatePayload,
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: futureExpiry,
      })
      .mockResolvedValueOnce({ id: 303, status: 'executed', action: 'platform_role.update' });
    mockTx.roles.findUnique.mockResolvedValueOnce({
      id: 12,
      code: 'custom_platform_ops',
      name_ar: 'تشغيل',
      name_en: 'Ops',
      description: null,
      is_system: false,
      is_active: true,
      scope: 'platform',
      organization_id: null,
    });
    mockTx.role_permissions.findMany.mockResolvedValueOnce([]);
    mockTx.permissions.findMany
      .mockResolvedValueOnce([{ id: 1, code: 'platform.roles.manage', module: 'platform' }])
      .mockResolvedValueOnce([{ id: 1, code: 'platform.roles.manage', module: 'platform' }]);
    mockTx.permissions.count.mockResolvedValueOnce(1);
    mockTx.user_platform_roles.findMany.mockResolvedValue([]);

    const execRoleUpdateRes = await request(app)
      .post('/api/platform/approvals/303/execute')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(execRoleUpdateRes.status).toBe(200);
    expect(execRoleUpdateRes.body.data.status).toBe('executed');
    expect(mockTx.role_permissions.deleteMany).toHaveBeenCalledWith({ where: { role_id: 12 } });
    expect(mockTx.role_permissions.createMany).toHaveBeenCalledTimes(1);
  });

  it('verifies WP-04B frontend pages wire approval creation, execution, unauthorized feedback, and RTL/LTR contracts', () => {
    const dashboardSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/admin/PlatformDashboardPage.tsx'),
      'utf8'
    );
    expect(dashboardSrc).toContain('executePlatformApproval');
    expect(dashboardSrc).toContain('rejectPlatformApproval');
    expect(dashboardSrc).toContain('fetchPlatformApproval');
    expect(dashboardSrc).toContain('openApprovalReview');
    expect(dashboardSrc).toContain('handleReviewPendingApprovals');
    expect(dashboardSrc).toContain('تنفيذ الآن');
    expect(dashboardSrc).toContain('عرض للقراءة فقط');
    expect(dashboardSrc).toContain('dir="ltr"');

    const adminUiSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/components/admin/AdminUi.tsx'),
      'utf8'
    );
    expect(adminUiSrc).toContain("confirmLabel ?? 'تأكيد الحذف'");
    expect(adminUiSrc).not.toContain('admin-btn-primary');

    const userDetailSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/admin/PlatformUserDetailPage.tsx'),
      'utf8'
    );
    expect(userDetailSrc).toContain('createPlatformApproval');
    expect(userDetailSrc).toContain("action: 'super_admin.status_change'");
    expect(userDetailSrc).toContain("action: 'platform_user.role_change'");
    expect(userDetailSrc).toContain('/admin/platform#approvals');

    const rolesSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/admin/PlatformRolesPage.tsx'),
      'utf8'
    );
    expect(rolesSrc).toContain('createPlatformApproval');
    expect(rolesSrc).toContain("action: 'platform_role.update'");
    expect(rolesSrc).toContain('/admin/platform#approvals');

    const tenantDetailSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/admin/PlatformTenantDetailPage.tsx'),
      'utf8'
    );
    expect(tenantDetailSrc).toContain('createPlatformApproval');
    expect(tenantDetailSrc).toContain("action: 'tenant.archive'");
    expect(tenantDetailSrc).toContain('FOUR_EYES_APPROVAL_REQUIRED');
  });

  it('authorizes dedicated users.is_super_admin on authorizeAnyPlatformPermission with zero platform/tenant roles and empty permissions catalog', async () => {
    // Dedicated Super Admin with ZERO user_platform_roles, ZERO user_roles, and even empty permissions catalog
    mockActor({ id: 99, isSuperAdmin: true, platformPerms: [], tenantPerms: [] });
    mockPrisma.permissions.findMany.mockResolvedValue([]);
    mockPrisma.organizations.groupBy.mockResolvedValue([]);
    mockPrisma.organizations.count.mockResolvedValue(0);
    mockPrisma.users.count.mockResolvedValue(1);
    mockPrisma.user_organizations.count.mockResolvedValue(0);
    mockPrisma.user_roles.findMany.mockResolvedValue([]);
    mockPrisma.user_platform_roles.findMany.mockResolvedValue([]);
    mockPrisma.roles.count.mockResolvedValue(0);
    mockPrisma.user_sessions.count.mockResolvedValue(1);
    mockPrisma.approval_requests.count.mockResolvedValue(0);
    mockPrisma.audit_logs.count.mockResolvedValue(0);
    mockPrisma.audit_logs.findMany.mockResolvedValue([]);

    const app = buildApp();
    const meToken = signToken(99);
    const dashRes = await request(app)
      .get('/api/platform/dashboard')
      .set('Authorization', `Bearer ${meToken}`);
    expect(dashRes.status).toBe(200);
    expect(dashRes.body.data.privacyPolicy.aggregationOnly).toBe(true);
  });

  it('validates approval payloads on creation, redacts payloadSnapshot for non-Super-Admins, and rejects tampered snapshots before consumption', async () => {
    const app = buildApp();
    const futureExpiry = new Date(Date.now() + 60_000);

    // 1. Creation rejects unknown keys & mismatched entityType with 422
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.users.manage'] });
    mockTx.users.findUnique.mockResolvedValue({ id: 1, is_active: true, is_super_admin: true });

    const unknownFieldRes = await request(app)
      .post('/api/platform/approvals')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        action: 'super_admin.status_change',
        entityType: 'user',
        entityId: 50,
        payload: { isSuperAdmin: true, secretToken: 'leak' },
      });
    expect(unknownFieldRes.status).toBe(422);
    expect(mockTx.approval_requests.create).not.toHaveBeenCalled();

    const wrongEntityTypeRes = await request(app)
      .post('/api/platform/approvals')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        action: 'tenant.archive',
        organizationId: 7,
        entityType: 'user',
        entityId: 7,
        payload: { reason: 'mismatch' },
      });
    expect(wrongEntityTypeRes.status).toBe(422);
    expect(mockTx.approval_requests.create).not.toHaveBeenCalled();

    // 2. GET /api/platform/approvals redacts payloadSnapshot for non-Super-Admin platform operators
    //    and sanitizes extra keys for active Super Admins
    mockPrisma.approval_requests.findMany.mockResolvedValue([
      {
        id: 401,
        action: 'super_admin.status_change',
        organization_id: null,
        entity_type: 'user',
        entity_id: 50,
        payload_snapshot: { isSuperAdmin: true, unexpectedSecret: 'should-strip' },
        reason: 'Promote',
        status: 'pending',
        expires_at: futureExpiry,
        resolved_at: null,
        executed_at: null,
        created_at: new Date(),
        requested_by_user_id: 1,
        approved_by_user_id: null,
        rejected_by_user_id: null,
        requester: { id: 1, full_name: 'SA 1', email: 'sa1@cfms.local' },
        approver: null,
        rejecter: null,
      },
    ]);

    mockActor({ id: 3, isSuperAdmin: false, platformPerms: ['platform.tenant.lifecycle'] });
    const opListRes = await request(app)
      .get('/api/platform/approvals')
      .set('Authorization', `Bearer ${signToken(3)}`);
    expect(opListRes.status).toBe(200);
    expect(opListRes.body.data[0].payloadSnapshot).toBeNull();

    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    const saListRes = await request(app)
      .get('/api/platform/approvals')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(saListRes.status).toBe(200);
    expect(saListRes.body.data[0].payloadSnapshot).toEqual({ isSuperAdmin: true });

    // 3. Execution rejects tampered snapshot (hash mismatch) and mismatched entity_type BEFORE calling updateMany
    mockTx.approval_requests.updateMany.mockClear();
    mockTx.approval_requests.findUnique.mockResolvedValueOnce({
      id: 402,
      action: 'super_admin.status_change',
      organization_id: null,
      entity_type: 'user',
      entity_id: 50,
      payload_hash: computeApprovalPayloadHash({ isSuperAdmin: false }),
      payload_snapshot: { isSuperAdmin: true }, // tampered relative to payload_hash
      requested_by_user_id: 1,
      approved_by_user_id: 2,
      status: 'approved',
      expires_at: futureExpiry,
    }).mockResolvedValueOnce({
      id: 402,
      action: 'super_admin.status_change',
      organization_id: null,
      entity_type: 'user',
      entity_id: 50,
      payload_hash: computeApprovalPayloadHash({ isSuperAdmin: false }),
      payload_snapshot: { isSuperAdmin: true },
      requested_by_user_id: 1,
      approved_by_user_id: 2,
      status: 'approved',
      expires_at: futureExpiry,
    });

    const tamperedExecRes = await request(app)
      .post('/api/platform/approvals/402/execute')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(tamperedExecRes.status).toBe(403);
    expect(tamperedExecRes.body.details?.code).toBe('FOUR_EYES_BINDING_MISMATCH');
    expect(mockTx.approval_requests.updateMany).not.toHaveBeenCalled();

    // 4. Execution enforces FOR UPDATE row lock and in-transaction active Super Admin revalidation
    mockTx.$queryRaw.mockClear();
    mockTx.users.findUnique.mockResolvedValueOnce({ id: 1, is_active: true, is_super_admin: false });
    const revokedSaExecRes = await request(app)
      .post('/api/platform/approvals/402/execute')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(revokedSaExecRes.status).toBe(403);
    expect(revokedSaExecRes.body.details?.code).toBe('PROTECTED_SUPER_ADMIN_REQUIRED');
    expect(mockTx.$queryRaw).toHaveBeenCalled();
  });

  it('supports GET /api/platform/approvals/:id review detail, RBAC redaction, expiry transition, and concurrent/duplicate approval protection', async () => {
    const app = buildApp();
    const futureExpiry = new Date(Date.now() + 60_000);
    const pastExpiry = new Date(Date.now() - 60_000);

    // 1. Unauthenticated -> 401; Tenant-only user -> 403
    const unauthRes = await request(app).get('/api/platform/approvals/501');
    expect(unauthRes.status).toBe(401);

    mockActor({ id: 40, isSuperAdmin: false, platformPerms: [], tenantPerms: ['complaints.view_all'] });
    const tenantRes = await request(app)
      .get('/api/platform/approvals/501')
      .set('Authorization', `Bearer ${signToken(40)}`);
    expect(tenantRes.status).toBe(403);

    // 2. Invalid/missing ID -> 404
    mockActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    const invalidIdRes = await request(app)
      .get('/api/platform/approvals/not-a-number')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(invalidIdRes.status).toBe(404);

    mockPrisma.approval_requests.findUnique.mockResolvedValueOnce(null);
    const missingRes = await request(app)
      .get('/api/platform/approvals/9999')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(missingRes.status).toBe(404);

    // 3. Super Admin gets sanitized payloadSnapshot; non-Super-Admin operator gets redacted payloadSnapshot
    const reviewRow = {
      id: 501,
      action: 'platform_role.update',
      organization_id: null,
      entity_type: 'role',
      entity_id: 12,
      payload_snapshot: { nameAr: 'مدقق', permissionIds: [1, 2], secretExtra: 'strip-me' },
      reason: 'Update permissions',
      status: 'pending',
      expires_at: futureExpiry,
      resolved_at: null,
      executed_at: null,
      created_at: new Date(),
      requested_by_user_id: 1,
      approved_by_user_id: null,
      rejected_by_user_id: null,
      requester: { id: 1, full_name: 'SA One', email: 'sa1@cfms.local' },
      approver: null,
      rejecter: null,
    };
    mockPrisma.approval_requests.findUnique.mockResolvedValueOnce(reviewRow);
    const saDetailRes = await request(app)
      .get('/api/platform/approvals/501')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(saDetailRes.status).toBe(200);
    expect(saDetailRes.body.data).toMatchObject({
      id: 501,
      status: 'pending',
      payloadSnapshot: { nameAr: 'مدقق', permissionIds: [1, 2] },
      requester: { id: 1, fullName: 'SA One', email: 'sa1@cfms.local' },
    });
    expect(saDetailRes.body.data.payloadSnapshot).not.toHaveProperty('secretExtra');

    mockActor({ id: 3, isSuperAdmin: false, platformPerms: ['platform.tenant.lifecycle'] });
    mockPrisma.approval_requests.findUnique.mockResolvedValueOnce(reviewRow);
    const opDetailRes = await request(app)
      .get('/api/platform/approvals/501')
      .set('Authorization', `Bearer ${signToken(3)}`);
    expect(opDetailRes.status).toBe(403);
    expect(opDetailRes.body.details?.code).toBe('APPROVAL_VIEW_FORBIDDEN');

    // 4. Stale pending request with past expires_at auto-transitions to expired on GET /:id
    mockActor({ id: 2, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockPrisma.approval_requests.findUnique.mockResolvedValueOnce({
      ...reviewRow,
      id: 502,
      expires_at: pastExpiry,
    });
    mockPrisma.approval_requests.updateMany.mockResolvedValueOnce({ count: 1 });
    const expiredDetailRes = await request(app)
      .get('/api/platform/approvals/502')
      .set('Authorization', `Bearer ${signToken(2)}`);
    expect(expiredDetailRes.status).toBe(200);
    expect(expiredDetailRes.body.data.status).toBe('expired');
    expect(mockPrisma.approval_requests.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 502, status: 'pending' }),
        data: expect.objectContaining({ status: 'expired' }),
      })
    );

    // 5. Duplicate and concurrent approve/reject return 409; non-Super-Admin approve/reject return 403
    mockActor({ id: 3, isSuperAdmin: false, platformPerms: ['platform.tenant.lifecycle'] });
    const opApproveRes = await request(app)
      .post('/api/platform/approvals/501/approve')
      .set('Authorization', `Bearer ${signToken(3)}`);
    expect(opApproveRes.status).toBe(403);

    // Revoked Super Admin mid-flight (auth middleware stale or in-tx recheck) also fails with 403
    mockActor({ id: 2, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockTx.users.findUnique.mockResolvedValueOnce({ id: 2, is_active: true, is_super_admin: false });
    const revokedApproveRes = await request(app)
      .post('/api/platform/approvals/501/approve')
      .set('Authorization', `Bearer ${signToken(2)}`);
    expect(revokedApproveRes.status).toBe(403);
    expect(revokedApproveRes.body.details?.code).toBe('PROTECTED_SUPER_ADMIN_REQUIRED');

    mockActor({ id: 2, isSuperAdmin: true, platformPerms: ['platform.tenant.lifecycle'] });
    mockTx.users.findUnique.mockResolvedValue({ id: 2, is_active: true, is_super_admin: true });
    mockTx.approval_requests.findUnique.mockResolvedValueOnce({
      ...reviewRow,
      status: 'approved',
      approved_by_user_id: 2,
    });
    const duplicateApproveRes = await request(app)
      .post('/api/platform/approvals/501/approve')
      .set('Authorization', `Bearer ${signToken(2)}`);
    expect(duplicateApproveRes.status).toBe(409);
    expect(duplicateApproveRes.body.details?.code).toBe('FOUR_EYES_INVALID_STATE');

    mockTx.approval_requests.findUnique.mockResolvedValueOnce({
      ...reviewRow,
      status: 'pending',
    });
    mockTx.approval_requests.updateMany.mockResolvedValueOnce({ count: 0 });
    const concurrentApproveRes = await request(app)
      .post('/api/platform/approvals/501/approve')
      .set('Authorization', `Bearer ${signToken(2)}`);
    expect(concurrentApproveRes.status).toBe(409);
    expect(concurrentApproveRes.body.details?.code).toBe('FOUR_EYES_CONFLICT');

    mockTx.approval_requests.findUnique.mockResolvedValueOnce({
      ...reviewRow,
      status: 'pending',
    });
    mockTx.approval_requests.updateMany.mockResolvedValueOnce({ count: 0 });
    const concurrentRejectRes = await request(app)
      .post('/api/platform/approvals/501/reject')
      .set('Authorization', `Bearer ${signToken(2)}`)
      .send({ reason: 'Concurrent test' });
    expect(concurrentRejectRes.status).toBe(409);
    expect(concurrentRejectRes.body.details?.code).toBe('FOUR_EYES_CONFLICT');
  });
});
