'use strict';

/**
 * Phase 3A-2 (Increment A) — Isolated PostgreSQL Integration Tests for
 * Suppression, 5.1.x Hard Bounce Dedupe/Threshold, Tenant Isolation, and Audit Alerts.
 *
 * Executes only against disposable `cfms_test_run_*` clones on 127.0.0.1:55432.
 */

const crypto = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const setup = require('./setup');
const { prisma, createOrganization } = setup;
const { getRequiredTestDatabaseTarget } = require('../src/config/testDatabaseUrl.ts');
const { withExplicitRlsTransaction } = require('../src/prisma/rlsTransaction.ts');
const { PostgresEmailOutboxRepository } = require('../src/services/postgresEmailOutboxRepository.ts');
const { enqueueOutboxEmail } = require('../src/services/emailOutboxService.ts');

describe('Phase 3A-2 Increment A: PostgreSQL Suppression & Bounce Processing', () => {
  let workerClient;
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
    workerClient = new PrismaClient({ datasources: { db: { url: workerUrl.toString() } } });

    orgA = await createOrganization({ legal_name: 'Bounce Org A', short_name: 'BOA' });
    orgB = await createOrganization({ legal_name: 'Bounce Org B', short_name: 'BOB' });
  });

  afterAll(async () => {
    if (workerClient) await workerClient.$disconnect();
  });

  const enqueueRow = (context, overrides, options = {}) =>
    withExplicitRlsTransaction(prisma, context, (tx) =>
      enqueueOutboxEmail(
        new PostgresEmailOutboxRepository(tx),
        {
          eventType: 'mfa_notice',
          idempotencyKey: `inc-a-${crypto.randomUUID().slice(0, 12)}`,
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
          ...overrides,
        },
        options
      )
    );

  it('rejects non-5.1.x codes, deduplicates by source_outbox_id, enforces 30-day security threshold + admin alert + audit, and prevents cross-tenant bounce disclosure', async () => {
    const recipient = 'hardbounce-live@example.org';
    const t0 = new Date(Date.UTC(2026, 11, 1, 0, 0, 0));

    // Enqueue msg1 (platform notification) -> worker claims & fails terminal -> records 5.1.1 bounce
    const { record: msg1 } = await enqueueRow(
      { mode: 'platform_admin' },
      {
        scope: 'platform',
        messageClass: 'notification',
        recipientEmail: recipient,
      },
      { clock: { now: () => t0 } }
    );

    const [claimed1] = await withExplicitRlsTransaction(
      workerClient,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: new Date(t0.getTime() + 1000),
          limit: 5,
          leaseDurationMs: 60_000,
          workerId: 'w-inc-a',
        })
    );
    expect(claimed1.id).toBe(msg1.id);

    await withExplicitRlsTransaction(workerClient, { mode: 'worker_email_outbox' }, (tx) =>
      new PostgresEmailOutboxRepository(tx).markTerminalFailure({
        id: msg1.id,
        leaseOwner: claimed1.leaseOwner,
        now: new Date(t0.getTime() + 1500),
        reasonCode: 'HARD_BOUNCE_5_1_1',
      })
    );

    // Non-5.1.x code (e.g. 5.7.1) rejected by DB function
    await expect(
      withExplicitRlsTransaction(workerClient, { mode: 'worker_email_outbox' }, (tx) =>
        new PostgresEmailOutboxRepository(tx).recordConfirmedHardBounce({
          outboxId: msg1.id,
          smtpCode: '5.7.1',
          reasonCode: 'POLICY',
          now: t0,
        })
      )
    ).rejects.toThrow(/5\.1\.x/);

    // 1st confirmed 5.1.1 bounce suppresses notification class only
    const res1 = await withExplicitRlsTransaction(
      workerClient,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).recordConfirmedHardBounce({
          outboxId: msg1.id,
          smtpCode: '5.1.1',
          reasonCode: 'HARD_BOUNCE_5_1_1',
          now: t0,
        })
    );
    expect(res1.recorded).toBe(true);
    expect(res1.notificationSuppressed).toBe(true);
    expect(res1.securitySuppressed).toBe(false);
    expect(res1.bounceCount30d).toBe(1);

    // Duplicate evidence for msg1 is ignored (bounceCount30d stays 1)
    const dupRes = await withExplicitRlsTransaction(
      workerClient,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).recordConfirmedHardBounce({
          outboxId: msg1.id,
          smtpCode: '5.1.1',
          reasonCode: 'HARD_BOUNCE_5_1_1',
          now: new Date(t0.getTime() + 5000),
        })
    );
    expect(dupRes.duplicate).toBe(true);
    expect(dupRes.bounceCount30d).toBe(1);

    // Tenant A cannot see platform bounce suppression in email_suppressions (cross-tenant non-disclosure)
    await withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgA.id }, async (tx) => {
      const visibleSups = await tx.$queryRaw`SELECT id FROM public.email_suppressions`;
      expect(visibleSups).toHaveLength(0);
    });

    // Tenant A enqueues notification for bounced recipient -> claim transitions it to suppressed
    // with generic DELIVERY_SUPPRESSED (never left pending and does not disclose bounce origin)
    const { record: tenantNotif } = await enqueueRow(
      { mode: 'tenant', organizationId: orgA.id },
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgA.id,
        category: 'complaint_assignment',
        recipientEmail: recipient,
      }
    );

    // Security message after only 1 bounce is STILL claimable (threshold is 2)
    const { record: sec1 } = await enqueueRow(
      { mode: 'platform_admin' },
      {
        scope: 'platform',
        messageClass: 'security',
        recipientEmail: recipient,
      }
    );

    const claimAfter1 = await withExplicitRlsTransaction(
      workerClient,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: new Date(Date.now() + 5000),
          limit: 10,
          leaseDurationMs: 60_000,
          workerId: 'w-inc-a',
        })
    );
    const claimedIdsAfter1 = claimAfter1.map((r) => r.id);
    expect(claimedIdsAfter1).toContain(sec1.id);
    expect(claimedIdsAfter1).not.toContain(tenantNotif.id);

    const afterTenantNotif = await withExplicitRlsTransaction(
      prisma,
      { mode: 'tenant', organizationId: orgA.id },
      (tx) => new PostgresEmailOutboxRepository(tx).getById(tenantNotif.id)
    );
    expect(afterTenantNotif.status).toBe('suppressed');
    expect(afterTenantNotif.reasonCode).toBe('DELIVERY_SUPPRESSED');

    // Boundary check: 2nd bounce on day 30 + 1s (outside 30d window of t0) -> count=1, security NOT suppressed
    const tDay30Plus1s = new Date(t0.getTime() + 30 * 24 * 60 * 60 * 1000 + 1000);
    const res2 = await withExplicitRlsTransaction(
      workerClient,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).recordConfirmedHardBounce({
          outboxId: sec1.id,
          smtpCode: '5.1.2',
          reasonCode: 'HARD_BOUNCE_5_1_2',
          now: tDay30Plus1s,
        })
    );
    expect(res2.bounceCount30d).toBe(1);
    expect(res2.securitySuppressed).toBe(false);

    // 3rd bounce on distinct outbox row exactly 30 days after tDay30Plus1s -> count=2, triggers security suppression + admin_alert + audit
    const tExact30d = new Date(tDay30Plus1s.getTime() + 30 * 24 * 60 * 60 * 1000);
    const { record: sec2 } = await enqueueRow(
      { mode: 'platform_admin' },
      {
        scope: 'platform',
        messageClass: 'security',
        recipientEmail: recipient,
      }
    );
    const [claimedSec2] = await withExplicitRlsTransaction(
      workerClient,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: new Date(Date.now() + 5000),
          limit: 1,
          leaseDurationMs: 60_000,
          workerId: 'w-inc-a',
        })
    );
    await withExplicitRlsTransaction(workerClient, { mode: 'worker_email_outbox' }, (tx) =>
      new PostgresEmailOutboxRepository(tx).markTerminalFailure({
        id: sec2.id,
        leaseOwner: claimedSec2.leaseOwner,
        now: new Date(Date.now() + 6000),
        reasonCode: 'HARD_BOUNCE_5_1_1',
      })
    );

    const res3 = await withExplicitRlsTransaction(
      workerClient,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).recordConfirmedHardBounce({
          outboxId: sec2.id,
          smtpCode: '5.1.1',
          reasonCode: 'HARD_BOUNCE_5_1_1',
          now: tExact30d,
        })
    );
    expect(res3.bounceCount30d).toBe(2);
    expect(res3.securitySuppressed).toBe(true);
    expect(res3.adminAlertTriggered).toBe(true);

    // Masked view shows admin_alert=true and audit_logs has privacy-safe event (zero raw email)
    await withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, async (tx) => {
      const [maskedRow] = await tx.$queryRaw`
        SELECT admin_alert FROM public.email_outbox_masked WHERE id = ${sec2.id}::uuid
      `;
      expect(maskedRow.admin_alert).toBe(true);

      const audits = await tx.audit_logs.findMany({
        where: { action: 'email_outbox.security_bounce_threshold_reached' },
      });
      expect(audits.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(audits)).not.toContain(recipient);
    });

    // Subsequent security message to same address is automatically suppressed (with admin_alert) on claim
    const { record: sec3 } = await enqueueRow(
      { mode: 'platform_admin' },
      {
        scope: 'platform',
        messageClass: 'security',
        recipientEmail: recipient,
      }
    );
    const afterThresholdClaim = await withExplicitRlsTransaction(
      workerClient,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: new Date(Date.now() + 10_000),
          limit: 5,
          leaseDurationMs: 60_000,
          workerId: 'w-inc-a',
        })
    );
    expect(afterThresholdClaim.some((r) => r.id === sec3.id)).toBe(false);
    const sec3Masked = await withExplicitRlsTransaction(
      prisma,
      { mode: 'platform_admin' },
      (tx) => new PostgresEmailOutboxRepository(tx).getById(sec3.id)
    );
    expect(sec3Masked.status).toBe('suppressed');
    expect(sec3Masked.adminAlert).toBe(true);
  });

  it('isolates tenant opt-out by organization and rejects tenant opt-out on security class at DB layer', async () => {
    const email = 'optout-tenant@example.org';

    await withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgA.id }, (tx) =>
      new PostgresEmailOutboxRepository(tx).upsertTenantOptOutSuppression({
        organizationId: orgA.id,
        recipientEmail: email,
      })
    );

    // Direct tenant opt-out on message_class='security' must fail CHECK/RLS
    const hash = crypto
      .createHmac('sha256', process.env.EMAIL_HASH_PEPPER)
      .update(email, 'utf8')
      .digest('hex');
    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgA.id }, (tx) =>
        tx.$executeRaw`
          INSERT INTO public.email_suppressions (
            scope, organization_id, recipient_email_hash, hash_key_version,
            message_class, suppression_type, reason_code, active
          ) VALUES (
            'tenant', ${orgA.id}, ${hash}, 1,
            'security', 'tenant_opt_out', 'TRY_DISABLE_SEC', true
          )
        `
      )
    ).rejects.toThrow();

    // Org A notification is suppressed; Org B notification and Org A security are claimed cleanly
    const { record: aNotif } = await enqueueRow(
      { mode: 'tenant', organizationId: orgA.id },
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgA.id,
        category: 'complaint_assignment',
        recipientEmail: email,
      }
    );
    const { record: bNotif } = await enqueueRow(
      { mode: 'tenant', organizationId: orgB.id },
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgB.id,
        category: 'complaint_assignment',
        recipientEmail: email,
      }
    );
    const { record: aSec } = await enqueueRow(
      { mode: 'tenant', organizationId: orgA.id },
      {
        scope: 'tenant',
        messageClass: 'security',
        organizationId: orgA.id,
        recipientEmail: email,
      }
    );

    const claimed = await withExplicitRlsTransaction(
      workerClient,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: new Date(Date.now() + 5000),
          limit: 10,
          leaseDurationMs: 60_000,
          workerId: 'w-optout',
        })
    );
    const claimedIds = claimed.map((r) => r.id);
    expect(claimedIds).not.toContain(aNotif.id);
    expect(claimedIds).toContain(bNotif.id);
    expect(claimedIds).toContain(aSec.id);

    const aNotifState = await withExplicitRlsTransaction(
      prisma,
      { mode: 'tenant', organizationId: orgA.id },
      (tx) => new PostgresEmailOutboxRepository(tx).getById(aNotif.id)
    );
    expect(aNotifState.status).toBe('suppressed');
    expect(aNotifState.reasonCode).toBe('TENANT_RECIPIENT_OPT_OUT');

    // Org B cannot view Org A's suppression row
    await withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgB.id }, async (tx) => {
      const bRows = await tx.$queryRaw`SELECT id FROM public.email_suppressions`;
      expect(bRows).toHaveLength(0);
    });
  });
});
