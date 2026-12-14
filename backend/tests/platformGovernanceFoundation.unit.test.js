'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { Prisma } = require('@prisma/client');

const SESSION_ID = '77777777-7777-4777-8777-777777777777';
const now = new Date('2026-12-14T02:00:00.000Z');

let storedCatalog = null;

const TENANT_PERMISSIONS = [
  { id: 10, code: 'organization.view', module: 'organization', description_ar: 'عرض المؤسسة', create_date: now, write_date: now, create_uid: null, write_uid: null },
  { id: 11, code: 'complaints.view_all', module: 'complaints', description_ar: 'عرض كل الشكاوى', create_date: now, write_date: now, create_uid: null, write_uid: null },
];

const mockTx = {
  $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
  $executeRaw: jest.fn().mockResolvedValue(1),
  users: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  user_sessions: {
    findFirst: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  user_platform_roles: {
    findMany: jest.fn().mockResolvedValue([]),
  },
  organizations: {
    findUnique: jest.fn(),
  },
  permissions: {
    findMany: jest.fn(async ({ where }) => {
      if (where?.id?.in) return TENANT_PERMISSIONS.filter((p) => where.id.in.includes(p.id));
      return TENANT_PERMISSIONS;
    }),
    count: jest.fn().mockResolvedValue(0),
  },
  platform_settings: {
    findUnique: jest.fn(async () => (storedCatalog ? { settings: { templates: storedCatalog } } : null)),
    upsert: jest.fn(async ({ create, update }) => {
      const payload = update?.settings || create?.settings;
      storedCatalog = payload.templates;
      return { category: 'tenant_role_templates', settings: payload };
    }),
  },
  approval_requests: {
    create: jest.fn(),
    findFirst: jest.fn().mockResolvedValue(null),
    findUnique: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  audit_logs: {
    create: jest.fn().mockResolvedValue({ id: 8801 }),
  },
};

const mockPrisma = {
  users: {
    findUnique: jest.fn(),
    count: jest.fn(),
  },
  user_sessions: {
    findFirst: jest.fn(),
    update: jest.fn(),
  },
  user_roles: {
    findMany: jest.fn().mockResolvedValue([]),
  },
  user_permission_overrides: {
    findMany: jest.fn().mockResolvedValue([]),
  },
  user_platform_roles: {
    findMany: jest.fn().mockResolvedValue([]),
  },
  permissions: {
    findMany: jest.fn().mockResolvedValue([
      { code: 'platform.roles.manage', module: 'platform' },
      { code: 'platform.users.manage', module: 'platform' },
      { code: 'platform.tenant.lifecycle', module: 'platform' },
    ]),
  },
  platform_settings: {
    findUnique: jest.fn(async () => (storedCatalog ? { settings: { templates: storedCatalog } } : null)),
  },
  approval_requests: {
    findMany: jest.fn().mockResolvedValue([]),
    findUnique: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  audit_logs: {
    create: jest.fn().mockResolvedValue({ id: 8802 }),
  },
  $transaction: jest.fn((cb) => cb(mockTx)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const platformDashboardRoutes = require('../src/routes/platformDashboardRoutes').default;
const platformUserRoutes = require('../src/routes/platformUserRoutes').default;
const { errorHandler } = require('../src/middlewares/errorHandler');
const {
  GOVERNANCE_ACTIONS,
  governancePolicyRegistry,
  getGovernancePolicy,
  isSelfAdministrativeAllowed,
  getPublicGovernancePolicySummary,
} = require('../src/services/governancePolicyRegistry.ts');
const {
  cancelApprovalRequest,
  computeApprovalDedupeKey,
  computeApprovalPayloadHash,
  consumeApprovedRequest,
} = require('../src/services/approvalService.ts');

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/platform', platformDashboardRoutes);
  app.use('/api/platform', platformUserRoutes);
  app.use(errorHandler);
  return app;
};

const signToken = (userId) =>
  jwt.sign({ sub: String(userId), jti: SESSION_ID }, process.env.JWT_SECRET, { expiresIn: '1h' });

const mockActor = ({
  id,
  isSuperAdmin = false,
  isActive = true,
  mfaEnabled = true,
  mfaVerifiedAt = new Date(),
  platformPerms = [],
  tenantPerms = [],
}) => {
  const actorRow = {
    id,
    full_name: `Actor ${id}`,
    email: `actor${id}@cfms.local`,
    is_active: isActive,
    is_super_admin: isSuperAdmin,
    mfa_enabled: mfaEnabled,
    create_date: now,
    write_date: now,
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

  mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID, mfa_verified_at: mfaVerifiedAt });
  mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
  mockTx.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID, mfa_verified_at: mfaVerifiedAt });
  mockPrisma.users.findUnique.mockResolvedValue(actorRow);
  mockTx.users.findUnique.mockResolvedValue(actorRow);
  mockPrisma.user_platform_roles.findMany.mockResolvedValue(platformRoleRows);
  mockTx.user_platform_roles.findMany.mockResolvedValue(platformRoleRows);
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
};

describe('Platform Governance Foundation (Policy Engine, Self-Administrative, Secondary SA, Expiry & Dedupe)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    storedCatalog = null;
    mockPrisma.$transaction.mockImplementation((cb) => cb(mockTx));
    mockTx.$queryRaw.mockResolvedValue([{ id: 1 }]);
    mockTx.users.count.mockResolvedValue(1);
    mockTx.users.findFirst.mockResolvedValue(null);
    mockTx.users.findMany.mockResolvedValue([]);
    mockTx.organizations.findUnique.mockResolvedValue({ id: 7, deleted_at: null });
    mockTx.approval_requests.findFirst.mockReset();
    mockTx.approval_requests.findFirst.mockResolvedValue(null);
    mockTx.approval_requests.findUnique.mockReset();
    mockPrisma.approval_requests.findUnique.mockReset();
    mockTx.approval_requests.updateMany.mockResolvedValue({ count: 1 });
    mockTx.user_sessions.updateMany.mockResolvedValue({ count: 0 });
    mockTx.audit_logs.create.mockResolvedValue({ id: 8801 });
  });

  describe('1. governancePolicyRegistry central specification', () => {
    it('defines complete policy metadata for every governance action', () => {
      expect(Object.isFrozen(governancePolicyRegistry)).toBe(true);
      for (const action of GOVERNANCE_ACTIONS) {
        const policy = getGovernancePolicy(action);
        expect(policy.action).toBe(action);
        expect(Array.isArray(policy.requestPermissions)).toBe(true);
        expect(policy.requestPermissions.length).toBeGreaterThan(0);
        expect(Array.isArray(policy.approvePermissions)).toBe(true);
        expect(Array.isArray(policy.executePermissions)).toBe(true);
        expect(typeof policy.requireRecentMfa).toBe('boolean');
        expect(typeof policy.requireIndependentReviewer).toBe('boolean');
        expect(typeof policy.executorImplemented).toBe('boolean');
        expect(getPublicGovernancePolicySummary(action).action).toBe(action);
      }
    });

    it('forbids self_administrative for high-risk actions and Super Admin revocation, while allowing role_template.update', () => {
      expect(isSelfAdministrativeAllowed(getGovernancePolicy('role_template.update'))).toBe(true);
      expect(isSelfAdministrativeAllowed(getGovernancePolicy('platform_role.update'))).toBe(true);
      expect(isSelfAdministrativeAllowed(getGovernancePolicy('platform_user.role_change'))).toBe(true);

      expect(isSelfAdministrativeAllowed(getGovernancePolicy('tenant.delete'))).toBe(false);
      expect(isSelfAdministrativeAllowed(getGovernancePolicy('tenant.data_export'))).toBe(false);
      expect(isSelfAdministrativeAllowed(getGovernancePolicy('user.mfa_reset'))).toBe(false);
      expect(isSelfAdministrativeAllowed(getGovernancePolicy('tenant.archive'))).toBe(false);

      const saStatusPolicy = getGovernancePolicy('super_admin.status_change');
      expect(isSelfAdministrativeAllowed(saStatusPolicy, { payload: { isSuperAdmin: false } })).toBe(false);
      expect(isSelfAdministrativeAllowed(saStatusPolicy, { payload: { isSuperAdmin: true } })).toBe(true);
    });

    it('marks tenant.delete and tenant.data_export as lacking an implemented executor', () => {
      expect(getGovernancePolicy('tenant.delete').executorImplemented).toBe(false);
      expect(getGovernancePolicy('tenant.data_export').executorImplemented).toBe(false);
      expect(getGovernancePolicy('role_template.update').executorImplemented).toBe(true);
    });
  });

  describe('2. Sole Super Admin self_administrative workflow for role_template.update', () => {
    it('completes create -> self-approve -> execute with recent MFA, mandatory reason, and full audit trail', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);
      const futureExpiry = new Date(Date.now() + 3600_000);
      const templatePayload = { key: 'auditor', nameAr: 'مدقق محدث', permissionIds: [10, 11] };
      const reason = 'تحديث قالب المدقق في بيئة المدير الأعلى الوحيد مع تفعيل الضوابط';

      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(1);

      const createdRow = {
        id: 701,
        action: 'role_template.update',
        approval_mode: 'self_administrative',
        organization_id: null,
        entity_type: 'role_template',
        entity_id: null,
        payload_hash: computeApprovalPayloadHash(templatePayload),
        payload_snapshot: templatePayload,
        dedupe_key: computeApprovalDedupeKey('role_template.update', null, 'role_template', null, templatePayload),
        reason,
        mfa_verified_at: recentMfa,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        rejected_by_user_id: null,
        status: 'pending',
        expires_at: futureExpiry,
        resolved_at: null,
        executed_at: null,
        created_at: now,
        updated_at: now,
      };
      mockTx.approval_requests.create.mockResolvedValueOnce(createdRow);

      // 1. Create self_administrative request
      const createRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'role_template.update',
          approvalMode: 'self_administrative',
          entityType: 'role_template',
          payload: templatePayload,
          reason,
        });

      expect(createRes.status).toBe(201);
      expect(createRes.body.data.approval_mode).toBe('self_administrative');
      expect(mockTx.approval_requests.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            approval_mode: 'self_administrative',
            mfa_verified_at: recentMfa,
            reason,
          }),
        })
      );

      // 2. Self-approve under self_administrative mode
      const approvedRow = {
        ...createdRow,
        status: 'approved',
        approved_by_user_id: 1,
        resolved_at: new Date(),
      };
      mockTx.approval_requests.findUnique
        .mockResolvedValueOnce(createdRow)
        .mockResolvedValueOnce(approvedRow);

      const approveRes = await request(app)
        .post('/api/platform/approvals/701/approve')
        .set('Authorization', `Bearer ${signToken(1)}`);

      expect(approveRes.status).toBe(200);
      expect(approveRes.body.data.status).toBe('approved');
      expect(approveRes.body.data.approved_by_user_id).toBe(1);
      expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'approval_request.self_approved',
            metadata: expect.objectContaining({
              approvalMode: 'self_administrative',
              reason,
            }),
          }),
        })
      );

      // 3. Execute bound self_administrative approval
      const executedRow = { ...approvedRow, status: 'executed', executed_at: new Date() };
      mockTx.approval_requests.findUnique
        .mockResolvedValueOnce(approvedRow)
        .mockResolvedValueOnce(approvedRow)
        .mockResolvedValueOnce(executedRow);

      const execRes = await request(app)
        .post('/api/platform/approvals/701/execute')
        .set('Authorization', `Bearer ${signToken(1)}`);

      expect(execRes.status).toBe(200);
      expect(execRes.body.data.status).toBe('executed');
      expect(mockTx.platform_settings.upsert).toHaveBeenCalled();
    });

    it('rejects self_administrative without mandatory reason, without recent MFA, or when >1 Super Admin exists', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);
      const staleMfa = new Date(Date.now() - 20 * 60_000);

      // Missing/short reason -> 422
      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(1);
      const shortReasonRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'role_template.update',
          approvalMode: 'self_administrative',
          entityType: 'role_template',
          payload: { key: 'auditor', nameAr: 'مدقق' },
          reason: 'قصير',
        });
      expect(shortReasonRes.status).toBe(422);
      expect(shortReasonRes.body.details?.code).toBe('GOVERNANCE_SELF_ADMIN_REASON_REQUIRED');

      // Stale MFA -> 403 MFA_STEP_UP_REQUIRED
      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: staleMfa });
      const staleMfaRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'role_template.update',
          approvalMode: 'self_administrative',
          entityType: 'role_template',
          payload: { key: 'auditor', nameAr: 'مدقق' },
          reason: 'سبب إداري موثق لا يقل عن عشرة أحرف',
        });
      expect(staleMfaRes.status).toBe(403);
      expect(staleMfaRes.body.details?.code).toBe('MFA_STEP_UP_REQUIRED');

      // 2 active Super Admins -> 409 SELF_ADMIN_APPROVAL_BLOCKED_MULTIPLE_SUPER_ADMINS
      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(2);
      const multiSaRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'role_template.update',
          approvalMode: 'self_administrative',
          entityType: 'role_template',
          payload: { key: 'auditor', nameAr: 'مدقق' },
          reason: 'سبب إداري موثق لا يقل عن عشرة أحرف',
        });
      expect(multiSaRes.status).toBe(409);
      expect(multiSaRes.body.details?.code).toBe('SELF_ADMIN_APPROVAL_BLOCKED_MULTIPLE_SUPER_ADMINS');
    });

    it('blocks self_administrative if a second Super Admin was added between creation and approval/execution', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);
      const futureExpiry = new Date(Date.now() + 3600_000);
      const payload = { key: 'auditor', nameAr: 'مدقق محدث' };

      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(2);
      mockTx.approval_requests.findUnique.mockResolvedValueOnce({
        id: 702,
        action: 'role_template.update',
        approval_mode: 'self_administrative',
        organization_id: null,
        entity_type: 'role_template',
        entity_id: null,
        payload_hash: computeApprovalPayloadHash(payload),
        payload_snapshot: payload,
        reason: 'سبب إداري موثق أثناء وجود مدير واحد',
        mfa_verified_at: recentMfa,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        status: 'pending',
        expires_at: futureExpiry,
      });

      const approveBlockedRes = await request(app)
        .post('/api/platform/approvals/702/approve')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(approveBlockedRes.status).toBe(409);
      expect(approveBlockedRes.body.details?.code).toBe('SELF_ADMIN_APPROVAL_BLOCKED_MULTIPLE_SUPER_ADMINS');
    });
  });

  describe('3. High-risk blocking, unimplemented executors & invalid resolution paths', () => {
    it('blocks self_administrative for user.mfa_reset, tenant.archive, and super_admin revocation', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);
      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(1);

      const mfaSelfRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'user.mfa_reset',
          approvalMode: 'self_administrative',
          entityType: 'user',
          entityId: 50,
          payload: { reason: 'lost phone' },
          reason: 'سبب إداري موثق لمحاولة تجاوز',
        });
      expect(mfaSelfRes.status).toBe(403);
      expect(mfaSelfRes.body.details?.code).toBe('GOVERNANCE_SELF_ADMIN_FORBIDDEN');

      const archiveSelfRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'tenant.archive',
          approvalMode: 'self_administrative',
          organizationId: 7,
          entityType: 'organization',
          entityId: 7,
          payload: { reason: 'contract end' },
          reason: 'سبب إداري موثق لمحاولة أرشفة ذاتية',
        });
      expect(archiveSelfRes.status).toBe(403);
      expect(archiveSelfRes.body.details?.code).toBe('GOVERNANCE_SELF_ADMIN_FORBIDDEN');

      const saRevokeSelfRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'super_admin.status_change',
          approvalMode: 'self_administrative',
          entityType: 'user',
          entityId: 2,
          payload: { isSuperAdmin: false },
          reason: 'محاولة سحب صفة مدير أعلى ذاتياً',
        });
      expect(saRevokeSelfRes.status).toBe(403);
      expect(saRevokeSelfRes.body.details?.code).toBe('GOVERNANCE_SELF_ADMIN_FORBIDDEN');
    });

    it('blocks creating requests for unimplemented executors (tenant.delete, tenant.data_export) and sole-SA four_eyes deadlocks', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);
      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(1);

      const deleteCreateRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'tenant.delete',
          organizationId: 7,
          entityType: 'organization',
          entityId: 7,
          payload: { reason: 'hard delete' },
        });
      expect(deleteCreateRes.status).toBe(422);
      expect(deleteCreateRes.body.details?.code).toBe('GOVERNANCE_EXECUTOR_UNAVAILABLE');

      const exportCreateRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'tenant.data_export',
          organizationId: 7,
          entityType: 'organization',
          entityId: 7,
          payload: { format: 'json', scope: 'all', reason: 'export' },
        });
      expect(exportCreateRes.status).toBe(422);
      expect(exportCreateRes.body.details?.code).toBe('GOVERNANCE_EXECUTOR_UNAVAILABLE');

      // Sole SA trying to create four_eyes user.mfa_reset (no independent reviewer exists)
      const soleSaDeadlockRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'user.mfa_reset',
          approvalMode: 'four_eyes',
          entityType: 'user',
          entityId: 50,
          payload: { reason: 'lost device' },
        });
      expect(soleSaDeadlockRes.status).toBe(409);
      expect(soleSaDeadlockRes.body.details?.code).toBe('GOVERNANCE_NO_INDEPENDENT_REVIEWER');
    });
  });

  describe('4. Safe monitored provisioning of a second Super Admin', () => {
    it('allows sole active Super Admin with recent MFA and reason to create a second Super Admin, then blocks a third via bootstrap', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);

      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValueOnce(1);
      mockTx.users.create.mockResolvedValueOnce({
        id: 2,
        full_name: 'Second Super Admin',
        email: 'sa2@cfms.local',
        is_active: true,
        is_super_admin: true,
        create_date: now,
        write_date: now,
        create_uid: 1,
        write_uid: 1,
        default_organization_id: null,
        primary_organization_node_id: null,
        primary_organization_node: null,
      });

      const res = await request(app)
        .post('/api/platform/users/super-admin-provision')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          fullName: 'Second Super Admin',
          email: 'sa2@cfms.local',
          password: 'StrongPassword!123',
          reason: 'تهيئة مدير أعلى ثانٍ لتفعيل الموافقة المزدوجة',
        });

      expect(res.status).toBe(201);
      expect(res.body.data.isSuperAdmin).toBe(true);
      expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'super_admin.secondary_provisioned',
            organization_id: null,
          }),
        })
      );

      // Once 2 active Super Admins exist, secondary bootstrap path is locked (must use Four-Eyes)
      mockTx.users.count.mockResolvedValueOnce(2);
      const thirdRes = await request(app)
        .post('/api/platform/users/super-admin-provision')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          fullName: 'Third Super Admin',
          email: 'sa3@cfms.local',
          password: 'StrongPassword!123',
          reason: 'محاولة إنشاء مدير ثالث خارج مسار Four-Eyes',
        });
      expect(thirdRes.status).toBe(409);
      expect(thirdRes.body.details?.code).toBe('FOUR_EYES_REQUIRED_MULTIPLE_SUPER_ADMINS');
    });
  });

  describe('5. Lower-privilege operator request submission, self-approval prevention & visibility isolation', () => {
    it('allows operator with platform.tenant.lifecycle to submit tenant.archive, blocks self-approval, and isolates visibility', async () => {
      const app = buildApp();
      mockActor({ id: 3, isSuperAdmin: false, platformPerms: ['platform.tenant.lifecycle'] });
      mockTx.users.count.mockResolvedValue(1);
      mockTx.approval_requests.create.mockResolvedValueOnce({
        id: 750,
        action: 'tenant.archive',
        approval_mode: 'four_eyes',
        organization_id: 7,
        entity_type: 'organization',
        entity_id: 7,
        requested_by_user_id: 3,
        status: 'pending',
        expires_at: new Date(Date.now() + 3600_000),
        created_at: now,
      });

      const submitRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(3)}`)
        .send({
          action: 'tenant.archive',
          organizationId: 7,
          entityType: 'organization',
          entityId: 7,
          payload: { reason: 'نهاية عقد المؤسسة' },
        });
      expect(submitRes.status).toBe(201);

      // Operator cannot self-approve their own request
      const selfApproveRes = await request(app)
        .post('/api/platform/approvals/750/approve')
        .set('Authorization', `Bearer ${signToken(3)}`);
      expect(selfApproveRes.status).toBe(403);

      // Operator cannot view another user's request (403 APPROVAL_VIEW_FORBIDDEN)
      mockPrisma.approval_requests.findUnique.mockResolvedValueOnce({
        id: 751,
        action: 'role_template.update',
        requested_by_user_id: 1,
        status: 'pending',
        expires_at: new Date(Date.now() + 3600_000),
      });
      const foreignGetRes = await request(app)
        .get('/api/platform/approvals/751')
        .set('Authorization', `Bearer ${signToken(3)}`);
      expect(foreignGetRes.status).toBe(403);
      expect(foreignGetRes.body.details?.code).toBe('APPROVAL_VIEW_FORBIDDEN');

      // Operator can view their own request (200)
      mockPrisma.approval_requests.findUnique.mockResolvedValueOnce({
        id: 750,
        action: 'tenant.archive',
        approval_mode: 'four_eyes',
        organization_id: 7,
        entity_type: 'organization',
        entity_id: 7,
        payload_snapshot: { reason: 'نهاية عقد المؤسسة' },
        reason: null,
        status: 'pending',
        expires_at: new Date(Date.now() + 3600_000),
        resolved_at: null,
        executed_at: null,
        created_at: now,
        requested_by_user_id: 3,
        approved_by_user_id: null,
        rejected_by_user_id: null,
        requester: { id: 3, full_name: 'Actor 3', email: 'actor3@cfms.local' },
        approver: null,
        rejecter: null,
      });
      const ownGetRes = await request(app)
        .get('/api/platform/approvals/750')
        .set('Authorization', `Bearer ${signToken(3)}`);
      expect(ownGetRes.status).toBe(200);
      expect(ownGetRes.body.data.id).toBe(750);
    });
  });

  describe('6. Approved-request expiry & active request deduplication', () => {
    it('transitions elapsed approved requests to expired on read, cancel, and execute', async () => {
      const app = buildApp();
      const pastExpiry = new Date(Date.now() - 60_000);
      const payload = { reason: 'End of contract' };

      mockActor({ id: 1, isSuperAdmin: true });
      mockTx.users.count.mockResolvedValue(2);

      // On GET /:id
      mockPrisma.approval_requests.findUnique.mockResolvedValueOnce({
        id: 760,
        action: 'tenant.archive',
        approval_mode: 'four_eyes',
        organization_id: 7,
        entity_type: 'organization',
        entity_id: 7,
        payload_snapshot: payload,
        reason: null,
        status: 'approved',
        expires_at: pastExpiry,
        resolved_at: new Date(Date.now() - 120_000),
        executed_at: null,
        created_at: new Date(Date.now() - 180_000),
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        rejected_by_user_id: null,
        requester: { id: 1, full_name: 'SA 1', email: 'sa1@cfms.local' },
        approver: { id: 2, full_name: 'SA 2', email: 'sa2@cfms.local' },
        rejecter: null,
      });
      const getExpiredRes = await request(app)
        .get('/api/platform/approvals/760')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(getExpiredRes.status).toBe(200);
      expect(getExpiredRes.body.data.status).toBe('expired');
      expect(mockPrisma.approval_requests.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 760, status: 'approved' }),
          data: expect.objectContaining({ status: 'expired' }),
        })
      );

      // On execute -> 410 FOUR_EYES_EXPIRED and persists approved -> expired
      const expiredApprovedRow = {
        id: 761,
        action: 'tenant.archive',
        approval_mode: 'four_eyes',
        organization_id: 7,
        entity_type: 'organization',
        entity_id: 7,
        payload_hash: computeApprovalPayloadHash(payload),
        payload_snapshot: payload,
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: pastExpiry,
      };
      mockTx.approval_requests.findUnique.mockResolvedValueOnce(expiredApprovedRow);

      const execExpiredRes = await request(app)
        .post('/api/platform/approvals/761/execute')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(execExpiredRes.status).toBe(410);
      expect(execExpiredRes.body.details?.code).toBe('FOUR_EYES_EXPIRED');
      expect(mockTx.approval_requests.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 761, status: 'approved' },
          data: expect.objectContaining({ status: 'expired' }),
        })
      );

      // On consumeApprovedRequest directly -> 410 FOUR_EYES_EXPIRED
      mockTx.approval_requests.findUnique.mockResolvedValueOnce(expiredApprovedRow);
      await expect(
        consumeApprovedRequest(mockTx, {
          approvalRequestId: 761,
          expectedAction: 'tenant.archive',
          expectedEntityType: 'organization',
          expectedEntityId: 7,
          expectedPayload: payload,
          executorUserId: 1,
        })
      ).rejects.toMatchObject({
        statusCode: 410,
        details: { code: 'FOUR_EYES_EXPIRED' },
      });
    });

    it('rejects duplicate active requests via pre-check and DB P2002 unique index mapping', async () => {
      const app = buildApp();
      mockActor({ id: 1, isSuperAdmin: true });
      mockTx.users.count.mockResolvedValue(2);

      // Pre-check duplicate
      mockTx.approval_requests.findFirst.mockResolvedValueOnce({ id: 770, status: 'pending' });
      const dupRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'tenant.archive',
          organizationId: 7,
          entityType: 'organization',
          entityId: 7,
          payload: { reason: 'first request active' },
        });
      expect(dupRes.status).toBe(409);
      expect(dupRes.body.details?.code).toBe('APPROVAL_DUPLICATE_ACTIVE_REQUEST');

      // Concurrent race caught at DB unique index (P2002)
      mockTx.approval_requests.findFirst.mockResolvedValueOnce(null);
      mockTx.approval_requests.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '6.19.3',
          meta: { target: 'approval_requests_active_dedupe_uidx' },
        })
      );
      const raceDupRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'tenant.archive',
          organizationId: 7,
          entityType: 'organization',
          entityId: 7,
          payload: { reason: 'concurrent duplicate' },
        });
      expect(raceDupRes.status).toBe(409);
      expect(raceDupRes.body.details?.code).toBe('APPROVAL_DUPLICATE_ACTIVE_REQUEST');
    });

    it('cancels a pending request using pre-M41 columns only, records audit, and leaves other pending requests untouched', async () => {
      mockActor({ id: 14, isSuperAdmin: true });
      const futureExpiry = new Date(Date.now() + 3600_000);
      const rowsById = new Map([
        [
          2,
          {
            id: 2,
            action: 'role_template.update',
            organization_id: null,
            entity_type: 'role_template',
            entity_id: null,
            payload_hash: 'h2',
            payload_snapshot: { key: 'reports_viewer', permissionIds: [1, 3, 5, 149] },
            reason: 'تحديث قالب الدور المعياري reports_viewer',
            requested_by_user_id: 14,
            approved_by_user_id: null,
            rejected_by_user_id: null,
            status: 'pending',
            expires_at: futureExpiry,
            resolved_at: null,
            executed_at: null,
            created_at: now,
            updated_at: now,
          },
        ],
        [
          3,
          {
            id: 3,
            action: 'role_template.update',
            organization_id: null,
            entity_type: 'role_template',
            entity_id: null,
            payload_hash: 'h3',
            payload_snapshot: { key: 'reports_viewer', permissionIds: [1, 3, 5, 148] },
            reason: 'تحديث قالب الدور المعياري reports_viewer',
            requested_by_user_id: 14,
            approved_by_user_id: null,
            rejected_by_user_id: null,
            status: 'pending',
            expires_at: futureExpiry,
            resolved_at: null,
            executed_at: null,
            created_at: now,
            updated_at: now,
          },
        ],
      ]);

      mockTx.approval_requests.findUnique.mockImplementation(async (args) => {
        expect(args.select).toBeDefined();
        for (const m41Col of ['approval_mode', 'mfa_verified_at', 'dedupe_key']) {
          expect(args.select).not.toHaveProperty(m41Col);
        }
        return rowsById.get(args.where.id) ?? null;
      });
      mockTx.approval_requests.updateMany.mockImplementationOnce(async (args) => {
        const target = rowsById.get(args.where.id);
        if (!target) return { count: 0 };
        Object.assign(target, args.data);
        return { count: 1 };
      });

      const cancelled = await cancelApprovalRequest(2, 14);
      expect(cancelled?.id).toBe(2);
      expect(cancelled?.status).toBe('cancelled');
      expect(rowsById.get(3)?.status).toBe('pending');
      expect(rowsById.get(3)?.payload_hash).toBe('h3');
      expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'approval_request.cancelled',
            entity_type: 'approval_request',
            entity_id: 2,
            actor_user_id: 14,
          }),
        })
      );
    });
  });

  describe('7. Migration & Grant SQL structural integrity', () => {
    it('verifies 20261214100000 migration and grant gate keep Four-Eyes and fail-closed RLS intact', () => {
      const migrationSql = fs.readFileSync(
        path.resolve(__dirname, '../prisma/migrations/20261214100000_platform_governance_foundation/migration.sql'),
        'utf8'
      );
      const grantSql = fs.readFileSync(
        path.resolve(__dirname, '../prisma/grants/post-20261214100000-governance-grants.sql'),
        'utf8'
      );

      expect(migrationSql).toContain('approval_requests_active_dedupe_uidx');
      expect(migrationSql).toContain('approval_requests_self_admin_rules_chk');
      expect(migrationSql).toContain('cfms_guard_approval_requests_insert');
      expect(migrationSql).toContain('cfms_guard_approval_requests_integrity');
      expect(migrationSql).toContain('SECURITY DEFINER');
      expect(migrationSql).toContain("approval_mode\" = 'four_eyes' AND \"approved_by_user_id\" <> \"requested_by_user_id\"");
      expect(grantSql).toContain('approval_requests_insert_guard_trg');
      expect(grantSql).toContain('IF v_trg_count <> 3');
    });
  });

  describe('8. Frontend Role Template Governance Mode & MFA Step-Up Helpers', () => {
    const {
      RECENT_MFA_WINDOW_MS,
      isSessionMfaRecent,
      resolveDefaultRoleTemplateApprovalMode,
      validateAndBuildRoleTemplateApprovalInput,
    } = require('../../frontend/src/components/admin/platform/roleTemplateApprovalHelpers.ts');

    const baseDraft = {
      nameAr: 'عارض التقارير',
      nameEn: 'Reports Viewer',
      description: 'قالب مؤشرات بدون محتوى الشكاوى',
      category: 'reporting',
      recommendedScope: 'all',
      updatePolicy: 'manual_opt_in',
      permissionIds: [1, 3, 5, 148],
      changeNote: 'تحديث الصلاحيات',
    };

    it('defaults to self_administrative for sole Super Admin and four_eyes when >=2 Super Admins exist', () => {
      expect(resolveDefaultRoleTemplateApprovalMode(1)).toBe('self_administrative');
      expect(resolveDefaultRoleTemplateApprovalMode(2)).toBe('four_eyes');
      expect(resolveDefaultRoleTemplateApprovalMode(null)).toBe('four_eyes');
    });

    it('enforces MFA enrollment, recent 10-minute MFA step-up, and mandatory >=10-char reason for self_administrative', () => {
      const nowMs = Date.UTC(2026, 11, 14, 20, 0, 0);
      const recentIso = new Date(nowMs - 2 * 60 * 1000).toISOString();
      const staleIso = new Date(nowMs - RECENT_MFA_WINDOW_MS - 1000).toISOString();

      expect(isSessionMfaRecent(recentIso, nowMs)).toBe(true);
      expect(isSessionMfaRecent(staleIso, nowMs)).toBe(false);

      expect(
        validateAndBuildRoleTemplateApprovalInput({
          templateKey: 'reports_viewer',
          draft: baseDraft,
          approvalMode: 'self_administrative',
          activeSuperAdmins: 1,
          mfaStatus: { mfaEnabled: false, mfaEnrolledAt: null, sessionMfaVerifiedAt: null },
          selfAdminReason: 'سبب إداري موثق لا يقل عن عشرة أحرف',
          nowMs,
        })
      ).toMatchObject({ ok: false });

      expect(
        validateAndBuildRoleTemplateApprovalInput({
          templateKey: 'reports_viewer',
          draft: baseDraft,
          approvalMode: 'self_administrative',
          activeSuperAdmins: 1,
          mfaStatus: { mfaEnabled: true, mfaEnrolledAt: recentIso, sessionMfaVerifiedAt: staleIso },
          selfAdminReason: 'سبب إداري موثق لا يقل عن عشرة أحرف',
          nowMs,
        })
      ).toMatchObject({ ok: false });

      expect(
        validateAndBuildRoleTemplateApprovalInput({
          templateKey: 'reports_viewer',
          draft: baseDraft,
          approvalMode: 'self_administrative',
          activeSuperAdmins: 1,
          mfaStatus: { mfaEnabled: true, mfaEnrolledAt: recentIso, sessionMfaVerifiedAt: recentIso },
          selfAdminReason: 'قصير',
          nowMs,
        })
      ).toMatchObject({ ok: false });

      expect(
        validateAndBuildRoleTemplateApprovalInput({
          templateKey: 'reports_viewer',
          draft: baseDraft,
          approvalMode: 'self_administrative',
          activeSuperAdmins: 2,
          mfaStatus: { mfaEnabled: true, mfaEnrolledAt: recentIso, sessionMfaVerifiedAt: recentIso },
          selfAdminReason: 'سبب إداري موثق لا يقل عن عشرة أحرف',
          nowMs,
        })
      ).toMatchObject({ ok: false });

      const validSelfAdmin = validateAndBuildRoleTemplateApprovalInput({
        templateKey: 'reports_viewer',
        draft: baseDraft,
        approvalMode: 'self_administrative',
        activeSuperAdmins: 1,
        mfaStatus: { mfaEnabled: true, mfaEnrolledAt: recentIso, sessionMfaVerifiedAt: recentIso },
        selfAdminReason: 'تعديل صلاحيات عارض التقارير بواسطة المدير الوحيد',
        nowMs,
      });
      expect(validSelfAdmin).toEqual({
        ok: true,
        input: {
          action: 'role_template.update',
          approvalMode: 'self_administrative',
          entityType: 'role_template',
          entityId: null,
          payload: {
            key: 'reports_viewer',
            nameAr: 'عارض التقارير',
            nameEn: 'Reports Viewer',
            description: 'قالب مؤشرات بدون محتوى الشكاوى',
            category: 'reporting',
            recommendedScope: 'all',
            updatePolicy: 'manual_opt_in',
            permissionIds: [1, 3, 5, 148],
            changeNote: 'تحديث الصلاحيات',
          },
          reason: 'تعديل صلاحيات عارض التقارير بواسطة المدير الوحيد',
        },
      });
    });

    it('preserves four_eyes flow when >=2 active Super Admins exist', () => {
      const validFourEyes = validateAndBuildRoleTemplateApprovalInput({
        templateKey: 'reports_viewer',
        draft: baseDraft,
        approvalMode: 'four_eyes',
        activeSuperAdmins: 2,
        mfaStatus: null,
        selfAdminReason: '',
      });
      expect(validFourEyes).toEqual({
        ok: true,
        input: expect.objectContaining({
          action: 'role_template.update',
          approvalMode: 'four_eyes',
          entityType: 'role_template',
          entityId: null,
          reason: 'تحديث الصلاحيات',
        }),
      });
    });
  });
});
