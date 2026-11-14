import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { Prisma, PrismaClient } from '@prisma/client';

export const MIGRATION_ROLE = 'cfms_schema_owner';

type Environment = NodeJS.ProcessEnv;

export type MigrationIdentity = {
  database_name: string;
  session_user: string;
  runtime_user: string;
};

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
  return migrationUrl;
};

export const assertMigrationDatabaseIdentity = (
  identity: MigrationIdentity,
  expectedRole = MIGRATION_ROLE
): void => {
  if (identity.session_user !== expectedRole || identity.runtime_user !== expectedRole) {
    throw new Error(`Prisma migrations require a PostgreSQL connection established as role ${expectedRole}`);
  }
};

const defaultMigrationIdentityClientFactory: MigrationIdentityClientFactory = (databaseUrl) =>
  new PrismaClient({ datasources: { db: { url: databaseUrl } }, log: ['warn', 'error'] });

export const verifyMigrationDatabaseIdentity = async (
  databaseUrl: string,
  clientFactory: MigrationIdentityClientFactory = defaultMigrationIdentityClientFactory
): Promise<void> => {
  const client = clientFactory(databaseUrl);
  try {
    const rows = await client.$queryRaw<MigrationIdentity[]>(Prisma.sql`
      SELECT
        current_database() AS database_name,
        session_user AS session_user,
        current_user AS runtime_user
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

export type RunMigrationsOptions = {
  environment?: Environment;
  verifyIdentity?: (databaseUrl: string) => Promise<void>;
  runCommand?: MigrationRunner;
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

  const prismaExecutable = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const result = runCommand(prismaExecutable, ['prisma', 'migrate', 'deploy'], {
    env: { ...environment, DATABASE_URL: migrationUrl },
    stdio: 'inherit',
  });

  if (result.error) {
    throw new Error(`Prisma migration command failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`Prisma migration command failed with exit code ${result.status ?? 'unknown'}`);
  }
};
