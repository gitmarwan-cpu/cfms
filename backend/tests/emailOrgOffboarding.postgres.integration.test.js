'use strict';

/**
 * Phase 3A-2 Increment D: Safe Organization Offboarding & Email-Outbox Data Lifecycle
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
const { transitionTenantLifecycle } = require('../src/services/tenantLifecycleService.ts');

const PEPPER_V1 = 'pg-inc-d-pepper-v1-secret-123456';

describe('Phase 3A-2 Increment D: PostgreSQL Organization Offboarding & Email Lifecycle', () => {
  let workerClient;
  let orgA;
  let orgB;
  let platformActor;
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

    workerClient = new PrismaClient({ datasources: { db: { url: workerUrl.toString() } } });

    orgA = await createOrganization({ legal_name: 'Offboard Org A', short_name: 'OOA' });
    orgB = await createOrganization({ legal_name: 'Offboard Org B', short_name: 'OOB' });

    const now = new Date();
    await withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, async (tx) => {
      platformActor = await tx.users.create({
        data: {
          full_name: 'Platform Lifecycle Admin',
          email: `offboard-actor-${crypto.randomUUID().slice(0, 8)}@example.org`,
          password_hash: 'not-used',
          is_active: true,
          create_date: now,
          write_date: now,
        },
      });
      const role = await tx.roles.create({
        data: {
          code: `inc_d_lifecycle_${crypto.randomUUID().slice(0, 8)}`,
          name_ar: 'Inc D Lifecycle Admin',
          is_system: false,
          is_active: true,
          scope: 'platform',
          organization_id: null,
          create_date: now,
          write_date: now,
        },
      });
      const perm = await tx.permissions.upsert({
        where: { code: 'platform.tenant.lifecycle' },
        update: {},
        create: {
          code: 'platform.tenant.lifecycle',
          module: 'platform',
          description_ar: 'Manage tenant lifecycle',
          create_date: now,
          write_date: now,
        },
      });
      await tx.role_permissions.create({
        data: { role_id: role.id, permission_id: perm.id, created_at: now },
      });
      await tx.user_platform_roles.create({
        data: {
          user_id: platformActor.id,
          role_id: role.id,
          create_date: now,
          write_date: now,
        },
      });
    });
  });

  afterAll(async () => {
    process.env = savedEnv;
    if (workerClient) await workerClient.$disconnect();
  });

  const enqueueRow = (context, overrides, options = {}) =>
    withExplicitRlsTransaction(prisma, context, (tx) =>
      enqueueOutboxEmail(
        new PostgresEmailOutboxRepository(tx),
        {
          eventType: 'mfa_notice',
          idempotencyKey: `inc-d-${crypto.randomUUID().slice(0, 12)}`,
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
          ...overrides,
        },
        options
      )
    );

  it('enforces authorization, cross-org protection, and safe state lifecycle across deactivate -> archive', async () => {
    const t0 = new Date(Date.UTC(2026, 11, 2, 0, 0, 0));

    // Org A messages: 1 pending, 1 processing, 1 sent, 1 suppressed
    const { record: aPending } = await enqueueRow(
      { mode: 'tenant', organizationId: orgA.id },
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgA.id,
        category: 'complaint_assignment',
        recipientEmail: 'a-pending@example.org',
        idempotencyKey: 'a-pending-key',
      },
      { clock: { now: () => t0 } }
    );
    const { record: aProc } = await enqueueRow(
      { mode: 'tenant', organizationId: orgA.id },
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgA.id,
        category: 'complaint_assignment',
        recipientEmail: 'a-proc@example.org',
        idempotencyKey: 'a-proc-key',
      },
      { clock: { now: () => t0 } }
    );
    const { record: aSent } = await enqueueRow(
      { mode: 'tenant', organizationId: orgA.id },
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgA.id,
        category: 'complaint_assignment',
        recipientEmail: 'a-sent@example.org',
        idempotencyKey: 'a-sent-key',
      },
      { clock: { now: () => t0 } }
    );

    // Org B & Platform messages must remain untouched
    const { record: bPending } = await enqueueRow(
      { mode: 'tenant', organizationId: orgB.id },
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgB.id,
        category: 'complaint_assignment',
        recipientEmail: 'b-pending@example.org',
        idempotencyKey: 'b-pending-key',
      },
      { clock: { now: () => t0 } }
    );
    const { record: platSent } = await enqueueRow(
      { mode: 'platform_admin' },
      {
        scope: 'platform',
        messageClass: 'security',
        recipientEmail: 'plat-sent@example.org',
        idempotencyKey: 'plat-sent-key',
      },
      { clock: { now: () => t0 } }
    );

    // Claim aProc, aSent, platSent; mark aSent and platSent as sent; leave aProc processing
    await withExplicitRlsTransaction(workerClient, { mode: 'worker_email_outbox' }, async (tx) => {
      const repo = new PostgresEmailOutboxRepository(tx);
      const claimed = await repo.claimNextBatch({
        now: t0,
        limit: 10,
        leaseDurationMs: 60_000,
        workerId: 'offboard-worker',
      });
      const sentRow = claimed.find((r) => r.id === aSent.id);
      const platRow = claimed.find((r) => r.id === platSent.id);
      const pendingRow = claimed.find((r) => r.id === aPending.id);
      const bRow = claimed.find((r) => r.id === bPending.id);

      await repo.markSent({ id: sentRow.id, leaseOwner: sentRow.leaseOwner, now: t0, messageId: 'm-a' });
      await repo.markSent({ id: platRow.id, leaseOwner: platRow.leaseOwner, now: t0, messageId: 'm-p' });
      // Return aPending and bPending to failed_retryable so they are queued for offboarding test
      await repo.markRetryableFailure({
        id: pendingRow.id,
        leaseOwner: pendingRow.leaseOwner,
        now: t0,
        nextAttemptAt: t0,
        reasonCode: 'RETRY_TEST',
      });
      await repo.markRetryableFailure({
        id: bRow.id,
        leaseOwner: bRow.leaseOwner,
        now: t0,
        nextAttemptAt: t0,
        reasonCode: 'RETRY_TEST',
      });
    });

    // Tenant opt-out suppressions for orgA and orgB, plus a platform hard_bounce suppression
    await withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgA.id }, (tx) =>
      new PostgresEmailOutboxRepository(tx).upsertTenantOptOutSuppression({
        organizationId: orgA.id,
        recipientEmail: 'opt-a@example.org',
        now: t0,
      })
    );
    await withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgB.id }, (tx) =>
      new PostgresEmailOutboxRepository(tx).upsertTenantOptOutSuppression({
        organizationId: orgB.id,
        recipientEmail: 'opt-b@example.org',
        now: t0,
      })
    );

    const platBounceHash = crypto.createHash('sha256').update('plat-bounce@example.org').digest('hex');
    await withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, (tx) =>
      tx.$executeRaw`
        INSERT INTO public.email_suppressions (
          scope, organization_id, recipient_email_hash, hash_key_version,
          message_class, suppression_type, reason_code, active, created_at, updated_at
        ) VALUES (
          'platform', NULL, ${platBounceHash}::char(64), 1,
          'notification', 'hard_bounce', 'HARD_BOUNCE_5_1_1', true, ${t0}::timestamptz, ${t0}::timestamptz
        )
      `
    );

    // Authorization & cross-org protection: tenant context & worker context CANNOT call cfms_offboard_organization_email_data
    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgB.id }, (tx) =>
        tx.$queryRaw`SELECT * FROM public.cfms_offboard_organization_email_data(${orgA.id}::integer, 'cancel_and_purge_pii', ${platformActor.id}::integer, ${t0}::timestamptz)`
      )
    ).rejects.toThrow();

    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgA.id }, (tx) =>
        tx.$queryRaw`SELECT * FROM public.cfms_offboard_organization_email_data(${orgA.id}::integer, 'cancel_and_purge_pii', ${platformActor.id}::integer, ${t0}::timestamptz)`
      )
    ).rejects.toThrow();

    await expect(
      withExplicitRlsTransaction(workerClient, { mode: 'worker_email_outbox' }, (tx) =>
        tx.$queryRaw`SELECT * FROM public.cfms_offboard_organization_email_data(${orgA.id}::integer, 'cancel_and_purge_pii', ${platformActor.id}::integer, ${t0}::timestamptz)`
      )
    ).rejects.toThrow();

    // Direct DELETE on email_outbox, email_suppressions, and organizations (RESTRICT FK) must fail
    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, (tx) =>
        tx.$executeRaw`DELETE FROM public.email_outbox WHERE organization_id = ${orgA.id}::integer`
      )
    ).rejects.toThrow();

    await expect(
      withExplicitRlsTransaction(prisma, { mode: 'platform_admin' }, (tx) =>
        tx.$executeRaw`DELETE FROM public.organizations WHERE id = ${orgA.id}::integer`
      )
    ).rejects.toThrow();

    // 1. Deactivate Org A via transitionTenantLifecycle (cancel_only)
    await transitionTenantLifecycle(orgA.id, 'deactivated', platformActor.id, 'Org offboarding started');

    const afterDeactivate = await withExplicitRlsTransaction(
      prisma,
      { mode: 'platform_admin' },
      (tx) =>
        tx.$queryRaw`
          SELECT id, status, reason_code, pii_purged_at
          FROM public.email_outbox_masked
          WHERE id IN (${aPending.id}::uuid, ${aProc.id}::uuid, ${aSent.id}::uuid, ${bPending.id}::uuid, ${platSent.id}::uuid)
        `
    );
    const mapDeact = new Map(afterDeactivate.map((r) => [r.id, r]));
    expect(mapDeact.get(aPending.id).status).toBe('cancelled');
    expect(mapDeact.get(aPending.id).reason_code).toBe('ORGANIZATION_OFFBOARDED');
    expect(mapDeact.get(aProc.id).status).toBe('processing'); // active lease preserved
    expect(mapDeact.get(aSent.id).pii_purged_at).toBeNull(); // cancel_only preserves PII until archive
    expect(mapDeact.get(bPending.id).status).toBe('failed_retryable'); // orgB untouched

    // 2. Worker claim safety net: orgB can still be claimed, while any newly queued orgA row is cancelled
    await enqueueRow(
      { mode: 'tenant', organizationId: orgA.id },
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgA.id,
        category: 'complaint_assignment',
        recipientEmail: 'a-late@example.org',
        idempotencyKey: 'a-late-key',
      },
      { clock: { now: () => t0 } }
    );

    const workerClaimed = await withExplicitRlsTransaction(
      workerClient,
      { mode: 'worker_email_outbox' },
      (tx) =>
        new PostgresEmailOutboxRepository(tx).claimNextBatch({
          now: t0,
          limit: 10,
          leaseDurationMs: 60_000,
          workerId: 'post-deact-worker',
        })
    );
    expect(workerClaimed.map((r) => r.organizationId)).toEqual([orgB.id]);

    // 3. Archive Org A via transitionTenantLifecycle (cancel_and_purge_pii)
    await transitionTenantLifecycle(orgA.id, 'archived', platformActor.id, 'Org offboarding complete');

    const afterArchive = await withExplicitRlsTransaction(
      prisma,
      { mode: 'platform_admin' },
      (tx) =>
        tx.$queryRaw`
          SELECT id, status, reason_code, idempotency_key, recipient_email_masked, payload_variables, pii_purged_at
          FROM public.email_outbox_masked
          WHERE id IN (${aPending.id}::uuid, ${aSent.id}::uuid, ${platSent.id}::uuid)
        `
    );
    const mapArch = new Map(afterArchive.map((r) => [r.id, r]));
    expect(mapArch.get(aPending.id).pii_purged_at).not.toBeNull();
    expect(mapArch.get(aPending.id).recipient_email_masked).toBeNull();
    expect(mapArch.get(aPending.id).idempotency_key).toBe('a-pending-key');
    expect(mapArch.get(aSent.id).pii_purged_at).not.toBeNull();
    expect(mapArch.get(aSent.id).payload_variables).toEqual({});
    expect(mapArch.get(platSent.id).pii_purged_at).toBeNull(); // platform untouched

    // Verify suppressions: orgA tenant suppression deactivated; orgB & platform hard_bounce remain active
    const supRows = await withExplicitRlsTransaction(
      prisma,
      { mode: 'platform_admin' },
      (tx) =>
        tx.$queryRaw`
          SELECT scope, organization_id, active
          FROM public.email_suppressions
          WHERE (scope = 'tenant' AND organization_id IN (${orgA.id}::integer, ${orgB.id}::integer))
             OR (scope = 'platform' AND recipient_email_hash = ${platBounceHash}::char(64))
        `
    );
    const orgASup = supRows.find((s) => s.scope === 'tenant' && Number(s.organization_id) === orgA.id);
    const orgBSup = supRows.find((s) => s.scope === 'tenant' && Number(s.organization_id) === orgB.id);
    const platSup = supRows.find((s) => s.scope === 'platform');
    expect(orgASup.active).toBe(false);
    expect(orgBSup.active).toBe(true);
    expect(platSup.active).toBe(true);

    // Verify audit log recorded for offboarding
    const auditRows = await withExplicitRlsTransaction(
      prisma,
      { mode: 'platform_admin' },
      (tx) =>
        tx.$queryRaw`
          SELECT action, organization_id, actor_user_id, metadata
          FROM public.audit_logs
          WHERE action = 'organization.email_outbox.offboarded'
            AND organization_id = ${orgA.id}::integer
          ORDER BY id DESC
          LIMIT 2
        `
    );
    expect(auditRows).toHaveLength(2);
    expect(auditRows[0].metadata.mode).toBe('cancel_and_purge_pii');

    // Organization record itself is preserved (not deleted)
    const orgCheck = await prisma.organizations.findUnique({
      where: { id: orgA.id },
      select: { id: true, lifecycle_status: true, is_active: true },
    });
    expect(orgCheck).toEqual({ id: orgA.id, lifecycle_status: 'archived', is_active: false });
  });
});
