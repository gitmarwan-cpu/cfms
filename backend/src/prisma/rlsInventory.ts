import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';

export const HISTORICAL_M27_CUTOFF = '20261117100000_add_notification_outbox_view_permission';
export const HISTORICAL_M27_SCHEMA_COMMIT = '670bfb7e76367880f4feeaee04c592c3e42eddeb';
export const HISTORICAL_M27_SCHEMA_PATH = 'backend/prisma/schema.prisma';
export const HISTORICAL_M27_SCHEMA_SHA256 = 'cec9222a2834627e007f345343f430fad06b33abd2043516aa5868ecd3011c7a';
export const HISTORICAL_M27_GRANT_FILE = 'historical-m27-runtime-grants.sql';

export const HISTORICAL_ONLY_GRANT_SCRIPT_CUTOFF: Readonly<Record<string, string>> = Object.freeze({
  [HISTORICAL_M27_GRANT_FILE]: HISTORICAL_M27_CUTOFF,
});

export const SUPERSEDED_GRANT_SCRIPT_BY_MIGRATION: Readonly<Record<string, string>> = Object.freeze({
  'post-20261126140000-runtime-grants.sql': '20261214100000_platform_governance_foundation',
});

export const GRANT_SCRIPT_MIN_MIGRATION: Readonly<Record<string, string>> = Object.freeze({
  'baseline-runtime-grants.sql': '20261126140000_rbac_rls_02_approvals_impersonation',
  'post-20261125100000-runtime-grants.sql': '20261129210000_harden_super_admin_isolation_trigger',
  'post-rbac-audit-01-runtime-grants.sql': '20261126100000_rbac_audit_01_hardening',
  'post-rbac-rls-01-verification.sql': '20261126110000_rbac_rls_01_policies',
  'post-20261126140000-runtime-grants.sql': '20261126140000_rbac_rls_02_approvals_impersonation',
  'post-20261207100000-email-outbox-grants.sql': '20261207100000_add_email_outbox_foundation',
  'post-20261207120000-email-bounce-grants.sql': '20261207120000_harden_email_bounce_and_suppression',
  'post-20261207140000-email-hmac-grants.sql': '20261207140000_email_hmac_rotation_and_security_hardening',
  'post-20261207160000-email-pii-retention-grants.sql': '20261207160000_email_pii_retention_and_purge',
  'post-20261207180000-email-org-offboarding-grants.sql': '20261207180000_email_org_offboarding_lifecycle',
  'post-20261214100000-governance-grants.sql': '20261214100000_platform_governance_foundation',
  'post-20261219100000-stored-files-grants.sql': '20261219100000_add_centralized_stored_files',
  'post-20261221210000-storage-cleanup-grants.sql': '20261221210000_storage_durable_cleanup_and_global_refs',
});

export type DerivedPolicyEntry = {
  tableName: string;
  policyName: string;
  command: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'ALL';
  migration: string;
};

export type DerivedSchemaAndRlsInventory = {
  activeTables: string[];
  ignoredModels: string[];
  rlsTables: string[];
  nonRlsActiveTables: string[];
  policies: DerivedPolicyEntry[];
  migrations: string[];
  /** SQL artifacts included in grantsDigest; may include verification-only files not executed by the template builder. */
  grantFiles: string[];
};

export type TemplateManifest = {
  manifestVersion: number;
  templateTag: string;
  templateDatabaseName: string;
  schemaDigest: string;
  migrationsDigest: string;
  grantsDigest: string;
  catalogDigest: string;
  rlsTableCount: number;
  rlsPolicyCount: number;
  activeTableCount: number;
  ignoredModelCount: number;
  rlsTables: string[];
  migrationNames: string[];
  untilMigration?: string;
  historicalSchemaCommit?: string;
  grantFiles?: string[];
};

export type LiveRlsTableRow = {
  table_name: string;
  owner_name: string;
  rls_enabled: boolean;
  force_rls: boolean;
  policy_count: number | bigint;
};

export const CATALOG_SPEC_VERSION = 'cfms-test-catalog-v1-global-only-no-mutable-org';

const DEFAULT_BACKEND_ROOT = path.resolve(__dirname, '../..');

export const parsePrismaSchemaModels = (schemaText: string): {
  activeTables: string[];
  ignoredModels: string[];
} => {
  const activeTables: string[] = [];
  const ignoredModels: string[] = [];
  const blocks = schemaText.split(/^model\s+/m).slice(1);

  for (const block of blocks) {
    const nameMatch = block.match(/^([A-Za-z0-9_]+)/);
    if (!nameMatch) continue;
    const modelName = nameMatch[1];
    const body = block.split(/^\}/m)[0] ?? '';
    if (body.includes('@@ignore')) {
      ignoredModels.push(modelName);
    } else {
      activeTables.push(modelName);
    }
  }

  return { activeTables, ignoredModels };
};

export const selectMigrationsThroughCutoff = (
  migrationDirs: string[],
  untilMigration?: string
): string[] => {
  const seen = new Set<string>();
  for (let i = 0; i < migrationDirs.length; i++) {
    const name = migrationDirs[i];
    if (seen.has(name)) {
      throw new Error(`Duplicate migration directory detected: ${name}`);
    }
    seen.add(name);
    if (i > 0 && migrationDirs[i - 1].localeCompare(name) >= 0 && migrationDirs[i - 1] >= name) {
      throw new Error(`Migrations are not in strictly increasing lexical order: ${migrationDirs[i - 1]} >= ${name}`);
    }
  }

  if (untilMigration === undefined) {
    return [...migrationDirs];
  }

  const trimmed = untilMigration.trim();
  if (!trimmed || trimmed !== untilMigration) {
    throw new Error(`Invalid untilMigration cutoff: ${JSON.stringify(untilMigration)}`);
  }

  const cutoffIndex = migrationDirs.indexOf(trimmed);
  if (cutoffIndex < 0) {
    throw new Error(`Unknown untilMigration cutoff '${trimmed}'; refusing to fall back to HEAD`);
  }

  return migrationDirs.slice(0, cutoffIndex + 1);
};

export type ForwardMigrationSelection = {
  baselineMigrations: string[];
  forwardMigrations: string[];
  targetMigrations: string[];
};

/**
 * Selects only the migrations strictly after `fromCutoff` (up to `toMigration`
 * if provided, or all remaining migrations in lexical order). Fails closed on
 * duplicate, out-of-order, unknown, or non-forward targets.
 */
export const selectForwardMigrationsAfterCutoff = (
  migrationDirs: string[],
  fromCutoff: string,
  toMigration?: string
): ForwardMigrationSelection => {
  const baselineMigrations = selectMigrationsThroughCutoff(migrationDirs, fromCutoff);

  let targetMigrations: string[];
  if (toMigration === undefined) {
    targetMigrations = [...migrationDirs];
  } else {
    const trimmedTarget = toMigration.trim();
    if (!trimmedTarget || trimmedTarget !== toMigration) {
      throw new Error(`Invalid forward migration target: ${JSON.stringify(toMigration)}`);
    }
    targetMigrations = selectMigrationsThroughCutoff(migrationDirs, trimmedTarget);
    if (trimmedTarget <= fromCutoff) {
      throw new Error(
        `Forward migration target '${trimmedTarget}' must be strictly after baseline cutoff '${fromCutoff}'`
      );
    }
  }

  const forwardMigrations = targetMigrations.slice(baselineMigrations.length);
  if (forwardMigrations.length === 0) {
    throw new Error(`No forward migrations exist after baseline cutoff '${fromCutoff}'`);
  }

  for (const name of forwardMigrations) {
    if (name <= fromCutoff) {
      throw new Error(`Forward migration '${name}' is not strictly after '${fromCutoff}'`);
    }
  }

  return {
    baselineMigrations,
    forwardMigrations,
    targetMigrations,
  };
};

export const selectGrantFilesForMigrations = (
  grantFiles: string[],
  selectedMigrations: string[],
  untilMigration?: string
): string[] => {
  const selectedSet = new Set(selectedMigrations);
  if (untilMigration === undefined) {
    return grantFiles.filter((fileName) => {
      if (Object.prototype.hasOwnProperty.call(HISTORICAL_ONLY_GRANT_SCRIPT_CUTOFF, fileName)) {
        return false;
      }
      const supersededBy = SUPERSEDED_GRANT_SCRIPT_BY_MIGRATION[fileName];
      if (supersededBy && selectedSet.has(supersededBy)) {
        return false;
      }
      return true;
    });
  }
  const lastSelected = selectedMigrations[selectedMigrations.length - 1];
  const applicable: string[] = [];
  for (const fileName of grantFiles) {
    if (Object.prototype.hasOwnProperty.call(HISTORICAL_ONLY_GRANT_SCRIPT_CUTOFF, fileName)) {
      const exactCutoff = HISTORICAL_ONLY_GRANT_SCRIPT_CUTOFF[fileName];
      if (untilMigration === exactCutoff && selectedSet.has(exactCutoff) && lastSelected === exactCutoff) {
        applicable.push(fileName);
      }
      continue;
    }
    const supersededBy = SUPERSEDED_GRANT_SCRIPT_BY_MIGRATION[fileName];
    if (supersededBy && selectedSet.has(supersededBy)) {
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(GRANT_SCRIPT_MIN_MIGRATION, fileName)) {
      throw new Error(
        `Grant file '${fileName}' has no declared minimum migration dependency for historical cutoff '${untilMigration}'`
      );
    }
    const minMigration = GRANT_SCRIPT_MIN_MIGRATION[fileName];
    if (selectedSet.has(minMigration)) {
      applicable.push(fileName);
    }
  }
  return applicable;
};

export type HistoricalSchemaResult = {
  schemaText: string;
  schemaDigest: string;
  commit: string;
  schemaPathInRepo: string;
};

export const loadHistoricalPrismaSchemaFromGit = ({
  repoRoot = path.resolve(DEFAULT_BACKEND_ROOT, '..'),
  commit = HISTORICAL_M27_SCHEMA_COMMIT,
  schemaPathInRepo = HISTORICAL_M27_SCHEMA_PATH,
  expectedSha256 = HISTORICAL_M27_SCHEMA_SHA256,
  runGit = execFileSync,
}: {
  repoRoot?: string;
  commit?: string;
  schemaPathInRepo?: string;
  expectedSha256?: string;
  runGit?: typeof execFileSync;
} = {}): HistoricalSchemaResult => {
  if (!/^[0-9a-f]{40}$/i.test(commit)) {
    throw new Error(`Invalid historical schema Git commit SHA: ${commit}`);
  }
  const gitSpec = `${commit}:${schemaPathInRepo}`;
  let buf: Buffer;
  try {
    buf = runGit('git', ['show', gitSpec], {
      cwd: repoRoot,
      maxBuffer: 10 * 1024 * 1024,
    }) as Buffer;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to load historical schema from Git object '${gitSpec}': ${msg}`);
  }

  const actualSha256 = crypto.createHash('sha256').update(buf).digest('hex');
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `Historical schema SHA-256 mismatch for '${gitSpec}': expected ${expectedSha256}, got ${actualSha256}`
    );
  }

  return {
    schemaText: buf.toString('utf8'),
    schemaDigest: actualSha256,
    commit,
    schemaPathInRepo,
  };
};

export type DeriveInventoryOptions = {
  backendRoot?: string;
  untilMigration?: string;
  schemaText?: string;
};

/**
 * Extracts RLS-enabled table names and policy definitions from an ordered list
 * of Prisma migration directories.
 */
export const deriveRlsStateFromMigrationFiles = (
  migrationsDir: string,
  migrationDirs: string[]
): { rlsTableSet: Set<string>; policies: DerivedPolicyEntry[] } => {
  const rlsTableSet = new Set<string>();
  const policies: DerivedPolicyEntry[] = [];

  for (const dirName of migrationDirs) {
    const sqlPath = path.join(migrationsDir, dirName, 'migration.sql');
    if (!fs.existsSync(sqlPath)) continue;
    const sql = fs.readFileSync(sqlPath, 'utf8');

    for (const match of sql.matchAll(/ALTER TABLE\s+"?([a-z0-9_]+)"?\s+ENABLE ROW LEVEL SECURITY/gi)) {
      rlsTableSet.add(match[1]);
    }
    for (const match of sql.matchAll(/ALTER TABLE\s+"?([a-z0-9_]+)"?\s+DISABLE ROW LEVEL SECURITY/gi)) {
      rlsTableSet.delete(match[1]);
    }
    for (const match of sql.matchAll(
      /CREATE POLICY\s+"?([a-z0-9_]+)"?\s+ON\s+"?([a-z0-9_]+)"?[\s\S]*?FOR\s+(SELECT|INSERT|UPDATE|DELETE|ALL)\b/gi
    )) {
      const policyName = match[1];
      const tableName = match[2];
      const command = match[3].toUpperCase() as DerivedPolicyEntry['command'];
      const existingIdx = policies.findIndex((p) => p.tableName === tableName && p.policyName === policyName);
      const entry: DerivedPolicyEntry = { tableName, policyName, command, migration: dirName };
      if (existingIdx >= 0) policies[existingIdx] = entry;
      else policies.push(entry);
    }
  }

  return { rlsTableSet, policies };
};

export const deriveSchemaAndRlsInventory = (
  backendRootOrOptions: string | DeriveInventoryOptions = DEFAULT_BACKEND_ROOT
): DerivedSchemaAndRlsInventory => {
  const {
    backendRoot = DEFAULT_BACKEND_ROOT,
    untilMigration,
    schemaText: providedSchemaText,
  } = typeof backendRootOrOptions === 'string'
    ? { backendRoot: backendRootOrOptions }
    : backendRootOrOptions;

  const schemaPath = path.join(backendRoot, 'prisma', 'schema.prisma');
  const migrationsDir = path.join(backendRoot, 'prisma', 'migrations');
  const grantsDir = path.join(backendRoot, 'prisma', 'grants');

  const schemaText = providedSchemaText ?? fs.readFileSync(schemaPath, 'utf8');
  const { activeTables, ignoredModels } = parsePrismaSchemaModels(schemaText);

  const allMigrationDirs = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const migrationDirs = selectMigrationsThroughCutoff(allMigrationDirs, untilMigration);
  const { rlsTableSet, policies } = deriveRlsStateFromMigrationFiles(migrationsDir, migrationDirs);

  const activeSet = new Set(activeTables);
  const rlsTables = Array.from(rlsTableSet).filter((name) => activeSet.has(name)).sort();
  const nonRlsActiveTables = activeTables.filter((name) => !rlsTableSet.has(name)).sort();

  const allGrantFiles = fs.existsSync(grantsDir)
    ? fs.readdirSync(grantsDir).filter((file) => file.endsWith('.sql')).sort()
    : [];
  const grantDigestFiles = selectGrantFilesForMigrations(allGrantFiles, migrationDirs, untilMigration);

  return {
    activeTables: [...activeTables].sort(),
    ignoredModels: [...ignoredModels].sort(),
    rlsTables,
    nonRlsActiveTables,
    policies,
    migrations: migrationDirs,
    grantFiles: grantDigestFiles,
  };
};

const sha256Text = (value: string): string => crypto.createHash('sha256').update(value, 'utf8').digest('hex');

export const computeTemplateManifest = ({
  backendRoot = DEFAULT_BACKEND_ROOT,
  catalogDescriptor = CATALOG_SPEC_VERSION,
  untilMigration,
  schemaText,
  schemaDigest: providedSchemaDigest,
  historicalSchemaCommit,
}: {
  backendRoot?: string;
  catalogDescriptor?: string;
  untilMigration?: string;
  schemaText?: string;
  schemaDigest?: string;
  historicalSchemaCommit?: string;
} = {}): TemplateManifest => {
  if (untilMigration !== undefined && schemaText === undefined) {
    throw new Error('Historical computeTemplateManifest requires explicit historical schemaText');
  }

  const inventory = deriveSchemaAndRlsInventory({ backendRoot, untilMigration, schemaText });
  const schemaPath = path.join(backendRoot, 'prisma', 'schema.prisma');
  const migrationsDir = path.join(backendRoot, 'prisma', 'migrations');
  const grantsDir = path.join(backendRoot, 'prisma', 'grants');

  const schemaDigest = providedSchemaDigest ?? sha256Text(schemaText ?? fs.readFileSync(schemaPath, 'utf8'));

  const migrationHash = crypto.createHash('sha256');
  for (const migration of inventory.migrations) {
    migrationHash.update(migration).update('\n');
    const sqlPath = path.join(migrationsDir, migration, 'migration.sql');
    if (fs.existsSync(sqlPath)) {
      migrationHash.update(sha256Text(fs.readFileSync(sqlPath, 'utf8'))).update('\n');
    }
  }
  const migrationsDigest = migrationHash.digest('hex');

  const grantsHash = crypto.createHash('sha256');
  for (const grantFile of inventory.grantFiles) {
    grantsHash.update(grantFile).update('\n');
    grantsHash.update(sha256Text(fs.readFileSync(path.join(grantsDir, grantFile), 'utf8'))).update('\n');
  }
  const grantsDigest = grantsHash.digest('hex');

  const effectiveCatalogDescriptor = untilMigration !== undefined && catalogDescriptor === CATALOG_SPEC_VERSION
    ? `${CATALOG_SPEC_VERSION}-historical-${untilMigration}`
    : catalogDescriptor;

  const catalogFiles = [
    path.join(backendRoot, 'prisma', 'templateCatalogSpec.ts'),
    path.join(backendRoot, 'prisma', 'buildTestTemplateCatalog.ts'),
  ];
  const catalogFileHash = crypto.createHash('sha256');
  for (const filePath of catalogFiles) {
    if (fs.existsSync(filePath)) {
      catalogFileHash.update(path.basename(filePath)).update('\n');
      catalogFileHash.update(sha256Text(fs.readFileSync(filePath, 'utf8'))).update('\n');
    }
  }
  const catalogDigest = sha256Text(`${effectiveCatalogDescriptor}:${catalogFileHash.digest('hex')}`);

  const combinedPayload: Record<string, unknown> = {
    manifestVersion: 1,
    schemaDigest,
    migrationsDigest,
    grantsDigest,
    catalogDigest,
    rlsTables: inventory.rlsTables,
    policyKeys: inventory.policies.map((p) => `${p.tableName}:${p.policyName}:${p.command}`).sort(),
  };
  if (untilMigration !== undefined) {
    combinedPayload.untilMigration = untilMigration;
    combinedPayload.historicalSchemaCommit = historicalSchemaCommit ?? null;
    combinedPayload.grantFiles = inventory.grantFiles;
  }

  const combined = sha256Text(JSON.stringify(combinedPayload));

  const templateTag = combined.slice(0, 16);
  const manifest: TemplateManifest = {
    manifestVersion: 1,
    templateTag,
    templateDatabaseName: `cfms_test_template_${templateTag}`,
    schemaDigest,
    migrationsDigest,
    grantsDigest,
    catalogDigest,
    rlsTableCount: inventory.rlsTables.length,
    rlsPolicyCount: inventory.policies.length,
    activeTableCount: inventory.activeTables.length,
    ignoredModelCount: inventory.ignoredModels.length,
    rlsTables: inventory.rlsTables,
    migrationNames: inventory.migrations,
  };
  if (untilMigration !== undefined) {
    manifest.untilMigration = untilMigration;
    if (historicalSchemaCommit !== undefined) {
      manifest.historicalSchemaCommit = historicalSchemaCommit;
    }
    manifest.grantFiles = inventory.grantFiles;
  }
  return manifest;
};

export const evaluateLiveRlsState = (
  liveRows: LiveRlsTableRow[],
  inventory: DerivedSchemaAndRlsInventory
): string[] => {
  const problems: string[] = [];
  const byTable = new Map(liveRows.map((row) => [row.table_name, row]));

  const policyCountsByTable = new Map<string, number>();
  for (const policy of inventory.policies) {
    policyCountsByTable.set(policy.tableName, (policyCountsByTable.get(policy.tableName) ?? 0) + 1);
  }

  for (const tableName of inventory.rlsTables) {
    const live = byTable.get(tableName);
    if (!live) {
      problems.push(`missing RLS table metadata for ${tableName}`);
      continue;
    }
    if (live.owner_name !== 'cfms_schema_owner') {
      problems.push(`table ${tableName} owner is ${live.owner_name}, expected cfms_schema_owner`);
    }
    if (!live.rls_enabled) {
      problems.push(`table ${tableName} does not have ENABLE ROW LEVEL SECURITY`);
    }
    if (live.force_rls) {
      problems.push(`table ${tableName} must not set FORCE ROW LEVEL SECURITY`);
    }
    const expectedPolicies = policyCountsByTable.get(tableName) ?? 0;
    const actualPolicies = Number(live.policy_count);
    if (actualPolicies !== expectedPolicies) {
      problems.push(`table ${tableName} has ${actualPolicies} RLS policies, derived inventory expects ${expectedPolicies}`);
    }
  }

  for (const live of liveRows) {
    if (live.rls_enabled && !inventory.rlsTables.includes(live.table_name)) {
      problems.push(`unexpected RLS-enabled table ${live.table_name} not present in derived inventory`);
    }
  }

  return problems;
};

export const verifyLiveRlsInventory = async (
  client: PrismaClient,
  backendRootOrOptions: string | DeriveInventoryOptions = DEFAULT_BACKEND_ROOT
): Promise<DerivedSchemaAndRlsInventory> => {
  const inventory = deriveSchemaAndRlsInventory(backendRootOrOptions);
  const rows = await client.$queryRaw<LiveRlsTableRow[]>`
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
  `;

  const problems = evaluateLiveRlsState(rows, inventory);
  if (problems.length > 0) {
    throw new Error(`Derived RLS inventory verification failed: ${problems.join('; ')}`);
  }
  return inventory;
};
