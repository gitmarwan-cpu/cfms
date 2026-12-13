'use strict';

const crypto = require('node:crypto');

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

const hashRecovery = (code) =>
  crypto.createHash('sha256').update(code.trim().toUpperCase(), 'utf8').digest('hex');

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

});
