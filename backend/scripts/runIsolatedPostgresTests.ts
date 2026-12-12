import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildDatabaseUrlWithCredentials,
  createDisposableTestClone,
  dropDisposableTestClone,
  ensureIsolatedTestTemplate,
  forwardMigrateDisposableClone,
  getDefaultIsolatedCredentials,
  sweepOrphanedTestClones,
} from '../src/prisma/isolatedLifecycle';
import {
  HISTORICAL_M27_CUTOFF,
  selectForwardMigrationsAfterCutoff,
  selectMigrationsThroughCutoff,
  type TemplateManifest,
} from '../src/prisma/rlsInventory';
import {
  ISOLATED_TEST_CONTROL_DB,
  TEST_ADMIN_ROLE,
  TEST_APPLICATION_ROLE,
  TEST_PROVISIONER_ROLE,
  TEST_ROLE_VERIFIER_ROLE,
} from '../src/config/testDatabaseUrl';

export type SuiteKind = 'integration' | 'role-verification' | 'custom';

const JEST_BIN = require.resolve('jest/bin/jest');
const DEFAULT_BACKEND_ROOT = path.resolve(__dirname, '..');
const MIGRATION_NAME_PATTERN = /^\d{14}_[a-z0-9_]+$/;
const SUPPORTED_HISTORICAL_CUTOFFS = new Set<string>([HISTORICAL_M27_CUTOFF]);

export const validateUntilMigrationCutoff = (
  untilMigration: string,
  backendRoot = DEFAULT_BACKEND_ROOT
): string => {
  const trimmed = untilMigration.trim();
  if (!trimmed || trimmed !== untilMigration || !MIGRATION_NAME_PATTERN.test(trimmed)) {
    throw new Error(`Invalid --until-migration identifier: ${JSON.stringify(untilMigration)}`);
  }

  const migrationsDir = path.join(backendRoot, 'prisma', 'migrations');
  const migrationDirs = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  // Verify the cutoff exists in migrations directory without falling back to HEAD.
  selectMigrationsThroughCutoff(migrationDirs, trimmed);

  if (!SUPPORTED_HISTORICAL_CUTOFFS.has(trimmed)) {
    throw new Error(
      `Unsupported --until-migration cutoff '${trimmed}'; supported cutoffs: ${Array.from(SUPPORTED_HISTORICAL_CUTOFFS).join(', ')}`
    );
  }

  return trimmed;
};

export const validateForwardMigrationTarget = (
  target: string,
  fromCutoff: string,
  backendRoot = DEFAULT_BACKEND_ROOT
): string => {
  const trimmed = target.trim();
  if (!trimmed || trimmed !== target) {
    throw new Error(`Invalid --forward-migrate-to target: ${JSON.stringify(target)}`);
  }
  if (trimmed === 'HEAD') {
    const migrationsDir = path.join(backendRoot, 'prisma', 'migrations');
    const migrationDirs = fs
      .readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    selectForwardMigrationsAfterCutoff(migrationDirs, fromCutoff);
    return 'HEAD';
  }
  if (!MIGRATION_NAME_PATTERN.test(trimmed)) {
    throw new Error(`Invalid --forward-migrate-to identifier: ${JSON.stringify(target)}`);
  }
  const migrationsDir = path.join(backendRoot, 'prisma', 'migrations');
  const migrationDirs = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  selectForwardMigrationsAfterCutoff(migrationDirs, fromCutoff, trimmed);
  return trimmed;
};

export const parseCliArgs = (
  argv: string[],
  backendRoot = DEFAULT_BACKEND_ROOT
): {
  suite: SuiteKind;
  rebuildTemplate: boolean;
  includeRoleVerifier: boolean;
  untilMigration?: string;
  forwardMigrateTo?: string;
  verifyOnly?: boolean;
  jestArgs: string[];
} => {
  let suite: SuiteKind = 'integration';
  let rebuildTemplate = false;
  let includeRoleVerifier = false;
  let untilMigration: string | undefined;
  let rawForwardMigrateTo: string | undefined;
  let verifyOnly = false;
  const separatorIndex = argv.indexOf('--');
  const ownArgs = separatorIndex >= 0 ? argv.slice(0, separatorIndex) : argv;
  const jestArgs = separatorIndex >= 0 ? argv.slice(separatorIndex + 1) : [];

  for (let i = 0; i < ownArgs.length; i += 1) {
    const token = ownArgs[i];
    if (token === '--suite') {
      const next = ownArgs[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--suite requires a suite name (integration, role-verification, or custom)');
      }
      if (!['integration', 'role-verification', 'custom'].includes(next)) {
        throw new Error(`Unsupported --suite '${next}'`);
      }
      suite = next as SuiteKind;
      i += 1;
    } else if (token.startsWith('--suite=')) {
      const next = token.slice('--suite='.length).trim();
      if (!['integration', 'role-verification', 'custom'].includes(next)) {
        throw new Error(`Unsupported --suite '${next}'`);
      }
      suite = next as SuiteKind;
    } else if (token === '--rebuild-template') {
      rebuildTemplate = true;
    } else if (token === '--with-role-verifier') {
      includeRoleVerifier = true;
    } else if (token === '--verify-only') {
      verifyOnly = true;
    } else if (token === '--forward-migrate') {
      if (rawForwardMigrateTo !== undefined) {
        throw new Error('--forward-migrate / --forward-migrate-to may only be specified once');
      }
      rawForwardMigrateTo = 'HEAD';
    } else if (token.startsWith('--forward-migrate-to=')) {
      if (rawForwardMigrateTo !== undefined) {
        throw new Error('--forward-migrate / --forward-migrate-to may only be specified once');
      }
      rawForwardMigrateTo = token.slice('--forward-migrate-to='.length);
    } else if (token === '--forward-migrate-to') {
      if (rawForwardMigrateTo !== undefined) {
        throw new Error('--forward-migrate / --forward-migrate-to may only be specified once');
      }
      const next = ownArgs[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--forward-migrate-to requires a migration name or HEAD argument');
      }
      rawForwardMigrateTo = next;
      i += 1;
    } else if (token.startsWith('--until-migration=')) {
      if (untilMigration !== undefined) {
        throw new Error('--until-migration may only be specified once');
      }
      const rawValue = token.slice('--until-migration='.length);
      untilMigration = validateUntilMigrationCutoff(rawValue, backendRoot);
    } else if (token === '--until-migration') {
      if (untilMigration !== undefined) {
        throw new Error('--until-migration may only be specified once');
      }
      const next = ownArgs[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--until-migration requires a migration name argument');
      }
      untilMigration = validateUntilMigrationCutoff(next, backendRoot);
      i += 1;
    } else {
      throw new Error(`Unsupported isolated test runner argument '${token}'`);
    }
  }

  if (untilMigration !== undefined && rebuildTemplate) {
    throw new Error(
      `--rebuild-template cannot be combined with --until-migration '${untilMigration}'; refusing to overwrite or rebuild verified historical template`
    );
  }

  let forwardMigrateTo: string | undefined;
  if (rawForwardMigrateTo !== undefined) {
    if (untilMigration === undefined) {
      throw new Error('--forward-migrate / --forward-migrate-to requires --until-migration');
    }
    forwardMigrateTo = validateForwardMigrationTarget(rawForwardMigrateTo, untilMigration, backendRoot);
  }

  if (verifyOnly && forwardMigrateTo === undefined) {
    throw new Error('--verify-only requires --forward-migrate or --forward-migrate-to');
  }

  if (suite === 'role-verification') {
    includeRoleVerifier = true;
  }

  return {
    suite,
    rebuildTemplate,
    includeRoleVerifier,
    untilMigration,
    ...(forwardMigrateTo !== undefined ? { forwardMigrateTo, verifyOnly } : {}),
    jestArgs,
  };
};

const hasExplicitJestDiscoveryOverride = (args: string[]): boolean =>
  args.some((arg) =>
    arg === '--config'
    || arg.startsWith('--config=')
    || arg === '-c'
    || arg === '--testMatch'
    || arg.startsWith('--testMatch=')
    || arg === '--testPathIgnorePatterns'
    || arg.startsWith('--testPathIgnorePatterns=')
  );

export const resolveJestArguments = (suite: SuiteKind, extraArgs: string[]): string[] => {
  if (suite === 'integration') {
    return ['--config', 'jest.postgres.integration.config.js', '--runInBand', '--detectOpenHandles', ...extraArgs];
  }
  if (suite === 'role-verification') {
    return [
      '--runInBand',
      '--detectOpenHandles',
      '--testMatch',
      '**/*.test.js',
      '--runTestsByPath',
      'tests/runtimeRoleVerification.test.js',
      'tests/complaintReclassification.test.js',
      'tests/slaHistoryPrivileges.test.js',
      ...extraArgs,
    ];
  }
  if (extraArgs.length === 0) {
    throw new Error('Suite "custom" requires explicit Jest arguments after `--`');
  }
  if (extraArgs.includes('--runTestsByPath') && !hasExplicitJestDiscoveryOverride(extraArgs)) {
    return [
      '--runInBand',
      '--detectOpenHandles',
      '--testMatch',
      '**/*.test.js',
      '--testPathIgnorePatterns',
      '/node_modules/',
      ...extraArgs,
    ];
  }
  return ['--runInBand', '--detectOpenHandles', ...extraArgs];
};

export const buildIsolatedRunnerChildEnv = ({
  baseEnv = process.env,
  cloneDatabaseName,
  port,
  testAppUrl,
  testAdminUrl,
  testRoleVerifierUrl,
  includeRoleVerifier,
  untilMigration,
  forwardMigrateTo,
}: {
  baseEnv?: NodeJS.ProcessEnv;
  cloneDatabaseName: string;
  port: number;
  testAppUrl: string;
  testAdminUrl: string;
  testRoleVerifierUrl: string;
  includeRoleVerifier: boolean;
  untilMigration?: string;
  forwardMigrateTo?: string;
}): NodeJS.ProcessEnv => {
  const rlsVerificationActive =
    untilMigration === undefined
    || (
      forwardMigrateTo !== undefined
      && (forwardMigrateTo === 'HEAD' || forwardMigrateTo >= '20261126140000_rbac_rls_02_approvals_impersonation')
    );
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    NODE_ENV: 'test',
    CFMS_TEST_ISOLATED_CLONE: 'true',
    CFMS_TEST_ISOLATED_DB_NAME: cloneDatabaseName,
    CFMS_TEST_CONTAINER_PORT: String(port),
    CFMS_TEST_DATABASE_URL: testAppUrl,
    CFMS_TEST_ADMIN_DATABASE_URL: testAdminUrl,
    CFMS_APP_ROLE_VERIFICATION: 'true',
    CFMS_APP_DATABASE_URL: testAppUrl,
    ...(rlsVerificationActive ? { CFMS_RLS_VERIFICATION: 'true' } : {}),
  };
  if (!rlsVerificationActive) {
    delete childEnv.CFMS_RLS_VERIFICATION;
  }
  for (const name of [
    'DATABASE_URL',
    'CFMS_TEST_MIGRATION_DATABASE_URL',
    'CFMS_TEST_CLONE_MIGRATION_DATABASE_URL',
    'CFMS_TEST_TEMPLATE_MIGRATION_DATABASE_URL',
    'CFMS_TEST_BOOTSTRAP_DATABASE_URL',
    'CFMS_TEST_PROVISIONER_DATABASE_URL',
    'CFMS_TEST_ROLE_VERIFIER_DATABASE_URL',
    'CFMS_TEST_CONTAINER_INIT_PASSWORD',
    'CFMS_TEST_APP_PASSWORD',
    'CFMS_TEST_ADMIN_PASSWORD',
    'CFMS_TEST_SCHEMA_OWNER_PASSWORD',
    'CFMS_TEST_PROVISIONER_PASSWORD',
    'CFMS_TEST_ROLE_VERIFIER_PASSWORD',
  ]) {
    delete childEnv[name];
  }
  if (includeRoleVerifier) {
    childEnv.CFMS_TEST_ROLE_VERIFIER_DATABASE_URL = testRoleVerifierUrl;
  }
  return childEnv;
};

export type RunnerDependencies = {
  backendRoot?: string;
  environment?: NodeJS.ProcessEnv;
  sweepOrphaned?: typeof sweepOrphanedTestClones;
  ensureTemplate?: typeof ensureIsolatedTestTemplate;
  createClone?: typeof createDisposableTestClone;
  forwardMigrateClone?: typeof forwardMigrateDisposableClone;
  dropClone?: typeof dropDisposableTestClone;
  runCommand?: typeof spawnSync;
};

export const assertSelectedTemplateMatchesCutoff = (
  manifest: TemplateManifest,
  untilMigration?: string
): void => {
  if (untilMigration === undefined) {
    if (manifest.untilMigration !== undefined) {
      throw new Error(
        `Full-HEAD test run unexpectedly received historical template '${manifest.templateDatabaseName}' (${manifest.untilMigration})`
      );
    }
    return;
  }
  if (manifest.untilMigration !== untilMigration) {
    throw new Error(
      `Historical template cutoff mismatch: expected '${untilMigration}', got '${manifest.untilMigration ?? 'HEAD'}' (${manifest.templateDatabaseName})`
    );
  }
  if (
    manifest.migrationNames.length !== 27
    || manifest.migrationNames[26] !== HISTORICAL_M27_CUTOFF
    || manifest.migrationNames.some((name) => name >= '20261125')
  ) {
    throw new Error(
      `Selected historical template '${manifest.templateDatabaseName}' does not match Migration-27 baseline`
    );
  }
};

export const runIsolatedPostgresTests = async (
  argv = process.argv.slice(2),
  {
    backendRoot = DEFAULT_BACKEND_ROOT,
    environment = process.env,
    sweepOrphaned = sweepOrphanedTestClones,
    ensureTemplate = ensureIsolatedTestTemplate,
    createClone = createDisposableTestClone,
    forwardMigrateClone = forwardMigrateDisposableClone,
    dropClone = dropDisposableTestClone,
    runCommand = spawnSync,
  }: RunnerDependencies = {}
): Promise<{
  exitCode: number;
  manifest: TemplateManifest;
  rebuilt: boolean;
  cloneDatabaseName: string;
  resolvedJestArgs: string[];
}> => {
  const { suite, rebuildTemplate, includeRoleVerifier, untilMigration, forwardMigrateTo, verifyOnly, jestArgs } = parseCliArgs(argv, backendRoot);
  const resolvedJestArgs = verifyOnly ? [] : resolveJestArguments(suite, jestArgs);
  const creds = getDefaultIsolatedCredentials(environment);
  const provisionerUrl = environment.CFMS_TEST_PROVISIONER_DATABASE_URL?.trim()
    || buildDatabaseUrlWithCredentials({
      baseControlUrl: `postgresql://${TEST_PROVISIONER_ROLE}@${creds.host}:${creds.port}/${ISOLATED_TEST_CONTROL_DB}`,
      databaseName: ISOLATED_TEST_CONTROL_DB,
      role: TEST_PROVISIONER_ROLE,
      password: creds.provisionerPassword,
    });

  await sweepOrphaned({ provisionerUrl });

  const { manifest, rebuilt } = await ensureTemplate({
    provisionerUrl,
    schemaOwnerPassword: creds.schemaOwnerPassword,
    rebuild: untilMigration === undefined ? rebuildTemplate : false,
    ...(untilMigration !== undefined ? { untilMigration } : {}),
  });
  assertSelectedTemplateMatchesCutoff(manifest, untilMigration);

  const { cloneDatabaseName } = await createClone({
    provisionerUrl,
    manifest,
    includeRoleVerifier,
  });

  const baseControl = `postgresql://${TEST_PROVISIONER_ROLE}@${creds.host}:${creds.port}/${cloneDatabaseName}`;
  const testAppUrl = buildDatabaseUrlWithCredentials({
    baseControlUrl: baseControl,
    databaseName: cloneDatabaseName,
    role: TEST_APPLICATION_ROLE,
    password: creds.appPassword,
  });
  const testAdminUrl = buildDatabaseUrlWithCredentials({
    baseControlUrl: baseControl,
    databaseName: cloneDatabaseName,
    role: TEST_ADMIN_ROLE,
    password: creds.adminPassword,
  });
  const testRoleVerifierUrl = buildDatabaseUrlWithCredentials({
    baseControlUrl: baseControl,
    databaseName: cloneDatabaseName,
    role: TEST_ROLE_VERIFIER_ROLE,
    password: creds.roleVerifierPassword,
  });

  let testExitCode = 1;
  try {
    if (forwardMigrateTo !== undefined) {
      const forwardResult = await forwardMigrateClone({
        provisionerUrl,
        schemaOwnerPassword: creds.schemaOwnerPassword,
        cloneDatabaseName,
        baselineManifest: manifest,
        toMigration: forwardMigrateTo === 'HEAD' ? undefined : forwardMigrateTo,
        backendRoot,
        environment,
      });
      console.log(
        JSON.stringify({
          action: 'forward_migrate_clone',
          ...forwardResult,
        })
      );
    }

    if (verifyOnly) {
      testExitCode = 0;
    } else {
      const childEnv = buildIsolatedRunnerChildEnv({
        baseEnv: environment,
        cloneDatabaseName,
        port: creds.port,
        testAppUrl,
        testAdminUrl,
        testRoleVerifierUrl,
        includeRoleVerifier,
        untilMigration,
        forwardMigrateTo,
      });

      const result = runCommand(process.execPath, [JEST_BIN, ...resolvedJestArgs], {
        cwd: backendRoot,
        env: childEnv,
        stdio: 'inherit',
      });

      if (result.error) {
        throw result.error;
      }
      testExitCode = result.status ?? 1;
    }
  } finally {
    try {
      const teardown = await dropClone({
        provisionerUrl,
        cloneDatabaseName,
        forceTerminate: true,
      });
      console.log(
        JSON.stringify({
          action: 'teardown_clone',
          templateDatabaseName: manifest.templateDatabaseName,
          untilMigration: manifest.untilMigration ?? null,
          rebuilt,
          cloneDatabaseName,
          dropped: teardown.dropped,
          terminatedPids: teardown.terminatedPids,
        })
      );
    } catch (teardownError) {
      console.error(
        `CRITICAL: Isolated clone teardown failed for ${cloneDatabaseName}: ${
          teardownError instanceof Error ? teardownError.message : String(teardownError)
        }`
      );
      if (testExitCode === 0) testExitCode = 1;
    }
  }

  return {
    exitCode: testExitCode,
    manifest,
    rebuilt,
    cloneDatabaseName,
    resolvedJestArgs,
  };
};

if (require.main === module) {
  runIsolatedPostgresTests()
    .then((result) => {
      process.exitCode = result.exitCode;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Isolated PostgreSQL test run aborted: ${message}`);
      process.exitCode = 1;
    });
}
