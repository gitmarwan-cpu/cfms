'use strict';

/**
 * Phase 3A-2 Increment C: Bounded PII Retention, Batch Purge & Logical Suppression Integrity
 * Isolated PostgreSQL Integration Tests.
 *
 * Executes ONLY against disposable `cfms_test_run_*` clones on 127.0.0.1:55432.
 */

const crypto = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const setup = require('./setup');
const { prisma, createOrganization } = setup;
const { getRequiredTestDatabaseTarget } = require('../src/config/testDatabaseUrl.ts');
const { withExplicitRlsTransaction } = require('../src/prisma/rlsTransaction.ts');
const { PostgresEmailOutboxRepository } = require('../src/services/postgresEmailOutboxRepository.ts');
const { enqueueOutboxEmail, purgeExpiredOutboxPii } = require('../src/services/emailOutboxService.ts');

const PEPPER_V1 = 'pg-inc-c-pepper-v1-secret-123456';
const PEPPER_V2 = 'pg-inc-c-pepper-v2-secret-789012';

describe('Phase 3A-2 Increment C: PostgreSQL PII Retention & Batch Purge', () => {
  let workerClientA;
  let workerClientB;
  let orgA;
  let orgB;
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    process.env.EMAIL_HASH_KEY_VERSION = '1';
    process.env.EMAIL_HASH_PEPPER = PEPPER_V1;
    delete process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION;
    delete process.env.EMAIL_HASH_PREVIOUS_PEPPER;

    const appTarget = getRequiredTestDatabaseTarget(process.env);
    expect(appTarget.databaseName).toMatch(/^cfms_test_run_/);
    expect(appTarget.port).toBe(55432);

    const workerUrl = new URL(appTarget.url);
    workerUrl.username = 'cfms_email_worker';
    workerUrl.password =
      process.env.CFMS_TEST_EMAIL_WORKER_PASSWORD || 'cfms_isolated_email_worker_only';

    workerClientA = new PrismaClient({ datasources: { db: { url: workerUrl.toString() } } });
    workerClientB = new PrismaClient({ datasources: { db: { url: workerUrl.toString() } } });

    orgA = await createOrganization({ legal_name: 'Retention Org A', short_name: 'ROA' });
    orgB = await createOrganization({ legal_name: 'Retention Org B', short_name: 'ROB' });
  });

  afterAll(async () => {
    process.env = savedEnv;
    if (workerClientA) await workerClientA.$disconnect();
    if (workerClientB) await workerClientB.$disconnect();
  });

  const enqueueRow = (context, overrides, options = {}) =>
    withExplicitRlsTransaction(prisma, context, (tx) =>
      enqueueOutboxEmail(
        new PostgresEmailOutboxRepository(tx),
        {
          eventType: 'mfa_notice',
          idempotencyKey: `inc-c-${crypto.randomUUID().slice(0, 12)}`,
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
          ...overrides,
        },
        options
      )
    );

  it('purges terminal outbox PII in bounded batches, preserves audit/idempotency/suppression, and enforces least-privilege', async () => {
    process.env.EMAIL_HASH_KEY_VERSION = '1';
    process.env.EMAIL_HASH_PEPPER = PEPPER_V1;
    delete process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION;
    delete process.env.EMAIL_HASH_PREVIOUS_PEPPER;

    const tOld = new Date(Date.UTC(2026, 8, 1, 0, 0, 0)); // 2026-09-01
    const tNow = new Date(Date.UTC(2026, 11, 2, 0, 0, 0)); // 2026-12-02 (> 90 days later)

    const { record: msgOld } = await enqueueRow(
      { mode: 'tenant', organizationId: orgA.id },
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgA.id,
        category: 'complaint_assignment',
        recipientEmail: 'purge-target@example.org',
        idempotencyKey: 'purge-idemp-key-1',
      },
      { clock: { now: () => tOld } }
    );

    const { record: msgPending } = await enqueueRow(
      { mode: 'tenant', organizationId: orgA.id },
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgA.id,
        category: 'complaint_assignment',
        recipientEmail: 'still-pending@example.org',
        idempotencyKey: 'pending-idemp-key-1',
      },
      { clock: { now: () => tOld } }
    );

    // Claim and mark msgOld as failed_terminal with a confirmed 5.1.1 bounce
    await withExplicitRlsTransaction(workerClientA, { mode: 'worker_email_outbox' }, async (tx) => {
      const repo = new PostgresEmailOutboxRepository(tx);
      const batch = await repo.claimNextBatch({
        now: tOld,
        limit: 1,
        leaseDurationMs: 60_000,
        workerId: 'purge-worker',
      });
      const claimedMsgOld = batch.find((r) => r.id === msgOld.id);
      expect(claimedMsgOld).toBeDefined();
      await repo.markTerminalFailure({
        id: msgOld.id,
        leaseOwner: claimedMsgOld.leaseOwner,
        now: tOld,
        reasonCode: 'HARD_BOUNCE_5_1_1',
      });
      await repo.recordConfirmedHardBounce({
        outboxId: msgOld.id,
        recipientEmail: 'purge-target@example.org',
        smtpCode: '5.1.1',
        reasonCode: 'HARD_BOUNCE_5_1_1',
        now: tOld,
      });
    });

    // Least-privilege check: cfms_app cannot execute purge function or directly update pii_purged_at
    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, (tx) =>
        tx.$queryRaw`SELECT * FROM public.cfms_purge_email_outbox_pii_batch(30, 10, ${tNow}::timestamptz)`
      )
    ).rejects.toThrow();

    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, (tx) =>
        tx.$executeRaw`UPDATE public.email_outbox SET pii_purged_at = ${tNow}::timestamptz WHERE id = ${msgOld.id}::uuid`
      )
    ).rejects.toThrow();

    // Direct worker UPDATE on recipient_email/pii_purged_at must also fail
    await expect(
      withExplicitRlsTransaction(workerClientA, { mode: 'worker_email_outbox' }, (tx) =>
        tx.$executeRaw`UPDATE public.email_outbox SET recipient_email = NULL, pii_purged_at = ${tNow}::timestamptz WHERE id = ${msgOld.id}::uuid`
      )
    ).rejects.toThrow();

    // Authorized worker batch purge succeeds
    const purgeResult = await withExplicitRlsTransaction(
      workerClientA,
      { mode: 'worker_email_outbox' },
      (tx) =>
        purgeExpiredOutboxPii(new PostgresEmailOutboxRepository(tx), {
          retentionDays: 30,
          batchSize: 50,
          clock: { now: () => tNow },
        })
    );
    expect(purgeResult.purgedCount).toBe(1);

    // Verify PII scrubbed, audit/idempotency/hash/suppression intact
    const maskedRows = await withExplicitRlsTransaction(
      prisma,
      { mode: 'tenant', organizationId: orgA.id },
      (tx) =>
        tx.$queryRaw`
          SELECT id, idempotency_key, payload_fingerprint, recipient_email_masked,
                 recipient_email_hash, payload_variables, status, pii_purged_at
          FROM public.email_outbox_masked
          WHERE id = ${msgOld.id}::uuid
        `
    );
    expect(maskedRows).toHaveLength(1);
    expect(maskedRows[0].recipient_email_masked).toBeNull();
    expect(maskedRows[0].payload_variables).toEqual({});
    expect(maskedRows[0].pii_purged_at).not.toBeNull();
    expect(maskedRows[0].idempotency_key).toBe('purge-idemp-key-1');
    expect(maskedRows[0].payload_fingerprint).toBe(msgOld.payloadFingerprint);
    expect(maskedRows[0].status).toBe('failed_terminal');

    // Non-terminal old row must remain unpurged
    const pendingRows = await withExplicitRlsTransaction(
      prisma,
      { mode: 'tenant', organizationId: orgA.id },
      (tx) =>
        tx.$queryRaw`
          SELECT recipient_email_masked, pii_purged_at
          FROM public.email_outbox_masked
          WHERE id = ${msgPending.id}::uuid
        `
    );
    expect(pendingRows[0].pii_purged_at).toBeNull();
    expect(pendingRows[0].recipient_email_masked).toBe('***@example.org');

    // Idempotency key conflict still enforced after PII purge
    await expect(
      enqueueRow(
        { mode: 'tenant', organizationId: orgA.id },
        {
          scope: 'tenant',
          messageClass: 'notification',
          organizationId: orgA.id,
          category: 'complaint_assignment',
          recipientEmail: 'purge-target@example.org',
          idempotencyKey: 'purge-idemp-key-1',
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'disabled' } },
        },
        { clock: { now: () => tNow } }
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    // Audit log recorded for purge without PII
    const auditRows = await withExplicitRlsTransaction(
      prisma,
      { mode: 'platform_admin' },
      (tx) =>
        tx.$queryRaw`
          SELECT action, metadata
          FROM public.audit_logs
          WHERE action = 'email_outbox.pii_purged'
          ORDER BY id DESC
          LIMIT 1
        `
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0].metadata.purgedCount).toBe(1);
    expect(JSON.stringify(auditRows[0].metadata)).not.toContain('purge-target@example.org');

    // Repeat purge is idempotent
    const repeatPurge = await withExplicitRlsTransaction(
      workerClientB,
      { mode: 'worker_email_outbox' },
      (tx) =>
        purgeExpiredOutboxPii(new PostgresEmailOutboxRepository(tx), {
          retentionDays: 30,
          batchSize: 50,
          clock: { now: () => tNow },
        })
    );
    expect(repeatPurge.purgedCount).toBe(0);
  });

  it('tracks logical_suppression_id across HMAC key rotations and never double-counts logical recipients under RLS', async () => {
    process.env.EMAIL_HASH_KEY_VERSION = '1';
    process.env.EMAIL_HASH_PEPPER = PEPPER_V1;
    delete process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION;
    delete process.env.EMAIL_HASH_PREVIOUS_PEPPER;

    const t0 = new Date(Date.UTC(2026, 11, 2, 0, 0, 0));

    // Tenant A adds opt-out under v1
    await withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgA.id }, (tx) =>
      new PostgresEmailOutboxRepository(tx).upsertTenantOptOutSuppression({
        organizationId: orgA.id,
        recipientEmail: 'logical-recipient@example.org',
        now: t0,
      })
    );

    // Rotate to v2 keeping v1 as previous
    process.env.EMAIL_HASH_KEY_VERSION = '2';
    process.env.EMAIL_HASH_PEPPER = PEPPER_V2;
    process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION = '1';
    process.env.EMAIL_HASH_PREVIOUS_PEPPER = PEPPER_V1;

    // Worker lookup lazy-migrates v1 -> v2 with shared logical_suppression_id
    const lookup = await withExplicitRlsTransaction(
      workerClientA,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).lookupAndMigrateSuppression({
          scope: 'tenant',
          organizationId: orgA.id,
          messageClass: 'notification',
          recipientEmail: 'logical-recipient@example.org',
          now: t0,
        })
    );
    expect(lookup.suppressed).toBe(true);
    expect(lookup.matchedVersion).toBe(1);
    expect(lookup.migratedToCurrent).toBe(true);

    // Tenant A sees 2 active rows (v1 + v2 transitional) but exactly 1 logical recipient
    const statsA = await withExplicitRlsTransaction(
      prisma,
      { mode: 'tenant', organizationId: orgA.id },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).getLogicalSuppressionStats({
          scope: 'tenant',
          organizationId: orgA.id,
          now: t0,
        })
    );
    expect(statsA.activeRowCount).toBe(2);
    expect(statsA.logicalRecipientCount).toBe(1);

    // Tenant B RLS isolation: sees 0 for orgA
    const statsB = await withExplicitRlsTransaction(
      prisma,
      { mode: 'tenant', organizationId: orgB.id },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).getLogicalSuppressionStats({
          scope: 'tenant',
          organizationId: orgA.id,
          now: t0,
        })
    );
    expect(statsB.activeRowCount).toBe(0);
    expect(statsB.logicalRecipientCount).toBe(0);
  });

  it('deactivates expired temporary suppressions in bounded batches, preserves permanent hard bounces, and enforces worker-only permissions', async () => {
    const t0 = new Date(Date.UTC(2026, 11, 2, 0, 0, 0));
    const tExpired1 = new Date(Date.UTC(2026, 11, 2, 1, 0, 0));
    const tExpired2 = new Date(Date.UTC(2026, 11, 2, 2, 0, 0));
    const tCheck = new Date(Date.UTC(2026, 11, 2, 3, 0, 0));
    const tFuture = new Date(Date.UTC(2026, 11, 3, 0, 0, 0));

    // Insert 2 expired temporary suppressions + 1 future temporary suppression + 1 permanent hard_bounce
    const hashExp1 = crypto.createHash('sha256').update('exp-1@example.org').digest('hex');
    const hashExp2 = crypto.createHash('sha256').update('exp-2@example.org').digest('hex');
    const hashFuture = crypto.createHash('sha256').update('future@example.org').digest('hex');
    const hashPerm = crypto.createHash('sha256').update('perm-bounce@example.org').digest('hex');

    await withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, async (tx) => {
      await tx.$executeRaw`
        INSERT INTO public.email_suppressions (
          scope, organization_id, recipient_email_hash, hash_key_version,
          message_class, suppression_type, reason_code, active, expires_at, created_at, updated_at
        ) VALUES
          ('platform', NULL, ${hashExp1}::char(64), 1, 'notification', 'manual', 'TEMP_1', true, ${tExpired1}::timestamptz, ${t0}::timestamptz, ${t0}::timestamptz),
          ('tenant', ${orgA.id}::integer, ${hashExp2}::char(64), 1, 'notification', 'tenant_opt_out', 'TEMP_2', true, ${tExpired2}::timestamptz, ${t0}::timestamptz, ${t0}::timestamptz),
          ('platform', NULL, ${hashFuture}::char(64), 1, 'notification', 'manual', 'FUTURE_1', true, ${tFuture}::timestamptz, ${t0}::timestamptz, ${t0}::timestamptz),
          ('platform', NULL, ${hashPerm}::char(64), 1, 'notification', 'hard_bounce', 'PERM_BOUNCE', true, NULL, ${t0}::timestamptz, ${t0}::timestamptz)
      `;
    });

    // Least-privilege: cfms_app (platform_admin & tenant) cannot execute deactivation function
    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, (tx) =>
        tx.$queryRaw`SELECT public.cfms_deactivate_expired_email_suppressions_batch(10, ${tCheck}::timestamptz)`
      )
    ).rejects.toThrow();

    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgA.id }, (tx) =>
        tx.$queryRaw`SELECT public.cfms_deactivate_expired_email_suppressions_batch(10, ${tCheck}::timestamptz)`
      )
    ).rejects.toThrow();

    // Batch limit = 1 deactivates only 1 expired row
    const firstBatch = await withExplicitRlsTransaction(
      workerClientA,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).deactivateExpiredSuppressionsBatch({
          now: tCheck,
          batchSize: 1,
        })
    );
    expect(firstBatch).toBe(1);

    // Second call deactivates the remaining 1 expired row
    const secondBatch = await withExplicitRlsTransaction(
      workerClientA,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).deactivateExpiredSuppressionsBatch({
          now: tCheck,
          batchSize: 10,
        })
    );
    expect(secondBatch).toBe(1);

    // Repeat call is idempotent (0)
    const thirdBatch = await withExplicitRlsTransaction(
      workerClientA,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).deactivateExpiredSuppressionsBatch({
          now: tCheck,
          batchSize: 10,
        })
    );
    expect(thirdBatch).toBe(0);

    // Verify expired rows are inactive, while future & permanent hard_bounce remain active
    const rows = await withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, (tx) =>
      tx.$queryRaw`
        SELECT recipient_email_hash, active
        FROM public.email_suppressions
        WHERE recipient_email_hash IN (${hashExp1}::char(64), ${hashExp2}::char(64), ${hashFuture}::char(64), ${hashPerm}::char(64))
      `
    );
    const byHash = new Map(rows.map((r) => [r.recipient_email_hash, r.active]));
    expect(byHash.get(hashExp1)).toBe(false);
    expect(byHash.get(hashExp2)).toBe(false);
    expect(byHash.get(hashFuture)).toBe(true);
    expect(byHash.get(hashPerm)).toBe(true);

    // Tenant isolation: orgB cannot see orgA's tenant suppression row
    const orgBView = await withExplicitRlsTransaction(
      prisma,
      { mode: 'tenant', organizationId: orgB.id },
      (tx) =>
        tx.$queryRaw`
          SELECT id FROM public.email_suppressions WHERE recipient_email_hash = ${hashExp2}::char(64)
        `
    );
    expect(orgBView).toHaveLength(0);
  });
});
