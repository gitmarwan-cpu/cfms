'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  HISTORICAL_M27_CUTOFF,
  HISTORICAL_M27_SCHEMA_COMMIT,
  computeTemplateManifest,
  loadHistoricalPrismaSchemaFromGit,
  selectForwardMigrationsAfterCutoff,
} = require('../src/prisma/rlsInventory.ts');
const {
  ISOLATED_CLONE_MIGRATION_DATABASE_ENV,
  MIGRATION_ROLE,
  assertIsolatedCloneMigrationIdentity,
  getRequiredIsolatedCloneMigrationDatabaseUrl,
  runIsolatedCloneMigrationsWithIdentity,
  verifyIsolatedCloneMigrationIdentity,
} = require('../src/prisma/migrationIdentity.ts');
const {
  forwardMigrateDisposableClone,
} = require('../src/prisma/isolatedLifecycle.ts');
const {
  buildIsolatedRunnerChildEnv,
  parseCliArgs,
  runIsolatedPostgresTests,
  validateForwardMigrationTarget,
} = require('../scripts/runIsolatedPostgresTests.ts');

const BACKEND_ROOT = path.resolve(__dirname, '..');
const cloneDatabaseName = 'cfms_test_run_1700000000000_abcd1234';
const cloneApplicationUrl = `postgresql://cfms_app@127.0.0.1:55432/${cloneDatabaseName}`;

const loadM27EnvironmentValidator = () => {
  const previousCloneMode = process.env.CFMS_TEST_ISOLATED_CLONE;
  process.env.CFMS_TEST_ISOLATED_CLONE = 'true';
  let validate;
  try {
    jest.isolateModules(() => {
      ({ validateM27ForwardMigrationTestEnvironment: validate } = require('./validateTestEnvironment'));
    });
  } finally {
    if (previousCloneMode === undefined) delete process.env.CFMS_TEST_ISOLATED_CLONE;
    else process.env.CFMS_TEST_ISOLATED_CLONE = previousCloneMode;
  }
  return validate;
};

describe('M27 forward-migration validation pipeline (unit contracts)', () => {
  const validCloneIdentity = (databaseName) => ({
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

  it('rejects direct suite invocation before importing Prisma or constructing a client', () => {
    const prismaModuleFactory = jest.fn(() => ({ PrismaClient: jest.fn() }));
    const previousCloneMode = process.env.CFMS_TEST_ISOLATED_CLONE;
    delete process.env.CFMS_TEST_ISOLATED_CLONE;
    jest.resetModules();
    jest.doMock('@prisma/client', prismaModuleFactory);

    try {
      jest.isolateModules(() => {
        expect(() => require('./m27ForwardMigrationValidation.test.js'))
          .toThrow(/isolated clone runner/);
      });
      expect(prismaModuleFactory).not.toHaveBeenCalled();
    } finally {
      jest.dontMock('@prisma/client');
      jest.resetModules();
      if (previousCloneMode === undefined) delete process.env.CFMS_TEST_ISOLATED_CLONE;
      else process.env.CFMS_TEST_ISOLATED_CLONE = previousCloneMode;
    }
  });

  it('validates a pinned isolated clone and rejects shared or inconsistent M27 targets', () => {
    const validate = loadM27EnvironmentValidator();
    const environment = buildIsolatedRunnerChildEnv({
      baseEnv: { NODE_ENV: 'test' },
      cloneDatabaseName,
      port: 55432,
      testAppUrl: cloneApplicationUrl,
      testAdminUrl: `postgresql://cfms_test_admin@127.0.0.1:55432/${cloneDatabaseName}`,
      testRoleVerifierUrl: `postgresql://cfms_test_role_verifier@127.0.0.1:55432/${cloneDatabaseName}`,
      includeRoleVerifier: false,
    });

    expect(validate({ environment }).application.databaseName).toBe(cloneDatabaseName);
    expect(validate({ environment }).runtime.databaseName).toBe(cloneDatabaseName);

    const historicalChildEnvironment = buildIsolatedRunnerChildEnv({
      baseEnv: { NODE_ENV: 'test' },
      cloneDatabaseName,
      port: 55432,
      testAppUrl: cloneApplicationUrl,
      testAdminUrl: `postgresql://cfms_test_admin@127.0.0.1:55432/${cloneDatabaseName}`,
      testRoleVerifierUrl: `postgresql://cfms_test_role_verifier@127.0.0.1:55432/${cloneDatabaseName}`,
      includeRoleVerifier: false,
      untilMigration: HISTORICAL_M27_CUTOFF,
    });
    expect(historicalChildEnvironment.CFMS_RLS_VERIFICATION).toBeUndefined();
    expect(validate({ environment: historicalChildEnvironment }).application.databaseName).toBe(cloneDatabaseName);

    for (const overrides of [
      { CFMS_TEST_ISOLATED_CLONE: undefined },
      { CFMS_TEST_ISOLATED_DB_NAME: undefined },
      { CFMS_TEST_CONTAINER_PORT: undefined },
      { CFMS_TEST_CONTAINER_PORT: '5432' },
      { CFMS_TEST_ADMIN_DATABASE_URL: undefined },
      {
        CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app@127.0.0.1:55432/cfms_test',
        CFMS_TEST_ISOLATED_DB_NAME: 'cfms_test',
      },
      {
        CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app@127.0.0.1:55432/cfms_db',
      },
      {
        CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app@127.0.0.1:55432/odoo_main',
      },
      {
        CFMS_TEST_DATABASE_URL: `postgresql://cfms_app@127.0.0.1:5432/${cloneDatabaseName}`,
      },
      {
        CFMS_TEST_ISOLATED_DB_NAME: 'cfms_test_run_1700000000000_different',
      },
      {
        CFMS_APP_DATABASE_URL: `postgresql://cfms_app@127.0.0.1:55432/${cloneDatabaseName}_other`,
      },
      {
        CFMS_APP_DATABASE_URL: `postgresql://cfms_app@127.0.0.1:55433/${cloneDatabaseName}`,
      },
      {
        CFMS_APP_DATABASE_URL: 'postgresql://cfms_app@127.0.0.1:55432/cfms_test',
      },
      { CFMS_APP_DATABASE_URL: undefined },
    ]) {
      expect(() => validate({ environment: { ...environment, ...overrides } })).toThrow();
    }
  });

  it('selects only migrations strictly after M27 in original order and fails closed on invalid targets', () => {
    const migrationsDir = path.join(BACKEND_ROOT, 'prisma', 'migrations');
    const allDirs = fs
      .readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    const toHead = selectForwardMigrationsAfterCutoff(allDirs, HISTORICAL_M27_CUTOFF);
    expect(toHead.baselineMigrations).toHaveLength(27);
    expect(toHead.baselineMigrations[26]).toBe(HISTORICAL_M27_CUTOFF);
    expect(toHead.forwardMigrations).toHaveLength(13);
    expect(toHead.forwardMigrations[0]).toBe('20261125100000_add_tenant_permission_overrides_and_sessions');
    expect(toHead.forwardMigrations[12]).toBe('20261207180000_email_org_offboarding_lifecycle');
    expect(toHead.targetMigrations).toEqual([...toHead.baselineMigrations, ...toHead.forwardMigrations]);

    const { TEMPLATE_HISTORICAL_M27_EXTRA_CATALOG_PERMISSIONS } = require('../prisma/templateCatalogSpec.ts');
    const preSeededCodes = TEMPLATE_HISTORICAL_M27_EXTRA_CATALOG_PERMISSIONS.map(([code]) => code);
    expect(preSeededCodes).not.toContain('users.create');
    expect(preSeededCodes).not.toContain('roles.create');

    const partialTarget = '20261126140000_rbac_rls_02_approvals_impersonation';
    const partial = selectForwardMigrationsAfterCutoff(allDirs, HISTORICAL_M27_CUTOFF, partialTarget);
    expect(partial.forwardMigrations).toHaveLength(7);
    expect(partial.forwardMigrations[6]).toBe(partialTarget);

    expect(() => selectForwardMigrationsAfterCutoff(allDirs, HISTORICAL_M27_CUTOFF, HISTORICAL_M27_CUTOFF)).toThrow(
      /strictly after baseline cutoff/
    );
    expect(() =>
      selectForwardMigrationsAfterCutoff(allDirs, HISTORICAL_M27_CUTOFF, '20261116100000_add_communication_channels_and_idempotency')
    ).toThrow(/strictly after baseline cutoff/);
    expect(() =>
      selectForwardMigrationsAfterCutoff(allDirs, HISTORICAL_M27_CUTOFF, '20990101000000_nonexistent')
    ).toThrow(/Unknown untilMigration cutoff/);
    expect(() => selectForwardMigrationsAfterCutoff([HISTORICAL_M27_CUTOFF], HISTORICAL_M27_CUTOFF)).toThrow(
      /No forward migrations exist/
    );
  });

  it('enforces isolated clone migration URL and cfms_schema_owner identity safeguards', async () => {
    const validCloneDb = 'cfms_test_run_1700000000000_abcd1234';
    const validUrl = `postgresql://${MIGRATION_ROLE}:pw@127.0.0.1:55432/${validCloneDb}`;

    expect(
      getRequiredIsolatedCloneMigrationDatabaseUrl({
        [ISOLATED_CLONE_MIGRATION_DATABASE_ENV]: validUrl,
      })
    ).toBe(validUrl);

    for (const badDb of ['cfms_db', 'cfms_test', 'cfms_test_template_c23bbb9df6401f77']) {
      expect(() =>
        getRequiredIsolatedCloneMigrationDatabaseUrl({
          [ISOLATED_CLONE_MIGRATION_DATABASE_ENV]: `postgresql://${MIGRATION_ROLE}:pw@127.0.0.1:55432/${badDb}`,
        })
      ).toThrow(/cfms_test_run_\*/);
    }

    expect(() =>
      getRequiredIsolatedCloneMigrationDatabaseUrl({
        [ISOLATED_CLONE_MIGRATION_DATABASE_ENV]: `postgresql://${MIGRATION_ROLE}:pw@127.0.0.1:5432/${validCloneDb}`,
      })
    ).toThrow(/port 55432/);

    expect(() =>
      assertIsolatedCloneMigrationIdentity(validCloneIdentity(validCloneDb), validCloneDb, {
        shared_db_exists: true,
        odoo_role_exists: false,
      })
    ).toThrow(/shared cfms_db, cfms_test, or Odoo/);

    expect(() =>
      assertIsolatedCloneMigrationIdentity(
        { ...validCloneIdentity(validCloneDb), runtime_user: 'cfms_app', session_user: 'cfms_app' },
        validCloneDb
      )
    ).toThrow(/role cfms_schema_owner/);

    const disconnect = jest.fn(async () => undefined);
    await expect(
      verifyIsolatedCloneMigrationIdentity(
        validUrl,
        () => ({
          $queryRaw: async () => [validCloneIdentity(validCloneDb)],
          $disconnect: disconnect,
        }),
        validCloneDb
      )
    ).resolves.toBeUndefined();
    expect(disconnect).toHaveBeenCalledTimes(1);

    await expect(
      verifyIsolatedCloneMigrationIdentity(
        validUrl,
        () => ({ $queryRaw: async () => [], $disconnect: async () => undefined }),
        'cfms_test_run_1700000000000_different'
      )
    ).rejects.toThrow(/expected 'cfms_test_run_1700000000000_different'/);

    const runCommand = jest.fn(() => ({ status: 0 }));
    await runIsolatedCloneMigrationsWithIdentity({
      environment: { [ISOLATED_CLONE_MIGRATION_DATABASE_ENV]: validUrl },
      verifyIdentity: async () => undefined,
      runCommand,
      configPath: 'C:/tmp/prisma.forward.config.mjs',
      expectedDatabaseName: validCloneDb,
    });
    expect(runCommand).toHaveBeenCalledWith(
      process.execPath,
      expect.arrayContaining(['migrate', 'deploy', '--config', 'C:/tmp/prisma.forward.config.mjs']),
      expect.objectContaining({
        env: expect.objectContaining({ DATABASE_URL: validUrl }),
      })
    );
  });

  it('forwardMigrateDisposableClone applies 13 post-M27 migrations on clone, verifies state, and revokes owner access', async () => {
    const histSchema = loadHistoricalPrismaSchemaFromGit();
    const m27Manifest = computeTemplateManifest({
      backendRoot: BACKEND_ROOT,
      untilMigration: HISTORICAL_M27_CUTOFF,
      schemaText: histSchema.schemaText,
      schemaDigest: histSchema.schemaDigest,
      historicalSchemaCommit: HISTORICAL_M27_SCHEMA_COMMIT,
    });

    const cloneDb = 'cfms_test_run_1700000000100_feedface';
    const provisionerUrl = 'postgresql://cfms_test_provisioner:pw@127.0.0.1:55432/cfms_test_bootstrap_ctl';
    const migrationsDir = path.join(BACKEND_ROOT, 'prisma', 'migrations');
    const allMigrations = fs
      .readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    const executedProvisionerSql = [];
    let stageMigrationsCaptured = [];
    let stageDirCaptured = '';
    let ownerQueryPhase = 0;

    const mockProvisionerClient = {
      $queryRaw: jest.fn(async (strings) => {
        const sql = strings.join('?');
        if (sql.includes('cfms_isolated_container_marker')) {
          return [{
            current_database: 'cfms_test_bootstrap_ctl',
            current_user: 'cfms_test_provisioner',
            is_superuser: false,
            can_create_database: true,
            can_create_role: false,
            bypasses_rls: false,
            marker_env: 'cfms_isolated_postgres_16_test_container',
            shared_db_exists: false,
            odoo_role_exists: false,
          }];
        }
        if (sql.includes('shobj_description')) {
          return [{
            datname: m27Manifest.templateDatabaseName,
            owner_name: 'cfms_test_provisioner',
            app_can_connect: false,
            public_can_connect: false,
            description: JSON.stringify({
              templateTag: m27Manifest.templateTag,
              schemaDigest: m27Manifest.schemaDigest,
              migrationsDigest: m27Manifest.migrationsDigest,
              grantsDigest: m27Manifest.grantsDigest,
              catalogDigest: m27Manifest.catalogDigest,
              rlsTableCount: m27Manifest.rlsTableCount,
              rlsPolicyCount: m27Manifest.rlsPolicyCount,
              activeTableCount: m27Manifest.activeTableCount,
              untilMigration: HISTORICAL_M27_CUTOFF,
              historicalSchemaCommit: HISTORICAL_M27_SCHEMA_COMMIT,
              grantFiles: m27Manifest.grantFiles,
            }),
          }];
        }
        if (sql.includes('FROM pg_database')) {
          return [{ datname: cloneDb, owner_name: 'cfms_test_provisioner', datistemplate: false }];
        }
        if (sql.includes('FROM pg_stat_activity') && sql.includes('usename')) {
          return [];
        }
        if (sql.includes('FROM pg_stat_activity')) {
          return [{ cnt: 0 }];
        }
        return [];
      }),
      $executeRawUnsafe: jest.fn(async (sql) => {
        executedProvisionerSql.push(sql);
        return 0;
      }),
      $disconnect: jest.fn(async () => undefined),
    };

    const headInventory = require('../src/prisma/rlsInventory.ts').deriveSchemaAndRlsInventory(BACKEND_ROOT);
    const mockOwnerClient = {
      $queryRaw: jest.fn(async (strings) => {
        const sql = strings.join('?');
        if (sql.includes('FROM public._prisma_migrations')) {
          ownerQueryPhase += 1;
          const list = ownerQueryPhase === 1 ? m27Manifest.migrationNames : allMigrations;
          return list.map((name) => ({
            migration_name: name,
            finished_at: new Date(),
            rolled_back_at: null,
          }));
        }
        if (sql.includes('FROM pg_class')) {
          return headInventory.activeTables.map((tableName) => ({
            table_name: tableName,
            owner_name: MIGRATION_ROLE,
            rls_enabled: headInventory.rlsTables.includes(tableName),
            force_rls: false,
            policy_count: 0,
          }));
        }
        return [];
      }),
      $disconnect: jest.fn(async () => undefined),
    };

    const runCloneMigrations = jest.fn(async ({ environment, configPath, expectedDatabaseName }) => {
      expect(expectedDatabaseName).toBe(cloneDb);
      expect(environment[ISOLATED_CLONE_MIGRATION_DATABASE_ENV]).toContain(`/${cloneDb}`);
      const cfg = fs.readFileSync(configPath, 'utf8');
      const migMatch = cfg.match(/migrations:\s*\{\s*path:\s*"([^"]+)"/);
      const migDir = JSON.parse(`"${migMatch[1]}"`);
      stageDirCaptured = path.dirname(configPath);
      stageMigrationsCaptured = fs
        .readdirSync(migDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
    });

    const result = await forwardMigrateDisposableClone({
      provisionerUrl,
      schemaOwnerPassword: 'owner_pw',
      cloneDatabaseName: cloneDb,
      baselineManifest: m27Manifest,
      backendRoot: BACKEND_ROOT,
      clientFactory: (url) => (url.includes('cfms_test_provisioner') ? mockProvisionerClient : mockOwnerClient),
      verifyCloneIdentity: jest.fn(async () => undefined),
      runCloneMigrations,
      verifyRlsInventory: jest.fn(async () => headInventory),
    });

    expect(result.cloneDatabaseName).toBe(cloneDb);
    expect(result.templateDatabaseName).toBe(m27Manifest.templateDatabaseName);
    expect(result.baselineMigrationCount).toBe(27);
    expect(result.appliedForwardMigrations).toHaveLength(13);
    expect(result.totalMigrationCount).toBe(40);
    expect(result.activeTableCount).toBe(38);
    expect(result.rlsTableCount).toBe(24);
    expect(result.rlsPolicyCount).toBe(88);
    expect(stageMigrationsCaptured).toEqual(allMigrations);
    expect(fs.existsSync(stageDirCaptured)).toBe(false);
    expect(executedProvisionerSql.some((s) => s.includes('GRANT CONNECT, TEMPORARY') && s.includes('cfms_schema_owner'))).toBe(true);
    expect(executedProvisionerSql.some((s) => s.includes('REVOKE ALL ON DATABASE') && s.includes('cfms_schema_owner'))).toBe(true);
    expect(executedProvisionerSql.some((s) => s.includes(m27Manifest.templateDatabaseName))).toBe(false);

    // Fails closed if baseline manifest has no historical untilMigration
    await expect(
      forwardMigrateDisposableClone({
        provisionerUrl,
        schemaOwnerPassword: 'owner_pw',
        cloneDatabaseName: cloneDb,
        baselineManifest: { ...m27Manifest, untilMigration: undefined },
        backendRoot: BACKEND_ROOT,
      })
    ).rejects.toThrow(/historical baseline manifest/);

    // Fails closed if target is not a cfms_test_run_* clone
    await expect(
      forwardMigrateDisposableClone({
        provisionerUrl,
        schemaOwnerPassword: 'owner_pw',
        cloneDatabaseName: m27Manifest.templateDatabaseName,
        baselineManifest: m27Manifest,
        backendRoot: BACKEND_ROOT,
      })
    ).rejects.toThrow(/only cfms_test_run_\* clones/);
  });

  it('parses --forward-migrate / --verify-only runner flags, validates dependencies, and invokes forwardMigrateClone before teardown', async () => {
    expect(() => parseCliArgs(['--forward-migrate'], BACKEND_ROOT)).toThrow(/requires --until-migration/);
    expect(() => parseCliArgs(['--verify-only'], BACKEND_ROOT)).toThrow(/requires --forward-migrate/);
    expect(() =>
      validateForwardMigrationTarget(HISTORICAL_M27_CUTOFF, HISTORICAL_M27_CUTOFF, BACKEND_ROOT)
    ).toThrow(/strictly after baseline cutoff/);

    const parsed = parseCliArgs(
      ['--until-migration', HISTORICAL_M27_CUTOFF, '--forward-migrate', '--verify-only'],
      BACKEND_ROOT
    );
    expect(parsed.forwardMigrateTo).toBe('HEAD');
    expect(parsed.verifyOnly).toBe(true);

    const headFwdEnv = buildIsolatedRunnerChildEnv({
      baseEnv: { PATH: process.env.PATH },
      cloneDatabaseName: 'cfms_test_run_1700000000000_abcd1234',
      port: 55432,
      testAppUrl: 'postgresql://cfms_app:pw@127.0.0.1:55432/cfms_test_run_1700000000000_abcd1234',
      testAdminUrl: 'postgresql://cfms_test_admin:pw@127.0.0.1:55432/cfms_test_run_1700000000000_abcd1234',
      testRoleVerifierUrl: 'postgresql://cfms_test_role_verifier:pw@127.0.0.1:55432/cfms_test_run_1700000000000_abcd1234',
      includeRoleVerifier: false,
      untilMigration: HISTORICAL_M27_CUTOFF,
      forwardMigrateTo: 'HEAD',
    });
    expect(headFwdEnv.CFMS_RLS_VERIFICATION).toBe('true');

    const histSchema = loadHistoricalPrismaSchemaFromGit();
    const m27Manifest = computeTemplateManifest({
      backendRoot: BACKEND_ROOT,
      untilMigration: HISTORICAL_M27_CUTOFF,
      schemaText: histSchema.schemaText,
      schemaDigest: histSchema.schemaDigest,
      historicalSchemaCommit: HISTORICAL_M27_SCHEMA_COMMIT,
    });
    const forwardMigrateClone = jest.fn(async () => ({
      cloneDatabaseName: 'cfms_test_run_1700000000999_11223344',
      templateDatabaseName: m27Manifest.templateDatabaseName,
      fromMigration: HISTORICAL_M27_CUTOFF,
      toMigration: 'HEAD',
      baselineMigrationCount: 27,
      appliedForwardMigrations: ['m28'],
      totalMigrationCount: 40,
      activeTableCount: 38,
      rlsTableCount: 21,
      rlsPolicyCount: 80,
    }));
    const dropClone = jest.fn(async () => ({ dropped: true, terminatedPids: [], blockers: {} }));
    const runCommand = jest.fn(() => ({ status: 0 }));

    const verifyOnlyRes = await runIsolatedPostgresTests(
      ['--until-migration', HISTORICAL_M27_CUTOFF, '--forward-migrate', '--verify-only'],
      {
        backendRoot: BACKEND_ROOT,
        sweepOrphaned: jest.fn(async () => ({ inspected: [], dropped: [], skipped: [] })),
        ensureTemplate: jest.fn(async () => ({ manifest: m27Manifest, rebuilt: false })),
        createClone: jest.fn(async () => ({ cloneDatabaseName: 'cfms_test_run_1700000000999_11223344' })),
        forwardMigrateClone,
        dropClone,
        runCommand,
      }
    );
    expect(verifyOnlyRes.exitCode).toBe(0);
    expect(forwardMigrateClone).toHaveBeenCalledTimes(1);
    expect(runCommand).not.toHaveBeenCalled();
    expect(dropClone).toHaveBeenCalledTimes(1);
  });
});
