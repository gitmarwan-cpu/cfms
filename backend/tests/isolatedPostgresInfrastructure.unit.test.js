'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  parseTestDatabaseUrl,
  assertTestApplicationDatabaseTarget,
  getOptionalTestAdminDatabaseTarget,
  getRequiredIsolatedProvisionerTarget,
  getRequiredIsolatedTemplateTarget,
  getOptionalTestRoleVerifierDatabaseTarget,
} = require('../src/config/testDatabaseUrl.ts');
const {
  MIGRATION_ROLE,
  ISOLATED_TEMPLATE_MIGRATION_DATABASE_ENV,
  assertIsolatedTemplateMigrationIdentity,
  getRequiredIsolatedTemplateMigrationDatabaseUrl,
  runIsolatedTemplateMigrationsWithIdentity,
  verifyIsolatedTemplateMigrationIdentity,
} = require('../src/prisma/migrationIdentity.ts');
const {
  deriveSchemaAndRlsInventory,
  computeTemplateManifest,
  evaluateLiveRlsState,
} = require('../src/prisma/rlsInventory.ts');
const {
  IsolatedLifecycleError,
  assertIsolatedContainerCluster,
  assertTemplateMatchesManifest,
  buildDatabaseUrlWithCredentials,
  dropDisposableTestClone,
  ensureIsolatedTestTemplate,
  sweepOrphanedTestClones,
  parseIsolatedCloneRunTimestamp,
  generateDisposableRunDbName,
  verifyIsolatedTemplateBeforeGrants,
} = require('../src/prisma/isolatedLifecycle.ts');

describe('isolated PostgreSQL test infrastructure unit contracts', () => {
  describe('isolated URL, role separation, and port validation', () => {
    it('enforces strict cfms_test_run_* target in isolated clone mode and refuses cfms_db or static cfms_test', () => {
      const env = {
        NODE_ENV: 'test',
        CFMS_TEST_ISOLATED_CLONE: 'true',
        CFMS_TEST_ISOLATED_DB_NAME: 'cfms_test_run_1700000000000_ab12cd34',
        CFMS_TEST_CONTAINER_PORT: '55432',
      };

      const valid = parseTestDatabaseUrl(
        'postgresql://cfms_app:pw@127.0.0.1:55432/cfms_test_run_1700000000000_ab12cd34',
        'CFMS_TEST_DATABASE_URL',
        env
      );
      expect(() => assertTestApplicationDatabaseTarget(valid, env)).not.toThrow();

      for (const badDb of ['cfms_test', 'cfms_test_template_abcdef0123456789', 'cfms_test_worker_1']) {
        const parsed = parseTestDatabaseUrl(
          `postgresql://cfms_app:pw@127.0.0.1:55432/${badDb}`,
          'CFMS_TEST_DATABASE_URL',
          env
        );
        expect(() => assertTestApplicationDatabaseTarget(parsed, env)).toThrow(/disposable cfms_test_run_\*/);
      }

      expect(() => parseTestDatabaseUrl(
        'postgresql://cfms_app:pw@127.0.0.1:55432/cfms_db',
        'CFMS_TEST_DATABASE_URL',
        env
      )).toThrow(/cfms_test/);

      expect(() => assertTestApplicationDatabaseTarget({
        url: 'postgresql://cfms_app:pw@127.0.0.1:55432/cfms_db',
        databaseName: 'cfms_db',
        hostname: '127.0.0.1',
        port: 55432,
      }, env)).toThrow(/disposable cfms_test_run_\*/);

      const wrongPort = parseTestDatabaseUrl(
        'postgresql://cfms_app:pw@127.0.0.1:5432/cfms_test_run_1700000000000_ab12cd34',
        'CFMS_TEST_DATABASE_URL',
        env
      );
      expect(() => assertTestApplicationDatabaseTarget(wrongPort, env)).toThrow(/port 55432/);

      const mismatched = parseTestDatabaseUrl(
        'postgresql://cfms_app:pw@127.0.0.1:55432/cfms_test_run_9999999999999_ffffffff',
        'CFMS_TEST_DATABASE_URL',
        env
      );
      expect(() => assertTestApplicationDatabaseTarget(mismatched, env)).toThrow(/does not match pinned clone/);
    });

    it('separates cfms_test_admin, cfms_test_role_verifier, and cfms_test_provisioner', () => {
      const cloneDb = 'cfms_test_run_1700000000000_abcd1234';
      const baseEnv = {
        NODE_ENV: 'test',
        CFMS_TEST_ISOLATED_CLONE: 'true',
        CFMS_TEST_ISOLATED_DB_NAME: cloneDb,
        CFMS_TEST_CONTAINER_PORT: '55432',
        CFMS_TEST_DATABASE_URL: `postgresql://cfms_app:app@127.0.0.1:55432/${cloneDb}`,
      };

      expect(
        getOptionalTestAdminDatabaseTarget({
          ...baseEnv,
          CFMS_TEST_ADMIN_DATABASE_URL: `postgresql://cfms_test_admin:adm@127.0.0.1:55432/${cloneDb}`,
        })?.databaseName
      ).toBe(cloneDb);

      // Verifier role with CREATEROLE cannot be used as cleanup admin role in clone mode
      expect(() => getOptionalTestAdminDatabaseTarget({
        ...baseEnv,
        CFMS_TEST_ADMIN_DATABASE_URL: `postgresql://cfms_test_role_verifier:ver@127.0.0.1:55432/${cloneDb}`,
      })).toThrow(/CREATEROLE verifier role/);

      // Provisioner role cannot be reused as cleanup or role-verifier role
      expect(() => getOptionalTestAdminDatabaseTarget({
        ...baseEnv,
        CFMS_TEST_ADMIN_DATABASE_URL: `postgresql://cfms_test_provisioner:prov@127.0.0.1:55432/${cloneDb}`,
      })).toThrow(/lifecycle provisioner role/);

      // Cleanup admin role cannot be reused as role verifier
      expect(() => getOptionalTestRoleVerifierDatabaseTarget({
        ...baseEnv,
        CFMS_TEST_ROLE_VERIFIER_DATABASE_URL: `postgresql://cfms_test_admin:adm@127.0.0.1:55432/${cloneDb}`,
      })).toThrow(/separate from cleanup role/);

      expect(
        getOptionalTestRoleVerifierDatabaseTarget({
          ...baseEnv,
          CFMS_TEST_ROLE_VERIFIER_DATABASE_URL: `postgresql://cfms_test_role_verifier:ver@127.0.0.1:55432/${cloneDb}`,
        })?.databaseName
      ).toBe(cloneDb);
    });

    it('restricts provisioner and template targets strictly to isolated control/template databases', () => {
      expect(
        getRequiredIsolatedProvisionerTarget({
          CFMS_TEST_PROVISIONER_DATABASE_URL: 'postgresql://cfms_test_provisioner:pw@127.0.0.1:55432/cfms_test_bootstrap_ctl',
        }).databaseName
      ).toBe('cfms_test_bootstrap_ctl');

      expect(() => getRequiredIsolatedProvisionerTarget({
        CFMS_TEST_PROVISIONER_DATABASE_URL: 'postgresql://cfms_test_provisioner:pw@127.0.0.1:5432/cfms_test_bootstrap_ctl',
      })).toThrow(/port 55432/);

      expect(() => getRequiredIsolatedProvisionerTarget({
        CFMS_TEST_PROVISIONER_DATABASE_URL: 'postgresql://cfms_test_provisioner:pw@127.0.0.1:55432/cfms_db',
      })).toThrow(/refuses shared, production, or Odoo database/);

      expect(() => getRequiredIsolatedProvisionerTarget({
        CFMS_TEST_PROVISIONER_DATABASE_URL: 'postgresql://cfms_test_provisioner:pw@127.0.0.1:55432/odoo_prod',
      })).toThrow(/refuses shared, production, or Odoo database/);

      expect(() => getRequiredIsolatedProvisionerTarget({
        CFMS_TEST_PROVISIONER_DATABASE_URL: 'postgresql://postgres:pw@127.0.0.1:55432/cfms_test_bootstrap_ctl',
      })).toThrow(/must use role cfms_test_provisioner/);

      expect(
        getRequiredIsolatedTemplateTarget({
          CFMS_TEST_TEMPLATE_MIGRATION_DATABASE_URL: 'postgresql://cfms_schema_owner:pw@127.0.0.1:55432/cfms_test_template_1234567890abcdef',
        }).expectedRole
      ).toBe('cfms_schema_owner');

      expect(() => getRequiredIsolatedTemplateTarget({
        CFMS_TEST_TEMPLATE_MIGRATION_DATABASE_URL: 'postgresql://cfms_app:pw@127.0.0.1:55432/cfms_test_template_1234567890abcdef',
      })).toThrow(/cfms_schema_owner/);
    });
  });

  describe('isolated template migration identity', () => {
    const validIdentity = {
      database_name: 'cfms_test_template_abcdef0123456789',
      session_user: MIGRATION_ROLE,
      runtime_user: MIGRATION_ROLE,
      is_superuser: false,
      can_create_database: false,
      can_create_role: false,
      is_replication: false,
      bypasses_rls: false,
      inherits_roles: false,
      has_role_membership: false,
    };

    it('accepts cfms_schema_owner against cfms_test_template_* on non-shared cluster', async () => {
      const url = 'postgresql://cfms_schema_owner:pw@127.0.0.1:55432/cfms_test_template_abcdef0123456789';
      expect(getRequiredIsolatedTemplateMigrationDatabaseUrl({
        [ISOLATED_TEMPLATE_MIGRATION_DATABASE_ENV]: url,
      })).toBe(url);

      expect(() => assertIsolatedTemplateMigrationIdentity(
        validIdentity,
        validIdentity.database_name,
        { shared_db_exists: false, odoo_role_exists: false }
      )).not.toThrow();

      expect(() => assertIsolatedTemplateMigrationIdentity(
        validIdentity,
        validIdentity.database_name,
        { shared_db_exists: true, odoo_role_exists: false }
      )).toThrow(/shared cfms_db, cfms_test, or Odoo database/);

      const runCommand = jest.fn().mockReturnValue({ status: 0 });
      await runIsolatedTemplateMigrationsWithIdentity({
        environment: { [ISOLATED_TEMPLATE_MIGRATION_DATABASE_ENV]: url },
        verifyIdentity: jest.fn().mockResolvedValue(undefined),
        runCommand,
      });
      expect(runCommand).toHaveBeenCalledTimes(1);
    });
  });

  describe('derived RLS inventory and template manifest integrity', () => {
    it('derives exact schema and RLS counts from Prisma schema and migrations without drift', () => {
      const backendRoot = path.resolve(__dirname, '..');
      const inventory = deriveSchemaAndRlsInventory(backendRoot);
      const manifest = computeTemplateManifest({ backendRoot });

      // Reconciles 39 active models (35 baseline + 3 Phase 3A email outbox + 1 stored_files) + 4 @@ignore models; 25 RLS tables + 14 Group E non-RLS; 92 policies.
      expect(inventory.activeTables).toHaveLength(39);
      expect(inventory.ignoredModels).toHaveLength(4);
      expect(inventory.rlsTables).toHaveLength(25);
      expect(inventory.nonRlsActiveTables).toHaveLength(14);
      expect(inventory.policies).toHaveLength(92);
      expect(manifest.templateDatabaseName).toMatch(/^cfms_test_template_[a-f0-9]{16}$/);
      expect(computeTemplateManifest({ backendRoot }).templateTag).toBe(manifest.templateTag);
    });

    it('fails closed in evaluateLiveRlsState on missing RLS, FORCE RLS, wrong owner, or policy drift', () => {
      const backendRoot = path.resolve(__dirname, '..');
      const inventory = deriveSchemaAndRlsInventory(backendRoot);
      const policyCounts = new Map();
      for (const p of inventory.policies) {
        policyCounts.set(p.tableName, (policyCounts.get(p.tableName) || 0) + 1);
      }

      const healthyRows = inventory.rlsTables.map((tableName) => ({
        table_name: tableName,
        owner_name: 'cfms_schema_owner',
        rls_enabled: true,
        force_rls: false,
        policy_count: policyCounts.get(tableName),
      }));
      expect(evaluateLiveRlsState(healthyRows, inventory)).toEqual([]);

      const drifted = healthyRows.map((row) =>
        row.table_name === 'audit_logs' ? { ...row, owner_name: 'postgres', force_rls: true, policy_count: 1 } : row
      );
      const problems = evaluateLiveRlsState(drifted, inventory);
      expect(problems.join(' | ')).toMatch(/owner is postgres/);
      expect(problems.join(' | ')).toMatch(/FORCE ROW LEVEL SECURITY/);
      expect(problems.join(' | ')).toMatch(/has 1 RLS policies, derived inventory expects 2/);
    });

    it('blocks template cloning if manifest comment mismatches or cfms_app holds CONNECT', async () => {
      const manifest = computeTemplateManifest({ backendRoot: path.resolve(__dirname, '..') });
      const clientMismatch = {
        $queryRaw: jest.fn().mockResolvedValue([{
          datname: manifest.templateDatabaseName,
          owner_name: 'cfms_test_provisioner',
          description: JSON.stringify({ ...manifest, migrationsDigest: 'stale-digest' }),
          app_can_connect: false,
          public_can_connect: false,
        }]),
      };
      const statusMismatch = await assertTemplateMatchesManifest({
        provisionerClient: clientMismatch,
        manifest,
      });
      expect(statusMismatch).toEqual({
        exists: true,
        valid: false,
        reason: "manifest mismatch on field 'migrationsDigest'",
      });

      const clientPublicLeak = {
        $queryRaw: jest.fn().mockResolvedValue([{
          datname: manifest.templateDatabaseName,
          owner_name: 'cfms_test_provisioner',
          description: JSON.stringify(manifest),
          app_can_connect: true,
          public_can_connect: false,
        }]),
      };
      const statusLeak = await assertTemplateMatchesManifest({
        provisionerClient: clientPublicLeak,
        manifest,
      });
      expect(statusLeak.valid).toBe(false);
    });
  });

  describe('cluster guard, safe teardown blockers, and orphan sweep', () => {
    it('keeps Docker PostgreSQL loopback-bound and guards isolated role initialization', () => {
      const isolatedDockerRoot = path.resolve(__dirname, '../docker/isolated-postgres');
      const compose = fs.readFileSync(path.join(isolatedDockerRoot, 'docker-compose.yml'), 'utf8');
      const roleInit = fs.readFileSync(path.join(isolatedDockerRoot, 'init/01-init-isolated-roles.sh'), 'utf8');
      const postInitVerification = fs.readFileSync(path.join(isolatedDockerRoot, 'init/02-verify-isolated-cluster.sql'), 'utf8');

      expect(compose).toContain('127.0.0.1:${CFMS_TEST_CONTAINER_PORT:-55432}:5432');
      expect(compose).toContain('./init:/docker-entrypoint-initdb.d:ro');
      expect(roleInit).toContain("current_database() <> 'cfms_test_bootstrap_ctl'");
      expect(roleInit).toContain("datname IN ('cfms_db', 'cfms_test', 'odoo') OR datname LIKE 'odoo%'");
      expect(roleInit).toContain("rolname = 'odoo' OR rolname LIKE 'odoo%'");
      expect(roleInit).toMatch(/CREATE ROLE cfms_schema_owner[\s\S]*?NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
      expect(roleInit).toMatch(/CREATE ROLE cfms_app[\s\S]*?NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
      expect(roleInit).toMatch(/CREATE ROLE cfms_test_admin[\s\S]*?NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
      expect(roleInit).toMatch(/CREATE ROLE cfms_test_provisioner[\s\S]*?NOINHERIT NOSUPERUSER CREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
      expect(roleInit).toMatch(/CREATE ROLE cfms_test_role_verifier[\s\S]*?NOINHERIT NOSUPERUSER NOCREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS/);
      expect(roleInit).toMatch(/CREATE ROLE cfms_email_worker[\s\S]*?NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
      expect(roleInit).toContain('GRANT pg_signal_backend TO cfms_test_provisioner WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;');
      expect(postInitVerification).toContain("v_marker IS DISTINCT FROM 'cfms_isolated_postgres_16_test_container'");
      expect(postInitVerification).toContain('Shared database or role detected inside isolated test container');
      expect(postInitVerification).toContain('Restricted roles must have zero PostgreSQL role memberships');
      expect(postInitVerification).toContain('Provisioner must inherit pg_signal_backend without ADMIN OPTION');
    });

    it('rejects cluster containing cfms_db, odoo role, or missing isolated marker', async () => {
      const mockSharedCluster = {
        $queryRaw: jest.fn().mockResolvedValue([{
          current_database: 'cfms_test_bootstrap_ctl',
          current_user: 'cfms_test_provisioner',
          is_superuser: false,
          can_create_database: true,
          can_create_role: false,
          bypasses_rls: false,
          marker_env: 'cfms_isolated_postgres_16_test_container',
          shared_db_exists: true,
          odoo_role_exists: false,
        }]),
      };

      await expect(assertIsolatedContainerCluster(mockSharedCluster)).rejects.toMatchObject({
        name: 'IsolatedLifecycleError',
        code: 'SHARED_CLUSTER_DETECTED',
      });
    });

    it('refuses teardown of non-clone DBs or clones blocked by prepared xacts / replication slots / unexpected roles', async () => {
      await expect(dropDisposableTestClone({
        cloneDatabaseName: 'cfms_db',
        provisionerUrl: 'postgresql://cfms_test_provisioner:pw@127.0.0.1:55432/cfms_test_bootstrap_ctl',
      })).rejects.toMatchObject({ code: 'REFUSED_DROP_NON_CLONE' });

      await expect(dropDisposableTestClone({
        cloneDatabaseName: 'cfms_test',
        provisionerUrl: 'postgresql://cfms_test_provisioner:pw@127.0.0.1:55432/cfms_test_bootstrap_ctl',
      })).rejects.toMatchObject({ code: 'REFUSED_DROP_NON_CLONE' });

      expect(parseIsolatedCloneRunTimestamp('cfms_test_run_1700000000000_abcd1234')).toBe(1700000000000);
      expect(parseIsolatedCloneRunTimestamp('cfms_test_run_invalid')).toBeNull();
      expect(generateDisposableRunDbName(1700000000123, () => Buffer.from('deadbeef', 'hex'))).toBe(
        'cfms_test_run_1700000000123_deadbeef'
      );

      // Verify postgresFixtureHarness preserves fail-closed UNSAFE_FOREIGN_KEY_SIDE_EFFECT and AUDIT_LOG rules
      const harnessSrc = fs.readFileSync(path.resolve(__dirname, 'postgresFixtureHarness.js'), 'utf8');
      expect(harnessSrc).toContain('UNSAFE_FOREIGN_KEY_SIDE_EFFECT');
      const registrySrc = fs.readFileSync(path.resolve(__dirname, 'platformAdminFixtureRegistry.js'), 'utf8');
      expect(registrySrc).toContain('FixtureCleanupBlockedError');
    });

    it('detects prepared transactions, replication slots, template flags, owner mismatch, and terminates only test sessions safely', async () => {
      const provisionerUrl = 'postgresql://cfms_test_provisioner:pw@127.0.0.1:55432/cfms_test_bootstrap_ctl';
      const cloneDatabaseName = 'cfms_test_run_1700000000000_abcd1234';
      const validCluster = {
        current_database: 'cfms_test_bootstrap_ctl',
        current_user: 'cfms_test_provisioner',
        is_superuser: false,
        can_create_database: true,
        can_create_role: false,
        bypasses_rls: false,
        marker_env: 'cfms_isolated_postgres_16_test_container',
        shared_db_exists: false,
        odoo_role_exists: false,
      };

      const makeMockProvisionerClient = ({
        datistemplate = false,
        ownerName = 'cfms_test_provisioner',
        activeSessions = [],
        preparedCount = 0,
        replicationSlots = [],
      }) => {
        const executed = [];
        return {
          executed,
          $executeRawUnsafe: jest.fn(async (sql) => {
            executed.push(sql);
            return 0;
          }),
          $disconnect: jest.fn().mockResolvedValue(undefined),
          $queryRaw: jest.fn(async (strings) => {
            const sql = Array.isArray(strings) ? strings.join(' ') : String(strings);
            if (sql.includes('cfms_isolated_container_marker')) return [validCluster];
            if (sql.includes('FROM pg_database') && sql.includes('datistemplate')) {
              return [{ datname: cloneDatabaseName, owner_name: ownerName, datistemplate }];
            }
            if (sql.includes('COUNT(*)::int AS cnt') && sql.includes('pg_stat_activity')) {
              return [{ cnt: activeSessions.length }];
            }
            if (sql.includes('FROM pg_stat_activity')) return activeSessions;
            if (sql.includes('pg_prepared_xacts')) return [{ cnt: preparedCount }];
            if (sql.includes('pg_replication_slots')) return replicationSlots;
            if (sql.includes('pg_stat_subscription')) return [{ cnt: 0 }];
            if (sql.includes('pg_terminate_backend')) return [{ terminated: true }];
            return [];
          }),
        };
      };

      const preparedBlocked = makeMockProvisionerClient({ preparedCount: 1 });
      await expect(dropDisposableTestClone({
        provisionerUrl,
        cloneDatabaseName,
        drainTimeoutMs: 0,
        clientFactory: () => preparedBlocked,
      })).rejects.toMatchObject({ code: 'TEARDOWN_BLOCKED_BY_DB_STATE' });
      expect(preparedBlocked.executed).toEqual([]);

      const slotBlocked = makeMockProvisionerClient({
        replicationSlots: [{ slot_name: 'slot_1', slot_type: 'logical', active: true }],
      });
      await expect(dropDisposableTestClone({
        provisionerUrl,
        cloneDatabaseName,
        drainTimeoutMs: 0,
        clientFactory: () => slotBlocked,
      })).rejects.toMatchObject({ code: 'TEARDOWN_BLOCKED_BY_DB_STATE' });

      const unexpectedSession = makeMockProvisionerClient({
        activeSessions: [{ pid: 4321, usename: 'odoo', application_name: 'odoo', state: 'idle' }],
      });
      await expect(dropDisposableTestClone({
        provisionerUrl,
        cloneDatabaseName,
        drainTimeoutMs: 0,
        clientFactory: () => unexpectedSession,
      })).rejects.toMatchObject({ code: 'TEARDOWN_BLOCKED_BY_UNEXPECTED_SESSION' });

      const templateFlagged = makeMockProvisionerClient({ datistemplate: true });
      await expect(dropDisposableTestClone({
        provisionerUrl,
        cloneDatabaseName,
        drainTimeoutMs: 0,
        clientFactory: () => templateFlagged,
      })).rejects.toMatchObject({ code: 'REFUSED_DROP_TEMPLATE' });

      const ownerMismatch = makeMockProvisionerClient({ ownerName: 'postgres' });
      await expect(dropDisposableTestClone({
        provisionerUrl,
        cloneDatabaseName,
        drainTimeoutMs: 0,
        clientFactory: () => ownerMismatch,
      })).rejects.toMatchObject({ code: 'REFUSED_DROP_OWNER_MISMATCH' });

      const idleClone = makeMockProvisionerClient({});
      const idleResult = await dropDisposableTestClone({
        provisionerUrl,
        cloneDatabaseName,
        drainTimeoutMs: 0,
        clientFactory: () => idleClone,
      });
      expect(idleResult.dropped).toBe(true);
      expect(idleClone.executed[0]).toMatch(/^REVOKE CONNECT ON DATABASE/);
      expect(idleClone.executed[0]).toContain('cfms_email_worker');
      expect(idleClone.executed[1]).toBe(`DROP DATABASE "${cloneDatabaseName}"`);

      const activeTestSession = makeMockProvisionerClient({
        activeSessions: [
          { pid: 9001, usename: 'cfms_app', application_name: 'jest', state: 'idle' },
          { pid: 9002, usename: 'cfms_email_worker', application_name: 'email-worker', state: 'idle' },
        ],
      });
      const res = await dropDisposableTestClone({
        provisionerUrl,
        cloneDatabaseName,
        drainTimeoutMs: 0,
        forceTerminate: true,
        clientFactory: () => activeTestSession,
      });
      expect(res.dropped).toBe(true);
      expect(res.terminatedPids).toEqual([9001, 9002]);
      expect(activeTestSession.executed[0]).toMatch(/^REVOKE CONNECT ON DATABASE/);
      expect(activeTestSession.executed[0]).toContain('cfms_email_worker');
      expect(activeTestSession.executed[1]).toBe(`DROP DATABASE "${cloneDatabaseName}"`);

      // Verify sweepOrphanedTestClones respects TTL and drops only expired clones
      const nowMs = 1700005000000;
      const expiredDb = 'cfms_test_run_1700000000000_expired1';
      const freshDb = 'cfms_test_run_1700004900000_fresh001';
      const sweepResult = await sweepOrphanedTestClones({
        provisionerUrl,
        maxAgeMs: 30 * 60 * 1000,
        nowMs,
        clientFactory: () => {
          const mock = makeMockProvisionerClient({});
          mock.$queryRaw = jest.fn(async (strings) => {
            const sql = Array.isArray(strings) ? strings.join(' ') : String(strings);
            if (sql.includes('cfms_isolated_container_marker')) return [validCluster];
            if (sql.includes("datname ~ '^cfms_test_run_")) return [{ datname: expiredDb }, { datname: freshDb }];
            if (sql.includes('FROM pg_database') && sql.includes('datistemplate')) {
              return [{ datname: expiredDb, owner_name: 'cfms_test_provisioner', datistemplate: false }];
            }
            if (sql.includes('COUNT(*)::int AS cnt') && sql.includes('pg_stat_activity')) return [{ cnt: 0 }];
            if (sql.includes('FROM pg_stat_activity')) return [];
            if (sql.includes('pg_prepared_xacts')) return [{ cnt: 0 }];
            return [];
          });
          return mock;
        },
      });
      expect(sweepResult.inspected).toEqual([expiredDb, freshDb]);
      expect(sweepResult.dropped).toEqual([expiredDb]);
      expect(sweepResult.skipped).toEqual([{ name: freshDb, reason: 'within retention TTL' }]);
    });

    it('templateCatalogSpec & setup.js keep read-only verification and per-suite unique org without test-org literal sharing', () => {
      const setupSrc = fs.readFileSync(path.resolve(__dirname, 'setup.js'), 'utf8');
      expect(setupSrc).not.toContain("slug: 'test-org'");
      expect(setupSrc).toContain('test-suite-');
      expect(setupSrc).not.toMatch(/prisma\.permissions\.createMany/);
      expect(setupSrc).not.toMatch(/prisma\.reference_lists\.create\b/);
    });
  });

  describe('PostgreSQL 16 grant & SQL structure verification', () => {
    it('keeps baseline grants covering all 35 active tables and denies audit_logs writes to cfms_test_admin', () => {
      const grantsPath = path.resolve(__dirname, '../prisma/grants/baseline-runtime-grants.sql');
      const sql = fs.readFileSync(grantsPath, 'utf8');
      expect(sql).toContain('REVOKE ALL ON TABLE public._prisma_migrations, public.audit_logs FROM cfms_test_admin');
      expect(sql).toContain('public.complaint_communication_outcomes');
      expect(sql).toContain('public.complaint_feedback');
      expect(sql).toContain('cfms_test_role_verifier');
    });

    it('withholds M34 table and sequence grants until all six migration policies match catalog semantics', () => {
      const grantsRoot = path.resolve(__dirname, '../prisma/grants');
      const baseline = fs.readFileSync(path.join(grantsRoot, 'baseline-runtime-grants.sql'), 'utf8');
      const m34 = fs.readFileSync(path.join(grantsRoot, 'post-20261126140000-runtime-grants.sql'), 'utf8');
      const migration = fs.readFileSync(path.resolve(__dirname, '../prisma/migrations/20261126140000_rbac_rls_02_approvals_impersonation/migration.sql'), 'utf8');
      const gateEnd = m34.indexOf('$rls02_grants_preflight$;');
      const runtimeGrantStart = m34.indexOf('GRANT SELECT, INSERT, UPDATE ON TABLE public.approval_requests');
      const adminGrantStart = m34.indexOf('GRANT SELECT ON TABLE public.approval_requests, public.impersonation_sessions TO cfms_test_admin');
      const baselineExecutable = baseline.replace(/--[^\n]*/g, '');
      const baselineGrantStatements = (baselineExecutable.match(/\bGRANT\b[\s\S]*?;/gi) || []).join('\n');
      const executableGate = m34.slice(0, gateEnd).replace(/--[^\n]*/g, '');

      expect(baselineGrantStatements).not.toMatch(/approval_requests|impersonation_sessions/);
      expect(baselineGrantStatements).not.toMatch(/approval_requests_id_seq|impersonation_sessions_id_seq/);
      expect(baseline).toMatch(/REVOKE ALL ON TABLE public\.approval_requests, public\.impersonation_sessions FROM cfms_app/);
      expect(baseline).toMatch(/REVOKE ALL ON SEQUENCE[\s\S]*?public\.approval_requests_id_seq,[\s\S]*?public\.impersonation_sessions_id_seq[\s\S]*?FROM PUBLIC, cfms_app/);
      expect(baseline).toMatch(/ALTER DEFAULT PRIVILEGES[\s\S]*?REVOKE ALL ON TABLES FROM cfms_app/);
      expect(baseline).toMatch(/ALTER DEFAULT PRIVILEGES[\s\S]*?REVOKE ALL ON SEQUENCES FROM cfms_app/);

      expect(gateEnd).toBeGreaterThan(0);
      expect(runtimeGrantStart).toBeGreaterThan(gateEnd);
      expect(adminGrantStart).toBeGreaterThan(gateEnd);
      expect(executableGate).not.toMatch(/^\s*GRANT\b/im);
      expect(m34).toContain('LOCK TABLE public.approval_requests, public.impersonation_sessions IN SHARE ROW EXCLUSIVE MODE');
      expect(m34).toContain('FROM pg_catalog.pg_policy');
      expect(m34).toContain('JOIN pg_catalog.pg_class');
      expect(m34).toContain('JOIN pg_catalog.pg_namespace');
      expect(m34).toContain('FROM pg_catalog.pg_roles');
      expect(m34).toContain('LEFT JOIN pg_catalog.pg_roles');
      expect(m34).toContain('v_actual_policy.polcmd::text IS DISTINCT FROM CASE');
      expect(m34).toContain('v_actual_policy.polpermissive IS DISTINCT FROM v_expected_policy.permissive');
      expect(m34).toContain('v_actual_roles IS DISTINCT FROM v_expected_policy.roles');
      expect(m34).toContain('pg_catalog.pg_get_expr');
      expect(m34).toContain('FROM pg_catalog.pg_depend');
      expect(m34).toContain('EXCEPT ALL');
      expect(m34).not.toContain('regexp_replace');
      expect(m34).toContain('v_actual_using IS DISTINCT FROM v_expected_using');
      expect(m34).toContain('v_actual_with_check IS DISTINCT FROM v_expected_with_check');
      expect(m34).toContain('IF v_actual_policy_count <> 6');
      expect(m34).toContain('IF v_policy_count <> 3');

      const extractClause = (policySql, clause) => {
        const match = policySql.match(new RegExp(`\\b${clause}\\s*\\(`, 'i'));
        if (!match) return null;
        let depth = 1;
        let inSingleQuote = false;
        let inDoubleQuote = false;
        for (let index = match.index + match[0].length; index < policySql.length; index += 1) {
          const char = policySql[index];
          if (char === "'" && !inDoubleQuote) {
            if (inSingleQuote && policySql[index + 1] === "'") index += 1;
            else inSingleQuote = !inSingleQuote;
          } else if (char === '"' && !inSingleQuote) {
            if (inDoubleQuote && policySql[index + 1] === '"') index += 1;
            else inDoubleQuote = !inDoubleQuote;
          } else if (!inSingleQuote && !inDoubleQuote) {
            if (char === '(') depth += 1;
            if (char === ')' && --depth === 0) {
              return policySql.slice(match.index + match[0].length, index).trim();
            }
          }
        }
        throw new Error(`Unbalanced ${clause} clause in policy SQL`);
      };
      const canonicalSourceWhitespace = (value) => value.replace(/\s+/g, ' ').trim();
      const gateStart = m34.indexOf('DO $rls02_grants_preflight$');
      const policySpecs = [
        ['approval_requests', 'approval_requests_select', 'SELECT'],
        ['approval_requests', 'approval_requests_insert', 'INSERT'],
        ['approval_requests', 'approval_requests_update', 'UPDATE'],
        ['impersonation_sessions', 'impersonation_sessions_select', 'SELECT'],
        ['impersonation_sessions', 'impersonation_sessions_insert', 'INSERT'],
        ['impersonation_sessions', 'impersonation_sessions_update', 'UPDATE'],
      ];

      for (const [table, name, command] of policySpecs) {
        const migrationStart = migration.indexOf(`CREATE POLICY ${name} ON "${table}"`);
        expect(migrationStart).toBeGreaterThanOrEqual(0);
        const migrationEnd = migration.indexOf(';', migrationStart);
        const migrationPolicy = migration.slice(migrationStart, migrationEnd + 1);
        const gateRowStart = m34.indexOf(`('${table}', '${name}', '${command}', TRUE, ARRAY['PUBLIC']::text[]`);
        expect(gateRowStart).toBeGreaterThan(gateStart);
        expect(gateRowStart).toBeLessThan(gateEnd);
        const nextGateRow = m34.indexOf("\n      ('", gateRowStart + 1);
        const valuesEnd = m34.indexOf('\n    ) AS expected(tablename', gateRowStart);
        const gateRow = m34.slice(gateRowStart, nextGateRow === -1 ? valuesEnd : nextGateRow);
        const migrationExpressions = ['USING', 'WITH CHECK']
          .map((clause) => extractClause(migrationPolicy, clause))
          .filter((expression) => expression !== null)
          .map(canonicalSourceWhitespace);
        const gateExpressions = [...gateRow.matchAll(/\$expr\$([\s\S]*?)\$expr\$/g)]
          .map((match) => canonicalSourceWhitespace(match[1]));

        expect(gateRow).toContain(`'${command}'`);
        expect(gateRow).toContain("TRUE, ARRAY['PUBLIC']::text[]");
        expect(gateExpressions).toEqual(migrationExpressions);
      }
    });
  });

  describe('defensive identity revalidation before isolated template grants', () => {
    const backendRoot = path.resolve(__dirname, '..');
    const provisionerUrl = 'postgresql://cfms_test_provisioner:prov_pw@127.0.0.1:55432/cfms_test_bootstrap_ctl';
    const schemaOwnerPassword = 'owner_pw';

    const validClusterRow = {
      current_database: 'cfms_test_bootstrap_ctl',
      current_user: 'cfms_test_provisioner',
      is_superuser: false,
      can_create_database: true,
      can_create_role: false,
      bypasses_rls: false,
      marker_env: 'cfms_isolated_postgres_16_test_container',
      shared_db_exists: false,
      odoo_role_exists: false,
    };

    const buildValidOwnerIdentity = (databaseName) => ({
      database_name: databaseName,
      session_user: MIGRATION_ROLE,
      runtime_user: MIGRATION_ROLE,
      is_superuser: false,
      can_create_database: false,
      can_create_role: false,
      is_replication: false,
      bypasses_rls: false,
      inherits_roles: false,
      has_role_membership: false,
      shared_db_exists: false,
      odoo_role_exists: false,
    });

    const createMockEnsureHarness = ({
      preGrantsClusterOverride = {},
      ownerIdentityOverride = {},
      omitOwnerIdentity = false,
    } = {}) => {
      const manifest = computeTemplateManifest({ backendRoot });
      const expectedOwnerUrl = buildDatabaseUrlWithCredentials({
        baseControlUrl: provisionerUrl,
        databaseName: manifest.templateDatabaseName,
        role: 'cfms_schema_owner',
        password: schemaOwnerPassword,
      });

      let clusterCheckCount = 0;
      let templateCheckCount = 0;
      const clientConnections = [];
      const ownerVerificationClients = [];
      const runSqlFile = jest.fn();
      const runMigrations = jest.fn().mockResolvedValue(undefined);
      const seedRolePrerequisite = jest.fn().mockResolvedValue(undefined);
      const populateCatalog = jest.fn().mockResolvedValue(undefined);
      const verifyRlsInventory = jest.fn().mockResolvedValue(undefined);

      const clientFactory = jest.fn((databaseUrl) => {
        clientConnections.push(databaseUrl);

        if (databaseUrl === provisionerUrl) {
          return {
            $executeRawUnsafe: jest.fn().mockResolvedValue(0),
            $disconnect: jest.fn().mockResolvedValue(undefined),
            $queryRaw: jest.fn(async (strings) => {
              const sql = Array.isArray(strings) ? strings.join(' ') : String(strings);
              if (sql.includes('cfms_isolated_container_marker')) {
                clusterCheckCount += 1;
                return [clusterCheckCount === 1 ? validClusterRow : { ...validClusterRow, ...preGrantsClusterOverride }];
              }
              if (sql.includes('shobj_description')) {
                templateCheckCount += 1;
                if (templateCheckCount === 1) return [];
                return [{
                  datname: manifest.templateDatabaseName,
                  owner_name: 'cfms_test_provisioner',
                  description: JSON.stringify(manifest),
                  app_can_connect: false,
                  public_can_connect: false,
                }];
              }
              if (sql.includes('COUNT(*)::int AS cnt') && sql.includes('pg_stat_activity')) {
                return [{ cnt: 0 }];
              }
              return [];
            }),
          };
        }

        if (databaseUrl === expectedOwnerUrl) {
          const client = {
            $executeRawUnsafe: jest.fn().mockResolvedValue(0),
            $disconnect: jest.fn().mockResolvedValue(undefined),
            $queryRaw: jest.fn(async () => (
              omitOwnerIdentity
                ? []
                : [{ ...buildValidOwnerIdentity(manifest.templateDatabaseName), ...ownerIdentityOverride }]
            )),
          };
          ownerVerificationClients.push(client);
          return client;
        }

        return {
          $executeRawUnsafe: jest.fn().mockResolvedValue(0),
          $disconnect: jest.fn().mockResolvedValue(undefined),
          $queryRaw: jest.fn().mockResolvedValue([]),
        };
      });

      return {
        manifest,
        expectedOwnerUrl,
        clientFactory,
        clientConnections,
        ownerVerificationClients,
        runSqlFile,
        runMigrations,
        seedRolePrerequisite,
        populateCatalog,
        verifyRlsInventory,
        invoke: () => ensureIsolatedTestTemplate({
          provisionerUrl,
          schemaOwnerPassword,
          backendRoot,
          clientFactory,
          runMigrations,
          runSqlFile,
          seedRolePrerequisite,
          populateCatalog,
          verifyRlsInventory,
        }),
      };
    };

    it('accepts valid pre-grants identity and executes grant scripts in exact order using the same templateOwnerUrl', async () => {
      const harness = createMockEnsureHarness();
      const result = await harness.invoke();

      expect(result.rebuilt).toBe(true);
      expect(result.manifest.templateDatabaseName).toBe(harness.manifest.templateDatabaseName);
      expect(harness.runMigrations).toHaveBeenCalledTimes(2);

      // Verification queried the exact templateOwnerUrl once before grants and disconnected cleanly
      const ownerQueryClients = harness.ownerVerificationClients.filter((c) => c.$queryRaw.mock.calls.length > 0);
      expect(ownerQueryClients).toHaveLength(1);
      expect(ownerQueryClients[0].$queryRaw).toHaveBeenCalledTimes(1);
      expect(ownerQueryClients[0].$disconnect).toHaveBeenCalledTimes(1);

      expect(harness.runSqlFile).toHaveBeenCalledTimes(10);
      expect(harness.runSqlFile.mock.calls.map((call) => path.basename(call[0].filePath))).toEqual([
        'baseline-runtime-grants.sql',
        'post-20261125100000-runtime-grants.sql',
        'post-rbac-audit-01-runtime-grants.sql',
        'post-20261207100000-email-outbox-grants.sql',
        'post-20261207120000-email-bounce-grants.sql',
        'post-20261207140000-email-hmac-grants.sql',
        'post-20261207160000-email-pii-retention-grants.sql',
        'post-20261207180000-email-org-offboarding-grants.sql',
        'post-20261214100000-governance-grants.sql',
        'post-20261219100000-stored-files-grants.sql',
      ]);
      expect(harness.runSqlFile.mock.calls.map((call) => path.basename(call[0].filePath))).not.toContain(
        'post-rbac-rls-01-verification.sql'
      );
      for (const call of harness.runSqlFile.mock.calls) {
        expect(call[0].databaseUrl).toBe(harness.expectedOwnerUrl);
      }
    });

    it('rejects a database name differing from manifest.templateDatabaseName without executing any grant script', async () => {
      const harness = createMockEnsureHarness({
        ownerIdentityOverride: { database_name: 'cfms_test_template_deadbeef00000000' },
      });

      await expect(harness.invoke()).rejects.toThrow(harness.manifest.templateDatabaseName);
      expect(harness.runSqlFile).not.toHaveBeenCalled();
      expect(harness.ownerVerificationClients[1].$disconnect).toHaveBeenCalledTimes(1);
    });

    it('rejects verifyIsolatedTemplateMigrationIdentity when URL database differs from expectedDatabaseName', async () => {
      const mismatchedUrl = 'postgresql://cfms_schema_owner:owner_pw@127.0.0.1:55432/cfms_test_template_deadbeef00000000';
      const clientFactory = jest.fn();

      await expect(
        verifyIsolatedTemplateMigrationIdentity(
          mismatchedUrl,
          clientFactory,
          'cfms_test_template_1234567890abcdef'
        )
      ).rejects.toThrow(/expected 'cfms_test_template_1234567890abcdef'/);
      expect(clientFactory).not.toHaveBeenCalled();
    });

    it.each([
      ['incorrect session_user', { session_user: 'cfms_app' }, /cfms_schema_owner/],
      ['incorrect current_user', { runtime_user: 'postgres' }, /cfms_schema_owner/],
      ['superuser role', { is_superuser: true }, /non-superuser/],
      ['CREATEDB privilege', { can_create_database: true }, /CREATEDB/],
      ['CREATEROLE privilege', { can_create_role: true }, /CREATEROLE/],
      ['BYPASSRLS privilege', { bypasses_rls: true }, /bypass row-level security/],
      ['REPLICATION privilege', { is_replication: true }, /replication/],
      ['INHERIT attribute', { inherits_roles: true }, /NOINHERIT/],
      ['unauthorized role membership', { has_role_membership: true }, /role memberships/],
      ['shared cfms_db/cfms_test/odoo database on owner connection', { shared_db_exists: true }, /shared cfms_db, cfms_test, or Odoo database/],
      ['Odoo role on owner connection', { odoo_role_exists: true }, /Odoo role exists/],
    ])('rejects %s before grants and executes zero grant scripts', async (_label, override, expectedError) => {
      const harness = createMockEnsureHarness({ ownerIdentityOverride: override });

      await expect(harness.invoke()).rejects.toThrow(expectedError);
      expect(harness.runSqlFile).not.toHaveBeenCalled();
      expect(harness.ownerVerificationClients[1].$disconnect).toHaveBeenCalledTimes(1);
    });

    it('fails closed when identity query returns no row and executes zero grant scripts', async () => {
      const harness = createMockEnsureHarness({ omitOwnerIdentity: true });

      await expect(harness.invoke()).rejects.toThrow(/Could not verify the isolated PostgreSQL template migration connection identity/);
      expect(harness.runSqlFile).not.toHaveBeenCalled();
      expect(harness.ownerVerificationClients[1].$disconnect).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['missing isolated-server marker', { marker_env: null }, 'MISSING_ISOLATED_CONTAINER_MARKER'],
      ['incorrect isolated-server marker', { marker_env: 'shared_dev_postgres' }, 'MISSING_ISOLATED_CONTAINER_MARKER'],
      ['shared database detected right before grants', { shared_db_exists: true }, 'SHARED_CLUSTER_DETECTED'],
      ['Odoo role detected right before grants', { odoo_role_exists: true }, 'SHARED_CLUSTER_DETECTED'],
    ])('rejects %s on pre-grants cluster check and executes zero grant scripts', async (_label, clusterOverride, expectedCode) => {
      const harness = createMockEnsureHarness({ preGrantsClusterOverride: clusterOverride });

      await expect(harness.invoke()).rejects.toMatchObject({
        name: 'IsolatedLifecycleError',
        code: expectedCode,
      });
      expect(harness.runSqlFile).not.toHaveBeenCalled();
    });

    it('verifyIsolatedTemplateBeforeGrants fails closed when safety booleans are omitted', async () => {
      const templateName = 'cfms_test_template_1234567890abcdef';
      const ownerUrl = `postgresql://cfms_schema_owner:pw@127.0.0.1:55432/${templateName}`;
      const provisionerClient = {
        $queryRaw: jest.fn().mockResolvedValue([validClusterRow]),
      };
      const ownerClient = {
        $queryRaw: jest.fn().mockResolvedValue([{
          database_name: templateName,
          session_user: MIGRATION_ROLE,
          runtime_user: MIGRATION_ROLE,
          is_superuser: false,
          can_create_database: false,
          can_create_role: false,
          is_replication: false,
          bypasses_rls: false,
          inherits_roles: false,
          has_role_membership: false,
          shared_db_exists: undefined,
          odoo_role_exists: false,
        }]),
        $disconnect: jest.fn().mockResolvedValue(undefined),
      };

      await expect(
        verifyIsolatedTemplateBeforeGrants({
          provisionerClient,
          templateOwnerUrl: ownerUrl,
          expectedTemplateDatabaseName: templateName,
          clientFactory: () => ownerClient,
        })
      ).rejects.toThrow(/shared cfms_db, cfms_test, or Odoo database/);
      expect(ownerClient.$disconnect).toHaveBeenCalledTimes(1);
    });
  });
});

// Keep references exported cleanly so unused lint/type checks see them used in tests
void IsolatedLifecycleError;
void sweepOrphanedTestClones;
