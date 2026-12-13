'use strict';

const path = require('node:path');
const {
  assertSelectedTemplateMatchesCutoff,
  buildIsolatedRunnerChildEnv,
  parseCliArgs,
  resolveJestArguments,
  runIsolatedPostgresTests,
  validateUntilMigrationCutoff,
} = require('../scripts/runIsolatedPostgresTests.ts');
const {
  HISTORICAL_M27_CUTOFF,
  HISTORICAL_M27_SCHEMA_COMMIT,
  computeTemplateManifest,
  loadHistoricalPrismaSchemaFromGit,
} = require('../src/prisma/rlsInventory.ts');

const BACKEND_ROOT = path.resolve(__dirname, '..');

describe('isolated PostgreSQL test runner historical-cutoff & RLS support', () => {
  it('parses and validates M27 --until-migration (both space and = forms) and forwards args after --', () => {
    const parsedSpace = parseCliArgs(
      [
        '--until-migration',
        HISTORICAL_M27_CUTOFF,
        '--with-role-verifier',
        '--suite',
        'custom',
        '--',
        '--runTestsByPath',
        'tests/runtimeRoleVerification.test.js',
        'tests/auditLogPrivileges.postgres.integration.test.js',
      ],
      BACKEND_ROOT
    );

    expect(parsedSpace).toEqual({
      suite: 'custom',
      rebuildTemplate: false,
      includeRoleVerifier: true,
      untilMigration: HISTORICAL_M27_CUTOFF,
      jestArgs: [
        '--runTestsByPath',
        'tests/runtimeRoleVerification.test.js',
        'tests/auditLogPrivileges.postgres.integration.test.js',
      ],
    });

    const parsedEquals = parseCliArgs(
      [`--until-migration=${HISTORICAL_M27_CUTOFF}`, '--suite=role-verification'],
      BACKEND_ROOT
    );
    expect(parsedEquals.untilMigration).toBe(HISTORICAL_M27_CUTOFF);
    expect(parsedEquals.suite).toBe('role-verification');
    expect(parsedEquals.includeRoleVerifier).toBe(true);
  });

  it('rejects missing, malformed, unknown, duplicate, unsupported cutoffs, unknown flags, and --rebuild-template conflicts', () => {
    expect(() => parseCliArgs(['--until-migration'], BACKEND_ROOT)).toThrow(/requires a migration name/);
    expect(() => parseCliArgs(['--until-migration', '--with-role-verifier'], BACKEND_ROOT)).toThrow(/requires a migration name/);
    expect(() => parseCliArgs(['--until-migration='], BACKEND_ROOT)).toThrow(/Invalid --until-migration/);
    expect(() => parseCliArgs(['--until-migration', '../bad'], BACKEND_ROOT)).toThrow(/Invalid --until-migration/);
    expect(() => validateUntilMigrationCutoff('20990101000000_nonexistent', BACKEND_ROOT)).toThrow(/Unknown untilMigration cutoff/);
    expect(() =>
      validateUntilMigrationCutoff('20261125100000_add_tenant_permission_overrides_and_sessions', BACKEND_ROOT)
    ).toThrow(/Unsupported --until-migration cutoff/);
    expect(() =>
      parseCliArgs(['--until-migration', HISTORICAL_M27_CUTOFF, `--until-migration=${HISTORICAL_M27_CUTOFF}`], BACKEND_ROOT)
    ).toThrow(/only be specified once/);
    expect(() => parseCliArgs(['--until-migraton', HISTORICAL_M27_CUTOFF], BACKEND_ROOT)).toThrow(/Unsupported isolated test runner argument/);
    expect(() =>
      parseCliArgs(['--until-migration', HISTORICAL_M27_CUTOFF, '--rebuild-template'], BACKEND_ROOT)
    ).toThrow(/--rebuild-template cannot be combined with --until-migration/);
  });

  it('preserves custom Jest args verbatim and enables explicit-path discovery when --runTestsByPath is used without config overrides', () => {
    const resolved = resolveJestArguments('custom', [
      '--runTestsByPath',
      'tests/runtimeRoleVerification.test.js',
      'tests/auditLogPrivileges.postgres.integration.test.js',
    ]);
    expect(resolved).toEqual([
      '--runInBand',
      '--detectOpenHandles',
      '--testMatch',
      '**/*.test.js',
      '--testPathIgnorePatterns',
      '/node_modules/',
      '--runTestsByPath',
      'tests/runtimeRoleVerification.test.js',
      'tests/auditLogPrivileges.postgres.integration.test.js',
    ]);

    const explicitConfig = resolveJestArguments('custom', [
      '--config',
      'jest.postgres.integration.config.js',
      '--runTestsByPath',
      'tests/auditLogPrivileges.postgres.integration.test.js',
    ]);
    expect(explicitConfig).toEqual([
      '--runInBand',
      '--detectOpenHandles',
      '--config',
      'jest.postgres.integration.config.js',
      '--runTestsByPath',
      'tests/auditLogPrivileges.postgres.integration.test.js',
    ]);
  });

  it('sets CFMS_RLS_VERIFICATION=true for full HEAD and removes it for M27 historical runs', () => {
    const headEnv = buildIsolatedRunnerChildEnv({
      baseEnv: { PATH: process.env.PATH },
      cloneDatabaseName: 'cfms_test_run_1700000000000_abcd1234',
      port: 55432,
      testAppUrl: 'postgresql://cfms_app:pw@127.0.0.1:55432/cfms_test_run_1700000000000_abcd1234',
      testAdminUrl: 'postgresql://cfms_test_admin:pw@127.0.0.1:55432/cfms_test_run_1700000000000_abcd1234',
      testRoleVerifierUrl: 'postgresql://cfms_test_role_verifier:pw@127.0.0.1:55432/cfms_test_run_1700000000000_abcd1234',
      includeRoleVerifier: false,
      untilMigration: undefined,
    });
    expect(headEnv.CFMS_RLS_VERIFICATION).toBe('true');
    expect(headEnv.CFMS_APP_ROLE_VERIFICATION).toBe('true');
    expect(headEnv.CFMS_TEST_ROLE_VERIFIER_DATABASE_URL).toBeUndefined();
    expect(headEnv.CFMS_TEST_PROVISIONER_DATABASE_URL).toBeUndefined();
    expect(headEnv.CFMS_TEST_TEMPLATE_MIGRATION_DATABASE_URL).toBeUndefined();

    const m27Env = buildIsolatedRunnerChildEnv({
      baseEnv: {
        PATH: process.env.PATH,
        CFMS_RLS_VERIFICATION: 'true',
        DATABASE_URL: 'postgresql://bad',
        CFMS_TEST_PROVISIONER_DATABASE_URL: 'postgresql://provisioner:secret@localhost:55432/cfms_test_bootstrap_ctl',
        CFMS_TEST_TEMPLATE_MIGRATION_DATABASE_URL: 'postgresql://owner:secret@localhost:55432/cfms_test_template_abcdef0123456789',
        CFMS_TEST_ROLE_VERIFIER_DATABASE_URL: 'postgresql://verifier:secret@localhost:55432/cfms_test_run_1700000000000_abcd1234',
        CFMS_TEST_ROLE_VERIFIER_PASSWORD: 'secret',
        CFMS_TEST_EMAIL_WORKER_PASSWORD: 'secret',
      },
      cloneDatabaseName: 'cfms_test_run_1700000000000_abcd1234',
      port: 55432,
      testAppUrl: 'postgresql://cfms_app:pw@127.0.0.1:55432/cfms_test_run_1700000000000_abcd1234',
      testAdminUrl: 'postgresql://cfms_test_admin:pw@127.0.0.1:55432/cfms_test_run_1700000000000_abcd1234',
      testRoleVerifierUrl: 'postgresql://cfms_test_role_verifier:pw@127.0.0.1:55432/cfms_test_run_1700000000000_abcd1234',
      includeRoleVerifier: true,
      untilMigration: HISTORICAL_M27_CUTOFF,
    });
    expect(m27Env.CFMS_RLS_VERIFICATION).toBeUndefined();
    expect(m27Env.CFMS_APP_ROLE_VERIFICATION).toBe('true');
    expect(m27Env.CFMS_TEST_ROLE_VERIFIER_DATABASE_URL).toContain('cfms_test_role_verifier');
    expect(m27Env.CFMS_TEST_PROVISIONER_DATABASE_URL).toBeUndefined();
    expect(m27Env.CFMS_TEST_TEMPLATE_MIGRATION_DATABASE_URL).toBeUndefined();
    expect(m27Env.CFMS_TEST_ROLE_VERIFIER_PASSWORD).toBeUndefined();
    expect(m27Env.CFMS_TEST_APP_PASSWORD).toBeUndefined();
    expect(m27Env.CFMS_TEST_ADMIN_PASSWORD).toBeUndefined();
    expect(m27Env.CFMS_TEST_EMAIL_WORKER_PASSWORD).toBe('secret');
    expect(m27Env.DATABASE_URL).toBeUndefined();
  });

  it('forwards M27 cutoff to ensureIsolatedTestTemplate, fails closed on HEAD fallback, and cleans disposable clone', async () => {
    const histSchema = loadHistoricalPrismaSchemaFromGit();
    const m27Manifest = computeTemplateManifest({
      backendRoot: BACKEND_ROOT,
      untilMigration: HISTORICAL_M27_CUTOFF,
      schemaText: histSchema.schemaText,
      schemaDigest: histSchema.schemaDigest,
      historicalSchemaCommit: HISTORICAL_M27_SCHEMA_COMMIT,
    });
    const headManifest = computeTemplateManifest({ backendRoot: BACKEND_ROOT });

    const ensureTemplate = jest.fn(async () => ({ manifest: m27Manifest, rebuilt: false }));
    const createClone = jest.fn(async () => ({ cloneDatabaseName: 'cfms_test_run_1700000000001_deadbeef' }));
    const dropClone = jest.fn(async () => ({ dropped: true, terminatedPids: [], blockers: {} }));
    const runCommand = jest.fn(() => ({ status: 0 }));

    const result = await runIsolatedPostgresTests(
      [
        '--until-migration',
        HISTORICAL_M27_CUTOFF,
        '--with-role-verifier',
        '--suite',
        'custom',
        '--',
        '--runTestsByPath',
        'tests/runtimeRoleVerification.test.js',
        'tests/auditLogPrivileges.postgres.integration.test.js',
      ],
      {
        backendRoot: BACKEND_ROOT,
        environment: { PATH: process.env.PATH, CFMS_RLS_VERIFICATION: 'true' },
        sweepOrphaned: jest.fn(async () => ({ inspected: [], dropped: [], skipped: [] })),
        ensureTemplate,
        createClone,
        dropClone,
        runCommand,
      }
    );

    expect(result.exitCode).toBe(0);
    expect(ensureTemplate).toHaveBeenCalledWith(expect.objectContaining({
      rebuild: false,
      untilMigration: HISTORICAL_M27_CUTOFF,
    }));
    expect(createClone).toHaveBeenCalledWith(expect.objectContaining({
      manifest: m27Manifest,
      includeRoleVerifier: true,
    }));
    expect(runCommand).toHaveBeenCalledTimes(1);
    const spawnEnv = runCommand.mock.calls[0][2].env;
    expect(spawnEnv.CFMS_RLS_VERIFICATION).toBeUndefined();
    expect(spawnEnv.CFMS_TEST_ISOLATED_DB_NAME).toBe('cfms_test_run_1700000000001_deadbeef');
    expect(dropClone).toHaveBeenCalledWith(expect.objectContaining({
      cloneDatabaseName: 'cfms_test_run_1700000000001_deadbeef',
      forceTerminate: true,
    }));

    // Fail closed if ensureTemplate ever returns a HEAD manifest for an M27 request
    expect(() => assertSelectedTemplateMatchesCutoff(headManifest, HISTORICAL_M27_CUTOFF)).toThrow(/cutoff mismatch/);
    await expect(
      runIsolatedPostgresTests(
        ['--until-migration', HISTORICAL_M27_CUTOFF, '--suite', 'custom', '--', '--runTestsByPath', 'tests/runtimeRoleVerification.test.js'],
        {
          backendRoot: BACKEND_ROOT,
          sweepOrphaned: jest.fn(async () => ({ inspected: [], dropped: [], skipped: [] })),
          ensureTemplate: jest.fn(async () => ({ manifest: headManifest, rebuilt: false })),
          createClone: jest.fn(),
          dropClone: jest.fn(),
          runCommand: jest.fn(),
        }
      )
    ).rejects.toThrow(/cutoff mismatch/);
  });

  it('preserves full-HEAD behavior when --until-migration is omitted', async () => {
    const headManifest = computeTemplateManifest({ backendRoot: BACKEND_ROOT });
    const ensureTemplate = jest.fn(async () => ({ manifest: headManifest, rebuilt: false }));
    const createClone = jest.fn(async () => ({ cloneDatabaseName: 'cfms_test_run_1700000000002_cafebabe' }));
    const dropClone = jest.fn(async () => ({ dropped: true, terminatedPids: [], blockers: {} }));
    const runCommand = jest.fn(() => ({ status: 0 }));

    const result = await runIsolatedPostgresTests(
      ['--suite', 'integration', '--rebuild-template'],
      {
        backendRoot: BACKEND_ROOT,
        environment: { PATH: process.env.PATH },
        sweepOrphaned: jest.fn(async () => ({ inspected: [], dropped: [], skipped: [] })),
        ensureTemplate,
        createClone,
        dropClone,
        runCommand,
      }
    );

    expect(result.exitCode).toBe(0);
    expect(ensureTemplate).toHaveBeenCalledWith(expect.objectContaining({ rebuild: true }));
    expect(ensureTemplate.mock.calls[0][0].untilMigration).toBeUndefined();
    expect(runCommand.mock.calls[0][2].env.CFMS_RLS_VERIFICATION).toBe('true');
  });
});
