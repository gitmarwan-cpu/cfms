'use strict';

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: {},
  prisma: {},
}));

const {
  enqueueOutboxEmail,
  offboardOrganizationEmailData,
} = require('../src/services/emailOutboxService.ts');
const {
  InMemoryEmailOutboxRepository,
} = require('../src/services/inMemoryEmailOutboxRepository.ts');

describe('Phase 3A-2 Increment D: Safe Organization Offboarding (Unit)', () => {
  it('rejects invalid organizationId and mode', async () => {
    const repo = new InMemoryEmailOutboxRepository();

    await expect(
      offboardOrganizationEmailData(repo, { organizationId: 0 })
    ).rejects.toMatchObject({ statusCode: 422 });
    await expect(
      offboardOrganizationEmailData(repo, { organizationId: 10, mode: 'delete_all' })
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it('handles pending, failed_retryable, processing, terminal, and suppressed states without cross-org or platform leakage', async () => {
    const repo = new InMemoryEmailOutboxRepository();
    const t0 = new Date(Date.UTC(2026, 11, 1, 0, 0, 0));
    const tOffboard = new Date(Date.UTC(2026, 11, 2, 0, 0, 0));

    // Org 10 records: pending, failed_retryable, processing, sent, suppressed
    const org10Pending = await enqueueOutboxEmail(
      repo,
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: 10,
        category: 'complaint_assignment',
        recipientEmail: 'org10-pending@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'org10-pending',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock: { now: () => t0 } }
    );

    const org10Retry = await enqueueOutboxEmail(
      repo,
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: 10,
        category: 'complaint_assignment',
        recipientEmail: 'org10-retry@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'org10-retry',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock: { now: () => t0 } }
    );
    const org10Proc = await enqueueOutboxEmail(
      repo,
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: 10,
        category: 'complaint_assignment',
        recipientEmail: 'org10-proc@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'org10-proc',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock: { now: () => t0 } }
    );
    const org10Sent = await enqueueOutboxEmail(
      repo,
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: 10,
        category: 'complaint_assignment',
        recipientEmail: 'org10-sent@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'org10-sent',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock: { now: () => t0 } }
    );

    // Org 20 & platform records must remain untouched
    const org20Pending = await enqueueOutboxEmail(
      repo,
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: 20,
        category: 'complaint_assignment',
        recipientEmail: 'org20-pending@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'org20-pending',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock: { now: () => t0 } }
    );
    const platformSent = await enqueueOutboxEmail(
      repo,
      {
        scope: 'platform',
        messageClass: 'security',
        recipientEmail: 'plat@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'plat-sent',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock: { now: () => t0 } }
    );

    // Transition states for org10Retry -> failed_retryable, org10Proc -> processing, org10Sent -> sent, platformSent -> sent
    await repo.claimNextBatch({ now: t0, limit: 10, leaseDurationMs: 60_000, workerId: 'w1' });
    await repo.markRetryableFailure({
      id: org10Retry.record.id,
      leaseOwner: 'w1',
      now: t0,
      nextAttemptAt: tOffboard,
      reasonCode: 'ETIMEDOUT',
    });
    await repo.markSent({ id: org10Sent.record.id, leaseOwner: 'w1', now: t0, messageId: 'm1' });
    await repo.markSent({ id: platformSent.record.id, leaseOwner: 'w1', now: t0, messageId: 'm2' });
    // Put org10Pending & org20Pending back via fresh enqueue? Wait: claimNextBatch claimed all 6!
    // Re-transition org10Pending & org20Pending? Better: create a fresh pending after claim
    const org10FreshPending = await enqueueOutboxEmail(
      repo,
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: 10,
        category: 'complaint_assignment',
        recipientEmail: 'org10-fresh@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'org10-fresh',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock: { now: () => t0 } }
    );
    const org20FreshPending = await enqueueOutboxEmail(
      repo,
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: 20,
        category: 'complaint_assignment',
        recipientEmail: 'org20-fresh@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'org20-fresh',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock: { now: () => t0 } }
    );

    // Suppressions: org10 tenant opt-out + org20 tenant opt-out
    repo.addTenantOptOutSuppression({ organizationId: 10, recipientEmail: 'opt10@example.org', now: t0 });
    repo.addTenantOptOutSuppression({ organizationId: 20, recipientEmail: 'opt20@example.org', now: t0 });

    // 1) cancel_only mode (deactivation)
    const cancelOnly = await offboardOrganizationEmailData(repo, {
      organizationId: 10,
      mode: 'cancel_only',
      actorUserId: 1,
      clock: { now: () => tOffboard },
    });
    expect(cancelOnly.cancelledPendingCount).toBe(2); // org10FreshPending + org10Retry
    expect(cancelOnly.activeProcessingCount).toBe(2); // org10Pending (was claimed) + org10Proc
    expect(cancelOnly.deactivatedSuppressionsCount).toBe(0);
    expect(cancelOnly.purgedTerminalPiiCount).toBe(0);

    expect((await repo.getById(org10FreshPending.record.id)).status).toBe('cancelled');
    expect((await repo.getById(org10Retry.record.id)).status).toBe('cancelled');
    expect((await repo.getById(org10Sent.record.id)).piiPurgedAt).toBeNull();
    expect((await repo.getById(org20FreshPending.record.id)).status).toBe('pending');

    // 2) cancel_and_purge_pii mode (archival)
    const purgeResult = await offboardOrganizationEmailData(repo, {
      organizationId: 10,
      mode: 'cancel_and_purge_pii',
      actorUserId: 1,
      clock: { now: () => tOffboard },
    });
    expect(purgeResult.cancelledPendingCount).toBe(0);
    expect(purgeResult.deactivatedSuppressionsCount).toBe(1);
    expect(purgeResult.purgedTerminalPiiCount).toBe(3); // org10FreshPending, org10Retry, org10Sent

    expect((await repo.getById(org10Sent.record.id)).piiPurgedAt).toEqual(tOffboard);
    expect((await repo.getById(org10Sent.record.id)).recipientEmail).toBe('');
    expect((await repo.getById(platformSent.record.id)).piiPurgedAt).toBeNull();
    expect((await repo.getById(org20FreshPending.record.id)).status).toBe('pending');
    expect(repo.getActiveSuppressionCount()).toBe(1); // org20 opt-out remains active

    // 3) Idempotent repeat
    const repeat = await offboardOrganizationEmailData(repo, {
      organizationId: 10,
      mode: 'cancel_and_purge_pii',
      actorUserId: 1,
      clock: { now: () => tOffboard },
    });
    expect(repeat.cancelledPendingCount).toBe(0);
    expect(repeat.deactivatedSuppressionsCount).toBe(0);
    expect(repeat.purgedTerminalPiiCount).toBe(0);
  });
});
