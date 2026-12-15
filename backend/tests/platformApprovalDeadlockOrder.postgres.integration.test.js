'use strict';

/**
 * Deterministic PostgreSQL lock-order coverage for approval workflows.
 *
 * Proves the legacy R -> K1 inversion deadlocks, the canonical K1 -> R order
 * serializes, and the real approval services do not double-consume or
 * double-execute under concurrency.
 */

const setup = require('./setup');
const { prisma } = setup;
const { runWithRlsContext } = require('../src/utils/rlsContext.ts');
const {
  SUPER_ADMIN_INVARIANT_LOCK_KEY,
} = require('../src/services/superAdminInvariant.ts');
const {
  createApprovalRequest,
  approveApprovalRequest,
  computeApprovalPayloadHash,
} = require('../src/services/approvalService.ts');
const { executeApprovalRequest } = require('../src/services/approvalExecutionService.ts');
const { updateSuperAdminStatus } = require('../src/services/platformUserService.ts');
const { listPlatformNotifications } = require('../src/services/platformNotificationService.ts');
const {
  ISOLATED_TEST_RUN_DB_PATTERN,
  TEST_APPLICATION_ROLE,
  getExpectedIsolatedPostgresPort,
  getRequiredTestDatabaseTarget,
} = require('../src/config/testDatabaseUrl.ts');

jest.setTimeout(60000);

const asPlatform = (actorUserId, fn) => runWithRlsContext(
  { mode: 'platform_admin', userId: actorUserId },
  fn
);

const unique = () => `${Date.now()}-${Math.floor(Math.random() * 100000)}`;

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const deadlockText = (error) => `${error?.message || ''} ${JSON.stringify(error?.meta || {})}`;

const isDeadlockError = (error) => Boolean(
  error
  && (
    error.code === '40P01'
    || /40P01/.test(deadlockText(error))
    || (error.code === 'P2034' && /deadlock/i.test(deadlockText(error)))
  )
);

const assertNoDeadlock = (settled) => {
  const deadlocked = settled.filter((entry) => entry.status === 'rejected' && isDeadlockError(entry.reason));
  expect(deadlocked).toHaveLength(0);
};

const waitForAdvisoryWaiter = async (pid, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await asPlatform(requesterUserId, () => prisma.$queryRaw`
      SELECT 1 FROM pg_locks
      WHERE pid = ${pid} AND locktype = 'advisory' AND NOT granted
      LIMIT 1
    `);
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for advisory-lock waiter on backend ${pid}`);
};

let requesterUserId = null;

describe('platform approval lock order (PostgreSQL)', () => {
  let requester;
  let approver;
  let protocolRequestId;

  beforeAll(async () => {
    const appTarget = getRequiredTestDatabaseTarget();
    expect(appTarget.databaseName).toMatch(ISOLATED_TEST_RUN_DB_PATTERN);
    expect(appTarget.port).toBe(getExpectedIsolatedPostgresPort());
    expect(decodeURIComponent(new URL(appTarget.url).username)).toBe(TEST_APPLICATION_ROLE);

    const suffix = unique();
    requester = await prisma.users.create({
      data: {
        full_name: 'Deadlock Requester',
        email: `deadlock-requester-${suffix}@cfms.local`,
        password_hash: 'not-used',
        is_active: true,
        is_super_admin: true,
        default_organization_id: null,
        primary_organization_node_id: null,
        create_date: new Date(),
        write_date: new Date(),
      },
    });
    requesterUserId = requester.id;
    approver = await prisma.users.create({
      data: {
        full_name: 'Deadlock Approver',
        email: `deadlock-approver-${suffix}@cfms.local`,
        password_hash: 'not-used',
        is_active: true,
        is_super_admin: true,
        default_organization_id: null,
        primary_organization_node_id: null,
        create_date: new Date(),
        write_date: new Date(),
      },
    });

    const target = await prisma.users.create({
      data: {
        full_name: 'Deadlock Target',
        email: `deadlock-target-${suffix}@cfms.local`,
        password_hash: 'not-used',
        is_active: true,
        is_super_admin: false,
        default_organization_id: null,
        primary_organization_node_id: null,
        create_date: new Date(),
        write_date: new Date(),
      },
    });

    const now = new Date();
    const protocolRequest = await asPlatform(requester.id, () => prisma.approval_requests.create({
      data: {
        action: 'super_admin.status_change',
        approval_mode: 'four_eyes',
        organization_id: null,
        entity_type: 'user',
        entity_id: target.id,
        payload_hash: computeApprovalPayloadHash({ isSuperAdmin: true }),
        payload_snapshot: { isSuperAdmin: true },
        reason: 'protocol lock-order test',
        requested_by_user_id: requester.id,
        status: 'pending',
        expires_at: new Date(now.getTime() + 60 * 60 * 1000),
        created_at: now,
        updated_at: now,
      },
    }));
    protocolRequestId = protocolRequest.id;
  });

  it('proves the legacy R -> K1 inversion is detected as a deadlock', async () => {
    const aHasR = deferred();
    const bHasK1 = deferred();

    const txA = asPlatform(requester.id, () => prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM approval_requests WHERE id = ${protocolRequestId} FOR UPDATE`;
      aHasR.resolve();
      await bHasK1.promise;
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(${SUPER_ADMIN_INVARIANT_LOCK_KEY})::text`;
    }, { timeout: 15000, maxWait: 10000 }));

    const txB = asPlatform(requester.id, () => prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(${SUPER_ADMIN_INVARIANT_LOCK_KEY})::text`;
      bHasK1.resolve();
      await aHasR.promise;
      await tx.$queryRaw`SELECT id FROM approval_requests WHERE id = ${protocolRequestId} FOR UPDATE`;
    }, { timeout: 15000, maxWait: 10000 }));

    const settled = await Promise.allSettled([txA, txB]);
    const deadlocked = settled.filter((entry) => entry.status === 'rejected' && isDeadlockError(entry.reason));
    expect(deadlocked).toHaveLength(1);
    expect(deadlockText(deadlocked[0].reason)).toMatch(/deadlock|40P01/i);

    const status = await asPlatform(requester.id, () => prisma.approval_requests.findUnique({
      where: { id: protocolRequestId },
      select: { status: true },
    }));
    expect(status.status).toBe('pending');
  });

  it('serializes the canonical K1 -> R order without deadlock', async () => {
    const aHasBoth = deferred();
    const releaseA = deferred();
    const bPid = deferred();

    const txA = asPlatform(requester.id, () => prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(${SUPER_ADMIN_INVARIANT_LOCK_KEY})::text`;
      await tx.$queryRaw`SELECT id FROM approval_requests WHERE id = ${protocolRequestId} FOR UPDATE`;
      aHasBoth.resolve();
      await releaseA.promise;
    }, { timeout: 15000, maxWait: 10000 }));

    await aHasBoth.promise;

    const txB = asPlatform(requester.id, () => prisma.$transaction(async (tx) => {
      const pidRows = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
      bPid.resolve(Number(pidRows[0].pid));
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(${SUPER_ADMIN_INVARIANT_LOCK_KEY})::text`;
      await tx.$queryRaw`SELECT id FROM approval_requests WHERE id = ${protocolRequestId} FOR UPDATE`;
    }, { timeout: 15000, maxWait: 10000 }));

    await waitForAdvisoryWaiter(await bPid.promise);
    releaseA.resolve();

    const settled = await Promise.allSettled([txA, txB]);
    assertNoDeadlock(settled);
    expect(settled.every((entry) => entry.status === 'fulfilled')).toBe(true);

    const status = await asPlatform(requester.id, () => prisma.approval_requests.findUnique({
      where: { id: protocolRequestId },
      select: { status: true },
    }));
    expect(status.status).toBe('pending');
  });

  it('runs approve and execute concurrently without deadlock or duplicate consumption', async () => {
    const target = await createCleanTarget('approve-execute');
    const request = await asPlatform(requester.id, () => createApprovalRequest(requester.id, {
      action: 'super_admin.status_change',
      entityType: 'user',
      entityId: target.id,
      payload: { isSuperAdmin: true },
      reason: 'approve vs execute concurrency',
    }));

    const settled = await Promise.allSettled([
      asPlatform(approver.id, () => approveApprovalRequest(request.id, approver.id)),
      asPlatform(approver.id, () => executeApprovalRequest(request.id, approver.id)),
    ]);
    assertNoDeadlock(settled);

    let current = await asPlatform(approver.id, () => prisma.approval_requests.findUnique({ where: { id: request.id } }));
    if (current.status === 'approved') {
      await asPlatform(approver.id, () => executeApprovalRequest(request.id, approver.id));
    }
    current = await asPlatform(approver.id, () => prisma.approval_requests.findUnique({ where: { id: request.id } }));
    expect(current.status).toBe('executed');

    const targetAfter = await prisma.users.findUnique({ where: { id: target.id } });
    expect(targetAfter.is_super_admin).toBe(true);

    const approvalAudits = await asPlatform(approver.id, () => prisma.audit_logs.findMany({
      where: { entity_type: 'approval_request', entity_id: request.id },
      orderBy: { id: 'asc' },
    }));
    expect(approvalAudits.filter((entry) => entry.action === 'approval_request.approved')).toHaveLength(1);
    expect(approvalAudits.filter((entry) => entry.action === 'approval_request.executed')).toHaveLength(1);

    const notifications = await asPlatform(approver.id, () => listPlatformNotifications(approver.id, { limit: 100 }));
    const notification = notifications.data.find((entry) => entry.entityType === 'approval_request' && entry.entityId === request.id);
    expect(notification).toBeTruthy();
    expect(notification.metadata.approvalStatus).toBe('resolved');
    expect(notification.readAt).not.toBeNull();
  });

  it('runs the direct Super Admin wrapper and execute concurrently without deadlock', async () => {
    const target = await createCleanTarget('wrapper-execute');
    const request = await asPlatform(requester.id, () => createApprovalRequest(requester.id, {
      action: 'super_admin.status_change',
      entityType: 'user',
      entityId: target.id,
      payload: { isSuperAdmin: true },
      reason: 'wrapper vs execute concurrency',
    }));
    await asPlatform(approver.id, () => approveApprovalRequest(request.id, approver.id));

    const settled = await Promise.allSettled([
      asPlatform(approver.id, () => updateSuperAdminStatus(target.id, true, approver.id, {
        requireApproval: true,
        approvalRequestId: request.id,
      })),
      asPlatform(approver.id, () => executeApprovalRequest(request.id, approver.id)),
    ]);
    assertNoDeadlock(settled);
    expect(settled.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((entry) => entry.status === 'rejected')).toHaveLength(1);

    const current = await asPlatform(approver.id, () => prisma.approval_requests.findUnique({ where: { id: request.id } }));
    expect(current.status).toBe('executed');

    const targetAfter = await prisma.users.findUnique({ where: { id: target.id } });
    expect(targetAfter.is_super_admin).toBe(true);

    const grants = await asPlatform(approver.id, () => prisma.audit_logs.count({
      where: { entity_type: 'user', entity_id: target.id, action: 'super_admin.granted' },
    }));
    expect(grants).toBe(1);

    const notifications = await asPlatform(approver.id, () => listPlatformNotifications(approver.id, { limit: 100 }));
    const notification = notifications.data.find((entry) => entry.entityType === 'approval_request' && entry.entityId === request.id);
    expect(notification).toBeTruthy();
    expect(notification.metadata.approvalStatus).toBe('resolved');
  });

  const createCleanTarget = async (label) => prisma.users.create({
    data: {
      full_name: `Deadlock Target ${label}`,
      email: `deadlock-target-${label}-${unique()}@cfms.local`,
      password_hash: 'not-used',
      is_active: true,
      is_super_admin: false,
      default_organization_id: null,
      primary_organization_node_id: null,
      create_date: new Date(),
      write_date: new Date(),
    },
  });
});
