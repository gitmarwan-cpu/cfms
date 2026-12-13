'use strict';

const mockTx = {
  $queryRaw: jest.fn(),
  approval_requests: {
    create: jest.fn(),
    findUnique: jest.fn(),
    updateMany: jest.fn(),
  },
  audit_logs: {
    create: jest.fn(),
  },
};

const mockPrisma = {
  $transaction: jest.fn(async (cb) => cb(mockTx)),
  approval_requests: {
    findMany: jest.fn(),
  },
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const {
  approveApprovalRequest,
  rejectApprovalRequest,
  cancelApprovalRequest,
  consumeApprovedRequest,
  computeApprovalPayloadHash,
} = require('../src/services/approvalService.ts');
const {
  validateImpersonationStartPolicy,
  startImpersonationSession,
  isImpersonationActionForbidden,
} = require('../src/services/impersonationService.ts');

describe('RBAC-RLS-02 Application-Layer Enforcement (Four-Eyes & Impersonation)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('approvalService — Four-Eyes & state guards', () => {
    it('rejects self-approval by the original requester', async () => {
      mockTx.approval_requests.findUnique.mockResolvedValue({
        id: 10,
        status: 'pending',
        requested_by_user_id: 7,
        expires_at: new Date(Date.now() + 60_000),
      });

      await expect(approveApprovalRequest(10, 7)).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'FOUR_EYES_SELF_APPROVAL_FORBIDDEN' },
      });
      expect(mockTx.approval_requests.updateMany).not.toHaveBeenCalled();
    });

    it('rejects self-rejection by the original requester (must cancel instead)', async () => {
      mockTx.approval_requests.findUnique.mockResolvedValue({
        id: 11,
        status: 'pending',
        requested_by_user_id: 7,
      });

      await expect(rejectApprovalRequest(11, 7, 'self reject')).rejects.toMatchObject({
        statusCode: 403,
      });
      expect(mockTx.approval_requests.updateMany).not.toHaveBeenCalled();
    });

    it('rejects cancelling an already executed or rejected request', async () => {
      mockTx.approval_requests.findUnique.mockResolvedValue({
        id: 12,
        status: 'executed',
        requested_by_user_id: 7,
      });

      await expect(cancelApprovalRequest(12, 7)).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(mockTx.approval_requests.updateMany).not.toHaveBeenCalled();
    });

    it('rejects consuming an approval when payload or target binding differs', async () => {
      const originalPayload = { targetUserId: 99, roleCode: 'platform_auditor' };
      mockTx.approval_requests.findUnique.mockResolvedValue({
        id: 13,
        action: 'platform_user.role_change',
        entity_type: 'user',
        entity_id: 99,
        payload_hash: computeApprovalPayloadHash(originalPayload),
        requested_by_user_id: 7,
        approved_by_user_id: 8,
        status: 'approved',
        expires_at: new Date(Date.now() + 60_000),
      });

      await expect(
        consumeApprovedRequest(mockTx, {
          approvalRequestId: 13,
          expectedAction: 'platform_user.role_change',
          expectedEntityType: 'user',
          expectedEntityId: 99,
          expectedPayload: { targetUserId: 99, roleCode: 'super_admin' },
          executorUserId: 7,
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'FOUR_EYES_BINDING_MISMATCH' },
      });
    });

    it('rejects double-execution when updateMany affects 0 rows', async () => {
      const payload = { organizationId: 5 };
      mockTx.approval_requests.findUnique.mockResolvedValue({
        id: 14,
        action: 'tenant.archive',
        entity_type: 'organization',
        entity_id: 5,
        payload_hash: computeApprovalPayloadHash(payload),
        requested_by_user_id: 7,
        approved_by_user_id: 8,
        status: 'approved',
        expires_at: new Date(Date.now() + 60_000),
      });
      mockTx.approval_requests.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        consumeApprovedRequest(mockTx, {
          approvalRequestId: 14,
          expectedAction: 'tenant.archive',
          expectedEntityType: 'organization',
          expectedEntityId: 5,
          expectedPayload: payload,
          executorUserId: 7,
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        details: { code: 'FOUR_EYES_ALREADY_EXECUTED' },
      });
    });
  });

  describe('impersonationService — fail-closed & policy guards', () => {
    it('remains unconditionally fail-closed (503) in startImpersonationSession', async () => {
      await expect(
        startImpersonationSession({
          actorIsSuperAdmin: false,
          actorHasApprovedSupportAgentRole: true,
          actorUserId: 10,
          targetUserId: 20,
          reason: 'Investigating ticket #12345',
          ticketId: 'SUP-12345',
          mfaVerifiedAt: new Date(),
          durationMinutes: 15,
        })
      ).rejects.toMatchObject({
        statusCode: 503,
        details: { code: 'IMPERSONATION_UNAVAILABLE' },
      });
    });

    it('blocks Super Admin without approved Support Agent role even if feature flag were enabled', () => {
      expect(() =>
        validateImpersonationStartPolicy({
          isFeatureApprovedAndEnabled: true,
          actorIsSuperAdmin: true,
          actorHasApprovedSupportAgentRole: false,
          actorUserId: 1,
          targetUserId: 2,
          reason: 'Valid long support ticket reason',
          ticketId: 'SUP-1',
          mfaVerifiedAt: new Date(),
          durationMinutes: 15,
        })
      ).toThrow(/المدير الأعلى/);
    });

    it('blocks missing Support Agent role, stale MFA, short reason, and >30m duration', () => {
      expect(() =>
        validateImpersonationStartPolicy({
          isFeatureApprovedAndEnabled: true,
          actorIsSuperAdmin: false,
          actorHasApprovedSupportAgentRole: false,
          actorUserId: 1,
          targetUserId: 2,
          reason: 'Valid long support ticket reason',
          ticketId: 'SUP-1',
          mfaVerifiedAt: new Date(),
        })
      ).toThrow(/Support Agent/);

      expect(() =>
        validateImpersonationStartPolicy({
          isFeatureApprovedAndEnabled: true,
          actorIsSuperAdmin: false,
          actorHasApprovedSupportAgentRole: true,
          actorUserId: 1,
          targetUserId: 2,
          reason: 'Valid long support ticket reason',
          ticketId: 'SUP-1',
          mfaVerifiedAt: new Date(Date.now() - 20 * 60 * 1000),
        })
      ).toThrow(/MFA/);

      expect(() =>
        validateImpersonationStartPolicy({
          isFeatureApprovedAndEnabled: true,
          actorIsSuperAdmin: false,
          actorHasApprovedSupportAgentRole: true,
          actorUserId: 1,
          targetUserId: 2,
          reason: 'short',
          ticketId: 'SUP-1',
          mfaVerifiedAt: new Date(),
        })
      ).toThrow(/10 أحرف/);

      expect(() =>
        validateImpersonationStartPolicy({
          isFeatureApprovedAndEnabled: true,
          actorIsSuperAdmin: false,
          actorHasApprovedSupportAgentRole: true,
          actorUserId: 1,
          targetUserId: 2,
          reason: 'Valid long support ticket reason',
          ticketId: 'SUP-1',
          mfaVerifiedAt: new Date(),
          durationMinutes: 45,
        })
      ).toThrow(/30 دقيقة/);
    });

    it('forbids destructive/export/password_reset actions during impersonation', () => {
      expect(isImpersonationActionForbidden('delete')).toBe(true);
      expect(isImpersonationActionForbidden('export')).toBe(true);
      expect(isImpersonationActionForbidden('password_reset')).toBe(true);
      expect(isImpersonationActionForbidden('view')).toBe(false);
    });
  });
});
