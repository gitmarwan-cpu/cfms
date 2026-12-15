'use strict';

/**
 * MFA Recovery Codes Regeneration — Isolated PostgreSQL Concurrency, Atomicity & Rollback Tests
 *
 * Executed exclusively inside the isolated test container (`cfms-isolated-test-pg`, port 55432)
 * against a disposable `cfms_test_run_*` clone as the restricted `cfms_app` role.
 */

process.env.SETTINGS_ENCRYPTION_KEY ||=
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const crypto = require('node:crypto');
const { randomUUID } = require('node:crypto');
const bcrypt = require('bcryptjs');
const { PrismaClient } = require('@prisma/client');
const {
  assertTestApplicationDatabaseTarget,
  getExpectedIsolatedPostgresPort,
  getRequiredTestDatabaseTarget,
  TEST_APPLICATION_ROLE,
} = require('../src/config/testDatabaseUrl.ts');
const prisma = require('../src/prisma/client.ts').default;
const mfaService = require('../src/services/mfaService.ts');
const auditService = require('../src/services/auditService.ts');
const { encryptSecret } = require('../src/utils/encryption.ts');
const { runWithRlsContext } = require('../src/utils/rlsContext.ts');

const hashRecovery = (code) =>
  crypto.createHash('sha256').update(code.trim().toUpperCase(), 'utf8').digest('hex');

const acquireUserRowLockBarrier = async (barrierClient, monitorClient, userId) => {
  let signalLocked;
  const lockedPromise = new Promise((resolve) => {
    signalLocked = resolve;
  });
  let releaseBarrier;
  const releasePromise = new Promise((resolve) => {
    releaseBarrier = resolve;
  });
  let released = false;

  const txPromise = barrierClient.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      signalLocked();
      await releasePromise;
    },
    { maxWait: 5000, timeout: 15000 }
  );

  await lockedPromise;

  return {
    waitForBlockedWaiters: async (expectedCount) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const rows = await monitorClient.$queryRaw`
          SELECT count(*)::int AS cnt
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND pid <> pg_backend_pid()
            AND state = 'active'
            AND wait_event_type = 'Lock'
            AND query LIKE '%users%FOR UPDATE%'
        `;
        if ((rows[0]?.cnt ?? 0) >= expectedCount) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`Timed out waiting for ${expectedCount} PostgreSQL users FOR UPDATE lock waiter(s)`);
    },
    release: async () => {
      if (released) return;
      released = true;
      releaseBarrier();
      await txPromise;
    },
  };
};

describe('MFA Recovery Code Regeneration — Isolated PostgreSQL Integration', () => {
  let appTarget;
  let barrierClient;
  let monitorClient;
  let passwordHash;

  beforeAll(async () => {
    if (process.env.CFMS_TEST_ISOLATED_CLONE !== 'true') {
      throw new Error('MFA PostgreSQL integration test must run via runIsolatedPostgresTests.ts');
    }

    appTarget = getRequiredTestDatabaseTarget(process.env);
    assertTestApplicationDatabaseTarget(appTarget, process.env);

    const parsedUrl = new URL(appTarget.url);
    const expectedPort = getExpectedIsolatedPostgresPort(process.env);
    if (Number(parsedUrl.port) !== expectedPort || expectedPort === 5432) {
      throw new Error(`Refusing non-isolated PostgreSQL port: ${parsedUrl.port}`);
    }
    if (!/^cfms_test_run_/i.test(appTarget.databaseName)) {
      throw new Error(`Expected disposable cfms_test_run_* database, got ${appTarget.databaseName}`);
    }

    barrierClient = new PrismaClient({ datasources: { db: { url: appTarget.url } } });
    monitorClient = new PrismaClient({ datasources: { db: { url: appTarget.url } } });
    await Promise.all([barrierClient.$connect(), monitorClient.$connect()]);

    const [identity] = await monitorClient.$queryRaw`
      SELECT current_database() AS db, current_user AS usr
    `;
    if (
      !identity
      || identity.db !== appTarget.databaseName
      || identity.db === 'cfms_db'
      || identity.db === 'cfms_test'
      || identity.usr !== TEST_APPLICATION_ROLE
    ) {
      throw new Error(`Unexpected isolated DB identity: ${JSON.stringify(identity)}`);
    }

    passwordHash = await bcrypt.hash('StrongPass#2026!', 6);
  });

  afterAll(async () => {
    await Promise.allSettled([
      barrierClient?.$disconnect(),
      monitorClient?.$disconnect(),
      prisma.$disconnect(),
    ]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const createMfaUserWithSessions = async ({
    initialRecoveryCodes = [
      'OLD0000001',
      'OLD0000002',
      'OLD0000003',
      'OLD0000004',
      'OLD0000005',
      'OLD0000006',
      'OLD0000007',
      'OLD0000008',
    ],
    isSuperAdmin = false,
  } = {}) => {
    const now = new Date();
    const secret = mfaService.generateTotpSecret();
    const encryptedSecret = encryptSecret(secret);
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;

    const user = await prisma.users.create({
      data: {
        full_name: `MFA Test ${suffix}`,
        email: `mfa-regen-${suffix}@cfms.test`,
        password_hash: passwordHash,
        is_active: true,
        is_super_admin: isSuperAdmin,
        mfa_enabled: true,
        mfa_secret_encrypted: encryptedSecret,
        mfa_recovery_hashes: initialRecoveryCodes.map(hashRecovery),
        mfa_enrolled_at: now,
        create_date: now,
        write_date: now,
      },
    });

    const currentSessionId = randomUUID();
    const secondarySessionId = randomUUID();
    const secondaryVerifiedAt = new Date(now.getTime() - 120_000);
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);

    await prisma.user_sessions.createMany({
      data: [
        {
          id: currentSessionId,
          user_id: user.id,
          created_at: now,
          last_activity_at: now,
          expires_at: expiresAt,
          mfa_verified_at: null,
        },
        {
          id: secondarySessionId,
          user_id: user.id,
          created_at: now,
          last_activity_at: now,
          expires_at: expiresAt,
          mfa_verified_at: secondaryVerifiedAt,
        },
      ],
    });

    return {
      user,
      secret,
      encryptedSecret,
      enrolledAt: now,
      currentSessionId,
      secondarySessionId,
      secondaryVerifiedAt,
      initialRecoveryCodes,
    };
  };

  it('serializes two concurrent regeneration requests via PostgreSQL FOR UPDATE, leaves exactly one valid set, preserves TOTP & sessions, and audits safely', async () => {
    const fixture = await createMfaUserWithSessions();
    const totpCode = mfaService.generateTotpCode(fixture.secret);

    const barrier = await acquireUserRowLockBarrier(barrierClient, monitorClient, fixture.user.id);
    let results;
    try {
      const p1 = runWithRlsContext({ mode: 'auth_user', userId: fixture.user.id }, () =>
        mfaService.regenerateRecoveryCodes(fixture.user.id, fixture.currentSessionId, 'StrongPass#2026!', totpCode)
      );
      const p2 = runWithRlsContext({ mode: 'auth_user', userId: fixture.user.id }, () =>
        mfaService.regenerateRecoveryCodes(fixture.user.id, fixture.currentSessionId, 'StrongPass#2026!', totpCode)
      );

      await barrier.waitForBlockedWaiters(2);
      await barrier.release();
      results = await Promise.all([p1, p2]);
    } finally {
      await barrier.release();
    }

    const set1 = results[0].recoveryCodes;
    const set2 = results[1].recoveryCodes;
    expect(set1).toHaveLength(8);
    expect(set2).toHaveLength(8);
    expect(set1).not.toEqual(set2);

    // Exactly one set is active in PostgreSQL
    const dbUser = await prisma.users.findUnique({
      where: { id: fixture.user.id },
      select: {
        mfa_enabled: true,
        mfa_secret_encrypted: true,
        mfa_enrolled_at: true,
        mfa_recovery_hashes: true,
      },
    });
    expect(dbUser.mfa_enabled).toBe(true);
    expect(dbUser.mfa_secret_encrypted).toBe(fixture.encryptedSecret);
    expect(dbUser.mfa_enrolled_at.toISOString()).toBe(fixture.enrolledAt.toISOString());
    expect(Array.isArray(dbUser.mfa_recovery_hashes)).toBe(true);
    expect(dbUser.mfa_recovery_hashes).toHaveLength(8);

    const hashSetInDb = new Set(dbUser.mfa_recovery_hashes);
    const set1Matches = set1.every((c) => hashSetInDb.has(hashRecovery(c)));
    const set2Matches = set2.every((c) => hashSetInDb.has(hashRecovery(c)));
    expect(set1Matches !== set2Matches).toBe(true);

    const winningSet = set1Matches ? set1 : set2;
    const losingSet = set1Matches ? set2 : set1;

    // All old codes and the losing set are rejected
    for (const rejectedCode of [...fixture.initialRecoveryCodes, ...losingSet]) {
      await expect(
        runWithRlsContext({ mode: 'auth_user', userId: fixture.user.id }, () =>
          mfaService.verifyUserMfaCode(fixture.user.id, rejectedCode)
        )
      ).rejects.toMatchObject({ statusCode: 401, details: { code: 'MFA_INVALID_CODE' } });
    }

    // Winning set codes each work once and are consumed atomically
    for (const winningCode of winningSet) {
      const ok = await runWithRlsContext({ mode: 'auth_user', userId: fixture.user.id }, () =>
        mfaService.verifyUserMfaCode(fixture.user.id, winningCode)
      );
      expect(ok).toEqual({ method: 'recovery' });
      await expect(
        runWithRlsContext({ mode: 'auth_user', userId: fixture.user.id }, () =>
          mfaService.verifyUserMfaCode(fixture.user.id, winningCode)
        )
      ).rejects.toMatchObject({ statusCode: 401, details: { code: 'MFA_INVALID_CODE' } });
    }

    // Active sessions & secondary mfa_verified_at remain intact
    const sessions = await prisma.user_sessions.findMany({
      where: { user_id: fixture.user.id },
      select: { id: true, revoked_at: true, mfa_verified_at: true },
    });
    expect(sessions).toHaveLength(2);
    for (const sess of sessions) {
      expect(sess.revoked_at).toBeNull();
    }
    const secondary = sessions.find((s) => s.id === fixture.secondarySessionId);
    expect(secondary.mfa_verified_at.toISOString()).toBe(fixture.secondaryVerifiedAt.toISOString());

    // Audit records exist (readable via platform_admin RLS for organization_id IS NULL) and contain zero secret values
    const audits = await runWithRlsContext({ mode: 'platform_admin' }, () =>
      prisma.audit_logs.findMany({
        where: { actor_user_id: fixture.user.id, action: 'auth.mfa.recovery_codes_regenerated' },
        orderBy: { id: 'asc' },
      })
    );
    expect(audits).toHaveLength(2);
    expect(audits[0].metadata).toMatchObject({ generatedCount: 8, previousRemainingCount: 8 });
    expect(audits[1].metadata).toMatchObject({ generatedCount: 8, previousRemainingCount: 8 });
    const serializedAudits = JSON.stringify(audits);
    expect(serializedAudits).not.toContain('StrongPass#2026!');
    expect(serializedAudits).not.toContain(fixture.secret);
    expect(serializedAudits).not.toContain(totpCode);
    for (const code of [...fixture.initialRecoveryCodes, ...set1, ...set2]) {
      expect(serializedAudits).not.toContain(code);
      expect(serializedAudits).not.toContain(hashRecovery(code));
    }
  });

  it('rolls back users.mfa_recovery_hashes in PostgreSQL when an error occurs after update and before commit', async () => {
    const fixture = await createMfaUserWithSessions();
    const expectedOldHashes = fixture.initialRecoveryCodes.map(hashRecovery);
    const totpCode = mfaService.generateTotpCode(fixture.secret);

    // Trigger a real PostgreSQL constraint/RLS error on tx inside recordAuditEvent AFTER tx.users.update ran
    const spy = jest.spyOn(auditService, 'recordAuditEvent').mockImplementationOnce(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO audit_logs (organization_id, actor_user_id, action, entity_type, entity_id, created_at)
        VALUES (NULL, -999999, 'auth.mfa.recovery_codes_regenerated', 'user', ${fixture.user.id}, NOW())
      `;
      return null;
    });

    await expect(
      runWithRlsContext({ mode: 'auth_user', userId: fixture.user.id }, () =>
        mfaService.regenerateRecoveryCodes(fixture.user.id, fixture.currentSessionId, 'StrongPass#2026!', totpCode)
      )
    ).rejects.toThrow();

    expect(spy).toHaveBeenCalledTimes(1);

    const dbUser = await prisma.users.findUnique({
      where: { id: fixture.user.id },
      select: { mfa_recovery_hashes: true, mfa_secret_encrypted: true, mfa_enabled: true },
    });
    expect(dbUser.mfa_recovery_hashes).toEqual(expectedOldHashes);
    expect(dbUser.mfa_secret_encrypted).toBe(fixture.encryptedSecret);
    expect(dbUser.mfa_enabled).toBe(true);
  });

  it('serializes cleanly against concurrent recovery code consumption without deadlocks or dual-validity', async () => {
    const fixture = await createMfaUserWithSessions();
    const totpCode = mfaService.generateTotpCode(fixture.secret);
    const oldCodeToConsume = fixture.initialRecoveryCodes[0];

    const barrier = await acquireUserRowLockBarrier(barrierClient, monitorClient, fixture.user.id);
    let regenPromise;
    let consumePromise;
    try {
      regenPromise = runWithRlsContext({ mode: 'auth_user', userId: fixture.user.id }, () =>
        mfaService.regenerateRecoveryCodes(fixture.user.id, fixture.currentSessionId, 'StrongPass#2026!', totpCode)
      );
      await barrier.waitForBlockedWaiters(1);

      consumePromise = runWithRlsContext({ mode: 'auth_user', userId: fixture.user.id }, () =>
        mfaService.verifyUserMfaCode(fixture.user.id, oldCodeToConsume)
      );
      await barrier.waitForBlockedWaiters(2);

      await barrier.release();
    } finally {
      await barrier.release();
    }

    const [regenOutcome, consumeOutcome] = await Promise.allSettled([regenPromise, consumePromise]);
    expect(regenOutcome.status).toBe('fulfilled');

    const newCodes = regenOutcome.value.recoveryCodes;
    expect(newCodes).toHaveLength(8);

    // Regardless of which lock waiter PostgreSQL woke first:
    // - If regenerate ran first, consume failed with 401 MFA_INVALID_CODE and 8 new codes remain in DB.
    // - If consume ran first, consume succeeded (remaining=7), then regenerate replaced all 7 with 8 new codes.
    const dbUser = await prisma.users.findUnique({
      where: { id: fixture.user.id },
      select: { mfa_recovery_hashes: true },
    });
    expect(dbUser.mfa_recovery_hashes).toEqual(newCodes.map(hashRecovery));

    if (consumeOutcome.status === 'rejected') {
      expect(consumeOutcome.reason).toMatchObject({
        statusCode: 401,
        details: { code: 'MFA_INVALID_CODE' },
      });
    } else {
      expect(consumeOutcome.value).toEqual({ method: 'recovery' });
      const audits = await runWithRlsContext({ mode: 'platform_admin' }, () =>
        prisma.audit_logs.findMany({
          where: { actor_user_id: fixture.user.id, action: 'auth.mfa.recovery_codes_regenerated' },
        })
      );
      expect(audits[0].metadata.previousRemainingCount).toBe(7);
    }

    // Old codes are never valid after regeneration completes
    for (const oldCode of fixture.initialRecoveryCodes) {
      await expect(
        runWithRlsContext({ mode: 'auth_user', userId: fixture.user.id }, () =>
          mfaService.verifyUserMfaCode(fixture.user.id, oldCode)
        )
      ).rejects.toMatchObject({ statusCode: 401, details: { code: 'MFA_INVALID_CODE' } });
    }
  });

  it('serializes cleanly against concurrent disableTotp without deadlocks or orphaned recovery codes', async () => {
    const fixture = await createMfaUserWithSessions();
    const totpCode = mfaService.generateTotpCode(fixture.secret);

    const barrier = await acquireUserRowLockBarrier(barrierClient, monitorClient, fixture.user.id);
    let disablePromise;
    let regenPromise;
    try {
      disablePromise = runWithRlsContext({ mode: 'auth_user', userId: fixture.user.id }, () =>
        mfaService.disableTotp(fixture.user.id, 'StrongPass#2026!', totpCode)
      );
      await barrier.waitForBlockedWaiters(1);

      regenPromise = runWithRlsContext({ mode: 'auth_user', userId: fixture.user.id }, () =>
        mfaService.regenerateRecoveryCodes(fixture.user.id, fixture.currentSessionId, 'StrongPass#2026!', totpCode)
      );
      await barrier.waitForBlockedWaiters(2);

      await barrier.release();
    } finally {
      await barrier.release();
    }

    const [disableOutcome, regenOutcome] = await Promise.allSettled([disablePromise, regenPromise]);
    expect(disableOutcome.status).toBe('fulfilled');

    const dbUser = await prisma.users.findUnique({
      where: { id: fixture.user.id },
      select: { mfa_enabled: true, mfa_secret_encrypted: true, mfa_recovery_hashes: true },
    });
    expect(dbUser.mfa_enabled).toBe(false);
    expect(dbUser.mfa_secret_encrypted).toBeNull();
    expect(dbUser.mfa_recovery_hashes).toEqual([]);

    if (regenOutcome.status === 'rejected') {
      // disableTotp committed first: regenerate aborted cleanly
      expect([401, 403]).toContain(regenOutcome.reason.statusCode);
    } else {
      // regenerate committed first, then disableTotp cleared all codes and sessions anyway
      expect(regenOutcome.value.recoveryCodes).toHaveLength(8);
    }
  });
});
