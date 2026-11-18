import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { Prisma, PrismaClient } from '@prisma/client';

export const MIGRATION_ROLE = 'cfms_schema_owner';
export const MIGRATION_DATABASE = 'cfms_db';
export const TEST_MIGRATION_DATABASE = 'cfms_test';
export const TEST_MIGRATION_DATABASE_ENV = 'CFMS_TEST_MIGRATION_DATABASE_URL';
export const TEST_MIGRATION_PORT = 5432;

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
};

const runPrismaMigrations = ({
  databaseUrl,
  environment,
  runCommand,
}: {
  databaseUrl: string;
  environment: Environment;
  runCommand: MigrationRunner;
}): void => {
  const result = runCommand(process.execPath, [PRISMA_CLI_ENTRY, 'migrate', 'deploy'], {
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
