'use strict';

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const mockTx = {
  sla_rules: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  reference_list_items: { findFirst: jest.fn() },
  organizations: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
  users: { findFirst: jest.fn(), findMany: jest.fn() },
  user_roles: { findMany: jest.fn() },
  user_permission_overrides: { findMany: jest.fn() },
  complaints: { findMany: jest.fn(), updateMany: jest.fn() },
  complaint_escalation_events: { create: jest.fn() },
  notification_outbox: { upsert: jest.fn() },
  audit_logs: { create: jest.fn() },
};

const mockPrisma = {
  sla_rules: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  organizations: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
  permissions: { findMany: jest.fn() },
  users: { findUnique: jest.fn(), findFirst: jest.fn() },
  user_sessions: { findFirst: jest.fn(), update: jest.fn() },
  user_organizations: { findFirst: jest.fn() },
  user_roles: { findMany: jest.fn() },
  user_platform_roles: { findMany: jest.fn() },
  user_permission_overrides: { findMany: jest.fn() },
  $transaction: jest.fn((cb) => cb(mockTx)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(1),
  withAuditOrigin: (metadata) => metadata,
}));

const slaRoutes = require('../src/routes/slaRoutes').default;
const organizationRoutes = require('../src/routes/organizationRoutes').default;
const { errorHandler } = require('../src/middlewares/errorHandler');
const slaService = require('../src/services/slaService');
const { recordAuditEvent } = require('../src/services/auditService');

const SESSION_ID = '55555555-5555-4555-8555-555555555555';
const signToken = (userId) =>
  jwt.sign({ sub: String(userId), jti: SESSION_ID }, process.env.JWT_SECRET, { expiresIn: '1h' });

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/sla-rules', slaRoutes);
  app.use('/api/organization', organizationRoutes);
  app.use(errorHandler);
  return app;
};

const setupAuthenticatedTenantUser = ({
  userId = 10,
  orgId = 7,
  isSuperAdmin = false,
  roleGrants = [],
  platformPermissions = [],
}) => {
  mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.users.findUnique.mockResolvedValue({
    id: userId,
    full_name: 'Actor',
    email: 'actor@org7.local',
    is_active: true,
    is_super_admin: isSuperAdmin,
    create_date: new Date(),
    write_date: new Date(),
    default_organization_id: isSuperAdmin ? null : orgId,
    primary_organization_node_id: null,
  });
  mockPrisma.user_organizations.findFirst.mockResolvedValue(
    isSuperAdmin ? null : { organization_id: orgId }
  );
  mockPrisma.user_roles.findMany.mockResolvedValue(
    roleGrants.map((grant) => ({
      organization_id: orgId,
      organization_node_id: grant.orgUnitId ?? null,
      roles: {
        code: grant.roleCode ?? 'custom',
        scope: 'tenant',
        role_permissions: grant.codes.map((code) => ({ permissions: { code, module: code.split('.')[0] } })),
      },
    }))
  );
  mockPrisma.user_permission_overrides.findMany.mockResolvedValue([]);
  mockPrisma.user_platform_roles.findMany.mockResolvedValue(
    platformPermissions.length > 0
      ? [{
          roles: {
            code: 'platform_admin',
            scope: 'platform',
            role_permissions: platformPermissions.map((code) => ({ permissions: { code, module: 'platform' } })),
          },
        }]
      : []
  );
  mockPrisma.permissions.findMany.mockResolvedValue(
    isSuperAdmin ? platformPermissions.map((code) => ({ code })) : []
  );
};

describe('WP-06 Escalation Configuration Governance (v1.2 §4.1)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation((cb) => cb(mockTx));
    mockTx.sla_rules.findMany.mockResolvedValue([]);
    mockTx.user_permission_overrides.findMany.mockResolvedValue([]);
    mockTx.notification_outbox.upsert.mockResolvedValue({});
  });

  it('decouples complaints.escalation.manage from organization.manage on SLA routes and organization settings', async () => {
    const app = buildApp();

    // 1. Actor holding ONLY organization.manage cannot create SLA rules or alter slaEscalation
    setupAuthenticatedTenantUser({
      userId: 11,
      orgId: 7,
      roleGrants: [{ codes: ['organization.view', 'organization.manage'] }],
    });

    const createDenied = await request(app)
      .post('/api/sla-rules')
      .set('Authorization', `Bearer ${signToken(11)}`)
      .send({
        name: 'Rule A',
        firstResponseHours: 2,
        resolutionHours: 8,
        escalationIntervalHours: 4,
      });
    expect(createDenied.status).toBe(403);

    mockPrisma.organizations.findUnique.mockResolvedValue({
      id: 7,
      parent_id: null,
      root_organization_id: null,
      org_unit_type_id: null,
      notification_settings: {},
    });
    const policySmuggleDenied = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${signToken(11)}`)
      .send({
        notificationSettings: {
          slaEscalation: { enabled: true, permissionCodes: ['complaints.view_all'], matchMode: 'any' },
        },
      });
    expect(policySmuggleDenied.status).toBe(403);

    // 2. Actor holding ONLY complaints.escalation.manage CAN manage rules & escalation policy, CANNOT alter org settings
    setupAuthenticatedTenantUser({
      userId: 12,
      orgId: 7,
      roleGrants: [{ codes: ['complaints.escalation.manage'] }],
    });
    const now = new Date();
    mockTx.sla_rules.create.mockResolvedValue({
      id: 101,
      organization_id: 7,
      name: 'Escalation Rule 1',
      complaint_type: null,
      category_item_id: null,
      priority_item_id: null,
      is_sensitive: null,
      first_response_hours: 4,
      resolution_hours: 24,
      escalation_interval_hours: 6,
      max_escalation_level: 3,
      escalation_target_user_id: null,
      escalation_target_organization_id: null,
      is_active: true,
      create_date: now,
      write_date: now,
      create_uid: 12,
      write_uid: 12,
    });

    const createAllowed = await request(app)
      .post('/api/sla-rules')
      .set('Authorization', `Bearer ${signToken(12)}`)
      .send({
        name: 'Escalation Rule 1',
        firstResponseHours: 4,
        resolutionHours: 24,
        escalationIntervalHours: 6,
      });
    expect(createAllowed.status).toBe(201);
    expect(recordAuditEvent).toHaveBeenCalledWith(
      mockTx,
      expect.objectContaining({
        organizationId: 7,
        actorUserId: 12,
        action: 'sla_rule.created',
      })
    );

    const orgUpdateDenied = await request(app)
      .put('/api/organization')
      .set('Authorization', `Bearer ${signToken(12)}`)
      .send({ legalName: 'Hijacked Org Name' });
    expect(orgUpdateDenied.status).toBe(403);
  });

  it('rejects Super Admin and Platform Admin from accessing tenant escalation configuration routes', async () => {
    const app = buildApp();
    setupAuthenticatedTenantUser({
      userId: 1,
      isSuperAdmin: true,
      platformPermissions: ['platform.tenant.lifecycle'],
    });

    const res = await request(app)
      .get('/api/sla-rules')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .set('x-organization-id', '7');
    expect(res.status).toBe(403);
  });

  it('validates escalation destinations belong to same active tenant and actor cannot configure above their node scope', async () => {
    const app = buildApp();
    setupAuthenticatedTenantUser({
      userId: 20,
      orgId: 7,
      roleGrants: [{ codes: ['complaints.escalation.manage'], orgUnitId: 50 }],
    });

    // Node-scoped supervisor cannot create a tenant-wide rule (escalationTargetOrganizationId = null)
    const tenantWideRejected = await request(app)
      .post('/api/sla-rules')
      .set('Authorization', `Bearer ${signToken(20)}`)
      .send({
        name: 'Scope Escalation Attempt',
        firstResponseHours: 2,
        resolutionHours: 10,
        escalationIntervalHours: 4,
      });
    expect(tenantWideRejected.status).toBe(403);

    // Node-scoped supervisor cannot target another node (Node 51)
    const otherNodeRejected = await request(app)
      .post('/api/sla-rules')
      .set('Authorization', `Bearer ${signToken(20)}`)
      .send({
        name: 'Other Node Attempt',
        firstResponseHours: 2,
        resolutionHours: 10,
        escalationIntervalHours: 4,
        escalationTargetOrganizationId: 51,
      });
    expect(otherNodeRejected.status).toBe(403);

    // Targeting inactive or foreign node within same org fails with 422
    mockTx.organizations.findFirst.mockResolvedValue(null);
    const missingNodeRejected = await request(app)
      .post('/api/sla-rules')
      .set('Authorization', `Bearer ${signToken(20)}`)
      .send({
        name: 'Invalid Node',
        firstResponseHours: 2,
        resolutionHours: 10,
        escalationIntervalHours: 4,
        escalationTargetOrganizationId: 50,
      });
    expect(missingNodeRejected.status).toBe(422);

    // Targeting an ineligible user (outside node / lacking complaint permissions) fails with 422
    mockTx.organizations.findFirst.mockResolvedValue({ id: 50 });
    mockTx.users.findFirst.mockResolvedValue({ id: 99 });
    mockTx.users.findMany.mockResolvedValue([]); // userHasEffectiveTenantPermissionAtScope returns false
    const ineligibleUserRejected = await request(app)
      .post('/api/sla-rules')
      .set('Authorization', `Bearer ${signToken(20)}`)
      .send({
        name: 'Ineligible User',
        firstResponseHours: 2,
        resolutionHours: 10,
        escalationIntervalHours: 4,
        escalationTargetOrganizationId: 50,
        escalationTargetUserId: 99,
      });
    expect(ineligibleUserRejected.status).toBe(422);

    // Targeting active Node 50 + eligible handler 33 in Node 50 succeeds!
    mockTx.users.findMany.mockResolvedValue([{ id: 33 }]);
    mockTx.user_roles.findMany.mockResolvedValue([
      {
        user_id: 33,
        roles: { role_permissions: [{ permissions: { code: 'complaints.assign' } }] },
      },
    ]);
    const now = new Date();
    mockTx.sla_rules.create.mockResolvedValue({
      id: 105,
      organization_id: 7,
      name: 'Node 50 Rule',
      complaint_type: null,
      category_item_id: null,
      priority_item_id: null,
      is_sensitive: null,
      first_response_hours: 2,
      resolution_hours: 10,
      escalation_interval_hours: 4,
      max_escalation_level: 3,
      escalation_target_user_id: 33,
      escalation_target_organization_id: 50,
      is_active: true,
      create_date: now,
      write_date: now,
      create_uid: 20,
      write_uid: 20,
    });

    const allowedRes = await request(app)
      .post('/api/sla-rules')
      .set('Authorization', `Bearer ${signToken(20)}`)
      .send({
        name: 'Node 50 Rule',
        firstResponseHours: 2,
        resolutionHours: 10,
        escalationIntervalHours: 4,
        escalationTargetOrganizationId: 50,
        escalationTargetUserId: 33,
      });
    expect(allowedRes.status).toBe(201);
    expect(allowedRes.body.data.escalationTargetOrganizationId).toBe(50);
    expect(allowedRes.body.data.escalationTargetUserId).toBe(33);
  });

  it('executes automated SLA escalation in worker mode independently of rule creator and notifies configured destination', async () => {
    const overdueAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    mockTx.complaints.findMany.mockResolvedValue([
      {
        id: 200,
        status: 'in_review',
        write_date: new Date(Date.now() - 10 * 60 * 60 * 1000),
        sla_rule_id: 105,
        sla_due_at: overdueAt,
        sla_status: 'on_track',
        escalation_level: 0,
        assigned_to_user_id: null,
        assigned_to_organization_id: null,
        sla_rules: {
          escalation_interval_hours: 2,
          max_escalation_level: 3,
          escalation_target_user_id: 33,
          escalation_target_organization_id: 50,
        },
      },
    ]);
    mockTx.complaints.updateMany.mockResolvedValue({ count: 1 });
    mockTx.complaint_escalation_events.create.mockResolvedValue({ id: 1 });
    mockTx.users.findMany.mockResolvedValue([{ id: 33 }]);
    mockTx.user_roles.findMany.mockResolvedValue([
      {
        user_id: 33,
        roles: { role_permissions: [{ permissions: { code: 'complaints.assign' } }] },
      },
    ]);

    const result = await slaService.evaluateOrganizationSla(7, { now: new Date() });
    expect(result.escalated).toBe(1);
    expect(mockTx.complaint_escalation_events.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          complaint_id: 200,
          assigned_to_user_id: 33,
          assigned_to_organization_id: 50,
          triggered_by_user_id: null,
        }),
      })
    );
    expect(mockTx.notification_outbox.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          recipient_user_id: 33,
          notification_type: 'complaint.escalated',
        }),
      })
    );
  });
});
