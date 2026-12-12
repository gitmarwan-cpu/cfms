const mockSendMail = jest.fn();
const mockCreateTransport = jest.fn(() => ({
  sendMail: mockSendMail,
  verify: jest.fn().mockResolvedValue(true),
}));

jest.mock('nodemailer', () => ({
  __esModule: true,
  default: { createTransport: mockCreateTransport },
  createTransport: mockCreateTransport,
}));

const mockPrisma = {
  user_organizations: {
    findFirst: jest.fn(),
  },
  audit_logs: {
    create: jest.fn().mockResolvedValue({}),
  },
};

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: mockPrisma,
  prisma: mockPrisma,
}));

jest.mock('../src/services/platformSettingsService', () => ({
  getActiveSmtpCredentials: jest.fn(),
}));

const { getActiveSmtpCredentials } = require('../src/services/platformSettingsService');
const { resetInMemoryEmailRateLimits } = require('../src/services/emailPolicyService');
const {
  EMAIL_OUTBOX_TRANSITIONS,
  assertValidOutboxTransition,
  computeRetryBackoffMs,
  classifyOutboxError,
} = require('../src/services/emailOutboxTypes');
const { InMemoryEmailOutboxRepository } = require('../src/services/inMemoryEmailOutboxRepository');
const { enqueueOutboxEmail } = require('../src/services/emailOutboxService');
const { createEmailOutboxWorker } = require('../src/services/emailOutboxWorker');

describe('Phase 2: Reliable Email Outbox Foundation (Unit)', () => {
  const savedEnv = { ...process.env };
  let nowMs;
  const testClock = { now: () => new Date(nowMs) };

  beforeEach(() => {
    jest.clearAllMocks();
    resetInMemoryEmailRateLimits();
    nowMs = Date.UTC(2026, 11, 7, 10, 0, 0);
    process.env = {
      ...savedEnv,
      NODE_ENV: 'test',
      EMAIL_GLOBAL_KILL_SWITCH: 'false',
      DISABLE_ALL_EMAILS: 'false',
      EMAIL_ALLOWED_REPLY_TO_DOMAINS: 'agency.example.org',
    };
    getActiveSmtpCredentials.mockResolvedValue({
      host: 'smtp.example.org',
      port: 587,
      secure: false,
      username: 'noreply@cfms.example.org',
      password: 'super-secret-smtp-password',
      senderEmail: 'noreply@cfms.example.org',
      senderName: 'CFMS Platform',
    });
    mockSendMail.mockResolvedValue({
      messageId: '<outbox-msg-1@cfms.example.org>',
      accepted: ['user@example.org'],
      rejected: [],
    });
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  describe('Lifecycle transitions & payload hygiene', () => {
    it('enforces the documented transition table and rejects invalid transitions', async () => {
      expect(EMAIL_OUTBOX_TRANSITIONS.sent).toEqual([]);
      expect(EMAIL_OUTBOX_TRANSITIONS.pending).toContain('processing');

      expect(() => assertValidOutboxTransition('sent', 'pending')).toThrow();
      expect(() => assertValidOutboxTransition('pending', 'sent')).toThrow();

      const repo = new InMemoryEmailOutboxRepository();
      const { record } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: 'user@example.org',
          eventType: 'mfa_notice',
          payload: {
            templateKey: 'security.mfa_notice',
            variables: { event: 'enrolled', occurredAt: '2026-12-07T10:00:00Z' },
          },
        },
        { clock: testClock }
      );

      await expect(
        repo.transitionStatus({ id: record.id, to: 'sent', now: testClock.now() })
      ).rejects.toMatchObject({
        statusCode: 409,
        details: { code: 'INVALID_OUTBOX_TRANSITION' },
      });
    });

    it('rejects forbidden payload fields (bodies, tokens, reset links, complaint details) and password_reset template', async () => {
      const repo = new InMemoryEmailOutboxRepository();

      await expect(
        enqueueOutboxEmail(repo, {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: 'user@example.org',
          eventType: 'bad_payload',
          payload: {
            templateKey: 'security.mfa_notice',
            variables: { token: 'secret-token-123' },
          },
        })
      ).rejects.toMatchObject({
        statusCode: 422,
        details: { code: 'FORBIDDEN_OUTBOX_PAYLOAD_FIELD' },
      });

      await expect(
        enqueueOutboxEmail(repo, {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: 'user@example.org',
          eventType: 'reset',
          payload: {
            templateKey: 'security.password_reset',
            variables: { event: 'reset' },
          },
        })
      ).rejects.toMatchObject({
        statusCode: 422,
        details: { code: 'PASSWORD_RESET_OUTBOX_DISABLED' },
      });
    });
  });

  describe('Idempotency & conflict detection', () => {
    it('deduplicates identical (scope, organization_id, key) + fingerprint and throws 409 on payload conflict', async () => {
      const repo = new InMemoryEmailOutboxRepository();

      const first = await enqueueOutboxEmail(
        repo,
        {
          scope: 'tenant',
          messageClass: 'notification',
          organizationId: 10,
          category: 'complaint_assignment',
          recipientEmail: 'staff@example.org',
          eventType: 'mfa_notice',
          idempotencyKey: 'evt:10:mfa:u5',
          payload: {
            templateKey: 'security.mfa_notice',
            variables: { event: 'enrolled' },
          },
        },
        { clock: testClock }
      );
      expect(first.created).toBe(true);
      expect(first.duplicate).toBe(false);

      const duplicate = await enqueueOutboxEmail(
        repo,
        {
          scope: 'tenant',
          messageClass: 'notification',
          organizationId: 10,
          category: 'complaint_assignment',
          recipientEmail: 'staff@example.org',
          eventType: 'mfa_notice',
          idempotencyKey: 'evt:10:mfa:u5',
          payload: {
            templateKey: 'security.mfa_notice',
            variables: { event: 'enrolled' },
          },
        },
        { clock: testClock }
      );
      expect(duplicate.created).toBe(false);
      expect(duplicate.duplicate).toBe(true);
      expect(duplicate.record.id).toBe(first.record.id);

      await expect(
        enqueueOutboxEmail(
          repo,
          {
            scope: 'tenant',
            messageClass: 'notification',
            organizationId: 10,
            category: 'complaint_assignment',
            recipientEmail: 'staff@example.org',
            eventType: 'mfa_notice',
            idempotencyKey: 'evt:10:mfa:u5',
            payload: {
              templateKey: 'security.mfa_notice',
              variables: { event: 'disabled' },
            },
          },
          { clock: testClock }
        )
      ).rejects.toMatchObject({
        statusCode: 409,
        details: { code: 'OUTBOX_IDEMPOTENCY_CONFLICT' },
      });

      // Different organizationId with same idempotencyKey is scoped independently and allowed
      const otherOrg = await enqueueOutboxEmail(
        repo,
        {
          scope: 'tenant',
          messageClass: 'notification',
          organizationId: 20,
          category: 'complaint_assignment',
          recipientEmail: 'staff@example.org',
          eventType: 'mfa_notice',
          idempotencyKey: 'evt:10:mfa:u5',
          payload: {
            templateKey: 'security.mfa_notice',
            variables: { event: 'disabled' },
          },
        },
        { clock: testClock }
      );
      expect(otherOrg.created).toBe(true);

      // Even after reaching terminal 'sent' state, same key + different payload rejects with 409
      mockPrisma.user_organizations.findFirst.mockResolvedValue({
        id: 1,
        organization_id: 10,
        user_id: 5,
      });
      const worker = createEmailOutboxWorker({ repository: repo, clock: testClock });
      await worker.processOnce();
      expect((await repo.getById(first.record.id)).status).toBe('sent');

      await expect(
        enqueueOutboxEmail(
          repo,
          {
            scope: 'tenant',
            messageClass: 'notification',
            organizationId: 10,
            category: 'complaint_assignment',
            recipientEmail: 'staff@example.org',
            eventType: 'mfa_notice',
            idempotencyKey: 'evt:10:mfa:u5',
            payload: {
              templateKey: 'security.mfa_notice',
              variables: { event: 'disabled' },
            },
          },
          { clock: testClock }
        )
      ).rejects.toMatchObject({
        statusCode: 409,
        details: { code: 'OUTBOX_IDEMPOTENCY_CONFLICT' },
      });
    });

    it('rejects PII in explicit idempotency keys', async () => {
      const repo = new InMemoryEmailOutboxRepository();
      await expect(
        enqueueOutboxEmail(repo, {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: 'staff@example.org',
          eventType: 'mfa_notice',
          idempotencyKey: 'mfa:staff@example.org',
          payload: {
            templateKey: 'security.mfa_notice',
            variables: { event: 'enrolled' },
          },
        })
      ).rejects.toMatchObject({
        statusCode: 422,
        details: { code: 'PII_IN_IDEMPOTENCY_KEY' },
      });
    });
  });

  describe('Retries, backoff schedule, terminal failures, and TTL expiry', () => {
    it('computes bounded exponential backoff with jitter', () => {
      const cfg = { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 5000, jitterRatio: 0.2 };
      expect(computeRetryBackoffMs(1, cfg, () => 0.5)).toBe(1000);
      expect(computeRetryBackoffMs(2, cfg, () => 0.5)).toBe(2000);
      expect(computeRetryBackoffMs(3, cfg, () => 0.5)).toBe(4000);
      expect(computeRetryBackoffMs(4, cfg, () => 0.5)).toBe(5000);
      expect(computeRetryBackoffMs(1, cfg, () => 1)).toBe(1200);
    });

    it('classifies permanent vs transient errors and retries transient errors until maxAttempts', async () => {
      expect(classifyOutboxError({ code: 'EENVELOPE', message: 'Invalid address' }).classification).toBe('permanent');
      expect(classifyOutboxError({ code: 'ETIMEDOUT', message: 'Timed out' }).classification).toBe('transient');

      const repo = new InMemoryEmailOutboxRepository();
      const retryPolicy = { maxAttempts: 2, baseDelayMs: 10_000, maxDelayMs: 60_000, jitterRatio: 0 };

      const { record: transientRec } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: 'transient@example.org',
          eventType: 'mfa_notice',
          maxAttempts: 2,
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
        },
        { clock: testClock }
      );

      mockSendMail.mockRejectedValueOnce(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }));
      const worker = createEmailOutboxWorker({
        repository: repo,
        retryPolicy,
        clock: testClock,
        randomFn: () => 0.5,
      });

      const firstRun = await worker.processOnce();
      expect(firstRun.retried).toBe(1);
      const afterFirst = await repo.getById(transientRec.id);
      expect(afterFirst.status).toBe('failed_retryable');
      expect(afterFirst.nextAttemptAt.getTime()).toBe(nowMs + 10_000);

      // Before backoff elapses, it is not claimed
      const tooEarly = await worker.processOnce();
      expect(tooEarly.claimed).toBe(0);

      // Advance clock past backoff and fail again -> maxAttempts reached -> failed_terminal
      nowMs += 10_000;
      mockSendMail.mockRejectedValueOnce(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }));
      const secondRun = await worker.processOnce();
      expect(secondRun.terminal).toBe(1);
      const afterSecond = await repo.getById(transientRec.id);
      expect(afterSecond.status).toBe('failed_terminal');
      expect(afterSecond.reasonCode).toBe('MAX_ATTEMPTS_EXCEEDED');
    });

    it('marks hard bounce / permanent errors as failed_terminal immediately without retry', async () => {
      const repo = new InMemoryEmailOutboxRepository();
      const { record } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: 'bounce@example.org',
          eventType: 'mfa_notice',
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'disabled' } },
        },
        { clock: testClock }
      );

      mockSendMail.mockRejectedValueOnce(
        Object.assign(new Error('550 5.1.1 User unknown - hard bounce'), { responseCode: 550 })
      );

      const worker = createEmailOutboxWorker({ repository: repo, clock: testClock });
      const summary = await worker.processOnce();
      expect(summary.terminal).toBe(1);
      expect(summary.retried).toBe(0);

      const updated = await repo.getById(record.id);
      expect(updated.status).toBe('failed_terminal');
    });

    it('cancels expired messages (TTL) without ever sending', async () => {
      const repo = new InMemoryEmailOutboxRepository();
      const { record } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: 'expired@example.org',
          eventType: 'mfa_notice',
          ttlMs: 60_000,
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
        },
        { clock: testClock }
      );

      nowMs += 61_000;
      const worker = createEmailOutboxWorker({ repository: repo, clock: testClock });
      const summary = await worker.processOnce();
      expect(summary.cancelled).toBe(1);
      expect(mockSendMail).not.toHaveBeenCalled();

      const updated = await repo.getById(record.id);
      expect(updated.status).toBe('cancelled');
      expect(updated.reasonCode).toBe('TTL_EXPIRED');
    });
  });

  describe('Lease expiry recovery & send-time policy / tenant isolation', () => {
    it('recovers expired leases so another worker can process the message and rejects stale lease owner', async () => {
      const repo = new InMemoryEmailOutboxRepository();
      const { record } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: 'lease@example.org',
          eventType: 'mfa_notice',
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'recovery_used' } },
        },
        { clock: testClock }
      );

      // Worker A claims but crashes before finishing
      const claimedByA = await repo.claimNextBatch({
        now: testClock.now(),
        limit: 1,
        leaseDurationMs: 5_000,
        workerId: 'worker-a',
      });
      expect(claimedByA).toHaveLength(1);
      expect(claimedByA[0].status).toBe('processing');

      // Advance clock past lease expiry
      nowMs += 6_000;

      // Stale worker A cannot markSent after lease expiry
      await expect(
        repo.markSent({ id: record.id, leaseOwner: 'worker-a', now: testClock.now() })
      ).rejects.toMatchObject({ statusCode: 409 });

      const workerB = createEmailOutboxWorker({
        repository: repo,
        workerId: 'worker-b',
        clock: testClock,
      });
      const summary = await workerB.processOnce();
      expect(summary.recoveredLeases).toBe(1);
      expect(summary.sent).toBe(1);

      const finalRec = await repo.getById(record.id);
      expect(finalRec.status).toBe('sent');
      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          headers: expect.objectContaining({
            'X-Idempotency-Key': record.idempotencyKey,
          }),
        })
      );
    });

    it('suppresses at send time when beneficiary consent is revoked or tenant membership ended, while keeping class="security" active', async () => {
      const repo = new InMemoryEmailOutboxRepository();

      const { record: consentRec } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'tenant',
          messageClass: 'notification',
          organizationId: 20,
          category: 'complaint_status_change',
          recipientType: 'beneficiary',
          beneficiaryConsent: true,
          recipientEmail: 'beneficiary@example.org',
          eventType: 'mfa_notice',
          tenantPolicy: { beneficiaryNotifications: { enabled: true, consentRequired: true, allowedFields: ['referenceCode', 'status'] } },
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
        },
        { clock: testClock }
      );

      const { record: secRec } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: 'admin@example.org',
          eventType: 'mfa_notice',
          tenantPolicy: { enabled: false },
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'admin_reset' } },
        },
        { clock: testClock }
      );

      const worker = createEmailOutboxWorker({
        repository: repo,
        clock: testClock,
        resolvePolicyContext: async (rec) => {
          if (rec.id === consentRec.id) {
            return { beneficiaryConsent: false };
          }
          return { tenantPolicy: { enabled: false } };
        },
      });

      const summary = await worker.processOnce();
      expect(summary.suppressed).toBe(1);
      expect(summary.sent).toBe(1);

      expect((await repo.getById(consentRec.id)).status).toBe('suppressed');
      expect((await repo.getById(consentRec.id)).reasonCode).toBe('BENEFICIARY_CONSENT_REQUIRED');
      expect((await repo.getById(secRec.id)).status).toBe('sent');
    });

    it('enforces per-message tenant isolation and suppresses ended membership without leaking across batch', async () => {
      const repo = new InMemoryEmailOutboxRepository();

      // Org 101: active member
      const { record: org101 } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'tenant',
          messageClass: 'notification',
          organizationId: 101,
          category: 'complaint_assignment',
          recipientEmail: 'member101@example.org',
          eventType: 'mfa_notice',
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
        },
        { clock: testClock }
      );

      // Org 202: membership ended before send time
      const { record: org202 } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'tenant',
          messageClass: 'notification',
          organizationId: 202,
          category: 'complaint_assignment',
          recipientEmail: 'former202@example.org',
          eventType: 'mfa_notice',
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
        },
        { clock: testClock }
      );

      mockPrisma.user_organizations.findFirst.mockImplementation(async ({ where }) => {
        if (where.organization_id === 101) {
          return { id: 1, organization_id: 101, user_id: 11 };
        }
        return null;
      });

      const worker = createEmailOutboxWorker({ repository: repo, clock: testClock });
      const summary = await worker.processOnce();
      expect(summary.sent).toBe(1);
      expect(summary.suppressed).toBe(1);

      expect((await repo.getById(org101.id)).status).toBe('sent');
      expect((await repo.getById(org202.id)).status).toBe('suppressed');
      expect((await repo.getById(org202.id)).reasonCode).toBe('TENANT_MEMBERSHIP_INVALID');
    });

    it('prevents expired lease owner from overwriting a newer claim held by another worker', async () => {
      const repo = new InMemoryEmailOutboxRepository();
      const { record } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: 'race@example.org',
          eventType: 'mfa_notice',
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
        },
        { clock: testClock }
      );

      await repo.claimNextBatch({
        now: testClock.now(),
        limit: 1,
        leaseDurationMs: 5_000,
        workerId: 'worker-a',
      });

      nowMs += 6_000;
      await repo.recoverExpiredLeases({ now: testClock.now() });

      const claimedByB = await repo.claimNextBatch({
        now: testClock.now(),
        limit: 1,
        leaseDurationMs: 10_000,
        workerId: 'worker-b',
      });
      expect(claimedByB[0].leaseOwner).toBe('worker-b');

      // Stale worker-a must not overwrite worker-b's active lease or transition state
      await expect(
        repo.markSent({ id: record.id, leaseOwner: 'worker-a', now: testClock.now() })
      ).rejects.toMatchObject({
        statusCode: 409,
        details: { code: 'OUTBOX_LEASE_MISMATCH' },
      });
      await expect(
        repo.markTerminalFailure({
          id: record.id,
          leaseOwner: 'worker-a',
          now: testClock.now(),
          reasonCode: 'STALE',
        })
      ).rejects.toMatchObject({
        statusCode: 409,
        details: { code: 'OUTBOX_LEASE_MISMATCH' },
      });
      expect((await repo.getById(record.id)).leaseOwner).toBe('worker-b');
    });

    it('re-checks TTL immediately before send attempt and suppresses missing tenant category or kill-switched security email', async () => {
      const repo = new InMemoryEmailOutboxRepository();

      // 1. Expires during async resolvePolicyContext -> must cancel immediately before sendEmail
      const { record: ttlEdge } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: 'ttl-edge@example.org',
          eventType: 'mfa_notice',
          ttlMs: 10_000,
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
        },
        { clock: testClock }
      );

      // 2. Tenant notification missing category -> fails closed (suppressed)
      const { record: missingCat } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'tenant',
          messageClass: 'notification',
          organizationId: 101,
          recipientEmail: 'member101@example.org',
          eventType: 'mfa_notice',
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
        },
        { clock: testClock }
      );

      // 3. Tenant-scoped security email with invalid membership -> suppressed (cannot bypass membership)
      const { record: secTenantNoMember } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'tenant',
          messageClass: 'security',
          organizationId: 999,
          recipientEmail: 'outsider@example.org',
          eventType: 'mfa_notice',
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'admin_reset' } },
        },
        { clock: testClock }
      );

      mockPrisma.user_organizations.findFirst.mockImplementation(async ({ where }) =>
        where.organization_id === 101 ? { id: 1, organization_id: 101, user_id: 11 } : null
      );

      const worker = createEmailOutboxWorker({
        repository: repo,
        clock: testClock,
        resolvePolicyContext: async (rec) => {
          if (rec.id === ttlEdge.id) {
            nowMs += 15_000; // expires right before send
          }
          return {};
        },
      });

      const summary = await worker.processOnce();
      expect(summary.cancelled).toBe(1);
      expect(summary.suppressed).toBe(2);
      expect(mockSendMail).not.toHaveBeenCalled();

      expect((await repo.getById(ttlEdge.id)).status).toBe('cancelled');
      expect((await repo.getById(ttlEdge.id)).reasonCode).toBe('TTL_EXPIRED');
      expect((await repo.getById(missingCat.id)).status).toBe('suppressed');
      expect((await repo.getById(missingCat.id)).reasonCode).toBe('TENANT_CATEGORY_REQUIRED');
      expect((await repo.getById(secTenantNoMember.id)).status).toBe('suppressed');
      expect((await repo.getById(secTenantNoMember.id)).reasonCode).toBe('TENANT_MEMBERSHIP_INVALID');

      // 4. Security email cannot bypass global kill switch
      process.env.EMAIL_GLOBAL_KILL_SWITCH = 'true';
      const { record: secKill } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: 'admin@example.org',
          eventType: 'mfa_notice',
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'admin_reset' } },
        },
        { clock: testClock }
      );
      const killSummary = await worker.processOnce();
      expect(killSummary.suppressed).toBe(1);
      expect((await repo.getById(secKill.id)).reasonCode).toBe('EMAIL_GLOBAL_KILL_SWITCH');
    });
  });

  describe('Worker runtime guards, dev/test isolation, and PII-safe logging', () => {
    it('is disabled by default, refuses InMemoryEmailOutboxRepository in production, and fails on missing prod credentials', async () => {
      const repo = new InMemoryEmailOutboxRepository();
      const worker = createEmailOutboxWorker({ repository: repo, clock: testClock });
      expect(worker.isRunning()).toBe(false);

      process.env.NODE_ENV = 'production';
      await expect(worker.start()).rejects.toThrow(/InMemoryEmailOutboxRepository/i);
      await expect(worker.processOnce()).rejects.toThrow(/InMemoryEmailOutboxRepository/i);

      // Repo without explicit isInMemoryTestOnly: false must also fail closed in production
      const ambiguousRepo = { ...repo, isInMemoryTestOnly: undefined };
      const ambiguousWorker = createEmailOutboxWorker({ repository: ambiguousRepo, clock: testClock });
      await expect(ambiguousWorker.start()).rejects.toThrow(/InMemoryEmailOutboxRepository/i);
      await expect(ambiguousWorker.processOnce()).rejects.toThrow(/InMemoryEmailOutboxRepository/i);

      // Non-in-memory repository with missing credentials in production must fail explicitly (503)
      const durableLikeRepo = {
        ...repo,
        isInMemoryTestOnly: false,
      };
      getActiveSmtpCredentials.mockResolvedValue(null);
      const prodWorker = createEmailOutboxWorker({ repository: durableLikeRepo, clock: testClock });
      await expect(prodWorker.start()).rejects.toMatchObject({ statusCode: 503 });
    });

    it('refuses real network dispatch in dev/test and never logs sensitive data', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      await jest.isolateModulesAsync(async () => {
        process.env.NODE_ENV = 'development';
        jest.dontMock('nodemailer');
        jest.doMock('../src/prisma/client', () => ({
          __esModule: true,
          default: mockPrisma,
          prisma: mockPrisma,
        }));
        jest.doMock('../src/services/platformSettingsService', () => ({
          getActiveSmtpCredentials: jest.fn().mockResolvedValue({
            host: '127.0.0.1',
            port: 59999,
            secure: false,
            username: 'smtp-user@cfms.example.org',
            password: 'super-secret-smtp-password',
            senderEmail: 'noreply@cfms.example.org',
            senderName: 'CFMS Platform',
          }),
        }));

        const { InMemoryEmailOutboxRepository: IsolatedRepo } = require('../src/services/inMemoryEmailOutboxRepository');
        const { enqueueOutboxEmail: isolatedEnqueue } = require('../src/services/emailOutboxService');
        const { createEmailOutboxWorker: isolatedWorkerFactory } = require('../src/services/emailOutboxWorker');

        const isolatedRepo = new IsolatedRepo();
        const { record } = await isolatedEnqueue(
          isolatedRepo,
          {
            scope: 'platform',
            messageClass: 'security',
            recipientEmail: 'sensitive.recipient@example.org',
            eventType: 'account_invitation',
            payload: {
              templateKey: 'security.account_invitation',
              variables: {
                organizationName: 'Secret Org',
                inviteUrl: 'https://cfms.example.org/invite?token=top-secret-invite-tok',
              },
            },
          },
          { clock: testClock }
        );

        const isolatedWorker = isolatedWorkerFactory({
          repository: isolatedRepo,
          clock: testClock,
        });
        const summary = await isolatedWorker.processOnce();
        expect(summary.sent).toBe(1);
        expect((await isolatedRepo.getById(record.id)).status).toBe('sent');
      });

      const allLogs = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errorSpy.mock.calls.flat(),
      ]
        .map((v) => String(v))
        .join(' ');

      expect(allLogs).not.toContain('sensitive.recipient@example.org');
      expect(allLogs).not.toContain('top-secret-invite-tok');
      expect(allLogs).not.toContain('super-secret-smtp-password');

      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });
  });
});
