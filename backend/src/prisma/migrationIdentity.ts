import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { Prisma, PrismaClient } from '@prisma/client';
import { ISOLATED_TEST_RUN_DB_PATTERN } from '../config/testDatabaseUrl';

export const MIGRATION_ROLE = 'cfms_schema_owner';
export const MIGRATION_DATABASE = 'cfms_db';
export const TEST_MIGRATION_DATABASE = 'cfms_test';
export const TEST_MIGRATION_DATABASE_ENV = 'CFMS_TEST_MIGRATION_DATABASE_URL';
export const ISOLATED_TEMPLATE_MIGRATION_DATABASE_ENV = 'CFMS_TEST_TEMPLATE_MIGRATION_DATABASE_URL';
export const ISOLATED_CLONE_MIGRATION_DATABASE_ENV = 'CFMS_TEST_CLONE_MIGRATION_DATABASE_URL';
export const ISOLATED_TEMPLATE_DATABASE_PATTERN = /^cfms_test_template_[a-z0-9_]{8,40}$/;
export const TEST_MIGRATION_PORT = 5432;
export const DEFAULT_ISOLATED_MIGRATION_PORT = 55432;

const TEST_MIGRATION_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

type Environment = NodeJS.ProcessEnv;

export type MigrationIdentity = {
  database_name: string;
  session_user: string;
  runtime_user: string;
};

export type MigrationRoleIdentity = MigrationIdentity & {
  is_superuser: boolean;
  can_create_database: boolean;
  can_create_role: boolean;
  is_replication: boolean;
  bypasses_rls: boolean;
  inherits_roles: boolean;
  has_role_membership: boolean;
};

export type TestMigrationIdentity = MigrationRoleIdentity;

type MigrationIdentityClient = {
  $queryRaw<T>(query: unknown): Promise<T>;
  $disconnect(): Promise<unknown>;
};

type MigrationIdentityClientFactory = (databaseUrl: string) => MigrationIdentityClient;

export type MigrationRunner = (
  command: string,
  args: string[],
  options: { env: Environment; stdio: 'inherit' }
) => SpawnSyncReturns<Buffer>;

export const getRequiredMigrationDatabaseUrl = (environment: Environment = process.env): string => {
  const migrationUrl = environment.DATABASE_URL?.trim();
  if (!migrationUrl) {
    throw new Error('DATABASE_URL is required for Prisma migrations and must belong to the migration role');
  }

  let databaseName: string;
  try {
    const parsed = new URL(migrationUrl);
    databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
    if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname) {
      throw new Error('invalid protocol or host');
    }
  } catch {
    throw new Error(`DATABASE_URL must target the PostgreSQL database ${MIGRATION_DATABASE}`);
  }

  if (databaseName !== MIGRATION_DATABASE) {
    throw new Error(`DATABASE_URL must target the PostgreSQL database ${MIGRATION_DATABASE}`);
  }

  return migrationUrl;
};

export const getRequiredTestMigrationDatabaseUrl = (environment: Environment = process.env): string => {
  const migrationUrl = environment[TEST_MIGRATION_DATABASE_ENV]?.trim();
  if (!migrationUrl) {
    throw new Error(`${TEST_MIGRATION_DATABASE_ENV} is required for test migrations`);
  }

  let parsed: URL;
  try {
    parsed = new URL(migrationUrl);
  } catch {
    throw new Error(`${TEST_MIGRATION_DATABASE_ENV} must be a valid local PostgreSQL URL`);
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  let databaseName: string;
  try {
    databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  } catch {
    throw new Error(`${TEST_MIGRATION_DATABASE_ENV} must target the PostgreSQL database ${TEST_MIGRATION_DATABASE}`);
  }
  const port = parsed.port ? Number(parsed.port) : 5432;

  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !TEST_MIGRATION_HOSTS.has(hostname)) {
    throw new Error(`${TEST_MIGRATION_DATABASE_ENV} must target a local PostgreSQL host`);
  }
  if (databaseName !== TEST_MIGRATION_DATABASE) {
    throw new Error(`${TEST_MIGRATION_DATABASE_ENV} must target the PostgreSQL database ${TEST_MIGRATION_DATABASE}`);
  }
  if (port !== TEST_MIGRATION_PORT) {
    throw new Error(`${TEST_MIGRATION_DATABASE_ENV} must use PostgreSQL port ${TEST_MIGRATION_PORT}`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`${TEST_MIGRATION_DATABASE_ENV} must not contain connection target overrides`);
  }

  return migrationUrl;
};

export const assertMigrationDatabaseIdentity = (
  identity: MigrationRoleIdentity,
  expectedRole = MIGRATION_ROLE,
  expectedDatabase = MIGRATION_DATABASE
): void => {
  if (identity.database_name !== expectedDatabase) {
    throw new Error(`Prisma migrations require the PostgreSQL database ${expectedDatabase}`);
  }
  if (identity.session_user !== expectedRole || identity.runtime_user !== expectedRole) {
    throw new Error(`Prisma migrations require a PostgreSQL connection established as role ${expectedRole}`);
  }
  if (identity.is_superuser !== false) {
    throw new Error('Prisma migrations require a non-superuser migration role');
  }
  if (identity.can_create_database !== false) {
    throw new Error('Prisma migration role must not have CREATEDB');
  }
  if (identity.can_create_role !== false) {
    throw new Error('Prisma migration role must not have CREATEROLE');
  }
  if (identity.is_replication !== false) {
    throw new Error('Prisma migration role must not have replication privileges');
  }
  if (identity.bypasses_rls !== false) {
    throw new Error('Prisma migration role must not bypass row-level security');
  }
  if (identity.inherits_roles !== false) {
    throw new Error('Prisma migration role must use NOINHERIT');
  }
  if (identity.has_role_membership !== false) {
    throw new Error('Prisma migration role must not have PostgreSQL role memberships');
  }
};

export const assertTestMigrationDatabaseIdentity = (identity: TestMigrationIdentity): void => {
  assertMigrationDatabaseIdentity(identity, MIGRATION_ROLE, TEST_MIGRATION_DATABASE);
  if (identity.is_superuser !== false) {
    throw new Error('Test Prisma migrations require a non-superuser migration role');
  }
};

const defaultMigrationIdentityClientFactory: MigrationIdentityClientFactory = (databaseUrl) =>
  new PrismaClient({ datasources: { db: { url: databaseUrl } }, log: ['warn', 'error'] });

const PRISMA_CLI_ENTRY = require.resolve('prisma/build/index.js');

export const verifyMigrationDatabaseIdentity = async (
  databaseUrl: string,
  clientFactory: MigrationIdentityClientFactory = defaultMigrationIdentityClientFactory
): Promise<void> => {
  const client = clientFactory(databaseUrl);
  try {
    const rows = await client.$queryRaw<MigrationRoleIdentity[]>(Prisma.sql`
      SELECT
        current_database() AS database_name,
        session_user AS session_user,
        current_user AS runtime_user,
        r.rolsuper AS is_superuser,
        r.rolcreatedb AS can_create_database,
        r.rolcreaterole AS can_create_role,
        r.rolreplication AS is_replication,
        r.rolbypassrls AS bypasses_rls,
        r.rolinherit AS inherits_roles,
        EXISTS (
          SELECT 1
          FROM pg_auth_members membership
          WHERE membership.member = r.oid
        ) AS has_role_membership
      FROM pg_roles r
      WHERE r.rolname = current_user
    `);
    const identity = rows[0];
    if (!identity) {
      throw new Error('Could not verify the PostgreSQL migration connection identity');
    }
    assertMigrationDatabaseIdentity(identity);
  } finally {
    await client.$disconnect();
  }
};

export const verifyTestMigrationDatabaseIdentity = async (
  databaseUrl: string,
  clientFactory: MigrationIdentityClientFactory = defaultMigrationIdentityClientFactory
): Promise<void> => {
  const client = clientFactory(databaseUrl);
  try {
    const rows = await client.$queryRaw<TestMigrationIdentity[]>(Prisma.sql`
      SELECT
        current_database() AS database_name,
        session_user AS session_user,
        current_user AS runtime_user,
        r.rolsuper AS is_superuser,
        r.rolcreatedb AS can_create_database,
        r.rolcreaterole AS can_create_role,
        r.rolreplication AS is_replication,
        r.rolbypassrls AS bypasses_rls,
        r.rolinherit AS inherits_roles,
        EXISTS (
          SELECT 1
          FROM pg_auth_members membership
          WHERE membership.member = r.oid
        ) AS has_role_membership
      FROM pg_roles r
      WHERE r.rolname = current_user
    `);
    const identity = rows[0];
    if (!identity) {
      throw new Error('Could not verify the PostgreSQL test migration connection identity');
    }
    assertTestMigrationDatabaseIdentity(identity);
  } finally {
    await client.$disconnect();
  }
};

export type RunMigrationsOptions = {
  environment?: Environment;
  verifyIdentity?: (databaseUrl: string) => Promise<void>;
  runCommand?: MigrationRunner;
  configPath?: string;
  expectedDatabaseName?: string;
};

const runPrismaMigrations = ({
  databaseUrl,
  environment,
  runCommand,
  configPath,
}: {
  databaseUrl: string;
  environment: Environment;
  runCommand: MigrationRunner;
  configPath?: string;
}): void => {
  const args = [PRISMA_CLI_ENTRY, 'migrate', 'deploy'];
  if (configPath) {
    args.push('--config', configPath);
  }
  const result = runCommand(process.execPath, args, {
    env: { ...environment, DATABASE_URL: databaseUrl },
    stdio: 'inherit',
  });

  if (result.error) {
    throw new Error(`Prisma migration command failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`Prisma migration command failed with exit code ${result.status ?? 'unknown'}`);
  }
};

export const runMigrationsWithIdentity = async ({
  environment = process.env,
  verifyIdentity = verifyMigrationDatabaseIdentity,
  runCommand = spawnSync,
}: RunMigrationsOptions = {}): Promise<void> => {
  const migrationUrl = getRequiredMigrationDatabaseUrl(environment);

  // The exact URL is captured once and reused for both checks and Prisma CLI.
  // No runtime/app URL fallback is permitted on this path.
  await verifyIdentity(migrationUrl);

  runPrismaMigrations({ databaseUrl: migrationUrl, environment, runCommand });
};

export const runTestMigrationsWithIdentity = async ({
  environment = process.env,
  verifyIdentity = verifyTestMigrationDatabaseIdentity,
  runCommand = spawnSync,
}: RunMigrationsOptions = {}): Promise<void> => {
  const migrationUrl = getRequiredTestMigrationDatabaseUrl(environment);

  // The test migration URL is explicit and isolated from both application and production URLs.
  await verifyIdentity(migrationUrl);

  runPrismaMigrations({ databaseUrl: migrationUrl, environment, runCommand });
};

export type IsolatedClusterSafetyRow = {
  shared_db_exists: boolean;
  odoo_role_exists: boolean;
};

const getRequiredIsolatedMigrationDatabaseUrl = ({
  envVarName,
  pattern,
  targetPatternHint,
  kindLabel,
  environment = process.env,
}: {
  envVarName: string;
  pattern: RegExp;
  targetPatternHint: string;
  kindLabel: string;
  environment?: Environment;
}): string => {
  const migrationUrl = environment[envVarName]?.trim();
  if (!migrationUrl) {
    throw new Error(`${envVarName} is required for isolated ${kindLabel} migrations`);
  }

  let parsed: URL;
  try {
    parsed = new URL(migrationUrl);
  } catch {
    throw new Error(`${envVarName} must be a valid isolated PostgreSQL URL`);
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const allowedHost = TEST_MIGRATION_HOSTS.has(hostname)
    || (environment.CI === 'true' && hostname === environment.CFMS_CI_POSTGRES_HOST?.trim().toLowerCase());
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !allowedHost) {
    throw new Error(`${envVarName} must target an approved local or CI isolated PostgreSQL host`);
  }

  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  if (!pattern.test(databaseName)) {
    throw new Error(
      `${envVarName} must target a ${targetPatternHint} database (never cfms_db or cfms_test)`
    );
  }

  const expectedPort = environment.CFMS_TEST_CONTAINER_PORT?.trim()
    ? Number(environment.CFMS_TEST_CONTAINER_PORT.trim())
    : DEFAULT_ISOLATED_MIGRATION_PORT;
  const port = parsed.port ? Number(parsed.port) : 5432;
  if (!Number.isInteger(expectedPort) || port !== expectedPort) {
    throw new Error(`${envVarName} must use isolated PostgreSQL port ${expectedPort}`);
  }
  if (port === TEST_MIGRATION_PORT && environment.CFMS_ALLOW_ISOLATED_PORT_5432 !== 'true') {
    throw new Error(`Refusing shared PostgreSQL port ${TEST_MIGRATION_PORT} for isolated ${kindLabel} migration`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`${envVarName} must not contain connection target overrides`);
  }

  return migrationUrl;
};

export const getRequiredIsolatedTemplateMigrationDatabaseUrl = (
  environment: Environment = process.env
): string =>
  getRequiredIsolatedMigrationDatabaseUrl({
    envVarName: ISOLATED_TEMPLATE_MIGRATION_DATABASE_ENV,
    pattern: ISOLATED_TEMPLATE_DATABASE_PATTERN,
    targetPatternHint: 'cfms_test_template_*',
    kindLabel: 'template',
    environment,
  });

export const getRequiredIsolatedCloneMigrationDatabaseUrl = (
  environment: Environment = process.env
): string =>
  getRequiredIsolatedMigrationDatabaseUrl({
    envVarName: ISOLATED_CLONE_MIGRATION_DATABASE_ENV,
    pattern: ISOLATED_TEST_RUN_DB_PATTERN,
    targetPatternHint: 'cfms_test_run_*',
    kindLabel: 'clone',
    environment,
  });

const assertIsolatedDatabaseMigrationIdentity = ({
  identity,
  expectedDatabase,
  pattern,
  kindLabel,
  safety,
}: {
  identity: MigrationRoleIdentity;
  expectedDatabase: string;
  pattern: RegExp;
  kindLabel: string;
  safety?: IsolatedClusterSafetyRow;
}): void => {
  if (!pattern.test(expectedDatabase)) {
    throw new Error(`Isolated ${kindLabel} database name is invalid: ${expectedDatabase}`);
  }
  assertMigrationDatabaseIdentity(identity, MIGRATION_ROLE, expectedDatabase);
  if (safety) {
    if (safety.shared_db_exists !== false) {
      throw new Error(`Refusing isolated ${kindLabel} migration: shared cfms_db, cfms_test, or Odoo database exists on cluster`);
    }
    if (safety.odoo_role_exists !== false) {
      throw new Error(`Refusing isolated ${kindLabel} migration: Odoo role exists on cluster`);
    }
  }
};

export const assertIsolatedTemplateMigrationIdentity = (
  identity: MigrationRoleIdentity,
  expectedDatabase: string,
  safety?: IsolatedClusterSafetyRow
): void =>
  assertIsolatedDatabaseMigrationIdentity({
    identity,
    expectedDatabase,
    pattern: ISOLATED_TEMPLATE_DATABASE_PATTERN,
    kindLabel: 'template',
    safety,
  });

export const assertIsolatedCloneMigrationIdentity = (
  identity: MigrationRoleIdentity,
  expectedDatabase: string,
  safety?: IsolatedClusterSafetyRow
): void =>
  assertIsolatedDatabaseMigrationIdentity({
    identity,
    expectedDatabase,
    pattern: ISOLATED_TEST_RUN_DB_PATTERN,
    kindLabel: 'clone',
    safety,
  });

const verifyIsolatedDatabaseMigrationIdentity = async ({
  databaseUrl,
  clientFactory = defaultMigrationIdentityClientFactory,
  expectedDatabaseName,
  pattern,
  kindLabel,
}: {
  databaseUrl: string;
  clientFactory?: MigrationIdentityClientFactory;
  expectedDatabaseName?: string;
  pattern: RegExp;
  kindLabel: string;
}): Promise<void> => {
  const urlDatabaseName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\/+/, ''));
  const expectedDatabase = expectedDatabaseName ?? urlDatabaseName;
  if (expectedDatabaseName !== undefined && urlDatabaseName !== expectedDatabaseName) {
    throw new Error(
      `Isolated ${kindLabel} database URL targets '${urlDatabaseName}', expected '${expectedDatabaseName}'`
    );
  }
  const client = clientFactory(databaseUrl);
  try {
    const rows = await client.$queryRaw<(TestMigrationIdentity & IsolatedClusterSafetyRow)[]>(Prisma.sql`
      SELECT
        current_database() AS database_name,
        session_user AS session_user,
        current_user AS runtime_user,
        r.rolsuper AS is_superuser,
        r.rolcreatedb AS can_create_database,
        r.rolcreaterole AS can_create_role,
        r.rolreplication AS is_replication,
        r.rolbypassrls AS bypasses_rls,
        r.rolinherit AS inherits_roles,
        EXISTS (
          SELECT 1
          FROM pg_auth_members membership
          WHERE membership.member = r.oid
        ) AS has_role_membership,
        EXISTS (
          SELECT 1 FROM pg_database d
          WHERE d.datname IN ('cfms_db', 'cfms_test') OR d.datname LIKE 'odoo%'
        ) AS shared_db_exists,
        EXISTS (
          SELECT 1 FROM pg_roles p
          WHERE p.rolname LIKE 'odoo%'
        ) AS odoo_role_exists
      FROM pg_roles r
      WHERE r.rolname = current_user
    `);
    const identity = rows[0];
    if (!identity) {
      throw new Error(`Could not verify the isolated PostgreSQL ${kindLabel} migration connection identity`);
    }
    assertIsolatedDatabaseMigrationIdentity({
      identity,
      expectedDatabase,
      pattern,
      kindLabel,
      safety: identity,
    });
  } finally {
    await client.$disconnect();
  }
};

export const verifyIsolatedTemplateMigrationIdentity = async (
  databaseUrl: string,
  clientFactory: MigrationIdentityClientFactory = defaultMigrationIdentityClientFactory,
  expectedDatabaseName?: string
): Promise<void> =>
  verifyIsolatedDatabaseMigrationIdentity({
    databaseUrl,
    clientFactory,
    expectedDatabaseName,
    pattern: ISOLATED_TEMPLATE_DATABASE_PATTERN,
    kindLabel: 'template',
  });

export const verifyIsolatedCloneMigrationIdentity = async (
  databaseUrl: string,
  clientFactory: MigrationIdentityClientFactory = defaultMigrationIdentityClientFactory,
  expectedDatabaseName?: string
): Promise<void> =>
  verifyIsolatedDatabaseMigrationIdentity({
    databaseUrl,
    clientFactory,
    expectedDatabaseName,
    pattern: ISOLATED_TEST_RUN_DB_PATTERN,
    kindLabel: 'clone',
  });

export const runIsolatedTemplateMigrationsWithIdentity = async ({
  environment = process.env,
  verifyIdentity = verifyIsolatedTemplateMigrationIdentity,
  runCommand = spawnSync,
  configPath,
}: RunMigrationsOptions = {}): Promise<void> => {
  const migrationUrl = getRequiredIsolatedTemplateMigrationDatabaseUrl(environment);
  await verifyIdentity(migrationUrl);
  runPrismaMigrations({ databaseUrl: migrationUrl, environment, runCommand, configPath });
};

export const runIsolatedCloneMigrationsWithIdentity = async ({
  environment = process.env,
  verifyIdentity,
  runCommand = spawnSync,
  configPath,
  expectedDatabaseName,
}: RunMigrationsOptions = {}): Promise<void> => {
  const migrationUrl = getRequiredIsolatedCloneMigrationDatabaseUrl(environment);
  if (verifyIdentity) {
    await verifyIdentity(migrationUrl);
  } else {
    await verifyIsolatedCloneMigrationIdentity(migrationUrl, defaultMigrationIdentityClientFactory, expectedDatabaseName);
  }
  runPrismaMigrations({ databaseUrl: migrationUrl, environment, runCommand, configPath });
};
