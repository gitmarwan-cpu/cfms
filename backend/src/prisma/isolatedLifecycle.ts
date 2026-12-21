import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import {
  assertSameTestDatabaseTarget,
  getExpectedIsolatedPostgresPort,
  getRequiredIsolatedProvisionerTarget,
  ISOLATED_TEST_CONTROL_DB,
  ISOLATED_TEST_RUN_DB_PATTERN,
  ISOLATED_TEST_TEMPLATE_DB_PATTERN,
  SCHEMA_OWNER_ROLE,
  TEST_ADMIN_ROLE,
  TEST_APPLICATION_ROLE,
  TEST_PROVISIONER_ROLE,
  TEST_ROLE_VERIFIER_ROLE,
} from '../config/testDatabaseUrl';
import {
  runIsolatedCloneMigrationsWithIdentity,
  runIsolatedTemplateMigrationsWithIdentity,
  verifyIsolatedCloneMigrationIdentity,
  verifyIsolatedTemplateMigrationIdentity,
} from './migrationIdentity';
import {
  computeTemplateManifest,
  deriveRlsStateFromMigrationFiles,
  evaluateLiveRlsState,
  HISTORICAL_M27_GRANT_FILE,
  HISTORICAL_M27_SCHEMA_COMMIT,
  HISTORICAL_M27_SCHEMA_PATH,
  HISTORICAL_M27_SCHEMA_SHA256,
  LiveRlsTableRow,
  loadHistoricalPrismaSchemaFromGit,
  selectForwardMigrationsAfterCutoff,
  selectGrantFilesForMigrations,
  TemplateManifest,
  verifyLiveRlsInventory,
} from './rlsInventory';
import {
  populateIsolatedTestTemplateCatalog,
  seedBaselineSystemRolesPrerequisite,
} from '../../prisma/buildTestTemplateCatalog';

const DEFAULT_BACKEND_ROOT = path.resolve(__dirname, '../..');
const PRISMA_CLI_ENTRY = require.resolve('prisma/build/index.js');
const TEST_EMAIL_WORKER_ROLE = 'cfms_email_worker';
const ALLOWED_CLONE_TEST_ROLES = new Set([
  TEST_APPLICATION_ROLE,
  TEST_ADMIN_ROLE,
  TEST_ROLE_VERIFIER_ROLE,
  TEST_EMAIL_WORKER_ROLE,
]);

export type ClusterSafetyRow = {
  current_database: string;
  current_user: string;
  is_superuser: boolean;
  can_create_database: boolean;
  can_create_role: boolean;
  bypasses_rls: boolean;
  marker_env: string | null;
  shared_db_exists: boolean;
  odoo_role_exists: boolean;
};

export type TeardownBlockerReport = {
  databaseName: string;
  activeSessions: Array<{ pid: number; usename: string; application_name: string; state: string | null }>;
  preparedTransactionsCount: number;
  replicationSlots: Array<{ slot_name: string; slot_type: string; active: boolean }>;
  subscriptionStateNote: string | null;
};

export class IsolatedLifecycleError extends Error {
  code: string;
  details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'IsolatedLifecycleError';
    this.code = code;
    this.details = details;
  }
}

export const quotePgIdentifier = (value: string): string => {
  if (!/^[a-z0-9_]+$/i.test(value)) {
    throw new IsolatedLifecycleError('INVALID_IDENTIFIER', `Unsafe PostgreSQL identifier: ${value}`);
  }
  return `"${value.replace(/"/g, '""')}"`;
};

export const quotePgLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`;

export const parseIsolatedCloneRunTimestamp = (dbName: string): number | null => {
  const match = dbName.match(/^cfms_test_run_(\d{10,16})_[a-z0-9]+$/i);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

export const generateDisposableRunDbName = (nowMs = Date.now(), randomBytesFn = crypto.randomBytes): string => {
  const suffix = randomBytesFn(4).toString('hex');
  const candidate = `cfms_test_run_${nowMs}_${suffix}`;
  if (!ISOLATED_TEST_RUN_DB_PATTERN.test(candidate)) {
    throw new IsolatedLifecycleError('INVALID_CLONE_NAME', `Generated invalid clone DB name: ${candidate}`);
  }
  return candidate;
};

export const buildDatabaseUrlWithCredentials = ({
  baseControlUrl,
  databaseName,
  role,
  password,
}: {
  baseControlUrl: string;
  databaseName: string;
  role: string;
  password: string;
}): string => {
  const url = new URL(baseControlUrl);
  url.username = encodeURIComponent(role);
  url.password = encodeURIComponent(password);
  url.pathname = `/${encodeURIComponent(databaseName)}`;
  return url.toString();
};

export const assertIsolatedContainerCluster = async (
  provisionerClient: PrismaClient,
  expectedControlDb = ISOLATED_TEST_CONTROL_DB
): Promise<ClusterSafetyRow> => {
  const rows = await provisionerClient.$queryRaw<ClusterSafetyRow[]>`
    SELECT
      current_database() AS current_database,
      current_user AS current_user,
      r.rolsuper AS is_superuser,
      r.rolcreatedb AS can_create_database,
      r.rolcreaterole AS can_create_role,
      r.rolbypassrls AS bypasses_rls,
      (
        SELECT m.environment_kind
        FROM public.cfms_isolated_container_marker m
        WHERE m.id = 1
      ) AS marker_env,
      EXISTS (
        SELECT 1 FROM pg_database d
        WHERE d.datname IN ('cfms_db', 'cfms_test') OR d.datname LIKE 'odoo%'
      ) AS shared_db_exists,
      EXISTS (
        SELECT 1 FROM pg_roles p WHERE p.rolname LIKE 'odoo%'
      ) AS odoo_role_exists
    FROM pg_roles r
    WHERE r.rolname = current_user
  `;

  const row = rows[0];
  if (!row) {
    throw new IsolatedLifecycleError('MISSING_CLUSTER_IDENTITY', 'Unable to query isolated container cluster identity');
  }
  if (row.current_database !== expectedControlDb) {
    throw new IsolatedLifecycleError(
      'WRONG_CONTROL_DATABASE',
      `Provisioner connected to '${row.current_database}', expected '${expectedControlDb}'`
    );
  }
  if (row.current_user !== TEST_PROVISIONER_ROLE) {
    throw new IsolatedLifecycleError(
      'WRONG_PROVISIONER_ROLE',
      `Provisioner role is '${row.current_user}', expected '${TEST_PROVISIONER_ROLE}'`
    );
  }
  if (
    row.is_superuser !== false
    || row.can_create_database !== true
    || row.can_create_role !== false
    || row.bypasses_rls !== false
  ) {
    throw new IsolatedLifecycleError(
      'INVALID_PROVISIONER_PRIVILEGES',
      'Provisioner role must be NOSUPERUSER CREATEDB NOCREATEROLE NOBYPASSRLS'
    );
  }
  if (row.shared_db_exists !== false || row.odoo_role_exists !== false) {
    throw new IsolatedLifecycleError(
      'SHARED_CLUSTER_DETECTED',
      'Refusing execution: cfms_db, cfms_test, or Odoo database/role detected on target cluster'
    );
  }
  if (row.marker_env !== 'cfms_isolated_postgres_16_test_container') {
    throw new IsolatedLifecycleError(
      'MISSING_ISOLATED_CONTAINER_MARKER',
      'Refusing execution: target PostgreSQL server does not carry cfms_isolated_container_marker'
    );
  }

  return row;
};

export const runSqlFileWithPrisma = ({
  filePath,
  databaseUrl,
  schemaPath,
  runCommand = spawnSync,
}: {
  filePath: string;
  databaseUrl: string;
  schemaPath: string;
  runCommand?: typeof spawnSync;
}): void => {
  const result: SpawnSyncReturns<Buffer> = runCommand(
    process.execPath,
    [PRISMA_CLI_ENTRY, 'db', 'execute', '--file', filePath, '--schema', schemaPath],
    {
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: 'inherit',
    }
  );
  if (result.error) {
    throw new IsolatedLifecycleError('SQL_SCRIPT_EXECUTION_ERROR', result.error.message);
  }
  if (result.status !== 0) {
    throw new IsolatedLifecycleError(
      'SQL_SCRIPT_FAILED',
      `SQL script ${path.basename(filePath)} failed with exit code ${result.status ?? 'unknown'}`
    );
  }
};

export const waitForZeroDatabaseSessions = async (
  provisionerClient: PrismaClient,
  databaseName: string,
  timeoutMs = 5000,
  pollMs = 150
): Promise<number> => {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const rows = await provisionerClient.$queryRaw<Array<{ cnt: number | bigint }>>`
      SELECT COUNT(*)::int AS cnt
      FROM pg_stat_activity
      WHERE datname = ${databaseName}
        AND pid <> pg_backend_pid()
    `;
    const active = Number(rows[0]?.cnt ?? 0);
    if (active === 0 || Date.now() >= deadline) {
      return active;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
};

export const inspectTeardownBlockers = async (
  provisionerClient: PrismaClient,
  databaseName: string
): Promise<TeardownBlockerReport> => {
  const activeSessions = await provisionerClient.$queryRaw<
    Array<{ pid: number; usename: string; application_name: string; state: string | null }>
  >`
    SELECT pid, usename, COALESCE(application_name, '') AS application_name, state
    FROM pg_stat_activity
    WHERE datname = ${databaseName}
      AND pid <> pg_backend_pid()
  `;

  const preparedRows = await provisionerClient.$queryRaw<Array<{ cnt: number | bigint }>>`
    SELECT COUNT(*)::int AS cnt
    FROM pg_prepared_xacts
    WHERE database = ${databaseName}
  `;

  const replicationSlots = await provisionerClient.$queryRaw<
    Array<{ slot_name: string; slot_type: string; active: boolean }>
  >`
    SELECT slot_name, slot_type, active
    FROM pg_replication_slots
    WHERE database = ${databaseName}
  `;

  let subscriptionStateNote: string | null = null;
  try {
    const subRows = await provisionerClient.$queryRaw<Array<{ cnt: number | bigint }>>`
      SELECT COUNT(*)::int AS cnt
      FROM pg_stat_subscription
      WHERE pid IS NOT NULL
    `;
    const activeSubs = Number(subRows[0]?.cnt ?? 0);
    if (activeSubs > 0) {
      subscriptionStateNote = `cluster reports ${activeSubs} active logical replication subscription worker(s)`;
    }
  } catch {
    subscriptionStateNote = 'pg_stat_subscription inspection unavailable to current non-superuser role';
  }

  return {
    databaseName,
    activeSessions: activeSessions.map((row) => ({
      pid: Number(row.pid),
      usename: row.usename,
      application_name: row.application_name,
      state: row.state,
    })),
    preparedTransactionsCount: Number(preparedRows[0]?.cnt ?? 0),
    replicationSlots,
    subscriptionStateNote,
  };
};

export const assertTemplateMatchesManifest = async ({
  provisionerClient,
  manifest,
}: {
  provisionerClient: PrismaClient;
  manifest: TemplateManifest;
}): Promise<{ exists: boolean; valid: boolean; reason?: string }> => {
  const dbRows = await provisionerClient.$queryRaw<
    Array<{
      datname: string;
      owner_name: string;
      description: string | null;
      app_can_connect: boolean;
      public_can_connect: boolean;
    }>
  >`
    SELECT
      d.datname,
      pg_get_userbyid(d.datdba)::text AS owner_name,
      pg_catalog.shobj_description(d.oid, 'pg_database') AS description,
      has_database_privilege('cfms_app', d.datname, 'CONNECT') AS app_can_connect,
      EXISTS (
        SELECT 1
        FROM pg_catalog.aclexplode(COALESCE(d.datacl, pg_catalog.acldefault('d'::"char", d.datdba))) acl
        WHERE acl.grantee = 0
          AND acl.privilege_type IN ('CONNECT', 'TEMP')
      ) AS public_can_connect
    FROM pg_database d
    WHERE d.datname = ${manifest.templateDatabaseName}
  `;

  const row = dbRows[0];
  if (!row) {
    return { exists: false, valid: false, reason: 'template database does not exist' };
  }
  if (row.owner_name !== TEST_PROVISIONER_ROLE) {
    return { exists: true, valid: false, reason: `template owner is '${row.owner_name}', expected '${TEST_PROVISIONER_ROLE}'` };
  }
  if (row.app_can_connect || row.public_can_connect) {
    return { exists: true, valid: false, reason: 'template database must revoke CONNECT from cfms_app and PUBLIC' };
  }
  if (!row.description) {
    return { exists: true, valid: false, reason: 'template database missing manifest comment stamp' };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(row.description);
  } catch {
    return { exists: true, valid: false, reason: 'template database manifest comment is corrupt JSON' };
  }

  const keysToCompare: Array<keyof TemplateManifest> = [
    'templateTag',
    'schemaDigest',
    'migrationsDigest',
    'grantsDigest',
    'catalogDigest',
    'rlsTableCount',
    'rlsPolicyCount',
    'activeTableCount',
  ];
  if (manifest.untilMigration !== undefined) {
    keysToCompare.push('untilMigration', 'historicalSchemaCommit');
  }
  for (const key of keysToCompare) {
    if (parsed[key] !== manifest[key]) {
      return { exists: true, valid: false, reason: `manifest mismatch on field '${String(key)}'` };
    }
  }
  if (manifest.grantFiles !== undefined) {
    const parsedGrants = parsed.grantFiles;
    if (
      !Array.isArray(parsedGrants)
      || parsedGrants.length !== manifest.grantFiles.length
      || parsedGrants.some((item, idx) => item !== manifest.grantFiles![idx])
    ) {
      return { exists: true, valid: false, reason: `manifest mismatch on field 'grantFiles'` };
    }
  }

  return { exists: true, valid: true };
};

export type IsolatedPrismaClientFactory = (databaseUrl: string) => PrismaClient;

const defaultClientFactory: IsolatedPrismaClientFactory = (databaseUrl) =>
  new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const writeStagedPrismaConfig = ({
  backendRoot,
  configFilePath,
  schemaPath,
  migrationsPath,
}: {
  backendRoot: string;
  configFilePath: string;
  schemaPath: string;
  migrationsPath: string;
}): void => {
  const prismaConfigModuleUrl = pathToFileURL(require.resolve('prisma/config', { paths: [backendRoot] })).href;
  fs.writeFileSync(
    configFilePath,
    [
      `import { defineConfig, env } from ${JSON.stringify(prismaConfigModuleUrl)};`,
      'export default defineConfig({',
      `  schema: ${JSON.stringify(schemaPath)},`,
      `  migrations: { path: ${JSON.stringify(migrationsPath)} },`,
      "  engine: 'classic',",
      "  datasource: { url: env('DATABASE_URL') },",
      '});',
    ].join('\n'),
    'utf8'
  );
};

/**
 * Revalidates the isolated container marker on the already-open provisioner
 * connection and the `cfms_schema_owner` session/role/database/cluster identity
 * directly over `templateOwnerUrl` immediately before executing grant scripts.
 */
export const verifyIsolatedTemplateBeforeGrants = async ({
  provisionerClient,
  templateOwnerUrl,
  expectedTemplateDatabaseName,
  clientFactory = defaultClientFactory,
}: {
  provisionerClient: PrismaClient;
  templateOwnerUrl: string;
  expectedTemplateDatabaseName: string;
  clientFactory?: IsolatedPrismaClientFactory;
}): Promise<void> => {
  await assertIsolatedContainerCluster(provisionerClient);
  await verifyIsolatedTemplateMigrationIdentity(
    templateOwnerUrl,
    clientFactory,
    expectedTemplateDatabaseName
  );
};

export const ensureIsolatedTestTemplate = async ({
  provisionerUrl,
  schemaOwnerPassword,
  rebuild = false,
  untilMigration,
  historicalSchemaCommit = HISTORICAL_M27_SCHEMA_COMMIT,
  historicalSchemaSha256 = HISTORICAL_M27_SCHEMA_SHA256,
  backendRoot = DEFAULT_BACKEND_ROOT,
  environment = process.env,
  clientFactory = defaultClientFactory,
  runMigrations = runIsolatedTemplateMigrationsWithIdentity,
  runSqlFile = runSqlFileWithPrisma,
  seedRolePrerequisite = seedBaselineSystemRolesPrerequisite,
  populateCatalog = populateIsolatedTestTemplateCatalog,
  verifyRlsInventory = verifyLiveRlsInventory,
  loadHistoricalSchema = loadHistoricalPrismaSchemaFromGit,
}: {
  provisionerUrl?: string;
  schemaOwnerPassword: string;
  rebuild?: boolean;
  untilMigration?: string;
  historicalSchemaCommit?: string;
  historicalSchemaSha256?: string;
  backendRoot?: string;
  environment?: NodeJS.ProcessEnv;
  clientFactory?: IsolatedPrismaClientFactory;
  runMigrations?: typeof runIsolatedTemplateMigrationsWithIdentity;
  runSqlFile?: typeof runSqlFileWithPrisma;
  seedRolePrerequisite?: typeof seedBaselineSystemRolesPrerequisite;
  populateCatalog?: typeof populateIsolatedTestTemplateCatalog;
  verifyRlsInventory?: typeof verifyLiveRlsInventory;
  loadHistoricalSchema?: typeof loadHistoricalPrismaSchemaFromGit;
}): Promise<{ manifest: TemplateManifest; rebuilt: boolean }> => {
  const controlTarget = provisionerUrl
    ? getRequiredIsolatedProvisionerTarget({ ...environment, CFMS_TEST_PROVISIONER_DATABASE_URL: provisionerUrl })
    : getRequiredIsolatedProvisionerTarget(environment);

  const historicalSchema = untilMigration !== undefined
    ? loadHistoricalSchema({
      repoRoot: path.resolve(backendRoot, '..'),
      commit: historicalSchemaCommit,
      schemaPathInRepo: HISTORICAL_M27_SCHEMA_PATH,
      expectedSha256: historicalSchemaSha256,
    })
    : undefined;

  const manifest = computeTemplateManifest({
    backendRoot,
    ...(untilMigration !== undefined && historicalSchema
      ? {
        untilMigration,
        schemaText: historicalSchema.schemaText,
        schemaDigest: historicalSchema.schemaDigest,
        historicalSchemaCommit: historicalSchema.commit,
      }
      : {}),
  });
  const templateDb = manifest.templateDatabaseName;
  if (!ISOLATED_TEST_TEMPLATE_DB_PATTERN.test(templateDb)) {
    throw new IsolatedLifecycleError('INVALID_TEMPLATE_DB', `Invalid template database name: ${templateDb}`);
  }

  const provisionerClient = clientFactory(controlTarget.url);
  try {
    await assertIsolatedContainerCluster(provisionerClient);

    const existing = await assertTemplateMatchesManifest({ provisionerClient, manifest });
    if (existing.exists && existing.valid && !rebuild) {
      return { manifest, rebuilt: false };
    }

    if (existing.exists) {
      const remaining = await waitForZeroDatabaseSessions(provisionerClient, templateDb, 3000);
      if (remaining > 0) {
        throw new IsolatedLifecycleError(
          'TEMPLATE_IN_USE',
          `Cannot drop stale template ${templateDb}; ${remaining} active session(s) remain`
        );
      }
      await provisionerClient.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${quotePgIdentifier(templateDb)}`);
    }

    await provisionerClient.$executeRawUnsafe(
      `CREATE DATABASE ${quotePgIdentifier(templateDb)} OWNER ${quotePgIdentifier(TEST_PROVISIONER_ROLE)}`
    );
    await provisionerClient.$executeRawUnsafe(
      `REVOKE ALL ON DATABASE ${quotePgIdentifier(templateDb)} FROM PUBLIC`
    );
    await provisionerClient.$executeRawUnsafe(
      `GRANT CONNECT, TEMPORARY ON DATABASE ${quotePgIdentifier(templateDb)} TO ${quotePgIdentifier(SCHEMA_OWNER_ROLE)}`
    );

    const provisionerTemplateUrl = buildDatabaseUrlWithCredentials({
      baseControlUrl: controlTarget.url,
      databaseName: templateDb,
      role: TEST_PROVISIONER_ROLE,
      password: decodeURIComponent(new URL(controlTarget.url).password),
    });

    // PostgreSQL 15/16 template1 assigns public schema CREATE to pg_database_owner (the DB owner).
    // Grant public schema usage/create on THIS template DB only to cfms_schema_owner, then disconnect immediately.
    const schemaGrantClient = clientFactory(provisionerTemplateUrl);
    try {
      await schemaGrantClient.$executeRawUnsafe(
        `GRANT CREATE ON SCHEMA public TO ${quotePgIdentifier(SCHEMA_OWNER_ROLE)}`
      );
      await schemaGrantClient.$executeRawUnsafe(
        `GRANT USAGE ON SCHEMA public TO ${quotePgIdentifier(SCHEMA_OWNER_ROLE)} WITH GRANT OPTION`
      );
    } finally {
      await schemaGrantClient.$disconnect();
    }

    const templateOwnerUrl = buildDatabaseUrlWithCredentials({
      baseControlUrl: controlTarget.url,
      databaseName: templateDb,
      role: SCHEMA_OWNER_ROLE,
      password: schemaOwnerPassword,
    });

    // Migration 20261117100000 requires baseline system tenant roles (`admin`) to exist
    // before running. Deploy pre-20261117 migrations in an isolated temp stage, seed
    // the prerequisite tenant system roles as cfms_schema_owner, then deploy the
    // remaining migrations (all migrations for HEAD, or only selected cutoff migrations
    // in historical mode) using an unmodified repository or isolated temp directory.
    const migrationsSourceDir = path.join(backendRoot, 'prisma', 'migrations');
    const preRoleMigrationCutoff = '20261117000000';
    const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-tmpl-stage-'));
    try {
      const effectiveSchemaPath = historicalSchema
        ? path.join(stageRoot, 'schema.prisma')
        : path.join(backendRoot, 'prisma', 'schema.prisma');
      if (historicalSchema) {
        fs.writeFileSync(effectiveSchemaPath, historicalSchema.schemaText, 'utf8');
      }

      const stageMigrationsDir = path.join(stageRoot, 'migrations');
      fs.mkdirSync(stageMigrationsDir, { recursive: true });
      const lockFile = path.join(migrationsSourceDir, 'migration_lock.toml');
      if (fs.existsSync(lockFile)) {
        fs.copyFileSync(lockFile, path.join(stageMigrationsDir, 'migration_lock.toml'));
      }
      for (const migrationName of manifest.migrationNames) {
        if (migrationName < preRoleMigrationCutoff) {
          fs.cpSync(path.join(migrationsSourceDir, migrationName), path.join(stageMigrationsDir, migrationName), {
            recursive: true,
          });
        }
      }
      const writeStageConfig = (configFilePath: string, migrationsPath: string): void => {
        writeStagedPrismaConfig({
          backendRoot,
          configFilePath,
          schemaPath: effectiveSchemaPath,
          migrationsPath,
        });
      };

      const stageConfigPath = path.join(stageRoot, 'prisma.config.mjs');
      writeStageConfig(stageConfigPath, stageMigrationsDir);

      await runMigrations({
        environment: {
          ...environment,
          CFMS_TEST_TEMPLATE_MIGRATION_DATABASE_URL: templateOwnerUrl,
        },
        configPath: stageConfigPath,
      });

      const rolePrereqClient = clientFactory(templateOwnerUrl);
      try {
        await seedRolePrerequisite({
          client: rolePrereqClient,
          expectedDatabaseName: templateDb,
        });
      } finally {
        await rolePrereqClient.$disconnect();
      }

      if (untilMigration !== undefined) {
        const cutoffMigrationsDir = path.join(stageRoot, 'migrations-cutoff');
        fs.mkdirSync(cutoffMigrationsDir, { recursive: true });
        if (fs.existsSync(lockFile)) {
          fs.copyFileSync(lockFile, path.join(cutoffMigrationsDir, 'migration_lock.toml'));
        }
        for (const migrationName of manifest.migrationNames) {
          fs.cpSync(path.join(migrationsSourceDir, migrationName), path.join(cutoffMigrationsDir, migrationName), {
            recursive: true,
          });
        }
        const cutoffConfigPath = path.join(stageRoot, 'prisma.cutoff.config.mjs');
        writeStageConfig(cutoffConfigPath, cutoffMigrationsDir);
        await runMigrations({
          environment: {
            ...environment,
            CFMS_TEST_TEMPLATE_MIGRATION_DATABASE_URL: templateOwnerUrl,
          },
          configPath: cutoffConfigPath,
        });
      } else {
        await runMigrations({
          environment: {
            ...environment,
            CFMS_TEST_TEMPLATE_MIGRATION_DATABASE_URL: templateOwnerUrl,
          },
        });
      }

      await verifyIsolatedTemplateBeforeGrants({
        provisionerClient,
        templateOwnerUrl,
        expectedTemplateDatabaseName: manifest.templateDatabaseName,
        clientFactory,
      });

      const allGrantScripts = [
        HISTORICAL_M27_GRANT_FILE,
        'baseline-runtime-grants.sql',
        'post-20261125100000-runtime-grants.sql',
        'post-rbac-audit-01-runtime-grants.sql',
        'post-20261126140000-runtime-grants.sql',
        'post-20261207100000-email-outbox-grants.sql',
        'post-20261207120000-email-bounce-grants.sql',
        'post-20261207140000-email-hmac-grants.sql',
        'post-20261207160000-email-pii-retention-grants.sql',
        'post-20261207180000-email-org-offboarding-grants.sql',
        'post-20261214100000-governance-grants.sql',
        'post-20261219100000-stored-files-grants.sql',
        'post-20261221210000-storage-cleanup-grants.sql',
      ];
      const grantScripts = selectGrantFilesForMigrations(allGrantScripts, manifest.migrationNames, untilMigration);
      if (
        manifest.grantFiles !== undefined
        && (
          grantScripts.length !== manifest.grantFiles.length
          || grantScripts.some((fileName, idx) => fileName !== manifest.grantFiles![idx])
        )
      ) {
        throw new IsolatedLifecycleError(
          'GRANT_FILES_MISMATCH',
          `Selected grant scripts [${grantScripts.join(', ')}] do not match manifest.grantFiles [${manifest.grantFiles.join(', ')}]`
        );
      }
      for (const fileName of grantScripts) {
        runSqlFile({
          filePath: path.join(backendRoot, 'prisma', 'grants', fileName),
          databaseUrl: templateOwnerUrl,
          schemaPath: effectiveSchemaPath,
        });
      }
    } finally {
      fs.rmSync(stageRoot, { recursive: true, force: true });
    }

    const ownerClient = clientFactory(templateOwnerUrl);
    try {
      await populateCatalog({
        client: ownerClient,
        expectedDatabaseName: templateDb,
        manifest,
      });
      await verifyRlsInventory(
        ownerClient,
        untilMigration !== undefined && historicalSchema
          ? { backendRoot, untilMigration, schemaText: historicalSchema.schemaText }
          : backendRoot
      );
    } finally {
      await ownerClient.$disconnect();
    }

    const remainingSessions = await waitForZeroDatabaseSessions(provisionerClient, templateDb, 5000);
    if (remainingSessions > 0) {
      throw new IsolatedLifecycleError(
        'TEMPLATE_QUIESCE_FAILED',
        `Template ${templateDb} still has ${remainingSessions} active session(s) after catalog build`
      );
    }

    await provisionerClient.$executeRawUnsafe(
      `REVOKE ALL ON DATABASE ${quotePgIdentifier(templateDb)} FROM PUBLIC, ${quotePgIdentifier(TEST_APPLICATION_ROLE)}, ${quotePgIdentifier(TEST_ADMIN_ROLE)}, ${quotePgIdentifier(SCHEMA_OWNER_ROLE)}, ${quotePgIdentifier(TEST_EMAIL_WORKER_ROLE)}`
    );
    const stampPayloadObj: Record<string, unknown> = {
      templateTag: manifest.templateTag,
      schemaDigest: manifest.schemaDigest,
      migrationsDigest: manifest.migrationsDigest,
      grantsDigest: manifest.grantsDigest,
      catalogDigest: manifest.catalogDigest,
      rlsTableCount: manifest.rlsTableCount,
      rlsPolicyCount: manifest.rlsPolicyCount,
      activeTableCount: manifest.activeTableCount,
    };
    if (manifest.untilMigration !== undefined) {
      stampPayloadObj.untilMigration = manifest.untilMigration;
      if (manifest.historicalSchemaCommit !== undefined) {
        stampPayloadObj.historicalSchemaCommit = manifest.historicalSchemaCommit;
      }
      if (manifest.grantFiles !== undefined) {
        stampPayloadObj.grantFiles = manifest.grantFiles;
      }
    }
    const stampPayload = JSON.stringify(stampPayloadObj);
    await provisionerClient.$executeRawUnsafe(
      `COMMENT ON DATABASE ${quotePgIdentifier(templateDb)} IS ${quotePgLiteral(stampPayload)}`
    );

    const postCheck = await assertTemplateMatchesManifest({ provisionerClient, manifest });
    if (!postCheck.exists || !postCheck.valid) {
      throw new IsolatedLifecycleError(
        'TEMPLATE_VERIFICATION_FAILED',
        `Built template failed post-stamp verification: ${postCheck.reason ?? 'unknown'}`
      );
    }

    return { manifest, rebuilt: true };
  } finally {
    await provisionerClient.$disconnect();
  }
};

export const createDisposableTestClone = async ({
  provisionerUrl,
  manifest,
  runId,
  includeRoleVerifier = false,
  environment = process.env,
}: {
  provisionerUrl?: string;
  manifest: TemplateManifest;
  runId?: string;
  includeRoleVerifier?: boolean;
  environment?: NodeJS.ProcessEnv;
}): Promise<{ cloneDatabaseName: string }> => {
  const controlTarget = provisionerUrl
    ? getRequiredIsolatedProvisionerTarget({ ...environment, CFMS_TEST_PROVISIONER_DATABASE_URL: provisionerUrl })
    : getRequiredIsolatedProvisionerTarget(environment);

  const templateDb = manifest.templateDatabaseName;
  if (!ISOLATED_TEST_TEMPLATE_DB_PATTERN.test(templateDb)) {
    throw new IsolatedLifecycleError('INVALID_TEMPLATE_DB', `Invalid template database '${templateDb}'`);
  }

  const cloneDatabaseName = runId ?? generateDisposableRunDbName();
  if (!ISOLATED_TEST_RUN_DB_PATTERN.test(cloneDatabaseName)) {
    throw new IsolatedLifecycleError('INVALID_CLONE_NAME', `Invalid disposable clone name '${cloneDatabaseName}'`);
  }

  const provisionerClient = new PrismaClient({ datasources: { db: { url: controlTarget.url } } });
  try {
    await assertIsolatedContainerCluster(provisionerClient);

    const manifestStatus = await assertTemplateMatchesManifest({ provisionerClient, manifest });
    if (!manifestStatus.exists || !manifestStatus.valid) {
      throw new IsolatedLifecycleError(
        'TEMPLATE_MANIFEST_MISMATCH',
        `Refusing to clone unverified template ${templateDb}: ${manifestStatus.reason ?? 'invalid'}`
      );
    }

    const templateSessions = await waitForZeroDatabaseSessions(provisionerClient, templateDb, 5000);
    if (templateSessions > 0) {
      throw new IsolatedLifecycleError(
        'TEMPLATE_BUSY',
        `Refusing CREATE DATABASE ... WITH TEMPLATE ${templateDb}: ${templateSessions} open session(s)`
      );
    }

    await provisionerClient.$executeRawUnsafe(
      `CREATE DATABASE ${quotePgIdentifier(cloneDatabaseName)} WITH TEMPLATE ${quotePgIdentifier(templateDb)} OWNER ${quotePgIdentifier(TEST_PROVISIONER_ROLE)}`
    );
    await provisionerClient.$executeRawUnsafe(
      `REVOKE ALL ON DATABASE ${quotePgIdentifier(cloneDatabaseName)} FROM PUBLIC`
    );
    await provisionerClient.$executeRawUnsafe(
      `GRANT CONNECT, TEMPORARY ON DATABASE ${quotePgIdentifier(cloneDatabaseName)} TO ${quotePgIdentifier(TEST_APPLICATION_ROLE)}, ${quotePgIdentifier(TEST_ADMIN_ROLE)}, ${quotePgIdentifier(TEST_EMAIL_WORKER_ROLE)}`
    );
    if (includeRoleVerifier) {
      await provisionerClient.$executeRawUnsafe(
        `GRANT CONNECT ON DATABASE ${quotePgIdentifier(cloneDatabaseName)} TO ${quotePgIdentifier(TEST_ROLE_VERIFIER_ROLE)} WITH GRANT OPTION`
      );
    }

    return { cloneDatabaseName };
  } finally {
    await provisionerClient.$disconnect();
  }
};

type PrismaMigrationRecordRow = {
  migration_name: string;
  finished_at: Date | string | null;
  rolled_back_at: Date | string | null;
};

export type ForwardMigrateCloneResult = {
  cloneDatabaseName: string;
  templateDatabaseName: string;
  fromMigration: string;
  toMigration: string;
  baselineMigrationCount: number;
  appliedForwardMigrations: string[];
  totalMigrationCount: number;
  activeTableCount: number;
  rlsTableCount: number;
  rlsPolicyCount: number;
};

const assertAppliedMigrationRowsMatch = (
  rows: PrismaMigrationRecordRow[],
  expectedMigrations: string[],
  phaseLabel: string
): void => {
  const incomplete = rows.filter((row) => row.finished_at === null || row.rolled_back_at !== null);
  if (incomplete.length > 0) {
    throw new IsolatedLifecycleError(
      'MIGRATION_INCOMPLETE',
      `Clone _prisma_migrations has incomplete/rolled-back entries (${phaseLabel}): ${incomplete.map((r) => r.migration_name).join(', ')}`
    );
  }
  const actualNames = rows.map((row) => row.migration_name).sort();
  const expectedSorted = [...expectedMigrations].sort();
  if (
    actualNames.length !== expectedSorted.length
    || actualNames.some((name, idx) => name !== expectedSorted[idx])
  ) {
    const actualSet = new Set(actualNames);
    const expectedSet = new Set(expectedSorted);
    const missing = expectedSorted.filter((name) => !actualSet.has(name));
    const unexpected = actualNames.filter((name) => !expectedSet.has(name));
    throw new IsolatedLifecycleError(
      'MIGRATION_STATE_MISMATCH',
      `Clone _prisma_migrations mismatch (${phaseLabel}): expected ${expectedSorted.length}, got ${actualNames.length}; missing=[${missing.join(', ')}]; unexpected=[${unexpected.join(', ')}]`
    );
  }
};

/**
 * Applies selected forward migrations (strictly after `baselineManifest.untilMigration`)
 * onto an existing disposable `cfms_test_run_*` clone as `cfms_schema_owner`,
 * verifies pre- and post-migration `_prisma_migrations` and schema/RLS state,
 * and revokes `cfms_schema_owner` connectivity in `finally`.
 * Never modifies the immutable source template.
 */
export const forwardMigrateDisposableClone = async ({
  provisionerUrl,
  schemaOwnerPassword,
  cloneDatabaseName,
  baselineManifest,
  toMigration,
  backendRoot = DEFAULT_BACKEND_ROOT,
  environment = process.env,
  clientFactory = defaultClientFactory,
  verifyCloneIdentity = verifyIsolatedCloneMigrationIdentity,
  runCloneMigrations = runIsolatedCloneMigrationsWithIdentity,
  verifyRlsInventory = verifyLiveRlsInventory,
}: {
  provisionerUrl?: string;
  schemaOwnerPassword: string;
  cloneDatabaseName: string;
  baselineManifest: TemplateManifest;
  toMigration?: string;
  backendRoot?: string;
  environment?: NodeJS.ProcessEnv;
  clientFactory?: IsolatedPrismaClientFactory;
  verifyCloneIdentity?: typeof verifyIsolatedCloneMigrationIdentity;
  runCloneMigrations?: typeof runIsolatedCloneMigrationsWithIdentity;
  verifyRlsInventory?: typeof verifyLiveRlsInventory;
}): Promise<ForwardMigrateCloneResult> => {
  if (!ISOLATED_TEST_RUN_DB_PATTERN.test(cloneDatabaseName)) {
    throw new IsolatedLifecycleError(
      'INVALID_CLONE_NAME',
      `Forward migration refuses non-clone database '${cloneDatabaseName}'; only cfms_test_run_* clones are permitted`
    );
  }
  if (!baselineManifest.untilMigration) {
    throw new IsolatedLifecycleError(
      'MISSING_BASELINE_CUTOFF',
      `Forward migration requires a historical baseline manifest with untilMigration (got '${baselineManifest.templateDatabaseName}')`
    );
  }

  const controlTarget = provisionerUrl
    ? getRequiredIsolatedProvisionerTarget({ ...environment, CFMS_TEST_PROVISIONER_DATABASE_URL: provisionerUrl })
    : getRequiredIsolatedProvisionerTarget(environment);

  const migrationsSourceDir = path.join(backendRoot, 'prisma', 'migrations');
  const allMigrationDirs = fs
    .readdirSync(migrationsSourceDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const { baselineMigrations, forwardMigrations, targetMigrations } = selectForwardMigrationsAfterCutoff(
    allMigrationDirs,
    baselineManifest.untilMigration,
    toMigration
  );

  if (
    baselineMigrations.length !== baselineManifest.migrationNames.length
    || baselineMigrations.some((name, idx) => name !== baselineManifest.migrationNames[idx])
  ) {
    throw new IsolatedLifecycleError(
      'BASELINE_MIGRATION_LIST_MISMATCH',
      `Baseline migrations before '${baselineManifest.untilMigration}' do not match template manifest '${baselineManifest.templateDatabaseName}'`
    );
  }

  for (const migrationName of targetMigrations) {
    const sqlPath = path.join(migrationsSourceDir, migrationName, 'migration.sql');
    if (!fs.existsSync(sqlPath)) {
      throw new IsolatedLifecycleError(
        'MISSING_MIGRATION_SQL',
        `Missing migration.sql for selected migration '${migrationName}'`
      );
    }
  }

  const provisionerClient = clientFactory(controlTarget.url);
  try {
    await assertIsolatedContainerCluster(provisionerClient);

    const templateStatus = await assertTemplateMatchesManifest({
      provisionerClient,
      manifest: baselineManifest,
    });
    if (!templateStatus.exists || !templateStatus.valid) {
      throw new IsolatedLifecycleError(
        'TEMPLATE_MANIFEST_MISMATCH',
        `Refusing forward migration on clone '${cloneDatabaseName}': source template '${baselineManifest.templateDatabaseName}' failed verification (${templateStatus.reason ?? 'invalid'})`
      );
    }

    const cloneMetaRows = await provisionerClient.$queryRaw<
      Array<{ datname: string; owner_name: string; datistemplate: boolean }>
    >`
      SELECT datname, pg_get_userbyid(datdba)::text AS owner_name, datistemplate
      FROM pg_database
      WHERE datname = ${cloneDatabaseName}
    `;
    const cloneMeta = cloneMetaRows[0];
    if (!cloneMeta) {
      throw new IsolatedLifecycleError('CLONE_NOT_FOUND', `Disposable clone '${cloneDatabaseName}' does not exist`);
    }
    if (cloneMeta.datistemplate) {
      throw new IsolatedLifecycleError(
        'REFUSED_MIGRATE_TEMPLATE',
        `Refusing forward migration on template-flagged database '${cloneDatabaseName}'`
      );
    }
    if (cloneMeta.owner_name !== TEST_PROVISIONER_ROLE) {
      throw new IsolatedLifecycleError(
        'CLONE_OWNER_MISMATCH',
        `Clone '${cloneDatabaseName}' owner is '${cloneMeta.owner_name}', expected '${TEST_PROVISIONER_ROLE}'`
      );
    }

    const cloneOwnerUrl = buildDatabaseUrlWithCredentials({
      baseControlUrl: controlTarget.url,
      databaseName: cloneDatabaseName,
      role: SCHEMA_OWNER_ROLE,
      password: schemaOwnerPassword,
    });

    await provisionerClient.$executeRawUnsafe(
      `GRANT CONNECT, TEMPORARY ON DATABASE ${quotePgIdentifier(cloneDatabaseName)} TO ${quotePgIdentifier(SCHEMA_OWNER_ROLE)}`
    );

    const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-fwd-mig-'));
    try {
      await verifyCloneIdentity(cloneOwnerUrl, clientFactory, cloneDatabaseName);

      const preOwnerClient = clientFactory(cloneOwnerUrl);
      try {
        const preRows = await preOwnerClient.$queryRaw<PrismaMigrationRecordRow[]>`
          SELECT migration_name, finished_at, rolled_back_at
          FROM public._prisma_migrations
          ORDER BY migration_name ASC
        `;
        assertAppliedMigrationRowsMatch(preRows, baselineMigrations, 'pre-forward-migration');
      } finally {
        await preOwnerClient.$disconnect();
      }

      const stageMigrationsDir = path.join(stageRoot, 'migrations');
      fs.mkdirSync(stageMigrationsDir, { recursive: true });
      const lockFile = path.join(migrationsSourceDir, 'migration_lock.toml');
      if (fs.existsSync(lockFile)) {
        fs.copyFileSync(lockFile, path.join(stageMigrationsDir, 'migration_lock.toml'));
      }
      for (const migrationName of targetMigrations) {
        fs.cpSync(path.join(migrationsSourceDir, migrationName), path.join(stageMigrationsDir, migrationName), {
          recursive: true,
        });
      }

      const forwardConfigPath = path.join(stageRoot, 'prisma.forward.config.mjs');
      writeStagedPrismaConfig({
        backendRoot,
        configFilePath: forwardConfigPath,
        schemaPath: path.join(backendRoot, 'prisma', 'schema.prisma'),
        migrationsPath: stageMigrationsDir,
      });

      await runCloneMigrations({
        environment: {
          ...environment,
          CFMS_TEST_CLONE_MIGRATION_DATABASE_URL: cloneOwnerUrl,
        },
        configPath: forwardConfigPath,
        expectedDatabaseName: cloneDatabaseName,
      });

      const postOwnerClient = clientFactory(cloneOwnerUrl);
      let activeTableCount = 0;
      let rlsTableCount = 0;
      let rlsPolicyCount = 0;
      try {
        const postRows = await postOwnerClient.$queryRaw<PrismaMigrationRecordRow[]>`
          SELECT migration_name, finished_at, rolled_back_at
          FROM public._prisma_migrations
          ORDER BY migration_name ASC
        `;
        assertAppliedMigrationRowsMatch(postRows, targetMigrations, 'post-forward-migration');

        const tableRows = await postOwnerClient.$queryRaw<LiveRlsTableRow[]>`
          SELECT
            c.relname AS table_name,
            pg_get_userbyid(c.relowner) AS owner_name,
            c.relrowsecurity AS rls_enabled,
            c.relforcerowsecurity AS force_rls,
            (
              SELECT COUNT(*)
              FROM pg_policies p
              WHERE p.schemaname = 'public' AND p.tablename = c.relname
            ) AS policy_count
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relkind = 'r'
            AND c.relname NOT IN ('_prisma_migrations', '_cfms_template_manifest')
          ORDER BY c.relname ASC
        `;

        const nonOwnedTables = tableRows.filter((row) => row.owner_name !== SCHEMA_OWNER_ROLE);
        if (nonOwnedTables.length > 0) {
          throw new IsolatedLifecycleError(
            'POST_MIGRATION_OWNERSHIP_MISMATCH',
            `Tables not owned by ${SCHEMA_OWNER_ROLE}: ${nonOwnedTables.map((r) => `${r.table_name}(${r.owner_name})`).join(', ')}`
          );
        }

        if (toMigration === undefined) {
          const inventory = await verifyRlsInventory(postOwnerClient, backendRoot);
          if (Array.isArray(inventory?.activeTables)) {
            const liveNames = tableRows.map((row) => row.table_name).sort();
            const expectedNames = [...inventory.activeTables].sort();
            const liveSet = new Set(liveNames);
            const expectedSet = new Set(expectedNames);
            const missingTables = expectedNames.filter((name) => !liveSet.has(name));
            const extraTables = liveNames.filter((name) => !expectedSet.has(name));
            if (missingTables.length > 0 || extraTables.length > 0) {
              throw new IsolatedLifecycleError(
                'POST_MIGRATION_SCHEMA_MISMATCH',
                `Forward-migrated active table mismatch: missing=[${missingTables.join(', ')}]; unexpected=[${extraTables.join(', ')}]`
              );
            }
            activeTableCount = expectedNames.length;
          } else {
            activeTableCount = tableRows.length;
          }
          rlsTableCount = Array.isArray(inventory?.rlsTables) ? inventory.rlsTables.length : 0;
          rlsPolicyCount = Array.isArray(inventory?.policies) ? inventory.policies.length : 0;
        } else {
          const { rlsTableSet, policies } = deriveRlsStateFromMigrationFiles(migrationsSourceDir, targetMigrations);
          const expectedRlsTables = Array.from(rlsTableSet).sort();
          const rlsProblems = evaluateLiveRlsState(tableRows, {
            activeTables: tableRows.map((row) => row.table_name).sort(),
            ignoredModels: [],
            rlsTables: expectedRlsTables,
            nonRlsActiveTables: [],
            policies,
            migrations: targetMigrations,
            grantFiles: [],
          });
          if (rlsProblems.length > 0) {
            throw new IsolatedLifecycleError(
              'POST_MIGRATION_RLS_MISMATCH',
              `Forward-migrated RLS verification failed: ${rlsProblems.join('; ')}`
            );
          }
          activeTableCount = tableRows.length;
          rlsTableCount = expectedRlsTables.length;
          rlsPolicyCount = policies.length;
        }
      } finally {
        await postOwnerClient.$disconnect();
      }

      return {
        cloneDatabaseName,
        templateDatabaseName: baselineManifest.templateDatabaseName,
        fromMigration: baselineManifest.untilMigration,
        toMigration: toMigration ?? 'HEAD',
        baselineMigrationCount: baselineMigrations.length,
        appliedForwardMigrations: forwardMigrations,
        totalMigrationCount: targetMigrations.length,
        activeTableCount,
        rlsTableCount,
        rlsPolicyCount,
      };
    } finally {
      fs.rmSync(stageRoot, { recursive: true, force: true });
      await provisionerClient.$executeRawUnsafe(
        `REVOKE ALL ON DATABASE ${quotePgIdentifier(cloneDatabaseName)} FROM ${quotePgIdentifier(SCHEMA_OWNER_ROLE)}`
      ).catch(() => {});
      const activeOwnerSessions = await provisionerClient.$queryRaw<Array<{ pid: number }>>`
        SELECT pid
        FROM pg_stat_activity
        WHERE datname = ${cloneDatabaseName}
          AND usename = ${SCHEMA_OWNER_ROLE}
          AND pid <> pg_backend_pid()
      `.catch(() => []);
      for (const session of activeOwnerSessions) {
        await provisionerClient.$queryRaw`
          SELECT pg_terminate_backend(${Number(session.pid)})
        `.catch(() => {});
      }
      await waitForZeroDatabaseSessions(provisionerClient, cloneDatabaseName, 2000).catch(() => 0);
    }
  } finally {
    await provisionerClient.$disconnect();
  }
};

export const dropDisposableTestClone = async ({
  provisionerUrl,
  cloneDatabaseName,
  forceTerminate = true,
  drainTimeoutMs = 4000,
  environment = process.env,
  clientFactory = defaultClientFactory,
}: {
  provisionerUrl?: string;
  cloneDatabaseName: string;
  forceTerminate?: boolean;
  drainTimeoutMs?: number;
  environment?: NodeJS.ProcessEnv;
  clientFactory?: IsolatedPrismaClientFactory;
}): Promise<{ dropped: boolean; terminatedPids: number[]; blockers: TeardownBlockerReport }> => {
  if (!ISOLATED_TEST_RUN_DB_PATTERN.test(cloneDatabaseName)) {
    throw new IsolatedLifecycleError(
      'REFUSED_DROP_NON_CLONE',
      `Teardown refuses database '${cloneDatabaseName}'; only cfms_test_run_* clones may be dropped`
    );
  }

  const controlTarget = provisionerUrl
    ? getRequiredIsolatedProvisionerTarget({ ...environment, CFMS_TEST_PROVISIONER_DATABASE_URL: provisionerUrl })
    : getRequiredIsolatedProvisionerTarget(environment);

  const provisionerClient = clientFactory(controlTarget.url);
  try {
    await assertIsolatedContainerCluster(provisionerClient);

    const dbCheck = await provisionerClient.$queryRaw<
      Array<{ datname: string; owner_name: string; datistemplate: boolean }>
    >`
      SELECT datname, pg_get_userbyid(datdba)::text AS owner_name, datistemplate
      FROM pg_database
      WHERE datname = ${cloneDatabaseName}
    `;
    if (dbCheck.length === 0) {
      return {
        dropped: false,
        terminatedPids: [],
        blockers: {
          databaseName: cloneDatabaseName,
          activeSessions: [],
          preparedTransactionsCount: 0,
          replicationSlots: [],
          subscriptionStateNote: null,
        },
      };
    }

    const dbMeta = dbCheck[0];
    if (dbMeta.datistemplate) {
      throw new IsolatedLifecycleError('REFUSED_DROP_TEMPLATE', `Refusing to drop template-flagged database '${cloneDatabaseName}'`);
    }
    if (dbMeta.owner_name !== TEST_PROVISIONER_ROLE) {
      throw new IsolatedLifecycleError(
        'REFUSED_DROP_OWNER_MISMATCH',
        `Refusing to drop '${cloneDatabaseName}': owner is '${dbMeta.owner_name}', expected '${TEST_PROVISIONER_ROLE}'`
      );
    }

    await waitForZeroDatabaseSessions(provisionerClient, cloneDatabaseName, drainTimeoutMs);
    const blockers = await inspectTeardownBlockers(provisionerClient, cloneDatabaseName);

    if (blockers.preparedTransactionsCount > 0 || blockers.replicationSlots.length > 0) {
      throw new IsolatedLifecycleError(
        'TEARDOWN_BLOCKED_BY_DB_STATE',
        `Cannot drop '${cloneDatabaseName}': prepared_xacts=${blockers.preparedTransactionsCount}, replication_slots=${blockers.replicationSlots.length}`,
        blockers
      );
    }

    const unexpectedSessions = blockers.activeSessions.filter(
      (session) => !ALLOWED_CLONE_TEST_ROLES.has(session.usename)
    );
    if (unexpectedSessions.length > 0) {
      throw new IsolatedLifecycleError(
        'TEARDOWN_BLOCKED_BY_UNEXPECTED_SESSION',
        `Cannot terminate non-test session(s) on '${cloneDatabaseName}': ${unexpectedSessions.map((s) => `${s.usename}:${s.pid}`).join(', ')}`,
        blockers
      );
    }

    if (blockers.activeSessions.length > 0 && !forceTerminate) {
      throw new IsolatedLifecycleError(
        'TEARDOWN_ACTIVE_SESSIONS',
        `Cannot drop '${cloneDatabaseName}' without force: ${blockers.activeSessions.length} active test session(s)`,
        blockers
      );
    }

    // Revoke CONNECT even when the initial snapshot is idle so reconnecting pools
    // cannot race teardown after session inspection.
    await provisionerClient.$executeRawUnsafe(
      `REVOKE CONNECT ON DATABASE ${quotePgIdentifier(cloneDatabaseName)} FROM PUBLIC, ${quotePgIdentifier(TEST_APPLICATION_ROLE)}, ${quotePgIdentifier(TEST_ADMIN_ROLE)}, ${quotePgIdentifier(TEST_ROLE_VERIFIER_ROLE)}, ${quotePgIdentifier(TEST_EMAIL_WORKER_ROLE)}`
    );

    const terminatedPids: number[] = [];
    for (const session of blockers.activeSessions) {
      const res = await provisionerClient.$queryRaw<Array<{ terminated: boolean }>>`
        SELECT pg_terminate_backend(${session.pid}) AS terminated
      `;
      if (res[0]?.terminated) terminatedPids.push(session.pid);
    }
    if (blockers.activeSessions.length > 0) {
      await waitForZeroDatabaseSessions(provisionerClient, cloneDatabaseName, 2000);
    }

    await provisionerClient.$executeRawUnsafe(`DROP DATABASE ${quotePgIdentifier(cloneDatabaseName)}`);
    return { dropped: true, terminatedPids, blockers };
  } finally {
    await provisionerClient.$disconnect();
  }
};

export const sweepOrphanedTestClones = async ({
  provisionerUrl,
  maxAgeMs = 30 * 60 * 1000,
  nowMs = Date.now(),
  environment = process.env,
  clientFactory = defaultClientFactory,
}: {
  provisionerUrl?: string;
  maxAgeMs?: number;
  nowMs?: number;
  environment?: NodeJS.ProcessEnv;
  clientFactory?: IsolatedPrismaClientFactory;
} = {}): Promise<{ inspected: string[]; dropped: string[]; skipped: Array<{ name: string; reason: string }> }> => {
  const controlTarget = provisionerUrl
    ? getRequiredIsolatedProvisionerTarget({ ...environment, CFMS_TEST_PROVISIONER_DATABASE_URL: provisionerUrl })
    : getRequiredIsolatedProvisionerTarget(environment);

  const inspected: string[] = [];
  const dropped: string[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];

  const provisionerClient = clientFactory(controlTarget.url);
  let candidateNames: string[] = [];
  try {
    await assertIsolatedContainerCluster(provisionerClient);
    const rows = await provisionerClient.$queryRaw<Array<{ datname: string }>>`
      SELECT datname
      FROM pg_database
      WHERE datname ~ '^cfms_test_run_[a-z0-9_]+$'
        AND datistemplate = false
        AND pg_get_userbyid(datdba)::text = ${TEST_PROVISIONER_ROLE}
      ORDER BY datname ASC
    `;
    candidateNames = rows.map((r) => r.datname);
  } finally {
    await provisionerClient.$disconnect();
  }

  for (const name of candidateNames) {
    inspected.push(name);
    const ts = parseIsolatedCloneRunTimestamp(name);
    if (ts === null) {
      skipped.push({ name, reason: 'missing embedded timestamp' });
      continue;
    }
    if (nowMs - ts < maxAgeMs) {
      skipped.push({ name, reason: 'within retention TTL' });
      continue;
    }
    try {
      const result = await dropDisposableTestClone({
        provisionerUrl: controlTarget.url,
        cloneDatabaseName: name,
        forceTerminate: true,
        drainTimeoutMs: 500,
        environment,
        clientFactory,
      });
      if (result.dropped) dropped.push(name);
    } catch (error) {
      skipped.push({ name, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  return { inspected, dropped, skipped };
};

export const getDefaultIsolatedCredentials = (environment: NodeJS.ProcessEnv = process.env) => {
  const port = getExpectedIsolatedPostgresPort(environment);
  const host = environment.CI === 'true' && environment.CFMS_CI_POSTGRES_HOST?.trim()
    ? environment.CFMS_CI_POSTGRES_HOST.trim()
    : '127.0.0.1';
  return {
    host,
    port,
    provisionerPassword: environment.CFMS_TEST_PROVISIONER_PASSWORD || 'cfms_isolated_prov_only',
    schemaOwnerPassword: environment.CFMS_TEST_SCHEMA_OWNER_PASSWORD || 'cfms_isolated_owner_only',
    appPassword: environment.CFMS_TEST_APP_PASSWORD || 'cfms_isolated_app_only',
    adminPassword: environment.CFMS_TEST_ADMIN_PASSWORD || 'cfms_isolated_admin_only',
    roleVerifierPassword: environment.CFMS_TEST_ROLE_VERIFIER_PASSWORD || 'cfms_isolated_verifier_only',
  };
};

export { assertSameTestDatabaseTarget };
