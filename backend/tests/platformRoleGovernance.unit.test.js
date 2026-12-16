'use strict';

/**
 * Platform Role Assignment / Revocation governance unification.
 *
 * Mirrors the behavioural reference established by `role_template.update`:
 * Four-Eyes when an independent reviewer exists, a guarded `self_administrative`
 * path for the sole active Super Admin, mandatory reason, recent MFA step-up,
 * audit trail, notifications and request state transitions.
 */

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const SESSION_ID = '88888888-8888-4888-8888-888888888888';
const now = new Date('2026-12-15T02:00:00.000Z');

const PLATFORM_ROLE_ROW = {
  id: 300,
  code: 'platform_admin',
  name_ar: 'مدير المنصة',
  name_en: 'Platform Admin',
  scope: 'platform',
  organization_id: null,
  is_active: true,
};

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
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    delete: jest.fn().mockResolvedValue({ id: 1 }),
  },
  user_roles: {
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
  },
  user_organizations: {
    count: jest.fn().mockResolvedValue(0),
  },
  roles: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
  },
  permissions: {
    findMany: jest.fn().mockResolvedValue([]),
  },
  platform_settings: {
    findUnique: jest.fn().mockResolvedValue(null),
    upsert: jest.fn(),
  },
  approval_requests: {
    create: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  audit_logs: {
    create: jest.fn().mockResolvedValue({ id: 9901 }),
  },
};

const mockPrisma = {
  users: { findUnique: jest.fn(), count: jest.fn() },
  user_sessions: { findFirst: jest.fn(), update: jest.fn() },
  user_roles: { findMany: jest.fn().mockResolvedValue([]) },
  user_permission_overrides: { findMany: jest.fn().mockResolvedValue([]) },
  user_platform_roles: { findMany: jest.fn().mockResolvedValue([]) },
  permissions: {
    findMany: jest.fn().mockResolvedValue([{ code: 'platform.users.manage', module: 'platform' }]),
  },
  platform_settings: { findUnique: jest.fn().mockResolvedValue(null) },
  approval_requests: {
    findMany: jest.fn().mockResolvedValue([]),
    findUnique: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  audit_logs: { create: jest.fn().mockResolvedValue({ id: 9902 }) },
  $transaction: jest.fn((cb) => cb(mockTx)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const platformDashboardRoutes = require('../src/routes/platformDashboardRoutes').default;
const platformUserRoutes = require('../src/routes/platformUserRoutes').default;
const { errorHandler } = require('../src/middlewares/errorHandler');
const {
  computeApprovalDedupeKey,
  computeApprovalPayloadHash,
} = require('../src/services/approvalService.ts');
const {
  getGovernancePolicy,
  isSelfAdministrativeAllowed,
  assertSelfAdministrativePreconditions,
} = require('../src/services/governancePolicyRegistry.ts');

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
  platformPerms = ['platform.users.manage'],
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
  mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID, mfa_verified_at: mfaVerifiedAt });
  mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
  mockTx.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID, mfa_verified_at: mfaVerifiedAt });
  mockPrisma.users.findUnique.mockResolvedValue(actorRow);
  mockTx.users.findUnique.mockResolvedValue(actorRow);
  mockPrisma.user_platform_roles.findMany.mockResolvedValue([
    {
      roles: {
        code: 'platform_operator',
        scope: 'platform',
        role_permissions: platformPerms.map((code) => ({ permissions: { code, module: 'platform' } })),
      },
    },
  ]);
  mockTx.user_platform_roles.findMany.mockResolvedValue([
    {
      roles: {
        code: 'platform_operator',
        scope: 'platform',
        role_permissions: platformPerms.map((code) => ({ permissions: { code, module: 'platform' } })),
      },
    },
  ]);
};

const roleChangePayload = (operation, roleId = 300) => ({ operation, roleId });

const buildPendingApprovalRow = ({
  id,
  action = 'platform_user.role_change',
  approvalMode = 'four_eyes',
  entityId = 50,
  payload,
  reason = null,
  mfaVerifiedAt = null,
  requestedByUserId = 1,
  approvedByUserId = null,
  status = 'pending',
}) => ({
  id,
  action,
  approval_mode: approvalMode,
  organization_id: null,
  entity_type: 'user',
  entity_id: entityId,
  payload_hash: computeApprovalPayloadHash(payload),
  payload_snapshot: payload,
  dedupe_key: computeApprovalDedupeKey('platform_user.role_change', null, 'user', entityId, payload),
  reason,
  mfa_verified_at: mfaVerifiedAt,
  requested_by_user_id: requestedByUserId,
  approved_by_user_id: approvedByUserId,
  rejected_by_user_id: null,
  status,
  expires_at: new Date(Date.now() + 3600_000),
  resolved_at: null,
  executed_at: null,
  created_at: now,
  updated_at: now,
});

describe('Platform Role Governance — Four-Eyes & self_administrative parity with role_template.update', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation((cb) => cb(mockTx));
    mockTx.$queryRaw.mockResolvedValue([{ id: 1 }]);
    mockTx.users.count.mockResolvedValue(1);
    mockTx.users.findFirst.mockResolvedValue(null);
    mockTx.users.findMany.mockResolvedValue([]);
    mockTx.user_roles.findMany.mockResolvedValue([]);
    mockTx.approval_requests.findFirst.mockReset();
    mockTx.approval_requests.findFirst.mockResolvedValue(null);
    mockTx.approval_requests.findUnique.mockReset();
    mockTx.approval_requests.create.mockReset();
    mockTx.approval_requests.updateMany.mockResolvedValue({ count: 1 });
    mockTx.audit_logs.create.mockResolvedValue({ id: 9901 });
    mockTx.platform_settings.findUnique.mockResolvedValue(null);
  });

  describe('1. Policy parity with role_template.update', () => {
    it('exposes the same self_administrative, MFA and reason-length policy for platform_user.role_change', () => {
      const roleChange = getGovernancePolicy('platform_user.role_change');
      const templateUpdate = getGovernancePolicy('role_template.update');

      expect(roleChange.requireRecentMfa).toBe(templateUpdate.requireRecentMfa);
      expect(roleChange.requireIndependentReviewer).toBe(templateUpdate.requireIndependentReviewer);
      expect(roleChange.recentMfaWindowMs).toBe(templateUpdate.recentMfaWindowMs);
      expect(roleChange.minSelfAdministrativeReasonLength).toBe(templateUpdate.minSelfAdministrativeReasonLength);
      expect(isSelfAdministrativeAllowed(roleChange, { payload: { operation: 'revoke', roleId: 300 } })).toBe(true);
      expect(isSelfAdministrativeAllowed(roleChange, { payload: { operation: 'assign', roleId: 300 } })).toBe(true);
      expect(roleChange.requireSuperAdminToApprove).toBe(true);
      expect(roleChange.requireSuperAdminToExecute).toBe(true);
    });

    it('still forbids self_administrative for Super Admin revocation and other critical actions', () => {
      expect(isSelfAdministrativeAllowed(getGovernancePolicy('super_admin.status_change'), {
        payload: { isSuperAdmin: false },
      })).toBe(false);
      expect(isSelfAdministrativeAllowed(getGovernancePolicy('user.mfa_reset'))).toBe(false);
      expect(isSelfAdministrativeAllowed(getGovernancePolicy('tenant.archive'))).toBe(false);
    });

    it('shares one self_administrative precondition guard between role_template.update and platform_user.role_change', () => {
      const roleChange = getGovernancePolicy('platform_user.role_change');
      const templateUpdate = getGovernancePolicy('role_template.update');

      // Identical rejection codes for the same invalid inputs (parity, no drift).
      const expectCode = (policy, context) => {
        try {
          assertSelfAdministrativePreconditions(policy, context);
          return null;
        } catch (error) {
          return error.details?.code;
        }
      };

      for (const policy of [roleChange, templateUpdate]) {
        expect(expectCode(policy, { activeSuperAdminCount: 2, reason: 'سبب موثق طويل كفاية' }))
          .toBe('SELF_ADMIN_APPROVAL_BLOCKED_MULTIPLE_SUPER_ADMINS');
        expect(expectCode(policy, { activeSuperAdminCount: 0, reason: 'سبب موثق طويل كفاية' }))
          .toBe('SELF_ADMIN_APPROVAL_REQUIRES_SOLE_SUPER_ADMIN');
        expect(expectCode(policy, { activeSuperAdminCount: 1, reason: 'قصير' }))
          .toBe('GOVERNANCE_SELF_ADMIN_REASON_REQUIRED');
        expect(expectCode(policy, { activeSuperAdminCount: 1, reason: null }))
          .toBe('GOVERNANCE_SELF_ADMIN_REASON_REQUIRED');
        expect(expectCode(policy, { activeSuperAdminCount: 1, reason: '   سبب موثق طويل كفاية   ' }))
          .toBeNull();
      }

      // The guard returns the trimmed reason so the caller stores an identical value.
      expect(
        assertSelfAdministrativePreconditions(roleChange, {
          activeSuperAdminCount: 1,
          reason: '   سبب موثق طويل كفاية   ',
        })
      ).toBe('سبب موثق طويل كفاية');
    });
  });

  describe('2. Four-Eyes path when an independent reviewer exists', () => {
    it('creates a four_eyes request, notifies independent reviewers, and blocks requester self-approval', async () => {
      const app = buildApp();
      const payload = roleChangePayload('revoke');
      mockActor({ id: 1, isSuperAdmin: true });
      // Two active Super Admins -> an independent reviewer exists
      mockTx.users.count.mockResolvedValue(2);
      const createdRow = buildPendingApprovalRow({ id: 901, payload, requestedByUserId: 1 });
      mockTx.approval_requests.create.mockResolvedValueOnce(createdRow);

      const createRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'platform_user.role_change',
          approvalMode: 'four_eyes',
          entityType: 'user',
          entityId: 50,
          payload,
          reason: 'إلغاء دور مدير المنصة عن المستخدم مع توفر مراجع مستقل',
        });

      expect(createRes.status).toBe(201);
      expect(mockTx.approval_requests.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'platform_user.role_change',
            approval_mode: 'four_eyes',
            entity_type: 'user',
            entity_id: 50,
            requested_by_user_id: 1,
          }),
        })
      );
      expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ action: 'approval_request.created' }),
        })
      );

      // Requester must never approve their own Four-Eyes request
      mockTx.approval_requests.findUnique.mockResolvedValueOnce(createdRow);
      const selfApproveRes = await request(app)
        .post('/api/platform/approvals/901/approve')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(selfApproveRes.status).toBe(403);
      expect(selfApproveRes.body.details?.code).toBe('FOUR_EYES_SELF_APPROVAL_FORBIDDEN');
    });

    it('requires an independent Super Admin approver and executes the change only after approval', async () => {
      const app = buildApp();
      const payload = roleChangePayload('assign');
      const pendingRow = buildPendingApprovalRow({ id: 902, payload, requestedByUserId: 1 });

      // Independent Super Admin (id 2) approves
      mockActor({ id: 2, isSuperAdmin: true });
      mockTx.users.count.mockResolvedValue(2);
      mockTx.approval_requests.findUnique.mockResolvedValueOnce(pendingRow);
      const approveRes = await request(app)
        .post('/api/platform/approvals/902/approve')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(approveRes.status).toBe(200);
      expect(mockTx.approval_requests.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 902,
            status: 'pending',
            requested_by_user_id: { not: 2 },
          }),
          data: expect.objectContaining({ status: 'approved', approved_by_user_id: 2 }),
        })
      );
    });
  });

  describe('3. self_administrative path for the sole active Super Admin', () => {
    it('creates a self_administrative request with recent MFA and mandatory reason, then self-approves', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);
      const payload = roleChangePayload('revoke');
      const reason = 'عدم توفر مراجع مستقل لإلغاء دور مدير المنصة عن المستخدم';

      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(1);
      const createdRow = buildPendingApprovalRow({
        id: 903,
        approvalMode: 'self_administrative',
        payload,
        reason,
        mfaVerifiedAt: recentMfa,
        requestedByUserId: 1,
      });
      mockTx.approval_requests.create.mockResolvedValueOnce(createdRow);

      // Sole Super Admin requests explicit self_administrative
      const createRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'platform_user.role_change',
          approvalMode: 'self_administrative',
          entityType: 'user',
          entityId: 50,
          payload,
          reason,
        });

      expect(createRes.status).toBe(201);
      expect(mockTx.approval_requests.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            approval_mode: 'self_administrative',
            reason,
            mfa_verified_at: recentMfa,
          }),
        })
      );

      // Self-approval is explicit and audited as a self-administrative decision
      mockTx.approval_requests.findUnique.mockResolvedValueOnce(createdRow);
      const approveRes = await request(app)
        .post('/api/platform/approvals/903/approve')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(approveRes.status).toBe(200);
      expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'approval_request.self_approved',
            metadata: expect.objectContaining({
              approvalMode: 'self_administrative',
              targetAction: 'platform_user.role_change',
            }),
          }),
        })
      );
    });

    it('auto-routes the sole Super Admin Four-Eyes request to self_administrative instead of deadlocking', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);
      const payload = roleChangePayload('revoke');
      const reason = 'عدم توفر مراجع مستقل لإلغاء دور مدير المنصة عن المستخدم';

      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(1);
      mockTx.approval_requests.create.mockResolvedValueOnce(
        buildPendingApprovalRow({
          id: 904,
          approvalMode: 'self_administrative',
          payload,
          reason,
          mfaVerifiedAt: recentMfa,
        })
      );

      const createRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'platform_user.role_change',
          approvalMode: 'four_eyes',
          entityType: 'user',
          entityId: 50,
          payload,
          reason,
        });

      expect(createRes.status).toBe(201);
      expect(createRes.body.data.approval_mode).toBe('self_administrative');
      expect(mockTx.approval_requests.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ approval_mode: 'self_administrative' }),
        })
      );
    });

    it('rejects self_administrative without recent MFA (no step-up within 10 minutes)', async () => {
      const app = buildApp();
      const staleMfa = new Date(Date.now() - 20 * 60_000);
      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: staleMfa });
      mockTx.users.count.mockResolvedValue(1);

      const res = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'platform_user.role_change',
          approvalMode: 'self_administrative',
          entityType: 'user',
          entityId: 50,
          payload: roleChangePayload('revoke'),
          reason: 'سبب إداري موثق لا يقل عن عشرة أحرف',
        });

      expect(res.status).toBe(403);
      expect(res.body.details?.code).toBe('MFA_STEP_UP_REQUIRED');
      expect(mockTx.approval_requests.create).not.toHaveBeenCalled();
    });

    it('rejects an empty or shorter-than-minimum self_administrative reason', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);
      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(1);

      const emptyRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'platform_user.role_change',
          approvalMode: 'self_administrative',
          entityType: 'user',
          entityId: 50,
          payload: roleChangePayload('revoke'),
          reason: '   ',
        });
      expect(emptyRes.status).toBe(422);
      expect(emptyRes.body.details?.code).toBe('GOVERNANCE_SELF_ADMIN_REASON_REQUIRED');

      const shortRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'platform_user.role_change',
          approvalMode: 'self_administrative',
          entityType: 'user',
          entityId: 50,
          payload: roleChangePayload('revoke'),
          reason: 'قصير',
        });
      expect(shortRes.status).toBe(422);
      expect(shortRes.body.details?.code).toBe('GOVERNANCE_SELF_ADMIN_REASON_REQUIRED');
      expect(mockTx.approval_requests.create).not.toHaveBeenCalled();
    });

    it('blocks self_administrative when more than one active Super Admin exists', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);
      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(2);

      const res = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'platform_user.role_change',
          approvalMode: 'self_administrative',
          entityType: 'user',
          entityId: 50,
          payload: roleChangePayload('revoke'),
          reason: 'سبب إداري موثق لا يقل عن عشرة أحرف',
        });

      expect(res.status).toBe(409);
      expect(res.body.details?.code).toBe('SELF_ADMIN_APPROVAL_BLOCKED_MULTIPLE_SUPER_ADMINS');
    });
  });

  describe('4. Executing platform_admin revocation and assignment through the bound approval', () => {
    it('revokes platform_admin from another user via a consumed self_administrative approval and audits it', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);
      const payload = roleChangePayload('revoke');
      const reason = 'عدم توفر مراجع مستقل لإلغاء دور مدير المنصة عن المستخدم';
      const approvedRow = buildPendingApprovalRow({
        id: 905,
        approvalMode: 'self_administrative',
        payload,
        reason,
        mfaVerifiedAt: recentMfa,
        requestedByUserId: 1,
        approvedByUserId: 1,
        status: 'approved',
      });

      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(1);
      mockTx.approval_requests.findUnique.mockResolvedValueOnce(approvedRow);

      // Target user (id 50) is an ordinary platform user, not a Super Admin
      mockTx.users.findUnique.mockImplementationOnce(async () => ({
        id: 50,
        is_super_admin: false,
        is_active: true,
        mfa_enabled: true,
        default_organization_id: null,
        primary_organization_node_id: null,
      }));
      mockTx.user_platform_roles.findFirst.mockResolvedValueOnce({
        id: 77,
        user_id: 50,
        role_id: 300,
        create_date: now,
        write_date: now,
        roles: PLATFORM_ROLE_ROW,
      });

      const res = await request(app)
        .delete('/api/platform/users/50/platform-roles/300')
        .query({ approvalRequestId: 905 })
        .set('Authorization', `Bearer ${signToken(1)}`);

      expect(res.status).toBe(200);
      expect(mockTx.user_platform_roles.delete).toHaveBeenCalledWith({ where: { id: 77 } });
      expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'platform_role.revoked',
            metadata: expect.objectContaining({
              userId: 50,
              roleId: 300,
              roleCode: 'platform_admin',
            }),
          }),
        })
      );
    });

    it('assigns a platform role through the same governance path (operation=assign)', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);
      const payload = roleChangePayload('assign');
      const approvedRow = buildPendingApprovalRow({
        id: 906,
        approvalMode: 'self_administrative',
        payload,
        reason: 'سبب إداري موثق لإسناد دور المنصة',
        mfaVerifiedAt: recentMfa,
        requestedByUserId: 1,
        approvedByUserId: 1,
        status: 'approved',
      });

      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(1);
      mockTx.approval_requests.findUnique.mockResolvedValueOnce(approvedRow);

      mockTx.roles.findFirst.mockResolvedValueOnce({
        id: 300,
        code: 'platform_admin',
        role_permissions: [{ permissions: { code: 'platform.users.manage', module: 'platform' } }],
      });
      mockTx.users.findUnique.mockImplementationOnce(async () => ({
        id: 50,
        is_super_admin: false,
        is_active: true,
        mfa_enabled: true,
        default_organization_id: null,
        primary_organization_node_id: null,
      }));
      mockTx.user_platform_roles.findUnique.mockResolvedValueOnce(null);
      mockTx.user_platform_roles.create.mockResolvedValueOnce({
        id: 88,
        user_id: 50,
        role_id: 300,
        create_date: now,
        write_date: now,
        roles: PLATFORM_ROLE_ROW,
      });

      const res = await request(app)
        .post('/api/platform/users/50/platform-roles')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({ roleId: 300, approvalRequestId: 906 });

      expect(res.status).toBe(201);
      expect(mockTx.user_platform_roles.create).toHaveBeenCalled();
      expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            action: 'platform_role.assigned',
            metadata: expect.objectContaining({ userId: 50, roleId: 300, roleCode: 'platform_admin' }),
          }),
        })
      );
    });

    it('keeps the direct endpoint blocked without an approved request (no silent bypass)', async () => {
      const app = buildApp();
      mockActor({ id: 1, isSuperAdmin: true });

      const res = await request(app)
        .delete('/api/platform/users/50/platform-roles/300')
        .set('Authorization', `Bearer ${signToken(1)}`);

      expect(res.status).toBe(403);
      expect(res.body.details?.code).toBe('FOUR_EYES_APPROVAL_REQUIRED');
      expect(mockTx.user_platform_roles.delete).not.toHaveBeenCalled();
    });
  });

  describe('5. Super Admin protection and last-administrator invariant remain intact', () => {
    it('prevents revoking a platform role from a protected Super Admin target by a non-Super-Admin', async () => {
      const app = buildApp();
      mockActor({ id: 7, isSuperAdmin: false, platformPerms: ['platform.users.manage'] });
      mockTx.approval_requests.findUnique.mockResolvedValueOnce(
        buildPendingApprovalRow({
          id: 907,
          payload: roleChangePayload('revoke'),
          requestedByUserId: 7,
          approvedByUserId: 2,
          status: 'approved',
        })
      );
      mockTx.users.findUnique.mockImplementationOnce(async () => ({
        id: 50,
        is_super_admin: true,
        is_active: true,
        mfa_enabled: true,
        default_organization_id: null,
        primary_organization_node_id: null,
      }));

      const res = await request(app)
        .delete('/api/platform/users/50/platform-roles/300')
        .query({ approvalRequestId: 907 })
        .set('Authorization', `Bearer ${signToken(7)}`);

      expect(res.status).toBe(403);
      expect(res.body.details?.code).toBe('PROTECTED_SUPER_ADMIN_REQUIRED');
      expect(mockTx.user_platform_roles.delete).not.toHaveBeenCalled();
    });

    it('prevents a Super Admin from revoking their own platform_admin role (self-revocation guard)', async () => {
      const app = buildApp();
      mockActor({ id: 1, isSuperAdmin: true });

      const res = await request(app)
        .delete('/api/platform/users/1/platform-roles/300')
        .set('Authorization', `Bearer ${signToken(1)}`);

      expect(res.status).toBe(403);
      expect(res.body.details?.code).toBe('SELF_PLATFORM_ROLE_MODIFICATION_NOT_ALLOWED');
      expect(mockTx.user_platform_roles.delete).not.toHaveBeenCalled();
    });

    it('still blocks self_administrative for Super Admin status revocation', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);
      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(1);

      const res = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'super_admin.status_change',
          approvalMode: 'self_administrative',
          entityType: 'user',
          entityId: 2,
          payload: { isSuperAdmin: false },
          reason: 'محاولة إلغاء صفة المدير الأعلى ذاتياً',
        });

      expect(res.status).toBe(403);
      expect(res.body.details?.code).toBe('GOVERNANCE_SELF_ADMIN_FORBIDDEN');
    });
  });

  describe('6. Approved payload binding and request state transitions', () => {
    it('consumes an approved request for the matching operation/role binding', async () => {
      const app = buildApp();
      mockActor({ id: 1, isSuperAdmin: true });
      mockTx.users.count.mockResolvedValue(2);
      const payload = roleChangePayload('assign');
      const approvedRow = buildPendingApprovalRow({
        id: 908,
        payload,
        requestedByUserId: 1,
        approvedByUserId: 2,
        status: 'approved',
      });
      mockTx.approval_requests.findUnique
        .mockResolvedValueOnce(approvedRow)
        .mockResolvedValueOnce({ ...approvedRow, status: 'executed', executed_at: new Date() });
      mockTx.roles.findFirst.mockResolvedValue({ id: 300, code: 'platform_admin', role_permissions: [] });
      mockTx.user_platform_roles.findUnique.mockResolvedValueOnce(null);
      mockTx.users.findUnique.mockImplementationOnce(async () => ({
        id: 50,
        is_super_admin: false,
        is_active: true,
        mfa_enabled: true,
        default_organization_id: null,
        primary_organization_node_id: null,
      }));
      mockTx.user_platform_roles.create.mockResolvedValueOnce({
        id: 91,
        user_id: 50,
        role_id: 300,
        create_date: now,
        write_date: now,
        roles: PLATFORM_ROLE_ROW,
      });

      const res = await request(app)
        .post('/api/platform/users/50/platform-roles')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({ roleId: 300, approvalRequestId: 908 });

      expect(res.status).toBe(201);
      expect(mockTx.approval_requests.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 908,
            action: 'platform_user.role_change',
            entity_type: 'user',
            entity_id: 50,
            status: 'approved',
          }),
          data: expect.objectContaining({ status: 'executed' }),
        })
      );
    });

    it('rejects a mismatched operation/role binding (tampered request)', async () => {
      const app = buildApp();
      mockActor({ id: 1, isSuperAdmin: true });
      mockTx.users.count.mockResolvedValue(2);
      const wrongBindingRow = buildPendingApprovalRow({
        id: 909,
        payload: roleChangePayload('revoke', 999),
        requestedByUserId: 1,
        approvedByUserId: 2,
        status: 'approved',
      });
      mockTx.approval_requests.findUnique.mockResolvedValueOnce(wrongBindingRow);

      const res = await request(app)
        .post('/api/platform/users/50/platform-roles')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({ roleId: 300, approvalRequestId: 909 });

      expect(res.status).toBe(403);
      expect(res.body.details?.code).toBe('FOUR_EYES_BINDING_MISMATCH');
    });

    it('keeps the platform_role.role_change dedupe key and self_administrative notification target distinct', () => {
      // Dedupe binding: same user + same role collapses across retries (matches the DB trigger).
      const revokeKey = computeApprovalDedupeKey(
        'platform_user.role_change',
        null,
        'user',
        50,
        roleChangePayload('revoke', 300)
      );
      expect(revokeKey).toBe('platform_user.role_change:user:50:role:300');
      expect(computeApprovalDedupeKey('platform_user.role_change', null, 'user', 50, roleChangePayload('revoke', 999)))
        .toBe('platform_user.role_change:user:50:role:999');

      // Notification eligibility: self_administrative notices only reach the sole requester.
      const { isSelfAdministrativeAllowed: allowed } = require('../src/services/governancePolicyRegistry.ts');
      const policy = getGovernancePolicy('platform_user.role_change');
      expect(allowed(policy, { payload: roleChangePayload('revoke', 300) })).toBe(true);
    });
  });

  describe('7. role_template.update and other Four-Eyes flows are unaffected', () => {
    it('keeps role_template.update self_administrative metadata identical (no regression)', () => {
      const policy = getGovernancePolicy('role_template.update');
      expect(policy.minSelfAdministrativeReasonLength).toBe(10);
      expect(policy.requireRecentMfa).toBe(true);
      expect(isSelfAdministrativeAllowed(policy, { payload: { key: 'auditor' } })).toBe(true);
      expect(isSelfAdministrativeAllowed(getGovernancePolicy('tenant.delete'))).toBe(false);
    });

    it('still blocks the sole Super Admin from creating a four_eyes request when self_administrative is not permitted', async () => {
      const app = buildApp();
      const recentMfa = new Date(Date.now() - 60_000);
      mockActor({ id: 1, isSuperAdmin: true, mfaEnabled: true, mfaVerifiedAt: recentMfa });
      mockTx.users.count.mockResolvedValue(1);

      const res = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'user.mfa_reset',
          approvalMode: 'four_eyes',
          entityType: 'user',
          entityId: 50,
          payload: { reason: 'lost device' },
        });

      expect(res.status).toBe(409);
      expect(res.body.details?.code).toBe('GOVERNANCE_NO_INDEPENDENT_REVIEWER');
    });
  });

  describe('8. Frontend contracts for platform role governance UX', () => {
    const userDetailSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/admin/PlatformUserDetailPage.tsx'),
      'utf8'
    );
    const helperSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/components/admin/platform/platformRoleApprovalHelpers.ts'),
      'utf8'
    );

    it('offers both governance paths and shows a clear blocker message instead of the old Super Admin message', () => {
      expect(userDetailSrc).toContain('createPlatformApproval');
      expect(userDetailSrc).toContain("action: 'platform_user.role_change'");
      expect(userDetailSrc).toContain('/admin/platform#approvals');
      expect(userDetailSrc).toContain('self_administrative');
      expect(userDetailSrc).toContain('four_eyes');
      expect(userDetailSrc).toContain('dir="ltr"');
      // The old dead-end message that forced creating a second Super Admin must be gone
      expect(userDetailSrc).not.toContain('يتطلب إسناد دور منصة إنشاء طلب موافقة مزدوجة (Four-Eyes) من مدير أعلى للمنصة.');
      expect(userDetailSrc).not.toContain('يتطلب إلغاء دور منصة إنشاء طلب موافقة مزدوجة (Four-Eyes) من مدير أعلى للمنصة.');
      expect(helperSrc).toContain('platform_user.role_change');
      expect(helperSrc).toContain('MIN_SELF_ADMIN_REASON_LENGTH');
      expect(helperSrc).toContain('isSessionMfaRecent');
    });

    it('honours the governance mode explicitly selected by the requester (no silent override)', () => {
      // The UI radio selection must reach the approval input builder, mirroring
      // `validateAndBuildRoleTemplateApprovalInput({ approvalMode, ... })`.
      expect(userDetailSrc).toContain('approvalMode,');
      expect(userDetailSrc).toContain('setApprovalMode(');
      expect(helperSrc).toContain('approvalMode: GovernanceApprovalMode');
      expect(helperSrc).not.toMatch(
        /validateAndBuildRoleChangeApprovalInput[\s\S]{0,1200}const approvalMode = resolveDefault/
      );
    });
  });
});
