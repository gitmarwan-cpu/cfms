'use strict';

const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const bcrypt = require('bcryptjs');

const SESSION_ID = '66666666-6666-4666-8666-666666666666';

const mockTx = {
  $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
  users: {
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  user_sessions: {
    updateMany: jest.fn(),
  },
  approval_requests: {
    create: jest.fn(),
    findUnique: jest.fn(),
    updateMany: jest.fn(),
  },
  audit_logs: {
    create: jest.fn(),
    createMany: jest.fn(),
  },
};

const mockPrisma = {
  users: {
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  organizations: {
    findFirst: jest.fn(),
  },
  user_organizations: {
    findFirst: jest.fn(),
  },
  user_sessions: {
    findFirst: jest.fn(),
    update: jest.fn(),
  },
  user_roles: {
    findMany: jest.fn(),
  },
  user_permission_overrides: {
    findMany: jest.fn(),
  },
  user_platform_roles: {
    findMany: jest.fn(),
  },
  approval_requests: {
    findMany: jest.fn(),
  },
  audit_logs: {
    create: jest.fn(),
    createMany: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
  },
  $transaction: jest.fn(async (cb) => cb(mockTx)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const encryption = require('../src/utils/encryption');
const mfaService = require('../src/services/mfaService');
const { computeApprovalPayloadHash } = require('../src/services/approvalService');
const { listPlatformAuditLogs } = require('../src/services/auditService');
const authRoutes = require('../src/routes/authRoutes').default;
const platformDashboardRoutes = require('../src/routes/platformDashboardRoutes').default;
const platformUserRoutes = require('../src/routes/platformUserRoutes').default;
const userRoutes = require('../src/routes/userRoutes').default;
const { errorHandler, notFoundHandler } = require('../src/middlewares/errorHandler');

const hashRecovery = (code) =>
  crypto.createHash('sha256').update(code.trim().toUpperCase(), 'utf8').digest('hex');

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/platform', platformDashboardRoutes);
  app.use('/api/platform', platformUserRoutes);
  app.use('/api/users', userRoutes);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
};

const signToken = (userId) =>
  jwt.sign({ sub: String(userId), jti: SESSION_ID }, process.env.JWT_SECRET, { expiresIn: '1h' });

const mockAuthActor = ({ id, isSuperAdmin = false, isActive = true, platformPerms = [], tenantPerms = [] }) => {
  const actorRow = {
    id,
    full_name: `User ${id}`,
    email: `user${id}@cfms.local`,
    is_active: isActive,
    is_super_admin: isSuperAdmin,
    create_date: new Date(),
    write_date: new Date(),
    create_uid: null,
    write_uid: null,
    primary_organization_node_id: null,
    default_organization_id: isSuperAdmin ? null : 1,
  };

  mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.users.findUnique.mockResolvedValue(actorRow);
  mockPrisma.user_roles.findMany.mockResolvedValue(
    tenantPerms.length > 0
      ? [
          {
            organization_id: 1,
            organization_node_id: null,
            roles: {
              code: 'admin',
              scope: 'tenant',
              role_permissions: tenantPerms.map((code) => ({ permissions: { code, module: 'users' } })),
            },
          },
        ]
      : []
  );
  mockPrisma.user_permission_overrides.findMany.mockResolvedValue([]);
  mockPrisma.user_platform_roles.findMany.mockResolvedValue(
    platformPerms.length > 0
      ? [
          {
            roles: {
              code: 'platform_operator',
              scope: 'platform',
              role_permissions: platformPerms.map((code) => ({ permissions: { code, module: 'platform' } })),
            },
          },
        ]
      : []
  );
};

describe('MFA Recovery Fallback & Administrative MFA Reset Workflow', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    mockPrisma.$transaction.mockImplementation(async (cb) => cb(mockTx));
    mockTx.$queryRaw.mockResolvedValue([{ id: 1 }]);
    mockTx.audit_logs.create.mockResolvedValue({ id: 7001 });
    mockTx.audit_logs.createMany.mockResolvedValue({ count: 1 });
    mockPrisma.audit_logs.create.mockResolvedValue({ id: 7002 });
    mockPrisma.audit_logs.createMany.mockResolvedValue({ count: 1 });
    mockTx.user_sessions.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.user_organizations.findFirst.mockResolvedValue({
      organization_id: 1,
      organizations: {
        id: 1,
        legal_name: 'Tenant Org 1',
        is_active: true,
        lifecycle_status: 'active',
      },
    });
    mockPrisma.organizations.findFirst.mockResolvedValue({
      id: 1,
      legal_name: 'Tenant Org 1',
      is_active: true,
      lifecycle_status: 'active',
    });
  });

  describe('mfaService — recovery code evaluation under TOTP decryption failure/unavailability', () => {
    it('evaluates and consumes a valid recovery code one-time when mfa_secret_encrypted is unavailable (null)', async () => {
      const code1 = 'A1B2C3D4E5';
      const code2 = 'F6E7D8C9B0';
      const userRecord = {
        id: 25,
        is_active: true,
        is_super_admin: false,
        default_organization_id: 3,
        mfa_enabled: true,
        mfa_secret_encrypted: null,
        mfa_recovery_hashes: [hashRecovery(code1), hashRecovery(code2)],
      };

      mockTx.users.findUnique.mockImplementation(async () => ({
        ...userRecord,
        mfa_recovery_hashes: [...userRecord.mfa_recovery_hashes],
      }));
      mockTx.users.update.mockImplementation(async ({ data }) => {
        userRecord.mfa_recovery_hashes = data.mfa_recovery_hashes;
        return { id: userRecord.id };
      });

      const res = await mfaService.verifyUserMfaCode(25, ' a1b2c3d4e5 ');
      expect(res).toEqual({ method: 'recovery' });
      expect(mockTx.$queryRaw).toHaveBeenCalled();
      expect(userRecord.mfa_recovery_hashes).toEqual([hashRecovery(code2)]);
      expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            organization_id: 3,
            actor_user_id: 25,
            action: 'auth.mfa.recovery_code_used',
            entity_type: 'user',
            entity_id: 25,
            metadata: expect.objectContaining({
              method: 'recovery',
              remainingRecoveryCodes: 1,
              totpDecryptionUnavailable: true,
            }),
          }),
        })
      );

      // Reusing the same recovery code must fail (one-time consumption)
      await expect(mfaService.verifyUserMfaCode(25, code1)).rejects.toMatchObject({
        statusCode: 401,
        details: { code: 'MFA_INVALID_CODE' },
      });
    });

    it('accepts a valid recovery code when decryptSecret throws EncryptionKeyError (KEY_MISSING)', async () => {
      const recoveryCode = '1122334455';
      jest.spyOn(encryption, 'decryptSecret').mockImplementation(() => {
        throw new encryption.EncryptionKeyError('SETTINGS_ENCRYPTION_KEY is required', 'KEY_MISSING');
      });

      mockTx.users.findUnique.mockResolvedValue({
        id: 30,
        is_active: true,
        is_super_admin: true,
        default_organization_id: null,
        mfa_enabled: true,
        mfa_secret_encrypted: '00112233445566778899aabb:00112233445566778899aabbccddeeff:aabb',
        mfa_recovery_hashes: [hashRecovery(recoveryCode)],
      });
      mockTx.users.update.mockResolvedValue({ id: 30 });

      const result = await mfaService.verifyUserMfaCode(30, recoveryCode);
      expect(result).toEqual({ method: 'recovery' });
      expect(mockTx.users.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 30 },
          data: expect.objectContaining({ mfa_recovery_hashes: [] }),
        })
      );
      expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            organization_id: null,
            action: 'auth.mfa.recovery_code_used',
            metadata: expect.objectContaining({
              source: 'platform',
              remainingRecoveryCodes: 0,
              totpDecryptionUnavailable: true,
            }),
          }),
        })
      );
    });

    it('accepts a valid recovery code during step-up verification when decryptSecret throws DecryptionError', async () => {
      const recoveryCode = 'AABBCCDDEE';
      jest.spyOn(encryption, 'decryptSecret').mockImplementation(() => {
        throw new encryption.DecryptionError('AUTH_TAG_MISMATCH', 'AUTH_TAG_MISMATCH');
      });

      mockTx.users.findUnique.mockResolvedValue({
        id: 31,
        is_active: true,
        is_super_admin: true,
        default_organization_id: null,
        mfa_enabled: true,
        mfa_secret_encrypted: '00112233445566778899aabb:00112233445566778899aabbccddeeff:aabb',
        mfa_recovery_hashes: [hashRecovery(recoveryCode)],
      });
      mockTx.users.update.mockResolvedValue({ id: 31 });
      mockTx.user_sessions.updateMany.mockResolvedValue({ count: 1 });

      const result = await mfaService.verifySessionStepUpMfa(31, SESSION_ID, recoveryCode);
      expect(result.method).toBe('recovery');
      expect(result.mfaVerifiedAt).toBeInstanceOf(Date);
      expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ action: 'auth.mfa.recovery_code_used' }),
        })
      );
      expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ action: 'auth.mfa.step_up_verified' }),
        })
      );
    });

    it('prevents silent MFA bypass on invalid recovery codes, missing key for 6-digit TOTP, and empty MFA state', async () => {
      jest.spyOn(encryption, 'decryptSecret').mockImplementation(() => {
        throw new encryption.DecryptionError('AUTH_TAG_MISMATCH', 'AUTH_TAG_MISMATCH');
      });

      mockTx.users.findUnique.mockResolvedValue({
        id: 32,
        is_active: true,
        is_super_admin: false,
        default_organization_id: 1,
        mfa_enabled: true,
        mfa_secret_encrypted: '00112233445566778899aabb:00112233445566778899aabbccddeeff:aabb',
        mfa_recovery_hashes: [hashRecovery('VALID12345')],
      });

      // Invalid recovery code returns 401 MFA_INVALID_CODE without consuming hashes
      await expect(mfaService.verifyUserMfaCode(32, 'WRONG99999')).rejects.toMatchObject({
        statusCode: 401,
        details: { code: 'MFA_INVALID_CODE' },
      });
      expect(mockTx.users.update).not.toHaveBeenCalled();

      // 6-digit TOTP when decryption fails propagates DecryptionError (fails closed)
      await expect(mfaService.verifyUserMfaCode(32, '123456')).rejects.toBeInstanceOf(
        encryption.DecryptionError
      );
      expect(mockTx.users.update).not.toHaveBeenCalled();

      // Unavailable secret AND empty recovery codes fails closed (503 MFA_VERIFICATION_UNAVAILABLE)
      mockTx.users.findUnique.mockResolvedValueOnce({
        id: 33,
        is_active: true,
        is_super_admin: false,
        default_organization_id: 1,
        mfa_enabled: true,
        mfa_secret_encrypted: null,
        mfa_recovery_hashes: [],
      });
      await expect(mfaService.verifyUserMfaCode(33, 'ANYCODE123')).rejects.toMatchObject({
        statusCode: 503,
        details: { code: 'MFA_VERIFICATION_UNAVAILABLE' },
      });
    });

    it('rolls back step-up transaction if session update matches 0 active rows', async () => {
      const recoveryCode = '5544332211';
      mockTx.users.findUnique.mockResolvedValue({
        id: 34,
        is_active: true,
        is_super_admin: false,
        default_organization_id: 2,
        mfa_enabled: true,
        mfa_secret_encrypted: null,
        mfa_recovery_hashes: [hashRecovery(recoveryCode)],
      });
      mockTx.users.update.mockResolvedValue({ id: 34 });
      mockTx.user_sessions.updateMany.mockResolvedValue({ count: 0 });

      await expect(mfaService.verifySessionStepUpMfa(34, SESSION_ID, recoveryCode)).rejects.toMatchObject({
        statusCode: 401,
      });
    });

    it('allows disableTotp inside one transaction with a valid recovery code when TOTP decryption fails', async () => {
      const recoveryCode = 'DEAD123456';
      jest.spyOn(encryption, 'decryptSecret').mockImplementation(() => {
        throw new encryption.DecryptionError('AUTH_TAG_MISMATCH', 'AUTH_TAG_MISMATCH');
      });
      jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);

      mockPrisma.users.findUnique.mockResolvedValue({
        id: 35,
        password_hash: '$2a$10$hash',
        is_active: true,
        mfa_enabled: true,
      });
      mockTx.users.findUnique.mockResolvedValue({
        id: 35,
        is_active: true,
        is_super_admin: false,
        default_organization_id: 4,
        mfa_enabled: true,
        mfa_secret_encrypted: '00112233445566778899aabb:00112233445566778899aabbccddeeff:aabb',
        mfa_recovery_hashes: [hashRecovery(recoveryCode)],
      });
      mockTx.users.update.mockResolvedValue({ id: 35 });
      mockTx.user_sessions.updateMany.mockResolvedValue({ count: 2 });

      await mfaService.disableTotp(35, 'CorrectPass#123', recoveryCode);

      expect(mockTx.users.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 35 },
          data: expect.objectContaining({
            mfa_enabled: false,
            mfa_secret_encrypted: null,
            mfa_recovery_hashes: [],
            mfa_enrolled_at: null,
          }),
        })
      );
      expect(mockTx.user_sessions.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { user_id: 35, revoked_at: null },
          data: expect.objectContaining({ revocation_reason: 'mfa_disabled' }),
        })
      );
    });
  });

  describe('Administrative MFA Reset Workflow — RBAC v1.2, Four-Eyes, Self-Reset & Secret Safety', () => {
    it('completes full Four-Eyes workflow (request -> approve -> execute), clears MFA, revokes sessions, and audits without secret exposure', async () => {
      const app = buildApp();
      const futureExpiry = new Date(Date.now() + 60_000);
      const resetPayload = { reason: 'User lost authenticator hardware token' };

      // 1. Super Admin #1 requests user.mfa_reset for user #50
      mockAuthActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.users.manage'] });
      mockTx.users.findUnique.mockResolvedValue({ id: 1, is_active: true, is_super_admin: true });
      mockTx.approval_requests.create.mockResolvedValue({
        id: 501,
        action: 'user.mfa_reset',
        organization_id: null,
        entity_type: 'user',
        entity_id: 50,
        payload_hash: computeApprovalPayloadHash(resetPayload),
        payload_snapshot: resetPayload,
        status: 'pending',
        requested_by_user_id: 1,
      });

      const createRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'user.mfa_reset',
          entityType: 'user',
          entityId: 50,
          payload: resetPayload,
        });
      expect(createRes.status).toBe(201);
      expect(createRes.body.data.action).toBe('user.mfa_reset');

      // 2. Super Admin #2 approves request #501
      mockAuthActor({ id: 2, isSuperAdmin: true, platformPerms: ['platform.users.manage'] });
      mockTx.users.findUnique.mockResolvedValue({ id: 2, is_active: true, is_super_admin: true });
      mockTx.approval_requests.updateMany.mockResolvedValue({ count: 1 });
      mockTx.approval_requests.findUnique
        .mockResolvedValueOnce({
          id: 501,
          action: 'user.mfa_reset',
          organization_id: null,
          entity_type: 'user',
          entity_id: 50,
          payload_hash: computeApprovalPayloadHash(resetPayload),
          payload_snapshot: resetPayload,
          requested_by_user_id: 1,
          status: 'pending',
          expires_at: futureExpiry,
        })
        .mockResolvedValueOnce({
          id: 501,
          action: 'user.mfa_reset',
          status: 'approved',
          requested_by_user_id: 1,
          approved_by_user_id: 2,
        });

      const approveRes = await request(app)
        .post('/api/platform/approvals/501/approve')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(approveRes.status).toBe(200);
      expect(approveRes.body.data.status).toBe('approved');

      // 3. Super Admin #1 executes approval #501
      mockAuthActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.users.manage'] });
      const approvalRow = {
        id: 501,
        action: 'user.mfa_reset',
        organization_id: null,
        entity_type: 'user',
        entity_id: 50,
        payload_hash: computeApprovalPayloadHash(resetPayload),
        payload_snapshot: resetPayload,
        reason: null,
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: futureExpiry,
      };
      mockTx.approval_requests.findUnique
        .mockResolvedValueOnce(approvalRow)
        .mockResolvedValueOnce(approvalRow)
        .mockResolvedValueOnce({ ...approvalRow, status: 'executed', executed_at: new Date() });

      mockTx.users.findUnique
        .mockResolvedValueOnce({ id: 1, is_active: true, is_super_admin: true }) // executor in executeApprovalRequest
        .mockResolvedValueOnce({ id: 1, is_active: true, is_super_admin: true }) // actor in resetUserMfaInTransaction
        .mockResolvedValueOnce({
          id: 50,
          is_active: true,
          is_super_admin: false,
          mfa_enabled: true,
          mfa_enrolled_at: new Date(),
          mfa_secret_encrypted: 'encrypted-secret-never-exposed',
        });
      mockTx.users.update.mockResolvedValue({ id: 50 });
      mockTx.user_sessions.updateMany.mockResolvedValue({ count: 3 });

      const execRes = await request(app)
        .post('/api/platform/approvals/501/execute')
        .set('Authorization', `Bearer ${signToken(1)}`);

      expect(execRes.status).toBe(200);
      expect(execRes.body.data.status).toBe('executed');
      expect(mockTx.users.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 50 },
          data: expect.objectContaining({
            mfa_enabled: false,
            mfa_secret_encrypted: null,
            mfa_recovery_hashes: [],
            mfa_enrolled_at: null,
            write_uid: 1,
          }),
        })
      );
      expect(mockTx.user_sessions.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { user_id: 50, revoked_at: null },
          data: expect.objectContaining({
            revoked_by_user_id: 1,
            revocation_reason: 'mfa_admin_reset',
          }),
        })
      );
      expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            organization_id: null,
            actor_user_id: 1,
            action: 'auth.mfa.admin_reset',
            entity_type: 'user',
            entity_id: 50,
            metadata: expect.objectContaining({
              source: 'platform',
              operation: 'platform.user.mfa_reset',
              targetUserId: 50,
              reason: resetPayload.reason,
              approvalRequestId: 501,
              revokedSessionsCount: 3,
              wasMfaEnabled: true,
            }),
          }),
        })
      );
      const serialized = JSON.stringify(execRes.body);
      expect(serialized).not.toContain('encrypted-secret-never-exposed');
      expect(serialized).not.toContain('mfa_secret_encrypted');
      expect(serialized).not.toContain('mfa_recovery_hashes');
    });

    it('executes POST /api/platform/users/:userId/mfa-reset only with a matching bound approvalRequestId and strips secrets from response', async () => {
      const app = buildApp();
      const futureExpiry = new Date(Date.now() + 60_000);
      const resetPayload = { reason: 'Lost mobile authenticator' };

      mockAuthActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.users.manage'] });

      // Missing approvalRequestId -> 403 FOUR_EYES_APPROVAL_REQUIRED
      const missingApprovalRes = await request(app)
        .post('/api/platform/users/50/mfa-reset')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send(resetPayload);
      expect(missingApprovalRes.status).toBe(403);
      expect(missingApprovalRes.body.details?.code).toBe('FOUR_EYES_APPROVAL_REQUIRED');
      expect(mockTx.users.update).not.toHaveBeenCalled();

      // Mismatched reason -> 403 FOUR_EYES_BINDING_MISMATCH
      mockTx.approval_requests.findUnique.mockResolvedValueOnce({
        id: 502,
        action: 'user.mfa_reset',
        organization_id: null,
        entity_type: 'user',
        entity_id: 50,
        payload_hash: computeApprovalPayloadHash({ reason: 'Different reason' }),
        payload_snapshot: { reason: 'Different reason' },
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: futureExpiry,
      });
      const mismatchRes = await request(app)
        .post('/api/platform/users/50/mfa-reset')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({ ...resetPayload, approvalRequestId: 502 });
      expect(mismatchRes.status).toBe(403);
      expect(mismatchRes.body.details?.code).toBe('FOUR_EYES_BINDING_MISMATCH');
      expect(mockTx.users.update).not.toHaveBeenCalled();

      // Matching bound approvalRequestId succeeds
      mockTx.approval_requests.findUnique.mockResolvedValueOnce({
        id: 503,
        action: 'user.mfa_reset',
        organization_id: null,
        entity_type: 'user',
        entity_id: 50,
        payload_hash: computeApprovalPayloadHash(resetPayload),
        payload_snapshot: resetPayload,
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: futureExpiry,
      });
      mockTx.approval_requests.updateMany.mockResolvedValue({ count: 1 });
      mockTx.users.findUnique
        .mockResolvedValueOnce({ id: 1, is_active: true, is_super_admin: true })
        .mockResolvedValueOnce({
          id: 50,
          is_active: true,
          is_super_admin: false,
          mfa_enabled: true,
          mfa_enrolled_at: new Date(),
          mfa_secret_encrypted: 'super-secret-cipher',
        });
      mockTx.users.update.mockResolvedValue({ id: 50 });
      mockTx.user_sessions.updateMany.mockResolvedValue({ count: 2 });

      const okRes = await request(app)
        .post('/api/platform/users/50/mfa-reset')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({ ...resetPayload, approvalRequestId: 503 });

      expect(okRes.status).toBe(200);
      expect(okRes.body.data).toEqual({
        userId: 50,
        mfaEnabled: false,
        mfaEnrolledAt: null,
        revokedSessionsCount: 2,
      });
      expect(JSON.stringify(okRes.body)).not.toContain('super-secret-cipher');
    });

    it('blocks self-reset across request creation, approval, approval execution, and direct reset endpoint', async () => {
      const app = buildApp();
      const futureExpiry = new Date(Date.now() + 60_000);
      const resetPayload = { reason: 'Trying self reset' };

      // 1. Self-request creation blocked (403 SELF_MFA_RESET_FORBIDDEN)
      mockAuthActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.users.manage'] });
      mockTx.users.findUnique.mockResolvedValue({ id: 1, is_active: true, is_super_admin: true });
      const selfCreateRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'user.mfa_reset',
          entityType: 'user',
          entityId: 1,
          payload: resetPayload,
        });
      expect(selfCreateRes.status).toBe(403);
      expect(selfCreateRes.body.details?.code).toBe('SELF_MFA_RESET_FORBIDDEN');

      // 2. Target user cannot approve their own MFA reset request (403 SELF_MFA_RESET_FORBIDDEN)
      mockAuthActor({ id: 2, isSuperAdmin: true, platformPerms: ['platform.users.manage'] });
      mockTx.users.findUnique.mockResolvedValue({ id: 2, is_active: true, is_super_admin: true });
      mockTx.approval_requests.findUnique.mockResolvedValueOnce({
        id: 504,
        action: 'user.mfa_reset',
        organization_id: null,
        entity_type: 'user',
        entity_id: 2,
        payload_hash: computeApprovalPayloadHash(resetPayload),
        payload_snapshot: resetPayload,
        requested_by_user_id: 1,
        status: 'pending',
        expires_at: futureExpiry,
      });
      const targetApproveRes = await request(app)
        .post('/api/platform/approvals/504/approve')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(targetApproveRes.status).toBe(403);
      expect(targetApproveRes.body.details?.code).toBe('SELF_MFA_RESET_FORBIDDEN');
      expect(mockTx.approval_requests.updateMany).not.toHaveBeenCalled();

      // 3. Target user cannot execute an approved MFA reset for themselves (403 SELF_MFA_RESET_FORBIDDEN)
      mockTx.approval_requests.findUnique.mockResolvedValueOnce({
        id: 505,
        action: 'user.mfa_reset',
        organization_id: null,
        entity_type: 'user',
        entity_id: 2,
        payload_hash: computeApprovalPayloadHash(resetPayload),
        payload_snapshot: resetPayload,
        requested_by_user_id: 1,
        approved_by_user_id: 3,
        status: 'approved',
        expires_at: futureExpiry,
      });
      const selfExecRes = await request(app)
        .post('/api/platform/approvals/505/execute')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(selfExecRes.status).toBe(403);
      expect(selfExecRes.body.details?.code).toBe('SELF_MFA_RESET_FORBIDDEN');
      expect(mockTx.approval_requests.updateMany).not.toHaveBeenCalled();
      expect(mockTx.users.update).not.toHaveBeenCalled();

      // 4. Direct self-reset blocked & audited
      const directSelfRes = await request(app)
        .post('/api/platform/users/2/mfa-reset')
        .set('Authorization', `Bearer ${signToken(2)}`)
        .send({ reason: 'self', approvalRequestId: 505 });
      expect(directSelfRes.status).toBe(403);
      expect(directSelfRes.body.details?.code).toBe('SELF_MFA_RESET_FORBIDDEN');
      expect(mockPrisma.audit_logs.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            organization_id: null,
            actor_user_id: 2,
            action: 'mfa.reset_blocked',
            entity_type: 'user',
            entity_id: 2,
            metadata: expect.objectContaining({
              source: 'platform',
              outcome: 'blocked',
              reason: 'SELF_MFA_RESET_FORBIDDEN',
              targetUserId: 2,
            }),
          }),
        })
      );
    });

    it('blocks unauthorized tenant-level users, non-Super-Admin platform operators, tenant-scoped approvals, and missing tenant route', async () => {
      const app = buildApp();

      // 1. Tenant admin with users.manage cannot access platform MFA reset or approvals
      mockAuthActor({ id: 9, isSuperAdmin: false, tenantPerms: ['users.manage'] });
      const tenantPlatformRes = await request(app)
        .post('/api/platform/users/50/mfa-reset')
        .set('Authorization', `Bearer ${signToken(9)}`)
        .send({ reason: 'Unauthorized tenant reset', approvalRequestId: 1 });
      expect(tenantPlatformRes.status).toBe(403);

      const tenantApprovalRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(9)}`)
        .send({ action: 'user.mfa_reset', entityType: 'user', entityId: 50, payload: { reason: 'test' } });
      expect(tenantApprovalRes.status).toBe(403);

      // 2. Tenant route /api/users/:userId/mfa-reset does not exist (404)
      const tenantRouteRes = await request(app)
        .post('/api/users/50/mfa-reset')
        .set('Authorization', `Bearer ${signToken(9)}`)
        .send({ reason: 'No tenant route' });
      expect(tenantRouteRes.status).toBe(404);

      // 3. Ordinary platform operator (platform.users.manage, isSuperAdmin: false) is blocked (403 PROTECTED_SUPER_ADMIN_REQUIRED)
      mockAuthActor({ id: 3, isSuperAdmin: false, platformPerms: ['platform.users.manage'] });
      const operatorRes = await request(app)
        .post('/api/platform/users/50/mfa-reset')
        .set('Authorization', `Bearer ${signToken(3)}`)
        .send({ reason: 'Operator attempt', approvalRequestId: 1 });
      expect(operatorRes.status).toBe(403);
      expect(operatorRes.body.details?.code).toBe('PROTECTED_SUPER_ADMIN_REQUIRED');

      // 4. Rejects non-null organizationId and unknown payload keys on user.mfa_reset approval creation (422)
      mockAuthActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.users.manage'] });
      const orgScopedRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'user.mfa_reset',
          organizationId: 7,
          entityType: 'user',
          entityId: 50,
          payload: { reason: 'Tenant scoped invalid' },
        });
      expect(orgScopedRes.status).toBe(422);

      const extraKeysRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'user.mfa_reset',
          entityType: 'user',
          entityId: 50,
          payload: { reason: 'ok', bypassMfa: true },
        });
      expect(extraKeysRes.status).toBe(422);
    });

    it('rejects reset when target MFA is not enabled (409 MFA_NOT_ENABLED) and surfaces sanitized platform audit metadata', async () => {
      const app = buildApp();
      const futureExpiry = new Date(Date.now() + 60_000);
      const resetPayload = { reason: 'Target already disabled' };

      mockAuthActor({ id: 1, isSuperAdmin: true, platformPerms: ['platform.users.manage'] });
      mockTx.approval_requests.findUnique.mockResolvedValueOnce({
        id: 506,
        action: 'user.mfa_reset',
        organization_id: null,
        entity_type: 'user',
        entity_id: 50,
        payload_hash: computeApprovalPayloadHash(resetPayload),
        payload_snapshot: resetPayload,
        requested_by_user_id: 1,
        approved_by_user_id: 2,
        status: 'approved',
        expires_at: futureExpiry,
      });
      mockTx.approval_requests.updateMany.mockResolvedValue({ count: 1 });
      mockTx.users.findUnique
        .mockResolvedValueOnce({ id: 1, is_active: true, is_super_admin: true })
        .mockResolvedValueOnce({
          id: 50,
          is_active: true,
          is_super_admin: false,
          mfa_enabled: false,
          mfa_enrolled_at: null,
          mfa_secret_encrypted: null,
        });

      const notEnabledRes = await request(app)
        .post('/api/platform/users/50/mfa-reset')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({ ...resetPayload, approvalRequestId: 506 });
      expect(notEnabledRes.status).toBe(409);
      expect(notEnabledRes.body.details?.code).toBe('MFA_NOT_ENABLED');
      expect(mockTx.users.update).not.toHaveBeenCalled();

      // Audit sanitizer preserves safe MFA metadata keys and strips unknown/secret keys
      mockPrisma.audit_logs.findMany.mockResolvedValue([
        {
          id: 901,
          organization_id: null,
          actor_user_id: 1,
          action: 'auth.mfa.admin_reset',
          entity_type: 'user',
          entity_id: 50,
          ip_address: '127.0.0.1',
          metadata: {
            source: 'platform',
            operation: 'platform.user.mfa_reset',
            targetUserId: 50,
            reason: 'Lost token',
            approvalRequestId: 501,
            revokedSessionsCount: 3,
            wasMfaEnabled: true,
            mfaSecret: 'MUST_BE_STRIPPED',
          },
          created_at: new Date('2026-12-06T12:00:00Z'),
          users: { id: 1, full_name: 'SA One', email: 'sa1@cfms.local' },
        },
      ]);
      mockPrisma.audit_logs.count.mockResolvedValue(1);

      const auditFeed = await listPlatformAuditLogs({});
      expect(auditFeed.data[0].metadata).toEqual({
        source: 'platform',
        operation: 'platform.user.mfa_reset',
        targetUserId: 50,
        reason: 'Lost token',
        approvalRequestId: 501,
        revokedSessionsCount: 3,
        wasMfaEnabled: true,
      });
      expect(auditFeed.data[0].metadata).not.toHaveProperty('mfaSecret');
    });
  });

  describe('Self-service MFA enrollment, confirmation, step-up & disable routes', () => {
    it('completes Super Admin TOTP enrollment, confirmation (marking current session verified), step-up, and rejects bad codes without breaking contract', async () => {
      const app = buildApp();
      let storedEncryptedSecret = null;
      let storedMfaEnabled = false;
      let storedMfaEnrolledAt = null;
      let storedRecoveryHashes = [];
      let sessionMfaVerifiedAt = null;

      jest.spyOn(encryption, 'encryptSecret').mockImplementation((plain) => `enc:${plain}`);
      jest.spyOn(encryption, 'decryptSecret').mockImplementation((cipher) => {
        if (!String(cipher).startsWith('enc:')) throw new Error('Invalid cipher');
        return String(cipher).slice(4);
      });

      mockAuthActor({ id: 1, isSuperAdmin: true, platformPerms: [] });

      // Authenticate middleware calls prisma.users.findUnique & prisma.user_sessions.findFirst,
      // and controller/mfaService also call prisma.users.findUnique / update.
      mockPrisma.user_sessions.findFirst.mockImplementation(async () => ({
        id: SESSION_ID,
        mfa_verified_at: sessionMfaVerifiedAt,
      }));
      mockPrisma.users.findUnique.mockImplementation(async ({ select }) => {
        const base = {
          id: 1,
          full_name: 'Super Admin',
          email: 'sa@cfms.local',
          password_hash: '$2a$10$hash',
          is_active: true,
          is_super_admin: true,
          create_date: new Date(),
          write_date: new Date(),
          create_uid: null,
          write_uid: null,
          primary_organization_node_id: null,
          default_organization_id: null,
          mfa_enabled: storedMfaEnabled,
          mfa_enrolled_at: storedMfaEnrolledAt,
          mfa_secret_encrypted: storedEncryptedSecret,
        };
        if (!select) return base;
        return base;
      });
      mockPrisma.users.update.mockImplementation(async ({ data }) => {
        if (data.mfa_secret_encrypted !== undefined) {
          storedEncryptedSecret = data.mfa_secret_encrypted;
        }
        return { id: 1 };
      });
      mockTx.users.findUnique.mockImplementation(async () => ({
        id: 1,
        is_active: true,
        is_super_admin: true,
        default_organization_id: null,
        mfa_enabled: storedMfaEnabled,
        mfa_secret_encrypted: storedEncryptedSecret,
        mfa_recovery_hashes: storedRecoveryHashes,
      }));
      mockTx.users.update.mockImplementation(async ({ data }) => {
        if (data.mfa_enabled !== undefined) storedMfaEnabled = data.mfa_enabled;
        if (data.mfa_enrolled_at !== undefined) storedMfaEnrolledAt = data.mfa_enrolled_at;
        if (data.mfa_recovery_hashes !== undefined) storedRecoveryHashes = data.mfa_recovery_hashes;
        return { id: 1 };
      });
      mockTx.user_sessions.updateMany.mockImplementation(async ({ data }) => {
        if (data.mfa_verified_at) sessionMfaVerifiedAt = data.mfa_verified_at;
        return { count: 1 };
      });

      const token = signToken(1);

      // 1. Initial status is disabled
      const initialStatus = await request(app)
        .get('/api/auth/mfa/status')
        .set('Authorization', `Bearer ${token}`);
      expect(initialStatus.status).toBe(200);
      expect(initialStatus.body.data).toEqual({
        mfaEnabled: false,
        mfaEnrolledAt: null,
        sessionMfaVerifiedAt: null,
      });

      // 2. Begin enrollment generates Base32 secret & otpauthUri
      const enrollRes = await request(app)
        .post('/api/auth/mfa/enroll')
        .set('Authorization', `Bearer ${token}`);
      expect(enrollRes.status).toBe(200);
      expect(typeof enrollRes.body.data.secret).toBe('string');
      expect(enrollRes.body.data.secret.length).toBeGreaterThanOrEqual(16);
      expect(enrollRes.body.data.otpauthUri).toContain('otpauth://totp/CFMS');
      expect(storedEncryptedSecret).toBe(`enc:${enrollRes.body.data.secret}`);

      // 3. Invalid confirmation code returns 401 MFA_INVALID_CODE without activating MFA
      const validCode = mfaService.generateTotpCode(enrollRes.body.data.secret);
      const badCode = validCode === '000000' ? '000001' : '000000';
      const badConfirm = await request(app)
        .post('/api/auth/mfa/confirm')
        .set('Authorization', `Bearer ${token}`)
        .send({ code: badCode });
      expect(badConfirm.status).toBe(401);
      expect(badConfirm.body.details?.code).toBe('MFA_INVALID_CODE');
      expect(storedMfaEnabled).toBe(false);

      // 4. Valid TOTP confirmation activates MFA, verifies current session, returns 8 recovery codes
      const confirmRes = await request(app)
        .post('/api/auth/mfa/confirm')
        .set('Authorization', `Bearer ${token}`)
        .send({ code: validCode });
      expect(confirmRes.status).toBe(200);
      expect(confirmRes.body.data.mfaEnabled).toBe(true);
      expect(confirmRes.body.data.recoveryCodes).toHaveLength(8);
      expect(storedMfaEnabled).toBe(true);
      expect(sessionMfaVerifiedAt).toBeInstanceOf(Date);

      // 5. Status reflects enabled & verified session
      const activeStatus = await request(app)
        .get('/api/auth/mfa/status')
        .set('Authorization', `Bearer ${token}`);
      expect(activeStatus.status).toBe(200);
      expect(activeStatus.body.data.mfaEnabled).toBe(true);
      expect(activeStatus.body.data.sessionMfaVerifiedAt).toBeTruthy();

      // 6. Step-up verification succeeds with valid TOTP
      const stepUpRes = await request(app)
        .post('/api/auth/mfa/step-up')
        .set('Authorization', `Bearer ${token}`)
        .send({ code: mfaService.generateTotpCode(enrollRes.body.data.secret) });
      expect(stepUpRes.status).toBe(200);
      expect(stepUpRes.body.data.method).toBe('totp');

      // 7. Disable rejects wrong password with INVALID_CURRENT_PASSWORD code
      jest.spyOn(bcrypt, 'compare').mockResolvedValueOnce(false);
      const badDisable = await request(app)
        .post('/api/auth/mfa/disable')
        .set('Authorization', `Bearer ${token}`)
        .send({ currentPassword: 'WrongPassword', code: validCode });
      expect(badDisable.status).toBe(401);
      expect(badDisable.body.details?.code).toBe('INVALID_CURRENT_PASSWORD');
    });
  });
});
