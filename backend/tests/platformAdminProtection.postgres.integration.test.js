'use strict';

/**
 * WP-02 / WP-04A.3 — Deterministic PostgreSQL Integration & Concurrency Tests for Protected Super Administrator Invariant.
 *
 * Discovered by jest.postgres.integration.config.js (**\/*.postgres.integration.test.js).
 * Requires live PostgreSQL test database credentials configured via:
 * - CFMS_TEST_DATABASE_URL (cfms_app role on cfms_test)
 * - CFMS_TEST_ADMIN_DATABASE_URL (separate non-owner/non-postgres admin role on cfms_test)
 *
 * Covers:
 * - WP-04A.3: Deterministic PostgreSQL barrier safety (PostgresLockBarrier, pg_blocking_pids correlation,
 *             pg_terminate_backend + disappearance verification, circuit breaker, teardown disarm).
 * - WP-02:    Real PostgreSQL enforcement of users.is_super_admin isolation triggers & CHECK constraints,
 *             tenant membership/role/override/deactivation rejection, concurrent promotion vs tenant-binding
 *             races, last active Super Admin protection under concurrent demotion/deactivation, and
 *             advisory-lock ordering, rollback, and deadlock safety.
 */

const { PrismaClient } = require('@prisma/client');
const setup = require('./setup');
const {
  prisma,
  createUserWithRole: createBaseUserWithRole,
  createOrganization: createBaseOrganization,
} = setup;
const {
  FixtureCleanupBlockedError,
  createPlatformAdminFixtureRegistry,
} = require('./platformAdminFixtureRegistry');
const {
  ISOLATED_TEST_RUN_DB_PATTERN,
  getRequiredTestDatabaseTarget,
  getOptionalTestAdminDatabaseTarget,
  TEST_APPLICATION_ROLE,
  SCHEMA_OWNER_ROLE,
  POSTGRES_ROLE,
} = require('../src/config/testDatabaseUrl.ts');
const {
  SUPER_ADMIN_INVARIANT_LOCK_KEY,
  countActiveSuperAdmins,
  lockSuperAdminInvariant,
  assertCanDeleteUser,
} = require('../src/services/superAdminInvariant.ts');
const {
  updateSuperAdminStatus,
  deactivateUser: platformDeactivateUser,
  revokePlatformRole,
} = require('../src/services/platformUserService.ts');
const { addMembership } = require('../src/services/membershipService.ts');
const { assignRole } = require('../src/services/userRoleService.ts');
const { setUserPermissionOverride } = require('../src/services/userPermissionService.ts');
const { deactivateUser: tenantDeactivateUser } = require('../src/services/userAdminService.ts');
const { runWithRlsContext } = require('../src/utils/rlsContext.ts');

const asPlatform = (actorUserId, fn) => runWithRlsContext(
  { mode: 'platform_admin', ...(actorUserId ? { userId: actorUserId } : {}) },
  fn
);
const asTenant = (organizationId, actorUserId, fn) => runWithRlsContext(
  { mode: 'tenant', organizationId, ...(actorUserId ? { userId: actorUserId } : {}) },
  fn
);

const timestamp = () => new Date();
const unique = () => `${Date.now()}-${Math.floor(Math.random() * 100000)}`;

const getDatabaseUrl = () => getRequiredTestDatabaseUrl();

// Persistent suite-level failure latches
let activeBarrier = null;
let suiteFailureFatal = null;

/**
 * Deterministic PostgreSQL Lock Barrier
 * Encapsulates the entire lifecycle of an interactive transaction holding
 * the platform_admin role row lock FOR UPDATE on barrierClient.
 */
class PostgresLockBarrier {
  constructor({ barrierClient, monitorClient }) {
    this.barrierClient = barrierClient;
    this.monitorClient = monitorClient;
    this.state = 'initial'; // 'initial' | 'acquiring' | 'held' | 'releasing' | 'released' | 'terminating' | 'verified_dead' | 'failed'
    this.pid = null;
    this.pidDiscovered = false;
    this.lockQueryAttempted = false;
    this.lockQueryAcquired = false;
    this.txSettled = false;
    this.txSuccess = false;
    this.txError = null;
    this.recoveryAttempted = false;
    this.recoveryError = null;
    this.terminationSuccess = false;
    this.disappearanceVerified = false;
    this.teardownPermitted = false;
    this.signalRelease = null;
    this.signalAcquired = null;
    this.signalAcquisitionFailed = null;
    this.txPromise = null;
    this.releasePromise = null;
  }

  /**
   * Acquire the platform_admin lock inside an interactive transaction on barrierClient.
   */
  async acquire() {
    if (this.state !== 'initial') {
      throw new Error(`[BarrierAcquisitionError] Cannot acquire barrier in state: ${this.state}`);
    }

    this.state = 'acquiring';

    let acquiredSettled = false;

    const acquisitionPromise = new Promise((resolve, reject) => {
      this.signalAcquired = () => {
        if (!acquiredSettled) {
          acquiredSettled = true;
          resolve(this);
        }
      };
      this.signalAcquisitionFailed = (err) => {
        if (!acquiredSettled) {
          acquiredSettled = true;
          reject(err);
        }
      };
    });

    const releasePromise = new Promise((resolve) => {
      this.signalRelease = resolve;
    });

    // Start interactive transaction
    this.txPromise = this.barrierClient.$transaction(async (tx) => {
      // 1. Capture pg_backend_pid
      try {
        const [pidRow] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`;
        this.pid = Number(pidRow.pid);
        this.pidDiscovered = true;
      } catch (err) {
        this.state = 'failed';
        this.txError = err;
        this.signalAcquisitionFailed(err);
        throw err;
      }

      // 2. Attempt exact production Level 1 Super Admin invariant advisory lock
      try {
        this.lockQueryAttempted = true;
        await tx.$queryRaw`
          SELECT pg_advisory_xact_lock(${SUPER_ADMIN_INVARIANT_LOCK_KEY})::text
        `;
        this.lockQueryAcquired = true;
        this.state = 'held';
        this.signalAcquired();
      } catch (err) {
        this.state = 'failed';
        this.txError = err;
        this.signalAcquisitionFailed(err);
        throw err;
      }

      // 3. Await release signal to hold lock until scenario completion
      await releasePromise;
    }, {
      timeout: 30000,
      maxWait: 10000,
    });

    // Explicit settlement and outcome tracking on txPromise.
    // Sole legitimate location where this.txSettled = true is assigned.
    this.txPromise
      .then(() => {
        this.txSettled = true;
        this.txSuccess = true;
        if (this.state === 'releasing') {
          this.state = 'released';
        }
      })
      .catch((err) => {
        this.txSettled = true;
        this.txSuccess = false;
        if (!this.txError) {
          this.txError = err;
        }
        if (this.state === 'acquiring' || this.state === 'initial') {
          this.state = 'failed';
          this.signalAcquisitionFailed(err);
        } else if (this.state === 'held' || this.state === 'releasing') {
          this.state = 'failed';
        }
      });

    await acquisitionPromise;
    return this;
  }

  /**
   * Safe, idempotent release of the barrier transaction with concurrent caller coalescing.
   */
  async release() {
    if (this.state === 'released' || this.state === 'verified_dead') {
      return;
    }

    // Coalesce concurrent release callers onto the existing in-flight release operation
    if (this.state === 'releasing' && this.releasePromise) {
      return await this.releasePromise;
    }

    if (this.state !== 'held') {
      throw new Error(`[BarrierReleaseError] Cannot release barrier in state '${this.state}' (PID: ${this.pid})`);
    }

    this.state = 'releasing';

    this.releasePromise = (async () => {
      if (this.signalRelease) {
        const signal = this.signalRelease;
        this.signalRelease = null;
        signal();
      }

      try {
        await this.txPromise;
        this.state = 'released';
      } catch (err) {
        this.state = 'failed';
        throw err;
      }
    })();

    return await this.releasePromise;
  }

  /**
   * Bounded observation of actual txPromise settlement.
   * Does NOT fabricate settlement on timeout.
   */
  async waitForTxSettlement({ timeoutMs = 5000 } = {}) {
    if (this.txSettled || !this.txPromise) {
      return;
    }

    let timer;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });

    try {
      await Promise.race([
        this.txPromise.catch(() => {}),
        timeoutPromise,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Terminate and positively verify disappearance of the backend session via monitorClient.
   * verified_dead represents verified backend disappearance only; it does not fabricate tx settlement.
   */
  async recover({ timeoutMs = 5000, pollIntervalMs = 50 } = {}) {
    this.recoveryAttempted = true;

    if (this.state === 'verified_dead') {
      return;
    }

    if (!this.pid) {
      if (!this.lockQueryAttempted && this.txSettled) {
        // Condition C: safe failure before mutex query attempt
        return;
      }
      const err = new Error(
        `[BarrierRecoveryError] Cannot recover barrier: PID is unknown and lock query was attempted (state: ${this.state})`
      );
      this.recoveryError = err;
      throw err;
    }

    this.state = 'terminating';

    // Unblock transaction callback if waiting
    if (this.signalRelease) {
      try {
        const signal = this.signalRelease;
        this.signalRelease = null;
        signal();
      } catch (_) {}
    }

    // 1. Issue pg_terminate_backend via monitorClient
    try {
      const rows = await this.monitorClient.$queryRaw`
        SELECT pg_terminate_backend(${this.pid}::int) AS terminated
      `;
      this.terminationSuccess = rows && rows[0] && rows[0].terminated === true;
    } catch (err) {
      this.terminationSuccess = false;
      this.recoveryError = err;
    }

    // 2. Positive verification of backend disappearance via pg_stat_activity
    const startTime = Date.now();
    let lastCheckError = null;
    let backendStillVisible = true;
    let lastSeenState = null;

    while (Date.now() - startTime < timeoutMs) {
      try {
        const activeRows = await this.monitorClient.$queryRaw`
          SELECT pid, state, wait_event_type, wait_event, query
          FROM pg_stat_activity
          WHERE pid = ${this.pid}::int
        `;

        if (!activeRows || activeRows.length === 0) {
          backendStillVisible = false;
          break;
        }

        lastSeenState = activeRows[0];
        lastCheckError = null;
      } catch (checkErr) {
        // Monitoring errors must NOT be interpreted as evidence that the backend disappeared!
        lastCheckError = checkErr;
      }

      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    if (lastCheckError && backendStillVisible) {
      const err = new Error(
        `[BarrierRecoveryError] PostgreSQL monitoring query failed during disappearance verification for PID ${this.pid}: ${lastCheckError.message}`
      );
      err.cause = lastCheckError;
      this.recoveryError = err;
      this.state = 'failed';
      throw err;
    }

    if (backendStillVisible) {
      const err = new Error(
        `[BarrierRecoveryError] Backend PID ${this.pid} remained active in PostgreSQL after ${timeoutMs}ms (last state: ${JSON.stringify(lastSeenState)})`
      );
      this.recoveryError = err;
      this.state = 'failed';
      throw err;
    }

    // Positive confirmation: backend PID has disappeared from pg_stat_activity
    this.disappearanceVerified = true;
    this.state = 'verified_dead';

    // Bounded observation of actual txPromise settlement after backend disappearance.
    // If txPromise does not settle within timeoutMs, this.txSettled remains false.
    if (!this.txSettled && this.txPromise) {
      await this.waitForTxSettlement({ timeoutMs: 5000 });
    }
  }

  /**
   * Enforce that teardown is permitted under Condition A, Condition B, or Condition C.
   */
  assertTeardownPermitted() {
    // Condition A — Normal transaction completion
    const conditionA = (
      this.state === 'released' &&
      this.txSuccess === true &&
      this.txSettled === true
    );

    // Condition B — Verified backend termination
    const conditionB = (
      typeof this.pid === 'number' &&
      this.pid > 0 &&
      this.disappearanceVerified === true &&
      this.state === 'verified_dead' &&
      this.txSettled === true
    );

    // Condition C — Failure before lock-query attempt
    const conditionC = (
      this.pid === null &&
      this.lockQueryAttempted === false &&
      this.txSettled === true
    );

    if (conditionA) {
      this.teardownPermitted = true;
      return { condition: 'A', description: 'Normal transaction completion' };
    }
    if (conditionB) {
      this.teardownPermitted = true;
      return { condition: 'B', description: 'Verified backend termination' };
    }
    if (conditionC) {
      this.teardownPermitted = true;
      return { condition: 'C', description: 'Failure before lock-query attempt' };
    }

    const diagnostic = {
      state: this.state,
      pid: this.pid,
      pidDiscovered: this.pidDiscovered,
      lockQueryAttempted: this.lockQueryAttempted,
      lockQueryAcquired: this.lockQueryAcquired,
      txSettled: this.txSettled,
      txSuccess: this.txSuccess,
      txError: this.txError ? this.txError.message : null,
      recoveryAttempted: this.recoveryAttempted,
      recoveryError: this.recoveryError ? this.recoveryError.message : null,
      terminationSuccess: this.terminationSuccess,
      disappearanceVerified: this.disappearanceVerified,
    };

    throw new Error(
      `[TeardownInvariantViolation] Database teardown is NOT permitted. Barrier state fails all safety conditions: ${JSON.stringify(diagnostic, null, 2)}`
    );
  }

  /**
   * Full teardown pipeline: release, recover if needed, observe tx settlement, and assert teardown permission.
   */
  async safeTeardown() {
    if (this.teardownPermitted) {
      return;
    }

    let caughtError = null;

    if (this.state === 'held' || this.state === 'releasing') {
      try {
        await this.release();
      } catch (relErr) {
        caughtError = relErr;
      }
    }

    if (this.state !== 'released' || !this.txSuccess) {
      if (this.pid && this.state !== 'verified_dead') {
        try {
          await this.recover();
        } catch (recErr) {
          if (!caughtError) {
            caughtError = recErr;
          }
        }
      }
    }

    // Ensure txPromise settlement has been observed (e.g. for Condition B or Condition C)
    if (!this.txSettled && this.txPromise) {
      await this.waitForTxSettlement({ timeoutMs: 5000 });
    }

    try {
      this.assertTeardownPermitted();
      if (activeBarrier === this) {
        activeBarrier = null;
      }
    } catch (invErr) {
      if (caughtError) {
        invErr.cause = caughtError;
      }
      if (!suiteFailureFatal) {
        suiteFailureFatal = invErr;
      }
      throw invErr;
    }
  }
}

describe('WP-02 / WP-04A.3 — PostgreSQL Concurrency & Super Admin Invariant Verification', () => {
  const fixtureRegistry = createPlatformAdminFixtureRegistry();
  let platformAdminRole;
  let staffRole;
  let samplePermission;
  let clientA;
  let clientB;
  let barrierClient;
  let monitorClient;
  let cleanupClient;

  beforeAll(async () => {
    [platformAdminRole, staffRole, samplePermission] = await Promise.all([
      prisma.roles.findFirst({ where: { code: 'platform_admin', scope: 'platform' } }),
      prisma.roles.findFirst({ where: { code: 'staff', scope: 'tenant' } }),
      prisma.permissions.findFirst({ where: { module: { not: 'platform' } } }),
    ]);
    if (!platformAdminRole) {
      throw new Error('platform_admin role must exist in PostgreSQL before integration test execution');
    }
    if (!staffRole || !samplePermission) {
      throw new Error('staff role and tenant permission must exist in PostgreSQL before integration test execution');
    }

    const appTarget = getRequiredTestDatabaseTarget(process.env);
    const url = appTarget.url;
    const cleanupTarget = getOptionalTestAdminDatabaseTarget(process.env);
    if (!cleanupTarget) {
      throw new Error('CFMS_TEST_ADMIN_DATABASE_URL is required for isolated integration fixture cleanup');
    }

    clientA = new PrismaClient({ datasources: { db: { url } } });
    clientB = new PrismaClient({ datasources: { db: { url } } });
    barrierClient = new PrismaClient({ datasources: { db: { url } } });
    monitorClient = new PrismaClient({ datasources: { db: { url } } });
    cleanupClient = new PrismaClient({ datasources: { db: { url: cleanupTarget.url } } });

    await Promise.all([
      clientA.$connect(),
      clientB.$connect(),
      barrierClient.$connect(),
      monitorClient.$connect(),
      cleanupClient.$connect(),
    ]);

    const identities = await Promise.all([
      clientA.$queryRaw`SELECT current_database() AS db, current_user AS usr`,
      clientB.$queryRaw`SELECT current_database() AS db, current_user AS usr`,
      barrierClient.$queryRaw`SELECT current_database() AS db, current_user AS usr`,
      monitorClient.$queryRaw`SELECT current_database() AS db, current_user AS usr`,
    ]);
    for (const [row] of identities) {
      if (!row || row.db === 'cfms_db' || row.db !== appTarget.databaseName || row.usr !== TEST_APPLICATION_ROLE) {
        throw new Error(`Expected ${appTarget.databaseName} / ${TEST_APPLICATION_ROLE} connection, got ${JSON.stringify(row)}`);
      }
    }

    const [cleanupIdentity] = await cleanupClient.$queryRaw`SELECT current_database() AS db, current_user AS usr`;
    if (
      !cleanupIdentity
      || cleanupIdentity.db === 'cfms_db'
      || cleanupIdentity.db !== cleanupTarget.databaseName
      || [TEST_APPLICATION_ROLE, SCHEMA_OWNER_ROLE, POSTGRES_ROLE].includes(cleanupIdentity.usr)
    ) {
      throw new Error(`Invalid cleanup database identity: ${JSON.stringify(cleanupIdentity)}`);
    }
  });

  beforeEach(() => {
    if (suiteFailureFatal) {
      throw new Error(
        `[CircuitBreaker] Execution halted due to previous unrecoverable barrier failure: ${suiteFailureFatal.message || suiteFailureFatal}`
      );
    }
  });

  afterEach(async () => {
    if (activeBarrier) {
      try {
        await activeBarrier.safeTeardown();
      } catch (err) {
        if (!suiteFailureFatal) {
          suiteFailureFatal = err;
        }
        throw err;
      }
    }
  });

  afterAll(async () => {
    let finalTeardownError = null;

    // 1. Attempt recovery for any active unresolved barrier while monitorClient is connected
    if (activeBarrier) {
      try {
        await activeBarrier.safeTeardown();
      } catch (err) {
        finalTeardownError = err;
        if (!suiteFailureFatal) {
          suiteFailureFatal = err;
        }
      }
    }

    // 2. Check if barrier safety remains unresolved
    const barrierUnresolved = (activeBarrier !== null) || (finalTeardownError !== null);

    if (barrierUnresolved) {
      // Disarm global fixture cleanup if barrier safety cannot be verified
      const harness = setup.fixtureHarness;
      if (harness) {
        harness.cleaned = true;
        if (typeof harness.cleanup === 'function' && !harness._originalCleanupRef) {
          harness._originalCleanupRef = harness.cleanup;
          harness.cleanup = async () => {
            throw new Error(
              '[FixtureCleanupRefusal] Global fixture cleanup is refused because a PostgreSQL barrier remains unresolved.'
            );
          };
        }
      }
    }

    let fixtureCleanupError = null;
    if (!barrierUnresolved && cleanupClient) {
      try {
        await fixtureRegistry.cleanup({
          applicationClient: prisma,
          cleanupClient,
        });
      } catch (err) {
        fixtureCleanupError = err;
      }
    }

    // Disconnect clients only after recovery, verification, and owned fixture cleanup complete.
    // Client disconnection is resource shutdown, not proof of server-side lock release.
    await Promise.allSettled([
      clientA?.$disconnect(),
      clientB?.$disconnect(),
      barrierClient?.$disconnect(),
      monitorClient?.$disconnect(),
      cleanupClient?.$disconnect(),
    ]);

    if (barrierUnresolved) {
      const barrierDetails = activeBarrier
        ? {
            state: activeBarrier.state,
            pid: activeBarrier.pid,
            txSettled: activeBarrier.txSettled,
            txSuccess: activeBarrier.txSuccess,
            disappearanceVerified: activeBarrier.disappearanceVerified,
          }
        : 'unknown';

      const teardownMsg = `[AfterAllBarrierSafetyFailure] PostgreSQL barrier remains unresolved at suite teardown: ${JSON.stringify(barrierDetails)}. Global fixture cleanup was disarmed to protect database integrity.`;
      const teardownErr = new Error(teardownMsg);
      if (finalTeardownError) teardownErr.cause = finalTeardownError;
      throw teardownErr;
    }

    // If recovery succeeded but there was an earlier fatal failure in the suite, report the earlier failure accurately
    if (suiteFailureFatal) {
      throw suiteFailureFatal;
    }

    if (fixtureCleanupError) {
      const isIsolatedDisposableClone = process.env.CFMS_TEST_ISOLATED_CLONE === 'true'
        && ISOLATED_TEST_RUN_DB_PATTERN.test(getRequiredTestDatabaseTarget(process.env).databaseName);
      if (
        isIsolatedDisposableClone
        && (fixtureCleanupError instanceof FixtureCleanupBlockedError || fixtureCleanupError?.code === 'AUDIT_LOG_CLEANUP_BLOCKED')
      ) {
        // Expected fail-closed behavior under append-only audit_logs protection:
        // unblocked rows were deleted cleanly while audit-pinned users/orgs were preserved
        // without bypassing RLS or triggers; full audit disposal follows via DROP DATABASE.
        console.info(`[IsolatedCloneAuditDisposal] ${fixtureCleanupError.message}`);
        return;
      }
      throw fixtureCleanupError;
    }
  });

  const createOrganization = async (overrides = {}) => {
    const org = await createBaseOrganization(overrides);
    return fixtureRegistry.registerOrganization(org);
  };

  const createUserWithRole = async (options, rawPassword) => {
    const created = await createBaseUserWithRole(options, rawPassword);
    fixtureRegistry.registerUser(created.user);
    await asTenant(created.organizationId, null, async () => {
      const [uoRows, urRows] = await Promise.all([
        prisma.user_organizations.findMany({
          where: { user_id: created.user.id, organization_id: created.organizationId },
          select: { id: true },
        }),
        prisma.user_roles.findMany({
          where: { user_id: created.user.id, organization_id: created.organizationId },
          select: { id: true },
        }),
      ]);
      for (const row of uoRows) fixtureRegistry.registerUserOrganization(row);
      for (const row of urRows) fixtureRegistry.registerUserRole(row);
    });
    return created;
  };

  // Helper to create an active dedicated Super Administrator (is_super_admin = true)
  const makeSuperAdmin = async (label) => {
    const user = fixtureRegistry.registerUser(await prisma.users.create({
      data: {
        full_name: `Super Admin ${label}`,
        email: `super-admin-${label}-${unique()}@cfms.local`,
        password_hash: 'not-used',
        is_active: true,
        is_super_admin: true,
        default_organization_id: null,
        primary_organization_node_id: null,
        create_date: timestamp(),
        write_date: timestamp(),
      },
    }));
    return { user };
  };

  // Helper to create an ordinary platform_admin role holder (is_super_admin = false)
  const makeOrdinaryPlatformAdmin = async (label) => {
    const user = fixtureRegistry.registerUser(await prisma.users.create({
      data: {
        full_name: `Ordinary Platform Admin ${label}`,
        email: `platform-admin-${label}-${unique()}@cfms.local`,
        password_hash: 'not-used',
        is_active: true,
        is_super_admin: false,
        create_date: timestamp(),
        write_date: timestamp(),
      },
    }));
    const assignment = fixtureRegistry.registerUserPlatformRole(await prisma.user_platform_roles.create({
      data: {
        user_id: user.id,
        role_id: platformAdminRole.id,
        create_date: timestamp(),
        write_date: timestamp(),
      },
    }));
    return { user, assignment };
  };

  // Helper to create an unprivileged active user with zero tenant bindings
  const makeCleanUser = async (label) => fixtureRegistry.registerUser(await prisma.users.create({
    data: {
      full_name: `Clean User ${label}`,
      email: `clean-user-${label}-${unique()}@cfms.local`,
      password_hash: 'not-used',
      is_active: true,
      is_super_admin: false,
      default_organization_id: null,
      primary_organization_node_id: null,
      create_date: timestamp(),
      write_date: timestamp(),
    },
  }));

  // Snapshots pre-existing active Super Administrators before isolation and ensures ONLY keepIds remain active.
  const isolateActiveSuperAdmins = async (keepIds) =>
    fixtureRegistry.snapshotAndIsolateSuperAdmins(prisma, keepIds, timestamp);

  // Helper to establish a managed barrier holding the Level 1 Super Admin advisory lock via barrierClient
  const holdSuperAdminLockBarrier = async () => {
    if (suiteFailureFatal) {
      throw new Error(
        `[CircuitBreaker] Cannot acquire barrier: suite has entered fatal failure state: ${suiteFailureFatal.message || suiteFailureFatal}`
      );
    }

    if (activeBarrier) {
      throw new Error(
        `[BarrierConcurrencyError] Cannot acquire new barrier while an active barrier (PID: ${activeBarrier.pid}, state: ${activeBarrier.state}) is already registered`
      );
    }

    const barrier = new PostgresLockBarrier({ barrierClient, monitorClient });
    activeBarrier = barrier;

    try {
      await barrier.acquire();
      return barrier;
    } catch (err) {
      // Acquisition failed. Attempt teardown recovery before reporting acquisition failure.
      try {
        await barrier.safeTeardown();
      } catch (teardownErr) {
        teardownErr.acquisitionError = err;
        throw teardownErr;
      }
      throw err;
    }
  };

  // Helper to safely tear down a scenario barrier while preserving scenario errors
  const safeScenarioTeardown = async (barrier, scenarioError) => {
    if (!barrier) return;
    try {
      await barrier.safeTeardown();
    } catch (teardownErr) {
      if (scenarioError) {
        teardownErr.scenarioError = scenarioError;
        teardownErr.message = `${teardownErr.message}\n[Original Scenario Error]: ${scenarioError.stack || scenarioError.message || scenarioError}`;
      }
      throw teardownErr;
    }
  };

  // Helper to verify that expected backend sessions are blocked in PostgreSQL by a specific blocking PID
  const waitForBlockedSessions = async ({
    blockingPid,
    expectedCount = 1,
    timeoutMs = 5000,
    pollIntervalMs = 50,
    expectedQuerySubstring = 'pg_advisory_xact_lock',
  }) => {
    const startTime = Date.now();
    let lastDiagnostic = null;

    while (Date.now() - startTime < timeoutMs) {
      const sessions = await monitorClient.$queryRaw`
        SELECT
          blocked.pid AS blocked_pid,
          blocked.query AS blocked_query,
          blocked.wait_event_type,
          blocked.wait_event,
          blocked.state,
          pg_blocking_pids(blocked.pid) AS blocking_pids
        FROM pg_stat_activity blocked
        WHERE blocked.wait_event_type = 'Lock'
          AND array_position(pg_blocking_pids(blocked.pid), ${blockingPid}::int) IS NOT NULL
      `;

      const matchingSessions = expectedQuerySubstring
        ? sessions.filter((s) => s.blocked_query && s.blocked_query.includes(expectedQuerySubstring))
        : sessions;

      lastDiagnostic = {
        elapsedMs: Date.now() - startTime,
        blockingPid,
        expectedCount,
        foundTotalBlocked: sessions.length,
        matchingCount: matchingSessions.length,
        matchingSessions: matchingSessions.map((s) => ({
          pid: Number(s.blocked_pid),
          query: s.blocked_query ? s.blocked_query.slice(0, 100) : null,
          waitEvent: `${s.wait_event_type}:${s.wait_event}`,
          blockingPids: Array.isArray(s.blocking_pids) ? s.blocking_pids.map(Number) : [],
        })),
      };

      if (matchingSessions.length >= expectedCount) {
        const pids = new Set(matchingSessions.map((s) => Number(s.blocked_pid)));
        if (pids.size >= expectedCount) {
          return matchingSessions.map((s) => ({
            pid: Number(s.blocked_pid),
            query: s.blocked_query,
            waitEventType: s.wait_event_type,
            waitEvent: s.wait_event,
            blockingPids: Array.isArray(s.blocking_pids) ? s.blocking_pids.map(Number) : [],
          }));
        }
      }

      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    throw new Error(
      `[LockContentionTimeout] Expected ${expectedCount} session(s) blocked by PID ${blockingPid} ` +
      `within ${timeoutMs}ms. Last diagnostic: ${JSON.stringify(lastDiagnostic, null, 2)}`
    );
  };

  // -------------------------------------------------------------------------
  // Scenario 1: Mutual concurrent deactivation of two Super Administrators
  // -------------------------------------------------------------------------
  it('prevents mutual concurrent deactivation from reducing active Super Admin count to zero', async () => {
    const sa1 = await makeSuperAdmin('deact-1');
    await isolateActiveSuperAdmins([sa1.user.id]);
    const sa2 = await makeSuperAdmin('deact-2');

    let barrier = null;
    let scenarioError = null;

    try {
      barrier = await holdSuperAdminLockBarrier();

      const p1 = asPlatform(sa1.user.id, () => platformDeactivateUser(sa2.user.id, sa1.user.id));
      const p2 = asPlatform(sa2.user.id, () => platformDeactivateUser(sa1.user.id, sa2.user.id));

      const blockedSessions = await waitForBlockedSessions({
        blockingPid: barrier.pid,
        expectedCount: 2,
      });

      expect(blockedSessions).toHaveLength(2);
      const pids = blockedSessions.map((s) => s.pid);
      expect(new Set(pids).size).toBe(2);
      blockedSessions.forEach((session) => {
        expect(session.blockingPids).toContain(barrier.pid);
        expect(session.waitEventType).toBe('Lock');
        expect(session.query).toContain('pg_advisory_xact_lock');
      });

      await barrier.release();

      const [res1, res2] = await Promise.allSettled([p1, p2]);
      const fulfilled = [res1, res2].filter((r) => r.status === 'fulfilled');
      const rejected = [res1, res2].filter((r) => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason.details).toEqual({ code: 'PROTECTED_SUPER_ADMIN_REQUIRED' });

      const remainingCount = await countActiveSuperAdmins(prisma);
      expect(remainingCount).toBe(1);
    } catch (err) {
      scenarioError = err;
      throw err;
    } finally {
      await safeScenarioTeardown(barrier, scenarioError);
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 2: Mutual concurrent demotion of two Super Administrators
  // -------------------------------------------------------------------------
  it('prevents mutual concurrent demotion from leaving zero active Super Administrators', async () => {
    const sa1 = await makeSuperAdmin('demote-1');
    await isolateActiveSuperAdmins([sa1.user.id]);
    const sa2 = await makeSuperAdmin('demote-2');

    let barrier = null;
    let scenarioError = null;

    try {
      barrier = await holdSuperAdminLockBarrier();

      const p1 = asPlatform(sa1.user.id, () => updateSuperAdminStatus(sa2.user.id, false, sa1.user.id));
      const p2 = asPlatform(sa2.user.id, () => updateSuperAdminStatus(sa1.user.id, false, sa2.user.id));

      const blockedSessions = await waitForBlockedSessions({
        blockingPid: barrier.pid,
        expectedCount: 2,
      });

      expect(blockedSessions).toHaveLength(2);
      expect(new Set(blockedSessions.map((s) => s.pid)).size).toBe(2);

      await barrier.release();

      const [res1, res2] = await Promise.allSettled([p1, p2]);
      const fulfilled = [res1, res2].filter((r) => r.status === 'fulfilled');
      const rejected = [res1, res2].filter((r) => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason.details).toEqual({ code: 'PROTECTED_SUPER_ADMIN_REQUIRED' });

      const remainingCount = await countActiveSuperAdmins(prisma);
      expect(remainingCount).toBe(1);
    } catch (err) {
      scenarioError = err;
      throw err;
    } finally {
      await safeScenarioTeardown(barrier, scenarioError);
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 3: Mixed concurrent deactivation and demotion
  // -------------------------------------------------------------------------
  it('prevents concurrent mixed deactivation and demotion from leaving zero active Super Administrators', async () => {
    const sa1 = await makeSuperAdmin('mixed-1');
    await isolateActiveSuperAdmins([sa1.user.id]);
    const sa2 = await makeSuperAdmin('mixed-2');

    let barrier = null;
    let scenarioError = null;

    try {
      barrier = await holdSuperAdminLockBarrier();

      const p1 = asPlatform(sa1.user.id, () => platformDeactivateUser(sa2.user.id, sa1.user.id));
      const p2 = asPlatform(sa2.user.id, () => updateSuperAdminStatus(sa1.user.id, false, sa2.user.id));

      const blockedSessions = await waitForBlockedSessions({
        blockingPid: barrier.pid,
        expectedCount: 2,
      });

      expect(blockedSessions).toHaveLength(2);
      expect(new Set(blockedSessions.map((s) => s.pid)).size).toBe(2);

      await barrier.release();

      const [res1, res2] = await Promise.allSettled([p1, p2]);
      const fulfilled = [res1, res2].filter((r) => r.status === 'fulfilled');
      const rejected = [res1, res2].filter((r) => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason.details).toEqual({ code: 'PROTECTED_SUPER_ADMIN_REQUIRED' });

      const remainingCount = await countActiveSuperAdmins(prisma);
      expect(remainingCount).toBe(1);

      // Verify service-level LAST_ACTIVE_SUPER_ADMIN guard on the surviving sole Super Admin
      const survivingId = res1.status === 'fulfilled' ? sa1.user.id : sa2.user.id;
      const otherActorId = survivingId === sa1.user.id ? sa2.user.id : sa1.user.id;
      await expect(
        prisma.$transaction((tx) => assertCanDeleteUser(tx, otherActorId, survivingId))
      ).rejects.toMatchObject({
        statusCode: 400,
        details: { code: 'LAST_ACTIVE_SUPER_ADMIN' },
      });
    } catch (err) {
      scenarioError = err;
      throw err;
    } finally {
      await safeScenarioTeardown(barrier, scenarioError);
    }
  });

  // -------------------------------------------------------------------------
  // Scenario 4: Ordinary platform_admin role holders are NOT Super Admins
  // -------------------------------------------------------------------------
  it('allows revoking or deactivating ordinary platform_admin holders without triggering LAST_ACTIVE_SUPER_ADMIN', async () => {
    const sa1 = await makeSuperAdmin('sa-anchor');
    await isolateActiveSuperAdmins([sa1.user.id]);
    const ordinary = await makeOrdinaryPlatformAdmin('ord-holder');

    // Ordinary platform_admin cannot mutate a Super Admin
    await expect(asPlatform(ordinary.user.id, () => platformDeactivateUser(sa1.user.id, ordinary.user.id))).rejects.toMatchObject({
      statusCode: 403,
      details: { code: 'PROTECTED_SUPER_ADMIN_REQUIRED' },
    });

    // Super Admin can revoke ordinary platform_admin role and deactivate ordinary holder
    await asPlatform(sa1.user.id, () => revokePlatformRole(ordinary.user.id, platformAdminRole.id, sa1.user.id));
    const deactivated = await asPlatform(sa1.user.id, () => platformDeactivateUser(ordinary.user.id, sa1.user.id));
    expect(deactivated.isActive).toBe(false);
    expect(await countActiveSuperAdmins(prisma)).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Scenario 5: Real PostgreSQL Super Admin isolation triggers & CHECK constraints
  // -------------------------------------------------------------------------
  describe('WP-02: PostgreSQL triggers, CHECK constraints, and tenant-binding rejection', () => {
    it('enforces users_super_admin_no_tenant_attrs_chk and users_super_admin_isolation_trg on direct SQL', async () => {
      const org = await createOrganization({ legalName: `Trigger Check Org ${unique()}` });
      const tenantUser = await createUserWithRole({
        fullName: 'Trigger Tenant User',
        email: `trigger-tenant-${unique()}@cfms.local`,
        organizationId: org.id,
      });

      // 1. CHECK constraint exists & is validated, and BEFORE INSERT trigger/CHECK rejects tenant attrs on Super Admin
      const checkRows = await prisma.$queryRaw`
        SELECT conname, convalidated
        FROM pg_constraint
        WHERE conname = 'users_super_admin_no_tenant_attrs_chk'
      `;
      expect(checkRows).toEqual([
        { conname: 'users_super_admin_no_tenant_attrs_chk', convalidated: true },
      ]);

      await expect(
        prisma.$executeRaw`
          INSERT INTO users (full_name, email, password_hash, is_active, is_super_admin, default_organization_id, create_date, write_date)
          VALUES ('Bad SA', ${`bad-sa-${unique()}@cfms.local`}, 'x', true, true, ${org.id}, NOW(), NOW())
        `
      ).rejects.toThrow(/Super Administrator cannot hold default_organization_id|users_super_admin_no_tenant_attrs_chk|23514|P0001/);

      // 2. Trigger users_super_admin_isolation_trg rejects promoting user with tenant membership/role
      await expect(
        prisma.$executeRaw`
          UPDATE users
          SET is_super_admin = true, default_organization_id = NULL, primary_organization_node_id = NULL
          WHERE id = ${tenantUser.user.id}
        `
      ).rejects.toThrow(/Super Administrator cannot hold tenant memberships|P0001/);

      // 3. User with tenant role only (even after removing membership via admin/raw SQL if tested) is also blocked
      const roleOnlyUser = await makeCleanUser('role-only-trigger');
      const [roleOnlyRow] = await asPlatform(null, () => prisma.$queryRaw`
        INSERT INTO user_roles (user_id, role_id, organization_id, create_date, write_date)
        VALUES (${roleOnlyUser.id}, ${staffRole.id}, ${org.id}, NOW(), NOW())
        RETURNING id
      `);
      fixtureRegistry.registerUserRole(roleOnlyRow);
      await expect(
        prisma.$executeRaw`
          UPDATE users SET is_super_admin = true WHERE id = ${roleOnlyUser.id}
        `
      ).rejects.toThrow(/Super Administrator cannot hold tenant roles|P0001/);
    });

    it('enforces user_organizations_no_super_admin_trg and user_roles_no_super_admin_trg on INSERT and UPDATE', async () => {
      const org = await createOrganization({ legalName: `Trigger Target Org ${unique()}` });
      const sa = await makeSuperAdmin('trg-target');
      const normalUser = await makeCleanUser('trg-reassign');

      await asPlatform(null, async () => {
        // Direct INSERT into user_organizations for Super Admin fails
        await expect(
          prisma.$executeRaw`
            INSERT INTO user_organizations (user_id, organization_id, is_primary, is_active, create_date, write_date)
            VALUES (${sa.user.id}, ${org.id}, true, true, NOW(), NOW())
          `
        ).rejects.toThrow(/Super Administrator cannot hold tenant memberships or tenant roles|P0001/);

        // Direct INSERT into user_roles for Super Admin fails
        await expect(
          prisma.$executeRaw`
            INSERT INTO user_roles (user_id, role_id, organization_id, create_date, write_date)
            VALUES (${sa.user.id}, ${staffRole.id}, ${org.id}, NOW(), NOW())
          `
        ).rejects.toThrow(/Super Administrator cannot hold tenant memberships or tenant roles|P0001/);

        // Direct UPDATE reassigning existing membership/role onto Super Admin fails
        const membership = fixtureRegistry.registerUserOrganization(await prisma.user_organizations.create({
          data: {
            user_id: normalUser.id,
            organization_id: org.id,
            is_primary: true,
            is_active: true,
            create_date: timestamp(),
            write_date: timestamp(),
          },
        }));
        const roleRow = fixtureRegistry.registerUserRole(await prisma.user_roles.create({
          data: {
            user_id: normalUser.id,
            role_id: staffRole.id,
            organization_id: org.id,
            create_date: timestamp(),
            write_date: timestamp(),
          },
        }));

        await expect(
          prisma.$executeRaw`UPDATE user_organizations SET user_id = ${sa.user.id} WHERE id = ${membership.id}`
        ).rejects.toThrow(/Super Administrator cannot hold tenant memberships or tenant roles|P0001/);

        await expect(
          prisma.$executeRaw`UPDATE user_roles SET user_id = ${sa.user.id} WHERE id = ${roleRow.id}`
        ).rejects.toThrow(/Super Administrator cannot hold tenant memberships or tenant roles|P0001/);
      });
    });

    it('enforces users_last_active_super_admin_trg on direct SQL UPDATE inside rolled-back transaction', async () => {
      const sa = await makeSuperAdmin('trg-last-sa');
      await isolateActiveSuperAdmins([sa.user.id]);

      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$executeRaw`UPDATE users SET is_active = false WHERE id = ${sa.user.id}`;
        })
      ).rejects.toThrow(/LAST_ACTIVE_SUPER_ADMIN|P0001/);

      await expect(
        prisma.$transaction(async (tx) => {
          await tx.$executeRaw`UPDATE users SET is_super_admin = false WHERE id = ${sa.user.id}`;
        })
      ).rejects.toThrow(/LAST_ACTIVE_SUPER_ADMIN|P0001/);

      const persisted = await prisma.users.findUnique({ where: { id: sa.user.id } });
      expect(persisted.is_active).toBe(true);
      expect(persisted.is_super_admin).toBe(true);
    });

    it('rejects tenant membership, role, permission override, and tenant deactivation on Super Administrators with durable audit', async () => {
      const org = await createOrganization({ legalName: `Tenant Reject Org ${unique()}` });
      const sa = await makeSuperAdmin('tenant-reject-target');
      const tenantActor = await createUserWithRole({
        fullName: 'Tenant Actor',
        email: `tenant-actor-${unique()}@cfms.local`,
        roleCode: 'admin',
        organizationId: org.id,
      });

      await expect(
        asTenant(org.id, tenantActor.user.id, () => addMembership(org.id, tenantActor.user.id, sa.user.id))
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'SUPER_ADMIN_TENANT_FORBIDDEN' },
      });

      await expect(
        asTenant(org.id, tenantActor.user.id, () => setUserPermissionOverride(
          org.id,
          sa.user.id,
          { permissionId: samplePermission.id, effect: 'grant', reason: 'should fail' },
          tenantActor.user.id,
          [{ code: 'permissions.assign', orgUnitId: null }]
        ))
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'SUPER_ADMIN_TENANT_FORBIDDEN' },
      });

      await expect(
        asTenant(org.id, tenantActor.user.id, () => assignRole(
          org.id,
          { userId: sa.user.id, roleId: staffRole.id },
          tenantActor.user.id,
          { origin: 'platform' }
        ))
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'SUPER_ADMIN_TENANT_FORBIDDEN' },
      });

      await expect(
        asTenant(org.id, tenantActor.user.id, () => tenantDeactivateUser(org.id, sa.user.id, tenantActor.user.id))
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'SUPER_ADMIN_TENANT_FORBIDDEN' },
      });

      const blockedAudit = await asPlatform(null, () => prisma.audit_logs.findFirst({
        where: {
          organization_id: null,
          action: 'super_admin.tenant_membership_blocked',
          actor_user_id: tenantActor.user.id,
        },
        orderBy: { id: 'desc' },
      }));
      expect(blockedAudit).not.toBeNull();
      expect(blockedAudit.metadata).toMatchObject({
        source: 'platform',
        outcome: 'blocked',
        reason: 'SUPER_ADMIN_TENANT_FORBIDDEN',
        targetUserId: sa.user.id,
      });
    });
  });

  // -------------------------------------------------------------------------
  // Scenario 6: Concurrent promotion vs tenant-binding operations
  // -------------------------------------------------------------------------
  describe('WP-02: Promotion vs tenant-binding serialization & races', () => {

    it('Branch 6a: promotion first succeeds, followed by addMembership rejection with 403 SUPER_ADMIN_TENANT_FORBIDDEN', async () => {
      const org = await createOrganization({ legalName: `Promo First Org ${unique()}` });
      const sa = await makeSuperAdmin('promo-first-actor');
      const candidate = await makeCleanUser('promo-first-target');

      const promoted = await asPlatform(sa.user.id, () => updateSuperAdminStatus(candidate.id, true, sa.user.id));
      expect(promoted.isSuperAdmin).toBe(true);

      await expect(asTenant(org.id, sa.user.id, () => addMembership(org.id, sa.user.id, candidate.id))).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'SUPER_ADMIN_TENANT_FORBIDDEN' },
      });

      const memberships = await asTenant(org.id, null, () => prisma.user_organizations.count({ where: { user_id: candidate.id } }));
      expect(memberships).toBe(0);
    });

    it('Branch 6b: addMembership first succeeds, followed by promotion rejection with 403 SUPER_ADMIN_TENANT_CONFLICT', async () => {
      const org = await createOrganization({ legalName: `Member First Org ${unique()}` });
      const sa = await makeSuperAdmin('member-first-actor');
      const candidate = await makeCleanUser('member-first-target');

      const membership = await asTenant(org.id, sa.user.id, () => addMembership(org.id, sa.user.id, candidate.id));
      expect(membership.userId).toBe(candidate.id);

      await expect(asPlatform(sa.user.id, () => updateSuperAdminStatus(candidate.id, true, sa.user.id))).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'SUPER_ADMIN_TENANT_CONFLICT' },
      });

      const persisted = await prisma.users.findUnique({ where: { id: candidate.id } });
      expect(persisted.is_super_admin).toBe(false);
    });

    it('Branch 6c: barrier-controlled concurrent promotion vs addMembership race is mutually exclusive', async () => {
      const org = await createOrganization({ legalName: `Race Promo Org ${unique()}` });
      const sa = await makeSuperAdmin('race-promo-actor');
      const candidate = await makeCleanUser('race-promo-target');

      let barrier = null;
      let scenarioError = null;

      try {
        barrier = await holdSuperAdminLockBarrier();

        const p1 = asPlatform(sa.user.id, () => updateSuperAdminStatus(candidate.id, true, sa.user.id));
        const p2 = asTenant(org.id, sa.user.id, () => addMembership(org.id, sa.user.id, candidate.id));

        const blockedSessions = await waitForBlockedSessions({
          blockingPid: barrier.pid,
          expectedCount: 2,
        });

        expect(blockedSessions).toHaveLength(2);
        expect(new Set(blockedSessions.map((s) => s.pid)).size).toBe(2);

        await barrier.release();

        const [promoRes, memberRes] = await Promise.allSettled([p1, p2]);

        if (promoRes.status === 'fulfilled') {
          expect(memberRes.status).toBe('rejected');
          expect(memberRes.reason.details).toEqual({ code: 'SUPER_ADMIN_TENANT_FORBIDDEN' });
        } else {
          expect(promoRes.reason.details).toEqual({ code: 'SUPER_ADMIN_TENANT_CONFLICT' });
          expect(memberRes.status).toBe('fulfilled');
        }

        const [finalUser, membershipCount] = await Promise.all([
          prisma.users.findUnique({ where: { id: candidate.id } }),
          asTenant(org.id, null, () => prisma.user_organizations.count({ where: { user_id: candidate.id } })),
        ]);
        expect(Boolean(finalUser.is_super_admin) && membershipCount > 0).toBe(false);
        expect(Boolean(finalUser.is_super_admin) || membershipCount === 1).toBe(true);
      } catch (err) {
        scenarioError = err;
        throw err;
      } finally {
        await safeScenarioTeardown(barrier, scenarioError);
      }
    });

    it('Branch 6d: barrier-controlled concurrent promotion vs deactivation of target Super Admin actor preserves non-zero active Super Admins', async () => {
      const sa1 = await makeSuperAdmin('race-3way-sa1');
      await isolateActiveSuperAdmins([sa1.user.id]);
      const sa2 = await makeSuperAdmin('race-3way-sa2');
      const candidate = await makeCleanUser('race-3way-cand');

      let barrier = null;
      let scenarioError = null;

      try {
        barrier = await holdSuperAdminLockBarrier();

        const p1 = asPlatform(sa1.user.id, () => updateSuperAdminStatus(candidate.id, true, sa1.user.id));
        const p2 = asPlatform(sa2.user.id, () => platformDeactivateUser(sa1.user.id, sa2.user.id));
        const p3 = asPlatform(sa1.user.id, () => updateSuperAdminStatus(sa2.user.id, false, sa1.user.id));

        const blockedSessions = await waitForBlockedSessions({
          blockingPid: barrier.pid,
          expectedCount: 3,
        });
        expect(blockedSessions).toHaveLength(3);

        await barrier.release();

        const settled = await Promise.allSettled([p1, p2, p3]);
        expect(settled.some((r) => r.status === 'fulfilled')).toBe(true);
        const remainingCount = await countActiveSuperAdmins(prisma);
        expect(remainingCount).toBeGreaterThanOrEqual(1);
      } catch (err) {
        scenarioError = err;
        throw err;
      } finally {
        await safeScenarioTeardown(barrier, scenarioError);
      }
    });
  });

  // -------------------------------------------------------------------------
  // Scenario 7: Durable blocked audit verification
  // -------------------------------------------------------------------------
  it('records durable blocked audit events in audit_logs with organizationId null on Super Admin demotion/promotion blocks', async () => {
    const soloSa = await makeSuperAdmin('solo-audit-sa');
    await isolateActiveSuperAdmins([soloSa.user.id]);
    const ordinary = await makeOrdinaryPlatformAdmin('solo-audit-ord');

    await expect(
      asPlatform(ordinary.user.id, () => updateSuperAdminStatus(soloSa.user.id, false, ordinary.user.id))
    ).rejects.toMatchObject({
      statusCode: 403,
      details: { code: 'PROTECTED_SUPER_ADMIN_REQUIRED' },
    });

    const blockedAudit = await asPlatform(null, () => prisma.audit_logs.findFirst({
      where: {
        organization_id: null,
        action: 'super_admin.demotion_blocked',
        actor_user_id: ordinary.user.id,
      },
      orderBy: { id: 'desc' },
    }));

    expect(blockedAudit).not.toBeNull();
    expect(blockedAudit.metadata).toMatchObject({
      source: 'platform',
      outcome: 'blocked',
      reason: 'PROTECTED_SUPER_ADMIN_REQUIRED',
      targetUserId: soloSa.user.id,
    });
  });

  // -------------------------------------------------------------------------
  // Scenario 8: Advisory-lock ordering, rollback, and deadlock safety
  // -------------------------------------------------------------------------
  describe('WP-02: Advisory-lock ordering, rollback, and deadlock safety', () => {
    it('8a: proves lockSuperAdminInvariant blocks updateSuperAdminStatus with pg_blocking_pids correlation', async () => {
      const sa = await makeSuperAdmin('barrier-promo-actor');
      const candidate = await makeCleanUser('barrier-promo-cand');

      let barrier = null;
      let scenarioError = null;

      try {
        barrier = await holdSuperAdminLockBarrier();
        expect(typeof barrier.pid).toBe('number');
        expect(barrier.pid).toBeGreaterThan(0);

        const promoPromise = asPlatform(sa.user.id, () => updateSuperAdminStatus(candidate.id, true, sa.user.id));

        const blockedSessions = await waitForBlockedSessions({
          blockingPid: barrier.pid,
          expectedCount: 1,
        });

        expect(blockedSessions).toHaveLength(1);
        expect(blockedSessions[0].blockingPids).toContain(barrier.pid);
        expect(blockedSessions[0].waitEventType).toBe('Lock');
        expect(blockedSessions[0].waitEvent).toBe('advisory');

        await barrier.release();

        const result = await promoPromise;
        expect(result.id).toBe(candidate.id);
        expect(result.isSuperAdmin).toBe(true);
      } catch (err) {
        scenarioError = err;
        throw err;
      } finally {
        await safeScenarioTeardown(barrier, scenarioError);
      }
    });

    it('8b: proves lockSuperAdminInvariant serializes independent Prisma clients and releases cleanly on rollback', async () => {
      const executionOrder = [];

      const promiseA = clientA.$transaction(async (txA) => {
        await lockSuperAdminInvariant(txA);
        executionOrder.push('clientA-acquired');
        await new Promise((r) => setTimeout(r, 150));
        executionOrder.push('clientA-releasing');
      });

      await new Promise((r) => setTimeout(r, 30));

      const promiseB = clientB.$transaction(async (txB) => {
        executionOrder.push('clientB-waiting');
        await lockSuperAdminInvariant(txB);
        executionOrder.push('clientB-acquired');
      });

      await Promise.all([promiseA, promiseB]);

      expect(executionOrder).toEqual([
        'clientA-acquired',
        'clientB-waiting',
        'clientA-releasing',
        'clientB-acquired',
      ]);

      // Rollback releases pg_advisory_xact_lock and rolls back uncommitted changes
      const target = await makeCleanUser('rollback-lock-target');
      await expect(
        clientA.$transaction(async (txA) => {
          await lockSuperAdminInvariant(txA);
          await txA.users.update({
            where: { id: target.id },
            data: { is_super_admin: true },
          });
          throw new Error('INTENTIONAL_ROLLBACK_CHECK');
        })
      ).rejects.toThrow('INTENTIONAL_ROLLBACK_CHECK');

      const [persisted, reacquired] = await Promise.all([
        prisma.users.findUnique({ where: { id: target.id } }),
        clientB.$transaction(async (txB) => {
          await lockSuperAdminInvariant(txB);
          return true;
        }),
      ]);
      expect(persisted.is_super_admin).toBe(false);
      expect(reacquired).toBe(true);
    });

    it('8c: proves zero PostgreSQL deadlocks (40P01) under concurrent Level 1 -> Level 2 -> Level 3 cross-boundary contention', async () => {
      const org = await createOrganization({ legalName: `Deadlock Safety Org ${unique()}` });
      const sa = await makeSuperAdmin('deadlock-actor');
      const tenantUser = await createUserWithRole({
        fullName: 'Deadlock Tenant User',
        email: `deadlock-tenant-${unique()}@cfms.local`,
        organizationId: org.id,
      });
      const tenantActor = await createUserWithRole({
        fullName: 'Deadlock Tenant Actor',
        email: `deadlock-actor-${unique()}@cfms.local`,
        roleCode: 'admin',
        organizationId: org.id,
      });
      const clean1 = await makeCleanUser('deadlock-clean-1');
      const clean2 = await makeCleanUser('deadlock-clean-2');

      let barrier = null;
      let scenarioError = null;

      try {
        barrier = await holdSuperAdminLockBarrier();

        // Mix Level 1->3 (promotion) and Level 1->2->3 (addMembership, tenantDeactivateUser)
        const p1 = asPlatform(sa.user.id, () => updateSuperAdminStatus(clean1.id, true, sa.user.id));
        const p2 = asPlatform(sa.user.id, () => addMembership(org.id, sa.user.id, clean1.id, { origin: 'platform' }));
        const p3 = asPlatform(sa.user.id, () => addMembership(org.id, sa.user.id, clean2.id, { origin: 'platform' }));
        const p4 = asTenant(org.id, tenantActor.user.id, () => tenantDeactivateUser(org.id, tenantUser.user.id, tenantActor.user.id));

        const blockedSessions = await waitForBlockedSessions({
          blockingPid: barrier.pid,
          expectedCount: 4,
        });
        expect(blockedSessions).toHaveLength(4);

        await barrier.release();

        const settled = await Promise.allSettled([p1, p2, p3, p4]);
        for (const outcome of settled) {
          if (outcome.status === 'rejected') {
            const msg = String(outcome.reason?.message || '');
            expect(msg).not.toMatch(/40P01|deadlock detected/i);
          }
        }
        expect(settled[2].status).toBe('fulfilled');
        expect(settled[3].status).toBe('fulfilled');
      } catch (err) {
        scenarioError = err;
        throw err;
      } finally {
        await safeScenarioTeardown(barrier, scenarioError);
      }
    });
  });
});
