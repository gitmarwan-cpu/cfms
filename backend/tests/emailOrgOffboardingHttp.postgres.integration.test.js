'use strict';

/**
 * Phase 3A-2 Final Integration Closure:
 * End-to-End HTTP Integration between Tenant Lifecycle Routes, Four-Eyes Approval,
 * and Increment D Email-Outbox Organization Offboarding.
 *
 * Executes ONLY against disposable `cfms_test_run_*` clones on 127.0.0.1:55432.
 */

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const { prisma, createOrganization, createUserWithRole } = require('./setup');
const { default: app } = require('../src/app');
const { getRequiredTestDatabaseTarget } = require('../src/config/testDatabaseUrl.ts');
const { withExplicitRlsTransaction } = require('../src/prisma/rlsTransaction.ts');
const { createSession } = require('../src/services/sessionService.ts');
const { PostgresEmailOutboxRepository } = require('../src/services/postgresEmailOutboxRepository.ts');
const { enqueueOutboxEmail } = require('../src/services/emailOutboxService.ts');
const { runWithRlsContext } = require('../src/utils/rlsContext.ts');

const PEPPER_V1 = 'pg-http-offboard-pepper-v1-secret-123';

const asPlatform = (actorUserId, fn) =>
  runWithRlsContext({ mode: 'platform_admin', ...(actorUserId ? { userId: actorUserId } : {}) }, fn);

const unique = () => `${Date.now()}-${Math.floor(Math.random() * 100000)}`;

const createSuperAdminWithToken = async (label) => {
  const now = new Date();
  const user = await prisma.users.create({
    data: {
      full_name: `Offboard SA ${label}`,
      email: `offboard-sa-${label}-${unique()}@cfms.local`,
      password_hash: 'not-used-in-jwt-test',
      is_active: true,
      is_super_admin: true,
      default_organization_id: null,
      primary_organization_node_id: null,
      create_date: now,
      write_date: now,
    },
  });
  const session = await createSession(user.id);
  const token = jwt.sign({ sub: String(user.id), jti: session.id }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { user, token };
};

describe('Phase 3A-2 Final Integration: HTTP Lifecycle + Four-Eyes + Email Offboarding', () => {
  let workerClient;
  let sa1;
  let sa2;
  let tenantAdmin;
  let tenantAdminToken;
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
    workerClient = new PrismaClient({ datasources: { db: { url: workerUrl.toString() } } });

    sa1 = await createSuperAdminWithToken('1');
    sa2 = await createSuperAdminWithToken('2');
    orgA = await createOrganization({ legalName: 'HTTP Offboard Org A', shortName: 'HOA' });
    orgB = await createOrganization({ legalName: 'HTTP Offboard Org B', shortName: 'HOB' });

    const createdTenantAdmin = await createUserWithRole({
      roleCode: 'org_admin',
      organizationId: orgA.id,
      fullName: 'HTTP Offboard TA',
      email: `http-offboard-ta-${unique()}@cfms.local`,
    });
    tenantAdmin = createdTenantAdmin.user;
    const taSession = await createSession(tenantAdmin.id);
    tenantAdminToken = jwt.sign(
      { sub: String(tenantAdmin.id), jti: taSession.id },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );
  });

  afterAll(async () => {
    process.env = savedEnv;
    if (workerClient) await workerClient.$disconnect();
  });

  const enqueueRow = (context, overrides, now) =>
    withExplicitRlsTransaction(prisma, context, (tx) =>
      enqueueOutboxEmail(
        new PostgresEmailOutboxRepository(tx),
        {
          eventType: 'mfa_notice',
          idempotencyKey: `http-off-${crypto.randomUUID().slice(0, 12)}`,
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
          ...overrides,
        },
        { clock: { now: () => now } }
      )
    );

  it('requires valid Four-Eyes approval for PATCH /tenants/:id/archive and runs cancel_only on deactivate -> cancel_and_purge_pii on archive', async () => {
    const t0 = new Date(Date.UTC(2026, 11, 2, 0, 0, 0));
    const reason = 'Contract concluded cleanly';

    const { record: aPending } = await enqueueRow(
      { mode: 'tenant', organizationId: orgA.id },
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgA.id,
        category: 'complaint_assignment',
        recipientEmail: 'http-a-pending@example.org',
      },
      t0
    );
    const { record: aSent } = await enqueueRow(
      { mode: 'tenant', organizationId: orgA.id },
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgA.id,
        category: 'complaint_assignment',
        recipientEmail: 'http-a-sent@example.org',
      },
      t0
    );
    const { record: bPending } = await enqueueRow(
      { mode: 'tenant', organizationId: orgB.id },
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: orgB.id,
        category: 'complaint_assignment',
        recipientEmail: 'http-b-pending@example.org',
      },
      t0
    );

    // Mark aSent as sent
    await withExplicitRlsTransaction(workerClient, { mode: 'worker_email_outbox' }, async (tx) => {
      const repo = new PostgresEmailOutboxRepository(tx);
      const batch = await repo.claimNextBatch({
        now: t0,
        limit: 10,
        leaseDurationMs: 60_000,
        workerId: 'http-test-worker',
      });
      const sentRow = batch.find((r) => r.id === aSent.id);
      const aPendRow = batch.find((r) => r.id === aPending.id);
      const bPendRow = batch.find((r) => r.id === bPending.id);
      await repo.markSent({ id: sentRow.id, leaseOwner: sentRow.leaseOwner, now: t0, messageId: 'http-m1' });
      await repo.markRetryableFailure({
        id: aPendRow.id,
        leaseOwner: aPendRow.leaseOwner,
        now: t0,
        nextAttemptAt: t0,
        reasonCode: 'RETRY_TEST',
      });
      await repo.markRetryableFailure({
        id: bPendRow.id,
        leaseOwner: bPendRow.leaseOwner,
        now: t0,
        nextAttemptAt: t0,
        reasonCode: 'RETRY_TEST',
      });
    });

    await withExplicitRlsTransaction(prisma, { mode: 'tenant', organizationId: orgA.id }, (tx) =>
      new PostgresEmailOutboxRepository(tx).upsertTenantOptOutSuppression({
        organizationId: orgA.id,
        recipientEmail: 'http-opt-a@example.org',
        now: t0,
      })
    );

    // 1. Unauthorized tenant admin cannot deactivate or archive
    const unauthDeact = await request(app)
      .patch(`/api/platform/tenants/${orgA.id}/deactivate`)
      .set('Authorization', `Bearer ${tenantAdminToken}`)
      .send({ reason });
    expect(unauthDeact.status).toBe(403);

    const unauthArch = await request(app)
      .patch(`/api/platform/tenants/${orgA.id}/archive`)
      .set('Authorization', `Bearer ${tenantAdminToken}`)
      .send({ reason });
    expect(unauthArch.status).toBe(403);

    // 2. Super Admin cannot archive without Four-Eyes approvalRequestId
    const unapprovedArch = await request(app)
      .patch(`/api/platform/tenants/${orgA.id}/archive`)
      .set('Authorization', `Bearer ${sa1.token}`)
      .send({ reason });
    expect(unapprovedArch.status).toBe(403);
    expect(unapprovedArch.body.details?.code).toBe('FOUR_EYES_APPROVAL_REQUIRED');

    // Outbox rows for orgA must still be untouched after failed attempts
    const beforeDeactivate = await asPlatform(sa1.user.id, () =>
      prisma.$queryRaw`
        SELECT id, status, pii_purged_at
        FROM public.email_outbox_masked
        WHERE id IN (${aPending.id}::uuid, ${aSent.id}::uuid)
      `
    );
    const mapBefore = new Map(beforeDeactivate.map((r) => [r.id, r]));
    expect(mapBefore.get(aPending.id).status).toBe('failed_retryable');
    expect(mapBefore.get(aSent.id).pii_purged_at).toBeNull();

    // 3. Deactivate orgA -> cancel_only
    const deactRes = await request(app)
      .patch(`/api/platform/tenants/${orgA.id}/deactivate`)
      .set('Authorization', `Bearer ${sa1.token}`)
      .send({ reason: 'Deactivate before archive' });
    expect(deactRes.status).toBe(200);
    expect(deactRes.body.data.lifecycleStatus).toBe('deactivated');

    const afterDeact = await asPlatform(sa1.user.id, () =>
      prisma.$queryRaw`
        SELECT id, status, reason_code, pii_purged_at
        FROM public.email_outbox_masked
        WHERE id IN (${aPending.id}::uuid, ${aSent.id}::uuid, ${bPending.id}::uuid)
      `
    );
    const mapDeact = new Map(afterDeact.map((r) => [r.id, r]));
    expect(mapDeact.get(aPending.id).status).toBe('cancelled');
    expect(mapDeact.get(aPending.id).reason_code).toBe('ORGANIZATION_OFFBOARDED');
    expect(mapDeact.get(aSent.id).pii_purged_at).toBeNull();
    expect(mapDeact.get(bPending.id).status).toBe('failed_retryable'); // orgB untouched

    // 4. Create & approve Four-Eyes request for tenant.archive
    const createApprovalRes = await request(app)
      .post('/api/platform/approvals')
      .set('Authorization', `Bearer ${sa1.token}`)
      .send({
        action: 'tenant.archive',
        organizationId: orgA.id,
        entityType: 'organization',
        entityId: orgA.id,
        payload: { reason },
        reason,
      });
    expect(createApprovalRes.status).toBe(201);
    const approvalRequestId = createApprovalRes.body.data.id;

    const approveRes = await request(app)
      .post(`/api/platform/approvals/${approvalRequestId}/approve`)
      .set('Authorization', `Bearer ${sa2.token}`);
    expect(approveRes.status).toBe(200);

    // 5. Execute PATCH /tenants/:id/archive with valid approvalRequestId -> cancel_and_purge_pii
    const archiveRes = await request(app)
      .patch(`/api/platform/tenants/${orgA.id}/archive`)
      .set('Authorization', `Bearer ${sa1.token}`)
      .send({ reason, approvalRequestId });
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.body.data.lifecycleStatus).toBe('archived');

    const afterArch = await asPlatform(sa1.user.id, () =>
      prisma.$queryRaw`
        SELECT id, recipient_email_masked, payload_variables, pii_purged_at, status
        FROM public.email_outbox_masked
        WHERE id IN (${aPending.id}::uuid, ${aSent.id}::uuid, ${bPending.id}::uuid)
      `
    );
    const mapArch = new Map(afterArch.map((r) => [r.id, r]));
    expect(mapArch.get(aPending.id).pii_purged_at).not.toBeNull();
    expect(mapArch.get(aPending.id).recipient_email_masked).toBeNull();
    expect(mapArch.get(aSent.id).pii_purged_at).not.toBeNull();
    expect(mapArch.get(aSent.id).payload_variables).toEqual({});
    expect(mapArch.get(bPending.id).status).toBe('failed_retryable');
    expect(mapArch.get(bPending.id).pii_purged_at).toBeNull();

    // Org A suppression deactivated
    const supRows = await asPlatform(sa1.user.id, () =>
      prisma.$queryRaw`
        SELECT active FROM public.email_suppressions
        WHERE scope = 'tenant' AND organization_id = ${orgA.id}::integer
      `
    );
    expect(supRows[0].active).toBe(false);

    // Audit evidence recorded for both lifecycle change & email offboarding
    const auditRows = await asPlatform(sa1.user.id, () =>
      prisma.$queryRaw`
        SELECT action, metadata
        FROM public.audit_logs
        WHERE organization_id = ${orgA.id}::integer
          AND action IN ('organization.lifecycle.changed', 'organization.email_outbox.offboarded')
        ORDER BY id DESC
      `
    );
    const actions = auditRows.map((r) => r.action);
    expect(actions).toContain('organization.lifecycle.changed');
    expect(actions).toContain('organization.email_outbox.offboarded');
  });
});
