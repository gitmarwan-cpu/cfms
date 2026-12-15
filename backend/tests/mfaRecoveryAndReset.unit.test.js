'use strict';

const fs = require('node:fs');
const path = require('node:path');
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
    findFirst: jest.fn(),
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
    mockTx.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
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
      mockTx.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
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
          mfa_recovery_hashes: storedRecoveryHashes,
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
        remainingRecoveryCodes: 0,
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
      expect(activeStatus.body.data.remainingRecoveryCodes).toBe(8);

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

  describe('MFA Recovery Code Regeneration — Security, Atomicity, Audit & Dialog Safety', () => {
    const setupStatefulUser = ({
      id = 42,
      isSuperAdmin = false,
      isActive = true,
      mfaEnabled = true,
      defaultOrganizationId = 7,
      initialRecoveryCodes = ['OLD1111111', 'OLD2222222', 'OLD3333333'],
    } = {}) => {
      const totpSecret = mfaService.generateTotpSecret();
      const enrolledAt = new Date('2026-12-01T10:00:00.000Z');
      const otherSessionVerifiedAt = new Date('2026-12-15T18:00:00.000Z');
      const state = {
        id,
        full_name: `User ${id}`,
        email: `user${id}@cfms.local`,
        password_hash: '$2a$10$validhashedpassword',
        is_active: isActive,
        is_super_admin: isSuperAdmin,
        default_organization_id: isSuperAdmin ? null : defaultOrganizationId,
        primary_organization_node_id: null,
        create_date: enrolledAt,
        write_date: enrolledAt,
        create_uid: null,
        write_uid: null,
        mfa_enabled: mfaEnabled,
        mfa_secret_encrypted: mfaEnabled ? `enc:${totpSecret}` : null,
        mfa_enrolled_at: mfaEnabled ? enrolledAt : null,
        mfa_recovery_hashes: mfaEnabled ? initialRecoveryCodes.map(hashRecovery) : [],
        sessionActive: true,
        sessionMfaVerifiedAt: null,
        otherSessions: [{ id: '77777777-7777-4777-8777-777777777777', mfa_verified_at: otherSessionVerifiedAt, revoked_at: null }],
        auditEvents: [],
      };

      jest.spyOn(encryption, 'encryptSecret').mockImplementation((plain) => `enc:${plain}`);
      jest.spyOn(encryption, 'decryptSecret').mockImplementation((cipher) => {
        if (typeof cipher === 'string' && cipher.startsWith('enc:')) return cipher.slice(4);
        throw new encryption.DecryptionError('AUTH_TAG_MISMATCH', 'AUTH_TAG_MISMATCH');
      });

      mockAuthActor({ id, isSuperAdmin, isActive, platformPerms: isSuperAdmin ? ['platform.users.manage'] : [] });

      mockPrisma.users.findUnique.mockImplementation(async () => ({
        ...state,
        mfa_recovery_hashes: [...state.mfa_recovery_hashes],
      }));
      mockPrisma.user_sessions.findFirst.mockImplementation(async ({ where }) => {
        if (!state.sessionActive) return null;
        if (where?.id && where.id !== SESSION_ID) return null;
        return { id: SESSION_ID, mfa_verified_at: state.sessionMfaVerifiedAt };
      });
      mockTx.users.findUnique.mockImplementation(async () => ({
        ...state,
        mfa_recovery_hashes: [...state.mfa_recovery_hashes],
      }));
      mockTx.users.update.mockImplementation(async ({ data }) => {
        if (data.mfa_recovery_hashes !== undefined) {
          state.mfa_recovery_hashes = [...data.mfa_recovery_hashes];
        }
        if (data.mfa_secret_encrypted !== undefined) {
          state.mfa_secret_encrypted = data.mfa_secret_encrypted;
        }
        if (data.mfa_enabled !== undefined) {
          state.mfa_enabled = data.mfa_enabled;
        }
        if (data.mfa_enrolled_at !== undefined) {
          state.mfa_enrolled_at = data.mfa_enrolled_at;
        }
        if (data.write_date !== undefined) {
          state.write_date = data.write_date;
        }
        return { id: state.id };
      });
      mockTx.user_sessions.findFirst.mockImplementation(async ({ where }) => {
        if (!state.sessionActive) return null;
        if (where?.id && where.id !== SESSION_ID) return null;
        return { id: SESSION_ID };
      });
      mockTx.user_sessions.updateMany.mockImplementation(async ({ data }) => {
        if (data?.mfa_verified_at) {
          state.sessionMfaVerifiedAt = data.mfa_verified_at;
        }
        return { count: 1 };
      });
      mockTx.audit_logs.create.mockImplementation(async ({ data }) => {
        state.auditEvents.push(data);
        return { id: 8000 + state.auditEvents.length };
      });
      mockTx.audit_logs.createMany.mockImplementation(async ({ data }) => {
        const rows = Array.isArray(data) ? data : [data];
        state.auditEvents.push(...rows);
        return { count: rows.length };
      });
      mockPrisma.$transaction.mockImplementation(async (cb) => {
        const snapshot = {
          mfa_recovery_hashes: [...state.mfa_recovery_hashes],
          mfa_secret_encrypted: state.mfa_secret_encrypted,
          mfa_enabled: state.mfa_enabled,
          mfa_enrolled_at: state.mfa_enrolled_at,
          write_date: state.write_date,
          auditLen: state.auditEvents.length,
        };
        try {
          return await cb(mockTx);
        } catch (err) {
          state.mfa_recovery_hashes = snapshot.mfa_recovery_hashes;
          state.mfa_secret_encrypted = snapshot.mfa_secret_encrypted;
          state.mfa_enabled = snapshot.mfa_enabled;
          state.mfa_enrolled_at = snapshot.mfa_enrolled_at;
          state.write_date = snapshot.write_date;
          state.auditEvents.length = snapshot.auditLen;
          throw err;
        }
      });

      return { state, totpSecret, enrolledAt, otherSessionVerifiedAt, initialRecoveryCodes };
    };

    it('regenerates 8 unique recovery codes atomically, invalidates all old codes, keeps TOTP secret & sessions, and logs clean audit', async () => {
      const app = buildApp();
      const { state, totpSecret, enrolledAt, otherSessionVerifiedAt, initialRecoveryCodes } = setupStatefulUser({
        id: 42,
        isSuperAdmin: false,
        defaultOrganizationId: 7,
      });

      jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);
      const validTotp = mfaService.generateTotpCode(totpSecret);

      const res = await request(app)
        .post('/api/auth/mfa/recovery-codes/regenerate')
        .set('Authorization', `Bearer ${signToken(42)}`)
        .send({ currentPassword: 'CorrectPassword#123', code: validTotp });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      const newCodes = res.body.data.recoveryCodes;
      expect(Array.isArray(newCodes)).toBe(true);
      expect(newCodes).toHaveLength(8);
      expect(new Set(newCodes).size).toBe(8);
      for (const code of newCodes) {
        expect(code).toMatch(/^[0-9A-F]{10}$/);
      }

      // Old codes are all invalid; TOTP secret, mfa_enabled, mfa_enrolled_at, and sessions are preserved
      expect(state.mfa_secret_encrypted).toBe(`enc:${totpSecret}`);
      expect(state.mfa_enabled).toBe(true);
      expect(state.mfa_enrolled_at).toEqual(enrolledAt);
      expect(state.sessionActive).toBe(true);
      expect(state.otherSessions[0].revoked_at).toBeNull();
      expect(state.otherSessions[0].mfa_verified_at).toEqual(otherSessionVerifiedAt);
      expect(mockTx.user_sessions.updateMany).not.toHaveBeenCalled();

      for (const oldCode of initialRecoveryCodes) {
        await expect(mfaService.verifyUserMfaCode(42, oldCode)).rejects.toMatchObject({
          statusCode: 401,
          details: { code: 'MFA_INVALID_CODE' },
        });
      }

      // TOTP still works with the exact same secret
      const totpCheck = await mfaService.verifyUserMfaCode(42, mfaService.generateTotpCode(totpSecret));
      expect(totpCheck).toEqual({ method: 'totp' });

      // Status endpoint exposes count only, never plaintext codes or hashes
      const statusRes = await request(app)
        .get('/api/auth/mfa/status')
        .set('Authorization', `Bearer ${signToken(42)}`);
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.data.remainingRecoveryCodes).toBe(8);
      const serializedStatus = JSON.stringify(statusRes.body);
      for (const code of newCodes) {
        expect(serializedStatus).not.toContain(code);
        expect(serializedStatus).not.toContain(hashRecovery(code));
      }

      // Each new recovery code is valid exactly once
      for (let i = 0; i < newCodes.length; i += 1) {
        const code = newCodes[i];
        const useRes = await mfaService.verifyUserMfaCode(42, code);
        expect(useRes).toEqual({ method: 'recovery' });
        await expect(mfaService.verifyUserMfaCode(42, code)).rejects.toMatchObject({
          statusCode: 401,
          details: { code: 'MFA_INVALID_CODE' },
        });
      }
      expect(state.mfa_recovery_hashes).toEqual([]);

      // Audit event verification and secret-leak check
      const regenAudit = state.auditEvents.find((evt) => evt.action === 'auth.mfa.recovery_codes_regenerated');
      expect(regenAudit).toBeDefined();
      expect(regenAudit).toMatchObject({
        organization_id: 7,
        actor_user_id: 42,
        action: 'auth.mfa.recovery_codes_regenerated',
        entity_type: 'user',
        entity_id: 42,
        metadata: {
          generatedCount: 8,
          previousRemainingCount: 3,
        },
      });
      const serializedAudit = JSON.stringify(regenAudit);
      expect(serializedAudit).not.toContain('CorrectPassword#123');
      expect(serializedAudit).not.toContain(totpSecret);
      expect(serializedAudit).not.toContain(validTotp);
      for (const code of [...initialRecoveryCodes, ...newCodes]) {
        expect(serializedAudit).not.toContain(code);
        expect(serializedAudit).not.toContain(hashRecovery(code));
      }
    });

    it('rejects wrong or empty currentPassword with 401 INVALID_CURRENT_PASSWORD without changing hashes or auditing', async () => {
      const app = buildApp();
      const { state, totpSecret } = setupStatefulUser();
      const initialHashes = [...state.mfa_recovery_hashes];
      const validTotp = mfaService.generateTotpCode(totpSecret);

      jest.spyOn(bcrypt, 'compare').mockResolvedValue(false);
      const wrongRes = await request(app)
        .post('/api/auth/mfa/recovery-codes/regenerate')
        .set('Authorization', `Bearer ${signToken(42)}`)
        .send({ currentPassword: 'WrongPassword!', code: validTotp });
      expect(wrongRes.status).toBe(401);
      expect(wrongRes.body.details?.code).toBe('INVALID_CURRENT_PASSWORD');

      const emptyRes = await request(app)
        .post('/api/auth/mfa/recovery-codes/regenerate')
        .set('Authorization', `Bearer ${signToken(42)}`)
        .send({ currentPassword: '', code: validTotp });
      expect(emptyRes.status).toBe(401);
      expect(emptyRes.body.details?.code).toBe('INVALID_CURRENT_PASSWORD');

      expect(state.mfa_recovery_hashes).toEqual(initialHashes);
      expect(state.auditEvents).toHaveLength(0);
    });

    it('rejects wrong/expired TOTP and strictly rejects Recovery Codes even after recovery-based step-up', async () => {
      const app = buildApp();
      const { state, totpSecret, initialRecoveryCodes } = setupStatefulUser();
      const initialHashes = [...state.mfa_recovery_hashes];

      jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);

      // Step-up using a recovery code marks session.mfa_verified_at, but must NOT satisfy regenerate
      const stepUpRes = await request(app)
        .post('/api/auth/mfa/step-up')
        .set('Authorization', `Bearer ${signToken(42)}`)
        .send({ code: initialRecoveryCodes[0] });
      expect(stepUpRes.status).toBe(200);
      expect(stepUpRes.body.data.method).toBe('recovery');
      expect(state.sessionMfaVerifiedAt).toBeInstanceOf(Date);
      const hashesAfterStepUp = [...state.mfa_recovery_hashes];

      // 1. Rejects valid unused recovery code directly
      const recoveryAttempt = await request(app)
        .post('/api/auth/mfa/recovery-codes/regenerate')
        .set('Authorization', `Bearer ${signToken(42)}`)
        .send({ currentPassword: 'CorrectPassword#123', code: initialRecoveryCodes[1] });
      expect(recoveryAttempt.status).toBe(401);
      expect(recoveryAttempt.body.details?.code).toBe('MFA_INVALID_CODE');
      // Must NOT consume the recovery code or replace hashes
      expect(state.mfa_recovery_hashes).toEqual(hashesAfterStepUp);

      // 2. Rejects wrong 6-digit TOTP
      const currentTotp = mfaService.generateTotpCode(totpSecret);
      const wrongTotp = currentTotp === '000000' ? '000001' : '000000';
      const badTotpRes = await request(app)
        .post('/api/auth/mfa/recovery-codes/regenerate')
        .set('Authorization', `Bearer ${signToken(42)}`)
        .send({ currentPassword: 'CorrectPassword#123', code: wrongTotp });
      expect(badTotpRes.status).toBe(401);
      expect(badTotpRes.body.details?.code).toBe('MFA_INVALID_CODE');

      // 3. Rejects expired TOTP (outside +-1 step window, e.g., 5 minutes old)
      const expiredTotp = mfaService.generateTotpCode(totpSecret, Date.now() - 5 * 60 * 1000);
      const expiredTotpRes = await request(app)
        .post('/api/auth/mfa/recovery-codes/regenerate')
        .set('Authorization', `Bearer ${signToken(42)}`)
        .send({ currentPassword: 'CorrectPassword#123', code: expiredTotp });
      expect(expiredTotpRes.status).toBe(401);
      expect(expiredTotpRes.body.details?.code).toBe('MFA_INVALID_CODE');

      // 4. Rejects empty code
      const emptyCodeRes = await request(app)
        .post('/api/auth/mfa/recovery-codes/regenerate')
        .set('Authorization', `Bearer ${signToken(42)}`)
        .send({ currentPassword: 'CorrectPassword#123', code: '   ' });
      expect(emptyCodeRes.status).toBe(401);
      expect(emptyCodeRes.body.details?.code).toBe('MFA_CODE_REQUIRED');

      expect(state.mfa_recovery_hashes).toEqual(hashesAfterStepUp);
      expect(hashesAfterStepUp).toHaveLength(initialHashes.length - 1);
    });

    it('rejects inactive account, disabled MFA, revoked/expired sessions, and unexpected body fields', async () => {
      const app = buildApp();
      jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);

      // Inactive account
      setupStatefulUser({ isActive: false });
      await expect(
        mfaService.regenerateRecoveryCodes(42, SESSION_ID, 'CorrectPassword#123', '123456')
      ).rejects.toMatchObject({ statusCode: 401 });

      // MFA not enabled
      const notEnrolled = setupStatefulUser({ mfaEnabled: false });
      await expect(
        mfaService.regenerateRecoveryCodes(42, SESSION_ID, 'CorrectPassword#123', '123456')
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'MFA_ENROLLMENT_REQUIRED' },
      });
      expect(notEnrolled.state.mfa_recovery_hashes).toEqual([]);

      // Revoked or expired session inside transaction
      const revoked = setupStatefulUser();
      const validTotp = mfaService.generateTotpCode(revoked.totpSecret);
      revoked.state.sessionActive = false;
      await expect(
        mfaService.regenerateRecoveryCodes(42, SESSION_ID, 'CorrectPassword#123', validTotp)
      ).rejects.toMatchObject({ statusCode: 401 });
      expect(revoked.state.mfa_recovery_hashes).toHaveLength(3);

      // Unexpected fields rejected at controller level (422)
      setupStatefulUser();
      const badBodyRes = await request(app)
        .post('/api/auth/mfa/recovery-codes/regenerate')
        .set('Authorization', `Bearer ${signToken(42)}`)
        .send({ currentPassword: 'CorrectPassword#123', code: validTotp, recoveryCode: 'OLD1111111' });
      expect(badBodyRes.status).toBe(422);
    });

    it('records Super Admin platform audit metadata and preserves counts via listPlatformAuditLogs', async () => {
      const app = buildApp();
      const { state, totpSecret } = setupStatefulUser({
        id: 1,
        isSuperAdmin: true,
        initialRecoveryCodes: ['SA11111111'],
      });
      jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);
      const validTotp = mfaService.generateTotpCode(totpSecret);

      const res = await request(app)
        .post('/api/auth/mfa/recovery-codes/regenerate')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({ currentPassword: 'CorrectPassword#123', code: validTotp });
      expect(res.status).toBe(200);

      const auditEvt = state.auditEvents.find((e) => e.action === 'auth.mfa.recovery_codes_regenerated');
      expect(auditEvt).toMatchObject({
        organization_id: null,
        actor_user_id: 1,
        metadata: {
          source: 'platform',
          generatedCount: 8,
          previousRemainingCount: 1,
        },
      });

      mockPrisma.audit_logs.findMany.mockResolvedValue([
        {
          id: 901,
          organization_id: null,
          actor_user_id: 1,
          action: auditEvt.action,
          entity_type: auditEvt.entity_type,
          entity_id: auditEvt.entity_id,
          ip_address: null,
          metadata: auditEvt.metadata,
          created_at: new Date(),
          users: { id: 1, full_name: 'User 1', email: 'user1@cfms.local' },
        },
      ]);
      mockPrisma.audit_logs.count.mockResolvedValue(1);

      const logs = await listPlatformAuditLogs({});
      expect(logs.data[0].metadata).toEqual({
        source: 'platform',
        generatedCount: 8,
        previousRemainingCount: 1,
      });
    });

    it('rolls back recovery hash replacement completely if audit logging fails inside transaction', async () => {
      const { state, totpSecret, initialRecoveryCodes } = setupStatefulUser();
      const expectedOldHashes = initialRecoveryCodes.map(hashRecovery);
      jest.spyOn(bcrypt, 'compare').mockResolvedValue(true);
      const validTotp = mfaService.generateTotpCode(totpSecret);

      mockTx.audit_logs.create.mockRejectedValueOnce(new Error('AUDIT_WRITE_FAILED'));

      await expect(
        mfaService.regenerateRecoveryCodes(42, SESSION_ID, 'CorrectPassword#123', validTotp)
      ).rejects.toThrow('AUDIT_WRITE_FAILED');

      expect(state.mfa_recovery_hashes).toEqual(expectedOldHashes);
      expect(state.auditEvents).toHaveLength(0);
    });

    it('ensures MfaSecurityDialog clears recoveryCodes on close and never stores them in browser storage', () => {
      const dialogPath = path.resolve(__dirname, '../../frontend/src/components/admin/MfaSecurityDialog.tsx');
      const source = fs.readFileSync(dialogPath, 'utf8');

      // Recovery codes must never be written to localStorage or sessionStorage
      expect(source).not.toMatch(/localStorage|sessionStorage/);
      // Closing or finishing the recovery dialog clears recoveryCodes and sensitive form state
      expect(source).toContain('setRecoveryCodes(null)');
      expect(source).toContain('setRegeneratePassword(\'\')');
      expect(source).toContain('setRegenerateCode(\'\')');
      // Uses existing one-time display / copy / download / ack guard
      expect(source).toContain('handleDownloadRecoveryCodes');
      expect(source).toContain('handleCopy(recoveryCodes.join(\'\\n\'), \'recovery\')');
      expect(source).toContain('recoveryAck');
      // Never calls logout during regeneration
      const regenFnMatch = source.match(/const handleRegenerateRecoveryCodes =[\s\S]*?\n  \};/);
      expect(regenFnMatch).not.toBeNull();
      expect(regenFnMatch[0]).not.toContain('logout(');
    });
  });
});
