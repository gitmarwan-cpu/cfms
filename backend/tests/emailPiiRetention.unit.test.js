'use strict';

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: {},
  prisma: {},
}));

const {
  enqueueOutboxEmail,
  purgeExpiredOutboxPii,
  deactivateExpiredSuppressions,
} = require('../src/services/emailOutboxService.ts');
const {
  InMemoryEmailOutboxRepository,
} = require('../src/services/inMemoryEmailOutboxRepository.ts');

const PEPPER_V1 = 'unit-test-pepper-v1-secret-123456';
const PEPPER_V2 = 'unit-test-pepper-v2-secret-789012';

describe('Phase 3A-2 Increment C: Bounded PII Retention & Batch Purge (Unit)', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env.EMAIL_HASH_KEY_VERSION = '1';
    process.env.EMAIL_HASH_PEPPER = PEPPER_V1;
    delete process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION;
    delete process.env.EMAIL_HASH_PREVIOUS_PEPPER;
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  it('rejects out-of-bounds retentionDays and batchSize', async () => {
    const repo = new InMemoryEmailOutboxRepository();

    await expect(
      purgeExpiredOutboxPii(repo, { retentionDays: 0 })
    ).rejects.toMatchObject({ statusCode: 422 });
    await expect(
      purgeExpiredOutboxPii(repo, { retentionDays: 366 })
    ).rejects.toMatchObject({ statusCode: 422 });
    await expect(
      purgeExpiredOutboxPii(repo, { retentionDays: 30, batchSize: 0 })
    ).rejects.toMatchObject({ statusCode: 422 });
    await expect(
      purgeExpiredOutboxPii(repo, { retentionDays: 30, batchSize: 501 })
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it('purges only terminal rows past retention in bounded batches and preserves idempotency/audit metadata', async () => {
    const repo = new InMemoryEmailOutboxRepository();
    const tOld = new Date(Date.UTC(2026, 9, 1, 0, 0, 0));
    const tRecent = new Date(Date.UTC(2026, 10, 20, 0, 0, 0));
    const tNow = new Date(Date.UTC(2026, 11, 1, 0, 0, 0)); // ~61 days after tOld, 11 days after tRecent

    const oldSent = await enqueueOutboxEmail(
      repo,
      {
        scope: 'platform',
        messageClass: 'security',
        recipientEmail: 'old-sent@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'old-sent-key',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock: { now: () => tOld } }
    );
    const claimed = await repo.claimNextBatch({
      now: tOld,
      limit: 5,
      leaseDurationMs: 60_000,
      workerId: 'w1',
    });
    expect(claimed).toHaveLength(1);
    await repo.markSent({
      id: oldSent.record.id,
      leaseOwner: 'w1',
      now: tOld,
      messageId: 'msg-1',
    });

    const oldPending = await enqueueOutboxEmail(
      repo,
      {
        scope: 'platform',
        messageClass: 'security',
        recipientEmail: 'old-pending@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'old-pending-key',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'disabled' } },
      },
      { clock: { now: () => tOld } }
    );

    const recentSent = await enqueueOutboxEmail(
      repo,
      {
        scope: 'platform',
        messageClass: 'security',
        recipientEmail: 'recent-sent@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'recent-sent-key',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock: { now: () => tRecent } }
    );
    await repo.claimNextBatch({
      now: tRecent,
      limit: 5,
      leaseDurationMs: 60_000,
      workerId: 'w1',
    });
    await repo.markSent({
      id: recentSent.record.id,
      leaseOwner: 'w1',
      now: tRecent,
      messageId: 'msg-2',
    });

    const firstPurge = await purgeExpiredOutboxPii(repo, {
      retentionDays: 30,
      batchSize: 10,
      clock: { now: () => tNow },
    });
    expect(firstPurge.purgedCount).toBe(1);

    const purgedRecord = await repo.getById(oldSent.record.id);
    expect(purgedRecord.piiPurgedAt).toEqual(tNow);
    expect(purgedRecord.recipientEmail).toBe('');
    expect(purgedRecord.payload.variables).toEqual({});
    expect(purgedRecord.idempotencyKey).toBe('old-sent-key');
    expect(purgedRecord.payloadFingerprint).toBe(oldSent.record.payloadFingerprint);
    expect(purgedRecord.status).toBe('sent');

    // Non-terminal old row & recent terminal row remain unpurged
    const untouchedPending = await repo.getById(oldPending.record.id);
    expect(untouchedPending.piiPurgedAt).toBeNull();
    expect(untouchedPending.recipientEmail).toBe('old-pending@example.org');

    const untouchedRecent = await repo.getById(recentSent.record.id);
    expect(untouchedRecent.piiPurgedAt).toBeNull();
    expect(untouchedRecent.recipientEmail).toBe('recent-sent@example.org');

    // Idempotent repeat purge
    const secondPurge = await purgeExpiredOutboxPii(repo, {
      retentionDays: 30,
      batchSize: 10,
      clock: { now: () => tNow },
    });
    expect(secondPurge.purgedCount).toBe(0);
  });

  it('never double-counts logical recipients across transitional HMAC key versions', async () => {
    const repo = new InMemoryEmailOutboxRepository();
    const t0 = new Date(Date.UTC(2026, 11, 1, 0, 0, 0));

    // Create suppression under v1
    repo.addTenantOptOutSuppression({
      organizationId: 42,
      recipientEmail: 'rotated-user@example.org',
      now: t0,
    });

    // Rotate HMAC key to v2 with v1 as previous
    process.env.EMAIL_HASH_KEY_VERSION = '2';
    process.env.EMAIL_HASH_PEPPER = PEPPER_V2;
    process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION = '1';
    process.env.EMAIL_HASH_PREVIOUS_PEPPER = PEPPER_V1;

    const lookup = await repo.lookupAndMigrateSuppression({
      scope: 'tenant',
      organizationId: 42,
      messageClass: 'notification',
      recipientEmail: 'rotated-user@example.org',
      now: t0,
    });
    expect(lookup.suppressed).toBe(true);
    expect(lookup.matchedVersion).toBe(1);
    expect(lookup.migratedToCurrent).toBe(true);

    // 2 active rows (v1 + v2 transitional), but only 1 logical recipient!
    const stats = await repo.getLogicalSuppressionStats({
      scope: 'tenant',
      organizationId: 42,
      now: t0,
    });
    expect(stats.activeRowCount).toBe(2);
    expect(stats.logicalRecipientCount).toBe(1);

    // Expired suppressions cleanup returns 0 when no expiresAt is set
    const deactivated = await deactivateExpiredSuppressions(repo, {
      batchSize: 50,
      clock: { now: () => t0 },
    });
    expect(deactivated).toBe(0);
  });
});
