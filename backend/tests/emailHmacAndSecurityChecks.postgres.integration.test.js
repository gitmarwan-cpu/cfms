'use strict';

/**
 * Phase 3A-2 Increment A Security Closure (Check A & Check B) + Increment B (HMAC Rotation)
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
const { enqueueOutboxEmail } = require('../src/services/emailOutboxService.ts');

const PEPPER_V1 = 'pg-isolated-pepper-v1-secret-123456';
const PEPPER_V2 = 'pg-isolated-pepper-v2-secret-789012';

describe('Phase 3A-2 Checks A/B & Increment B: PostgreSQL Security Hardening & HMAC Rotation', () => {
  let workerClientA;
  let workerClientB;
  let orgA;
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

    orgA = await createOrganization({ legal_name: 'HMAC Rotation Org', short_name: 'HRO' });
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
          idempotencyKey: `hmac-${crypto.randomUUID().slice(0, 12)}`,
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
          ...overrides,
        },
        options
      )
    );

  it('Check A: serializes concurrent 5.1.1 bounce threshold counts across distinct outbox rows', async () => {
    process.env.EMAIL_HASH_KEY_VERSION = '1';
    process.env.EMAIL_HASH_PEPPER = PEPPER_V1;
    delete process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION;
    delete process.env.EMAIL_HASH_PREVIOUS_PEPPER;

    const recipient = 'concurrent-bounce@example.org';
    const t0 = new Date(Date.UTC(2026, 11, 2, 0, 0, 0));

    const { record: msg1 } = await enqueueRow(
      { mode: 'platform_admin' },
      { scope: 'platform', messageClass: 'notification', recipientEmail: recipient },
      { clock: { now: () => t0 } }
    );
    const { record: msg2 } = await enqueueRow(
      { mode: 'platform_admin' },
      { scope: 'platform', messageClass: 'notification', recipientEmail: recipient },
      { clock: { now: () => t0 } }
    );

    const claimed = await withExplicitRlsTransaction(
      workerClientA,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: new Date(t0.getTime() + 1000),
          limit: 10,
          leaseDurationMs: 60_000,
          workerId: 'w-conc',
        })
    );
    const leaseById = new Map(claimed.map((r) => [r.id, r.leaseOwner]));

    await withExplicitRlsTransaction(workerClientA, { mode: 'worker_email_outbox' }, async (tx) => {
      const repo = new PostgresEmailOutboxRepository(tx);
      await repo.markTerminalFailure({
        id: msg1.id,
        leaseOwner: leaseById.get(msg1.id),
        now: new Date(t0.getTime() + 1500),
        reasonCode: 'HARD_BOUNCE_5_1_1',
      });
      await repo.markTerminalFailure({
        id: msg2.id,
        leaseOwner: leaseById.get(msg2.id),
        now: new Date(t0.getTime() + 1500),
        reasonCode: 'HARD_BOUNCE_5_1_1',
      });
    });

    const [res1, res2] = await Promise.all([
      withExplicitRlsTransaction(workerClientA, { mode: 'worker_email_outbox' }, (tx) =>
        new PostgresEmailOutboxRepository(tx).recordConfirmedHardBounce({
          outboxId: msg1.id,
          recipientEmail: recipient,
          smtpCode: '5.1.1',
          reasonCode: 'HARD_BOUNCE_5_1_1',
          now: new Date(t0.getTime() + 2000),
        })
      ),
      withExplicitRlsTransaction(workerClientB, { mode: 'worker_email_outbox' }, (tx) =>
        new PostgresEmailOutboxRepository(tx).recordConfirmedHardBounce({
          outboxId: msg2.id,
          recipientEmail: recipient,
          smtpCode: '5.1.1',
          reasonCode: 'HARD_BOUNCE_5_1_1',
          now: new Date(t0.getTime() + 2000),
        })
      ),
    ]);

    expect(res1.recorded).toBe(true);
    expect(res2.recorded).toBe(true);
    expect(Math.max(res1.bounceCount30d, res2.bounceCount30d)).toBe(2);
    expect(Number(res1.securitySuppressed) + Number(res2.securitySuppressed)).toBe(1);
    expect(Number(res1.adminAlertTriggered) + Number(res2.adminAlertTriggered)).toBe(1);
  });

  it('Check B: blocks cfms_app and cfms_email_worker from setting admin_alert, escalating via SET ROLE, or invoking owner-path functions', async () => {
    const { record } = await enqueueRow(
      { mode: 'platform_admin' },
      { scope: 'platform', messageClass: 'notification', recipientEmail: 'guc-forge@example.org' }
    );

    // 1. cfms_app cannot UPDATE admin_alert even with forged GUC
    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.outbox_admin_alert_active', 'on', true)`);
        await tx.$executeRaw`
          UPDATE public.email_outbox
          SET admin_alert = true
          WHERE id = ${record.id}::uuid
        `;
      })
    ).rejects.toThrow();

    // 2. cfms_app cannot INSERT admin_alert = true directly
    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, (tx) =>
        tx.$executeRaw`
          INSERT INTO public.email_outbox (
            scope, message_class, organization_id, recipient_email_hash,
            event_type, idempotency_key, payload_fingerprint, template_key,
            admin_alert, expires_at
          ) VALUES (
            'platform', 'security', NULL, ${'d'.repeat(64)},
            'evt', 'forged-alert-insert', ${'e'.repeat(64)}, 'security.mfa_notice',
            true, NOW() + interval '1 day'
          )
        `
      )
    ).rejects.toThrow(/permission denied/i);

    // 3. cfms_email_worker cannot UPDATE admin_alert even with forged GUC
    await expect(
      withExplicitRlsTransaction(workerClientA, { mode: 'worker_email_outbox' }, async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.outbox_admin_alert_active', 'on', true)`);
        await tx.$executeRaw`
          UPDATE public.email_outbox
          SET admin_alert = true
          WHERE id = ${record.id}::uuid
        `;
      })
    ).rejects.toThrow();

    // 4. cfms_app cannot SET ROLE cfms_schema_owner or cfms_email_worker, nor invoke worker SECURITY DEFINER functions
    await expect(
      prisma.$transaction((tx) => tx.$executeRawUnsafe(`SET LOCAL ROLE cfms_schema_owner`))
    ).rejects.toThrow(/permission denied/i);
    await expect(
      prisma.$transaction((tx) => tx.$executeRawUnsafe(`SET LOCAL ROLE cfms_email_worker`))
    ).rejects.toThrow(/permission denied/i);
    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, (tx) =>
        tx.$queryRaw`
          SELECT * FROM public.cfms_record_email_bounce(
            ${record.id}::uuid, '5.1.1', 'HARD_BOUNCE_5_1_1', NOW(), NULL::char(64), NULL::integer
          )
        `
      )
    ).rejects.toThrow(/permission denied/i);

    // 5. Exactly one hardened cfms_record_email_bounce signature exists in pg_proc
    const overloadRows = await prisma.$queryRaw`
      SELECT p.proname, p.pronargs::int AS nargs
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'cfms_record_email_bounce'
    `;
    expect(overloadRows).toEqual([{ proname: 'cfms_record_email_bounce', nargs: 6 }]);

    // Clean up pending row so subsequent suites in a shared clone observe an empty pending queue
    const [claimed] = await withExplicitRlsTransaction(
      workerClientA,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: new Date(Date.now() + 5000),
          limit: 5,
          leaseDurationMs: 60_000,
          workerId: 'w-check-b-cleanup',
        })
    );
    if (claimed) {
      await withExplicitRlsTransaction(workerClientA, { mode: 'worker_email_outbox' }, (tx) =>
        new PostgresEmailOutboxRepository(tx).markCancelled({
          id: claimed.id,
          leaseOwner: claimed.leaseOwner,
          now: new Date(Date.now() + 5500),
          reasonCode: 'TEST_CLEANUP',
        })
      );
    }
  });

  it('Increment B: rotates HMAC v1 -> v2, lazily migrates concurrently without duplicates, combines mixed-version bounce threshold, and retires v1', async () => {
    process.env.EMAIL_HASH_KEY_VERSION = '1';
    process.env.EMAIL_HASH_PEPPER = PEPPER_V1;
    delete process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION;
    delete process.env.EMAIL_HASH_PREVIOUS_PEPPER;

    const targetEmail = 'pg-rotate-user@example.org';
    const unmigratedEmail = 'pg-legacy-optout@example.org';
    const t0 = new Date(Date.UTC(2026, 11, 2, 4, 0, 0));

    // Legacy v1 opt-out that will never migrate before retirement
    await withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgA.id }, (tx) =>
      new PostgresEmailOutboxRepository(tx).upsertTenantOptOutSuppression({
        organizationId: orgA.id,
        recipientEmail: unmigratedEmail,
        now: t0,
      })
    );

    // v1 bounce for targetEmail -> v1 suppression
    const { record: b1 } = await enqueueRow(
      { mode: 'platform_admin' },
      { scope: 'platform', messageClass: 'notification', recipientEmail: targetEmail },
      { clock: { now: () => t0 } }
    );
    const [c1] = await withExplicitRlsTransaction(
      workerClientA,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: new Date(t0.getTime() + 1000),
          limit: 5,
          leaseDurationMs: 60_000,
          workerId: 'w-rot-1',
        })
    );
    expect(c1.id).toBe(b1.id);
    await withExplicitRlsTransaction(workerClientA, { mode: 'worker_email_outbox' }, async (tx) => {
      const repo = new PostgresEmailOutboxRepository(tx);
      await repo.markTerminalFailure({
        id: b1.id,
        leaseOwner: c1.leaseOwner,
        now: new Date(t0.getTime() + 1500),
        reasonCode: 'HARD_BOUNCE_5_1_1',
      });
      const br = await repo.recordConfirmedHardBounce({
        outboxId: b1.id,
        recipientEmail: targetEmail,
        smtpCode: '5.1.1',
        reasonCode: 'HARD_BOUNCE_5_1_1',
        now: new Date(t0.getTime() + 2000),
      });
      expect(br.notificationSuppressed).toBe(true);
    });

    // Rotate to v2 keeping v1 as previous
    process.env.EMAIL_HASH_KEY_VERSION = '2';
    process.env.EMAIL_HASH_PEPPER = PEPPER_V2;
    process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION = '1';
    process.env.EMAIL_HASH_PREVIOUS_PEPPER = PEPPER_V1;

    const [lookupA, lookupB] = await Promise.all([
      withExplicitRlsTransaction(workerClientA, { mode: 'worker_email_outbox' }, (tx) =>
        new PostgresEmailOutboxRepository(tx).lookupAndMigrateSuppression({
          scope: 'platform',
          organizationId: null,
          messageClass: 'notification',
          recipientEmail: targetEmail,
          now: new Date(t0.getTime() + 3000),
        })
      ),
      withExplicitRlsTransaction(workerClientB, { mode: 'worker_email_outbox' }, (tx) =>
        new PostgresEmailOutboxRepository(tx).lookupAndMigrateSuppression({
          scope: 'platform',
          organizationId: null,
          messageClass: 'notification',
          recipientEmail: targetEmail,
          now: new Date(t0.getTime() + 3000),
        })
      ),
    ]);
    expect(lookupA.suppressed).toBe(true);
    expect(lookupB.suppressed).toBe(true);
    expect(Number(lookupA.migratedToCurrent) + Number(lookupB.migratedToCurrent)).toBe(1);

    // Ensure repeated migration created only 1 v2 row (alongside v1 row = 2 rows total for targetEmail)
    const v2Hash = crypto.createHmac('sha256', PEPPER_V2).update(targetEmail, 'utf8').digest('hex');
    const v1Hash = crypto.createHmac('sha256', PEPPER_V1).update(targetEmail, 'utf8').digest('hex');
    const supRows = await withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, (tx) =>
      tx.$queryRaw`
        SELECT hash_key_version::int AS ver
        FROM public.email_suppressions
        WHERE scope = 'platform'
          AND message_class = 'notification'
          AND recipient_email_hash IN (${v1Hash}::char(64), ${v2Hash}::char(64))
          AND active = true
        ORDER BY ver ASC
      `
    );
    expect(supRows.map((r) => r.ver)).toEqual([1, 2]);

    // Follow-up v2 notification is now suppressed directly inside claimNextBatch SQL
    const { record: v2Notif } = await enqueueRow(
      { mode: 'platform_admin' },
      { scope: 'platform', messageClass: 'notification', recipientEmail: targetEmail },
      { clock: { now: () => new Date(t0.getTime() + 3500) } }
    );
    const claimedNotif = await withExplicitRlsTransaction(
      workerClientA,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: new Date(t0.getTime() + 3600),
          limit: 5,
          leaseDurationMs: 60_000,
          workerId: 'w-rot-check',
        })
    );
    expect(claimedNotif.map((r) => r.id)).not.toContain(v2Notif.id);
    const v2NotifMasked = await withExplicitRlsTransaction(
      prisma,
      { mode: 'platform_admin' },
      (tx) => new PostgresEmailOutboxRepository(tx).getById(v2Notif.id)
    );
    expect(v2NotifMasked.status).toBe('suppressed');

    // Second bounce under v2 combines with v1 bounce event -> triggers 30d security suppression
    const { record: sec1 } = await enqueueRow(
      { mode: 'platform_admin' },
      { scope: 'platform', messageClass: 'security', recipientEmail: targetEmail },
      { clock: { now: () => new Date(t0.getTime() + 4000) } }
    );
    const claimedSec = await withExplicitRlsTransaction(
      workerClientA,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: new Date(t0.getTime() + 5000),
          limit: 5,
          leaseDurationMs: 60_000,
          workerId: 'w-rot-2',
        })
    );
    const cSec = claimedSec.find((r) => r.id === sec1.id);
    expect(cSec).toBeDefined();

    await withExplicitRlsTransaction(workerClientA, { mode: 'worker_email_outbox' }, async (tx) => {
      const repo = new PostgresEmailOutboxRepository(tx);
      await repo.markTerminalFailure({
        id: sec1.id,
        leaseOwner: cSec.leaseOwner,
        now: new Date(t0.getTime() + 5500),
        reasonCode: 'HARD_BOUNCE_5_1_1',
      });
      const br2 = await repo.recordConfirmedHardBounce({
        outboxId: sec1.id,
        recipientEmail: targetEmail,
        smtpCode: '5.1.1',
        reasonCode: 'HARD_BOUNCE_5_1_1',
        now: new Date(t0.getTime() + 6000),
      });
      expect(br2.bounceCount30d).toBe(2);
      expect(br2.securitySuppressed).toBe(true);
      expect(br2.adminAlertTriggered).toBe(true);
    });

    // Retire v1 -> migrated targetEmail remains suppressed; unmigrated v1 opt-out no longer matches
    delete process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION;
    delete process.env.EMAIL_HASH_PREVIOUS_PEPPER;

    const afterRetireSec = await withExplicitRlsTransaction(
      workerClientA,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).lookupAndMigrateSuppression({
          scope: 'platform',
          organizationId: null,
          messageClass: 'security',
          recipientEmail: targetEmail,
          now: new Date(t0.getTime() + 7000),
        })
    );
    expect(afterRetireSec.suppressed).toBe(true);
    expect(afterRetireSec.matchedVersion).toBe(2);

    const afterRetireLegacy = await withExplicitRlsTransaction(
      workerClientA,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).lookupAndMigrateSuppression({
          scope: 'tenant',
          organizationId: orgA.id,
          messageClass: 'notification',
          recipientEmail: unmigratedEmail,
          now: new Date(t0.getTime() + 7000),
        })
    );
    expect(afterRetireLegacy.suppressed).toBe(false);
  });
});
