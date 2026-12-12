'use strict';

/**
 * Phase 3A-1 — Isolated PostgreSQL Integration Tests for Email Outbox Foundation.
 *
 * Executed exclusively against disposable `cfms_test_run_*` clones on 127.0.0.1:55432 via:
 *   npx tsx scripts/runIsolatedPostgresTests.ts --suite custom -- --config jest.postgres.integration.config.js tests/emailOutboxPostgres.postgres.integration.test.js
 */

const crypto = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const setup = require('./setup');
const { prisma, createOrganization } = setup;
const {
  getRequiredTestDatabaseTarget,
} = require('../src/config/testDatabaseUrl.ts');
const {
  withExplicitRlsTransaction,
} = require('../src/prisma/rlsTransaction.ts');
const {
  PostgresEmailOutboxRepository,
} = require('../src/services/postgresEmailOutboxRepository.ts');
const {
  enqueueOutboxEmail,
} = require('../src/services/emailOutboxService.ts');

describe('Phase 3A-1: PostgreSQL Email Outbox Isolated Integration', () => {
  let workerClient1;
  let workerClient2;
  let orgA;
  let orgB;

  beforeAll(async () => {
    process.env.EMAIL_HASH_PEPPER =
      process.env.EMAIL_HASH_PEPPER || 'isolated-test-pepper-1234567890';
    process.env.EMAIL_HASH_KEY_VERSION = '1';

    const appTarget = getRequiredTestDatabaseTarget(process.env);
    expect(appTarget.databaseName).toMatch(/^cfms_test_run_/);
    expect(appTarget.port).toBe(55432);

    const workerUrl = new URL(appTarget.url);
    workerUrl.username = 'cfms_email_worker';
    workerUrl.password =
      process.env.CFMS_TEST_EMAIL_WORKER_PASSWORD || 'cfms_isolated_email_worker_only';

    // Two independent worker connections to test concurrency & independent lease races
    workerClient1 = new PrismaClient({ datasources: { db: { url: workerUrl.toString() } } });
    workerClient2 = new PrismaClient({ datasources: { db: { url: workerUrl.toString() } } });

    orgA = await createOrganization({ legal_name: 'Outbox Org A', short_name: 'OOA' });
    orgB = await createOrganization({ legal_name: 'Outbox Org B', short_name: 'OOB' });
  });

  afterAll(async () => {
    if (workerClient1) await workerClient1.$disconnect();
    if (workerClient2) await workerClient2.$disconnect();
  });

  const enqueueTenantRow = async (orgId, suffix, overrides = {}) =>
    withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgId }, async (tx) => {
      const repo = new PostgresEmailOutboxRepository(tx);
      return enqueueOutboxEmail(repo, {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgId,
        category: 'complaint_assignment',
        recipientEmail: `user-${suffix}@example.org`,
        eventType: 'mfa_notice',
        idempotencyKey: `key-${orgId}-${suffix}-${crypto.randomUUID().slice(0, 8)}`,
        payload: {
          templateKey: 'security.mfa_notice',
          variables: { event: 'enrolled' },
        },
        ...overrides,
      });
    });

  it('claims disjoint batches concurrently across independent connections via FOR UPDATE SKIP LOCKED', async () => {
    for (let i = 0; i < 6; i += 1) {
      await enqueueTenantRow(orgA.id, `conc-${i}`);
    }

    const claimAs = (client, workerId) =>
      withExplicitRlsTransaction(client, { mode: 'worker_email_outbox' }, async (tx) => {
        const repo = new PostgresEmailOutboxRepository(tx);
        return repo.claimNextBatch({
          now: new Date(Date.now() + 1000),
          limit: 3,
          leaseDurationMs: 60_000,
          workerId,
        });
      });

    const [batch1, batch2] = await Promise.all([
      claimAs(workerClient1, 'worker-conn-1'),
      claimAs(workerClient2, 'worker-conn-2'),
    ]);

    expect(batch1).toHaveLength(3);
    expect(batch2).toHaveLength(3);
    const ids1 = batch1.map((r) => r.id);
    const ids2 = batch2.map((r) => r.id);
    const intersection = ids1.filter((id) => ids2.includes(id));
    expect(intersection).toHaveLength(0);
    expect(batch1[0].recipientEmail).toContain('@example.org');
    expect(batch1[0].leaseOwner).not.toBe(batch2[0].leaseOwner);

    // Mark claimed rows sent so subsequent tests start with a clean pending queue
    const doneAt = new Date(Date.now() + 1500);
    for (const r of batch1) {
      await withExplicitRlsTransaction(workerClient1, { mode: 'worker_email_outbox' }, (tx) =>
        new PostgresEmailOutboxRepository(tx).markSent({
          id: r.id,
          leaseOwner: r.leaseOwner,
          now: doneAt,
          messageId: `<done-${r.id}>`,
        })
      );
    }
    for (const r of batch2) {
      await withExplicitRlsTransaction(workerClient2, { mode: 'worker_email_outbox' }, (tx) =>
        new PostgresEmailOutboxRepository(tx).markSent({
          id: r.id,
          leaseOwner: r.leaseOwner,
          now: doneAt,
          messageId: `<done-${r.id}>`,
        })
      );
    }
  });

  it('distinguishes expired-unreclaimed completion (succeeds) from reclaimed stale completion (fails 409) and covers lease recovery/sweep/last-attempt terminal', async () => {
    // 1. Expired but NOT reclaimed -> original claim completes cleanly
    const { record: recA } = await enqueueTenantRow(orgA.id, 'lease-unreclaimed');
    const t0 = new Date(Date.now() + 1000);

    const [claim1] = await withExplicitRlsTransaction(
      workerClient1,
      { mode: 'worker_email_outbox' },
      async (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: t0,
          limit: 1,
          leaseDurationMs: 5_000,
          workerId: 'worker-1',
        })
    );
    expect(claim1.id).toBe(recA.id);

    const tExpired = new Date(t0.getTime() + 10_000);
    const completed = await withExplicitRlsTransaction(
      workerClient1,
      { mode: 'worker_email_outbox' },
      async (tx) =>
        new PostgresEmailOutboxRepository(tx).markSent({
          id: claim1.id,
          leaseOwner: claim1.leaseOwner,
          now: tExpired,
          messageId: '<ok-unreclaimed>',
        })
    );
    expect(completed.status).toBe('sent');

    // 2. Expired AND reclaimed by second connection -> original stale claim token fails 409
    const { record: recB } = await enqueueTenantRow(orgA.id, 'lease-reclaim', { maxAttempts: 3 });
    const [claimA] = await withExplicitRlsTransaction(
      workerClient1,
      { mode: 'worker_email_outbox' },
      async (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: t0,
          limit: 1,
          leaseDurationMs: 5_000,
          workerId: 'worker-a',
        })
    );

    const recoveredCount = await withExplicitRlsTransaction(
      workerClient2,
      { mode: 'worker_email_outbox' },
      async (tx) => new PostgresEmailOutboxRepository(tx).recoverExpiredLeases({ now: tExpired })
    );
    expect(recoveredCount).toBe(1);

    const afterRecoverB = await withExplicitRlsTransaction(
      prisma,
      { mode: 'tenant', organizationId: orgA.id },
      (tx) => new PostgresEmailOutboxRepository(tx).getById(recB.id)
    );
    expect(afterRecoverB.status).toBe('failed_retryable');
    expect(afterRecoverB.reasonCode).toBe('LEASE_EXPIRED');

    const [claimB] = await withExplicitRlsTransaction(
      workerClient2,
      { mode: 'worker_email_outbox' },
      async (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: new Date(tExpired.getTime() + 3_700_000),
          limit: 1,
          leaseDurationMs: 60_000,
          workerId: 'worker-b',
        })
    );
    expect(claimB.id).toBe(recB.id);
    expect(claimB.leaseOwner).not.toBe(claimA.leaseOwner);
    expect(claimB.attempts).toBe(2);

    await expect(
      withExplicitRlsTransaction(workerClient1, { mode: 'worker_email_outbox' }, async (tx) =>
        new PostgresEmailOutboxRepository(tx).markSent({
          id: recB.id,
          leaseOwner: claimA.leaseOwner,
          now: new Date(tExpired.getTime() + 3_700_000),
          messageId: '<stale>',
        })
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    // Worker B retries once more (attempt 3 === maxAttempts=3) -> markRetryableFailure promotes to failed_terminal
    await withExplicitRlsTransaction(workerClient2, { mode: 'worker_email_outbox' }, (tx) =>
      new PostgresEmailOutboxRepository(tx).markRetryableFailure({
        id: recB.id,
        leaseOwner: claimB.leaseOwner,
        now: new Date(tExpired.getTime() + 3_700_500),
        nextAttemptAt: new Date(tExpired.getTime() + 3_730_500),
        reasonCode: 'ETIMEDOUT',
      })
    );

    const [claimB3] = await withExplicitRlsTransaction(
      workerClient2,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: new Date(tExpired.getTime() + 3_731_000),
          limit: 1,
          leaseDurationMs: 60_000,
          workerId: 'worker-b',
        })
    );
    expect(claimB3.attempts).toBe(3);

    const promotedTerminal = await withExplicitRlsTransaction(
      workerClient2,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).markRetryableFailure({
          id: recB.id,
          leaseOwner: claimB3.leaseOwner,
          now: new Date(tExpired.getTime() + 3_732_000),
          nextAttemptAt: new Date(tExpired.getTime() + 3_762_000),
          reasonCode: 'FINAL_TIMEOUT',
        })
    );
    expect(promotedTerminal.status).toBe('failed_terminal');

    // 3. Exhausted lease recovery (maxAttempts = 1) -> failed_terminal LEASE_EXPIRED_MAX_ATTEMPTS
    const { record: recExh } = await enqueueTenantRow(orgA.id, 'lease-exhausted', { maxAttempts: 1 });
    await withExplicitRlsTransaction(workerClient1, { mode: 'worker_email_outbox' }, (tx) =>
      new PostgresEmailOutboxRepository(tx).claimNextBatch({
        now: t0,
        limit: 1,
        leaseDurationMs: 5_000,
        workerId: 'worker-crash',
      })
    );
    const exhRecovered = await withExplicitRlsTransaction(
      workerClient2,
      { mode: 'worker_email_outbox' },
      (tx) => new PostgresEmailOutboxRepository(tx).recoverExpiredLeases({ now: tExpired })
    );
    expect(exhRecovered).toBe(1);
    const afterExh = await withExplicitRlsTransaction(
      prisma,
      { mode: 'tenant', organizationId: orgA.id },
      (tx) => new PostgresEmailOutboxRepository(tx).getById(recExh.id)
    );
    expect(afterExh.status).toBe('failed_terminal');
    expect(afterExh.reasonCode).toBe('LEASE_EXPIRED_MAX_ATTEMPTS');

    // 4. Expiry sweep -> cancelled TTL_EXPIRED & excluded from claim
    const { record: recTtl } = await enqueueTenantRow(orgA.id, 'ttl-sweep', { ttlMs: 1_000 });
    const afterTtl = new Date(recTtl.expiresAt.getTime() + 5_000);
    const swept = await withExplicitRlsTransaction(
      workerClient1,
      { mode: 'worker_email_outbox' },
      (tx) => new PostgresEmailOutboxRepository(tx).sweepExpiredMessages({ now: afterTtl })
    );
    expect(swept).toBe(1);
    const afterSweep = await withExplicitRlsTransaction(
      prisma,
      { mode: 'tenant', organizationId: orgA.id },
      (tx) => new PostgresEmailOutboxRepository(tx).getById(recTtl.id)
    );
    expect(afterSweep.status).toBe('cancelled');
    expect(afterSweep.reasonCode).toBe('TTL_EXPIRED');
  });

  it('enforces tenant RLS & masked-view isolation, denies cfms_app raw email & SECURITY DEFINER, and verifies worker least privilege + audit RLS', async () => {
    const { record: rowA } = await enqueueTenantRow(orgA.id, 'masked-a');
    await enqueueTenantRow(orgB.id, 'masked-b');

    // Tenant A querying email_outbox_masked sees only Org A rows with masked email
    await withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgA.id }, async (tx) => {
      const visible = await tx.$queryRaw`
        SELECT id, organization_id, recipient_email_masked FROM public.email_outbox_masked
      `;
      expect(visible.some((r) => r.id === rowA.id)).toBe(true);
      expect(visible.every((r) => r.organization_id === orgA.id)).toBe(true);
      expect(visible.find((r) => r.id === rowA.id).recipient_email_masked).toBe('***@example.org');

      // Direct base-table read of permitted columns excluding recipient_email works under tenant RLS
      const safeBase = await tx.$queryRaw`
        SELECT id, organization_id, status FROM public.email_outbox WHERE id = ${rowA.id}::uuid
      `;
      expect(safeBase).toHaveLength(1);

      // Masked view never exposes raw recipient_email column
      const maskedCols = await tx.$queryRaw`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'email_outbox_masked'
      `;
      expect(maskedCols.map((c) => c.column_name)).not.toContain('recipient_email');
    });

    // Suppressed-before-claim: an actively suppressed pending message transitions to suppressed inside claim and is never left pending
    const { record: supRow } = await enqueueTenantRow(orgA.id, 'suppressed-claim');
    const supHash = crypto
      .createHmac('sha256', process.env.EMAIL_HASH_PEPPER)
      .update('user-suppressed-claim@example.org', 'utf8')
      .digest('hex');
    await withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, (tx) =>
      tx.$executeRaw`
        INSERT INTO public.email_suppressions (
          scope, organization_id, recipient_email_hash, hash_key_version,
          message_class, suppression_type, reason_code, active
        ) VALUES (
          'platform', NULL, ${supHash}, 1,
          'notification', 'hard_bounce', 'HARD_BOUNCE', true
        )
      `
    );
    const supClaimed = await withExplicitRlsTransaction(
      workerClient1,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: new Date(Date.now() + 1000),
          limit: 10,
          leaseDurationMs: 60_000,
          workerId: 'worker-sup',
        })
    );
    expect(supClaimed.some((r) => r.id === supRow.id)).toBe(false);
    const afterSup = await withExplicitRlsTransaction(
      prisma,
      { mode: 'tenant', organizationId: orgA.id },
      (tx) => new PostgresEmailOutboxRepository(tx).getById(supRow.id)
    );
    expect(afterSup.status).toBe('suppressed');
    expect(afterSup.reasonCode).toBe('DELIVERY_SUPPRESSED');

    // Separate transactions for negative assertions so 42501 does not abort later queries
    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgA.id }, (tx) =>
        tx.$queryRaw`SELECT recipient_email FROM public.email_outbox LIMIT 1`
      )
    ).rejects.toThrow(/permission denied/);

    // cfms_app attempting to forge worker_email_outbox context to invoke SECURITY DEFINER fails
    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'worker_email_outbox' }, (tx) =>
        tx.$queryRaw`SELECT * FROM public.cfms_claim_email_outbox_batch('forged-app', 1, 5000)`
      )
    ).rejects.toThrow(/permission denied|Unauthorized/);

    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'worker_email_outbox' }, (tx) =>
        tx.$queryRaw`SELECT * FROM public.cfms_get_worker_email_smtp_settings()`
      )
    ).rejects.toThrow(/permission denied|Unauthorized/);

    // Worker with NO worker_email_outbox mode cannot call SECURITY DEFINER claim
    await expect(
      withExplicitRlsTransaction(workerClient1, { mode: 'tenant', organizationId: orgA.id }, (tx) =>
        tx.$queryRaw`SELECT * FROM public.cfms_claim_email_outbox_batch('bad-ctx', 1, 5000)`
      )
    ).rejects.toThrow(/Unauthorized caller\/context/);

    // Worker direct-access denials on sensitive tables (each in its own tx)
    await expect(
      withExplicitRlsTransaction(workerClient1, { mode: 'worker_email_outbox' }, (tx) =>
        tx.$queryRaw`SELECT * FROM public.platform_settings LIMIT 1`
      )
    ).rejects.toThrow(/permission denied/);

    await expect(
      withExplicitRlsTransaction(workerClient1, { mode: 'worker_email_outbox' }, (tx) =>
        tx.$queryRaw`SELECT * FROM public.complaints LIMIT 1`
      )
    ).rejects.toThrow(/permission denied/);

    await expect(
      withExplicitRlsTransaction(workerClient1, { mode: 'worker_email_outbox' }, (tx) =>
        tx.$queryRaw`SELECT * FROM public.complaint_attachments LIMIT 1`
      )
    ).rejects.toThrow(/permission denied/);

    await expect(
      withExplicitRlsTransaction(workerClient1, { mode: 'worker_email_outbox' }, (tx) =>
        tx.$queryRaw`SELECT * FROM public.password_reset_tokens LIMIT 1`
      )
    ).rejects.toThrow(/permission denied/);

    // Verify cfms_email_worker role attributes + audit_logs INSERT policy + SMTP SECURITY DEFINER
    await withExplicitRlsTransaction(workerClient1, { mode: 'worker_email_outbox' }, async (tx) => {
      const [roleAttrs] = await tx.$queryRaw`
        SELECT rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolbypassrls
        FROM pg_catalog.pg_roles
        WHERE rolname = 'cfms_email_worker'
      `;
      expect(roleAttrs).toEqual({
        rolsuper: false,
        rolinherit: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolbypassrls: false,
      });

      const smtpRows = await tx.$queryRaw`SELECT * FROM public.cfms_get_worker_email_smtp_settings()`;
      expect(Array.isArray(smtpRows)).toBe(true);

      // Platform-scoped audit_logs INSERT permitted for email_outbox.%
      await tx.$executeRaw`
        INSERT INTO public.audit_logs (organization_id, action, entity_type, metadata, created_at)
        VALUES (NULL, 'email_outbox.sent', 'email_outbox', '{"scope":"platform"}'::jsonb, NOW())
      `;
    });

    // Worker cannot insert non-email_outbox.% audit event or delete/update audit_logs
    await expect(
      withExplicitRlsTransaction(workerClient1, { mode: 'worker_email_outbox' }, (tx) =>
        tx.$executeRaw`
          INSERT INTO public.audit_logs (organization_id, action, entity_type, metadata, created_at)
          VALUES (NULL, 'user.login', 'auth', '{}'::jsonb, NOW())
        `
      )
    ).rejects.toThrow(/row-level security policy/);

    await expect(
      withExplicitRlsTransaction(workerClient1, { mode: 'worker_email_outbox' }, (tx) =>
        tx.$executeRaw`DELETE FROM public.audit_logs WHERE action = 'email_outbox.sent'`
      )
    ).rejects.toThrow(/permission denied|immutable/i);

    // Direct worker UPDATE bypassing function is still guarded by lifecycle trigger (pending -> sent rejected)
    await expect(
      withExplicitRlsTransaction(workerClient1, { mode: 'worker_email_outbox' }, (tx) =>
        tx.$executeRaw`
          UPDATE public.email_outbox SET status = 'sent' WHERE id = ${rowA.id}::uuid
        `
      )
    ).rejects.toThrow(/Invalid email outbox transition|check constraint/i);
  });

  it('rejects forged INSERT status/attempts, invalid constraints, and terminal mutations at database layer', async () => {
    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, (tx) =>
        tx.$executeRaw`
          INSERT INTO public.email_outbox (
            scope, message_class, organization_id, recipient_email_hash,
            event_type, idempotency_key, payload_fingerprint, template_key,
            status, expires_at
          ) VALUES (
            'platform', 'security', NULL, ${'b'.repeat(64)},
            'evt', 'forged-sent', ${'c'.repeat(64)}, 'security.mfa_notice',
            'sent', NOW() + interval '1 day'
          )
        `
      )
    ).rejects.toThrow(/row-level security policy/);

    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, (tx) =>
        tx.$executeRaw`
          INSERT INTO public.email_outbox (
            scope, message_class, organization_id, recipient_email_hash,
            event_type, idempotency_key, payload_fingerprint, template_key,
            payload_variables, expires_at
          ) VALUES (
            'platform', 'security', NULL, ${'b'.repeat(64)},
            'evt', 'forbidden-json', ${'c'.repeat(64)}, 'security.mfa_notice',
            '{"token":"leak"}'::jsonb, NOW() + interval '1 day'
          )
        `
      )
    ).rejects.toThrow(/email_outbox_payload_vars_chk/);

    // Same idempotency key with different payload_fingerprint rejects 409 OUTBOX_IDEMPOTENCY_CONFLICT in PostgreSQL
    await enqueueTenantRow(orgA.id, 'pg-idem-1', { idempotencyKey: 'pg-idem-fixed' });
    await expect(
      enqueueTenantRow(orgA.id, 'pg-idem-1', {
        idempotencyKey: 'pg-idem-fixed',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'disabled' } },
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      details: { code: 'OUTBOX_IDEMPOTENCY_CONFLICT' },
    });
  });
});
