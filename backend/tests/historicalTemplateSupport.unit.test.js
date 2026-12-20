'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  HISTORICAL_M27_CUTOFF,
  HISTORICAL_M27_GRANT_FILE,
  HISTORICAL_M27_SCHEMA_COMMIT,
  HISTORICAL_M27_SCHEMA_SHA256,
  computeTemplateManifest,
  deriveSchemaAndRlsInventory,
  loadHistoricalPrismaSchemaFromGit,
  selectGrantFilesForMigrations,
  selectMigrationsThroughCutoff,
} = require('../src/prisma/rlsInventory.ts');
const {
  assertTemplateMatchesManifest,
  ensureIsolatedTestTemplate,
} = require('../src/prisma/isolatedLifecycle.ts');
const {
  getCatalogPermissionsForCutoff,
  populateHistoricalTestTemplateCatalog,
  populateIsolatedTestTemplateCatalog,
} = require('../prisma/buildTestTemplateCatalog.ts');

const BACKEND_ROOT = path.resolve(__dirname, '..');
const EXPECTED_M27_MIGRATIONS_DIGEST = 'a0235456db82da1a0525d80fc9ced7ac0fe1608aa779cd6efc90582e90f81d1a';

describe('historical PostgreSQL template support (Migration 27 baseline)', () => {
  const validRoleIdentity = (databaseName) => ({
    database_name: databaseName,
    session_user: 'cfms_schema_owner',
    runtime_user: 'cfms_schema_owner',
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

  it('1 & 11. preserves default full-template behavior, manifest fields, and digest compatibility', () => {
    const fullInventory = deriveSchemaAndRlsInventory(BACKEND_ROOT);
    const fullManifest = computeTemplateManifest({ backendRoot: BACKEND_ROOT });

    expect(fullInventory.migrations).toHaveLength(42);
    expect(fullInventory.migrations[26]).toBe(HISTORICAL_M27_CUTOFF);
    expect(fullInventory.grantFiles).toEqual([
      'baseline-runtime-grants.sql',
      'post-20261125100000-runtime-grants.sql',
      'post-20261207100000-email-outbox-grants.sql',
      'post-20261207120000-email-bounce-grants.sql',
      'post-20261207140000-email-hmac-grants.sql',
      'post-20261207160000-email-pii-retention-grants.sql',
      'post-20261207180000-email-org-offboarding-grants.sql',
      'post-20261214100000-governance-grants.sql',
      'post-20261219100000-stored-files-grants.sql',
      'post-rbac-audit-01-runtime-grants.sql',
      'post-rbac-rls-01-verification.sql',
    ]);
    expect(fullInventory.grantFiles).not.toContain(HISTORICAL_M27_GRANT_FILE);
    const expectedFullGrantsHash = crypto.createHash('sha256');
    for (const grantFile of fullInventory.grantFiles) {
      const grantText = fs.readFileSync(path.join(BACKEND_ROOT, 'prisma', 'grants', grantFile), 'utf8');
      expectedFullGrantsHash
        .update(grantFile)
        .update('\n')
        .update(crypto.createHash('sha256').update(grantText, 'utf8').digest('hex'))
        .update('\n');
    }
    expect(fullManifest.grantsDigest).toBe(expectedFullGrantsHash.digest('hex'));
    expect(fullManifest.untilMigration).toBeUndefined();
    expect(fullManifest.historicalSchemaCommit).toBeUndefined();
    expect(fullManifest.grantFiles).toBeUndefined();
    expect(fullManifest.migrationNames).toHaveLength(42);
    expect(fullManifest.templateDatabaseName).toMatch(/^cfms_test_template_[0-9a-f]{16}$/);

    const fullHeadGrantList = [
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
    ];
    expect(selectGrantFilesForMigrations(fullHeadGrantList, fullInventory.migrations)).toEqual([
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
  });

  it('2 & 3. selects exactly the first 27 migrations through cutoff and excludes migration 28+', () => {
    const histSchema = loadHistoricalPrismaSchemaFromGit();
    const histInventory = deriveSchemaAndRlsInventory({
      backendRoot: BACKEND_ROOT,
      untilMigration: HISTORICAL_M27_CUTOFF,
      schemaText: histSchema.schemaText,
    });

    expect(histInventory.migrations).toHaveLength(27);
    expect(histInventory.migrations[26]).toBe(HISTORICAL_M27_CUTOFF);
    expect(histInventory.migrations.some((m) => m >= '20261125')).toBe(false);
    expect(histInventory.activeTables).toHaveLength(31);
    expect(histInventory.rlsTables).toEqual([]);
  });

  it('4. rejects unknown, empty, duplicate, or out-of-order migration cutoffs without falling back to HEAD', () => {
    expect(() => selectMigrationsThroughCutoff(['20260716_a', '20260812_b'], '20990101_missing')).toThrow(
      /Unknown untilMigration cutoff/
    );
    expect(() => selectMigrationsThroughCutoff(['20260716_a', '20260812_b'], '')).toThrow(
      /Invalid untilMigration cutoff/
    );
    expect(() => selectMigrationsThroughCutoff(['20260716_a', '20260716_a'], '20260716_a')).toThrow(
      /Duplicate migration directory/
    );
    expect(() => selectMigrationsThroughCutoff(['20260812_b', '20260716_a'], '20260716_a')).toThrow(
      /strictly increasing lexical order/
    );
    expect(() =>
      deriveSchemaAndRlsInventory({
        backendRoot: BACKEND_ROOT,
        untilMigration: '20990101000000_nonexistent',
      })
    ).toThrow(/Unknown untilMigration cutoff/);
  });

  it('5 & 6. loads historical schema from verified Git commit, verifies SHA-256, and leaves working-tree schema untouched', () => {
    const workingSchemaPath = path.join(BACKEND_ROOT, 'prisma', 'schema.prisma');
    const beforeWorkingHash = crypto.createHash('sha256').update(fs.readFileSync(workingSchemaPath)).digest('hex');

    const loaded = loadHistoricalPrismaSchemaFromGit();
    expect(loaded.commit).toBe(HISTORICAL_M27_SCHEMA_COMMIT);
    expect(loaded.schemaDigest).toBe(HISTORICAL_M27_SCHEMA_SHA256);
    expect(loaded.schemaText).not.toContain('model user_sessions');
    expect(loaded.schemaText).not.toContain('model approval_requests');

    expect(() =>
      loadHistoricalPrismaSchemaFromGit({
        expectedSha256: '0'.repeat(64),
      })
    ).toThrow(/SHA-256 mismatch/);

    const afterWorkingHash = crypto.createHash('sha256').update(fs.readFileSync(workingSchemaPath)).digest('hex');
    expect(afterWorkingHash).toBe(beforeWorkingHash);
    expect(afterWorkingHash).not.toBe(HISTORICAL_M27_SCHEMA_SHA256);
  });

  it('7 & 10. builds historical manifest with historical digests and non-colliding identity', () => {
    const fullManifest = computeTemplateManifest({ backendRoot: BACKEND_ROOT });
    const histSchema = loadHistoricalPrismaSchemaFromGit();
    const histManifest = computeTemplateManifest({
      backendRoot: BACKEND_ROOT,
      untilMigration: HISTORICAL_M27_CUTOFF,
      schemaText: histSchema.schemaText,
      schemaDigest: histSchema.schemaDigest,
      historicalSchemaCommit: histSchema.commit,
    });

    expect(histManifest.schemaDigest).toBe(HISTORICAL_M27_SCHEMA_SHA256);
    expect(histManifest.migrationsDigest).toBe(EXPECTED_M27_MIGRATIONS_DIGEST);
    expect(histManifest.migrationNames).toHaveLength(27);
    expect(histManifest.untilMigration).toBe(HISTORICAL_M27_CUTOFF);
    expect(histManifest.historicalSchemaCommit).toBe(HISTORICAL_M27_SCHEMA_COMMIT);
    expect(histManifest.grantFiles).toEqual([HISTORICAL_M27_GRANT_FILE]);
    const grantSql = fs.readFileSync(path.join(BACKEND_ROOT, 'prisma', 'grants', HISTORICAL_M27_GRANT_FILE), 'utf8');
    const expectedGrantsDigest = crypto
      .createHash('sha256')
      .update(HISTORICAL_M27_GRANT_FILE)
      .update('\n')
      .update(crypto.createHash('sha256').update(grantSql, 'utf8').digest('hex'))
      .update('\n')
      .digest('hex');
    expect(histManifest.grantsDigest).toBe(expectedGrantsDigest);
    expect(histManifest.templateTag).not.toBe(fullManifest.templateTag);
    expect(histManifest.templateDatabaseName).not.toBe(fullManifest.templateDatabaseName);
  });

  it('8. selects historical M27 grant script at M27, excludes it for later cutoffs, and fails closed on unknown grants', () => {
    const histSchema = loadHistoricalPrismaSchemaFromGit();
    const histInventory = deriveSchemaAndRlsInventory({
      backendRoot: BACKEND_ROOT,
      untilMigration: HISTORICAL_M27_CUTOFF,
      schemaText: histSchema.schemaText,
    });

    expect(histInventory.grantFiles).toEqual([HISTORICAL_M27_GRANT_FILE]);
    expect(
      selectGrantFilesForMigrations(
        [HISTORICAL_M27_GRANT_FILE, 'baseline-runtime-grants.sql'],
        histInventory.migrations,
        HISTORICAL_M27_CUTOFF
      )
    ).toEqual([HISTORICAL_M27_GRANT_FILE]);

    const m28Cutoff = '20261125100000_add_tenant_permission_overrides_and_sessions';
    expect(
      selectGrantFilesForMigrations(
        [HISTORICAL_M27_GRANT_FILE, 'baseline-runtime-grants.sql'],
        [...histInventory.migrations, m28Cutoff],
        m28Cutoff
      )
    ).toEqual([]);

    const m33Cutoff = '20261126130000_rbac_mfa_4eyes_impersonation';
    const m34Cutoff = '20261126140000_rbac_rls_02_approvals_impersonation';
    expect(
      selectGrantFilesForMigrations(
        ['baseline-runtime-grants.sql'],
        [...histInventory.migrations, m28Cutoff, m33Cutoff],
        m33Cutoff
      )
    ).toEqual([]);
    expect(
      selectGrantFilesForMigrations(
        ['baseline-runtime-grants.sql'],
        [...histInventory.migrations, m28Cutoff, m33Cutoff, m34Cutoff],
        m34Cutoff
      )
    ).toEqual(['baseline-runtime-grants.sql']);

    expect(() =>
      selectGrantFilesForMigrations(
        ['unknown-custom-grants.sql'],
        histInventory.migrations,
        HISTORICAL_M27_CUTOFF
      )
    ).toThrow(/no declared minimum migration dependency/);
  });

  it('8b. historical-m27-runtime-grants.sql encodes exact 31-table / 31-sequence M27 inventory and least-privilege rules', () => {
    const grantPath = path.join(BACKEND_ROOT, 'prisma', 'grants', HISTORICAL_M27_GRANT_FILE);
    const sql = fs.readFileSync(grantPath, 'utf8');
    const histSchema = loadHistoricalPrismaSchemaFromGit();
    const histInventory = deriveSchemaAndRlsInventory({
      backendRoot: BACKEND_ROOT,
      untilMigration: HISTORICAL_M27_CUTOFF,
      schemaText: histSchema.schemaText,
    });

    expect(histInventory.activeTables).toHaveLength(31);
    for (const tbl of histInventory.activeTables) {
      expect(sql).toContain(`public.${tbl}`);
      expect(sql).toContain(`'${tbl}'`);
      expect(sql).toContain(`'${tbl}_id_seq'`);
    }

    // No post-M27 objects, no email-worker grants, no ALTER DEFAULT PRIVILEGES in executable SQL
    const sqlWithoutComments = sql
      .split(/\r?\n/)
      .filter((line) => !/^\s*--/.test(line))
      .join('\n');
    for (const postM27Obj of [
      'user_permission_overrides',
      'user_sessions',
      'approval_requests',
      'impersonation_sessions',
      'email_outbox',
      'email_suppressions',
      'cfms_email_worker',
      'ALTER DEFAULT PRIVILEGES',
    ]) {
      expect(sqlWithoutComments).not.toContain(postM27Obj);
    }

    // Idempotent transactional structure and explicit privilege separation
    expect(sql).toMatch(/^BEGIN;/m);
    expect(sql).toMatch(/^COMMIT;$/m);
    expect(sql).toContain('GRANT USAGE ON SCHEMA public TO cfms_app;');
    expect(sql).toContain('GRANT USAGE ON SCHEMA public TO cfms_test_admin;');
    expect(sql).toContain('REVOKE ALL ON TABLE public._prisma_migrations FROM cfms_app, cfms_test_admin;');
    expect(sql).toContain('REVOKE ALL ON TABLE public._prisma_migrations, public.audit_logs FROM cfms_test_admin;');
    expect(sql).toContain('GRANT USAGE ON SCHEMA public TO cfms_test_role_verifier WITH GRANT OPTION;');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.complaint_sla_history TO cfms_test_role_verifier WITH GRANT OPTION;');
    expect(sql).toContain('GRANT USAGE, SELECT ON SEQUENCE public.complaint_sla_history_id_seq TO cfms_test_role_verifier WITH GRANT OPTION;');
    // Only cfms_test_role_verifier receives WITH GRANT OPTION
    const grantOptionLines = sql
      .split(/\r?\n/)
      .filter((line) => /WITH GRANT OPTION/i.test(line) && /^\s*GRANT\s+/i.test(line));
    expect(grantOptionLines).toHaveLength(3);
    for (const line of grantOptionLines) {
      expect(line).toContain('cfms_test_role_verifier');
    }
  });

  it('9. historical catalog seeding excludes post-cutoff permissions and avoids HEAD Prisma model queries', async () => {
    const m27Perms = getCatalogPermissionsForCutoff(HISTORICAL_M27_CUTOFF);
    const allM27Codes = [
      ...m27Perms.tenantAdminCodes,
      ...m27Perms.extraPermissions.map(([code]) => code),
      ...m27Perms.platformCodes,
    ];

    expect(allM27Codes).toContain('notifications.outbox.view');
    expect(allM27Codes).not.toContain('platform.users.view_tenant_roles');
    expect(allM27Codes).not.toContain('complaints.escalation.manage');
    expect(allM27Codes).not.toContain('sessions.view');
    expect(allM27Codes).not.toContain('permissions.assign');
    expect(() => getCatalogPermissionsForCutoff('20990101000000_unknown')).toThrow(/Unsupported historical catalog cutoff/);

    const histSchema = loadHistoricalPrismaSchemaFromGit();
    const histManifest = computeTemplateManifest({
      backendRoot: BACKEND_ROOT,
      untilMigration: HISTORICAL_M27_CUTOFF,
      schemaText: histSchema.schemaText,
      schemaDigest: histSchema.schemaDigest,
      historicalSchemaCommit: histSchema.commit,
    });

    const executedSql = [];
    const roleQueries = [];
    const mockTx = {
      $queryRaw: jest.fn(async (strings, ...values) => {
        const sql = strings.join('?');
        executedSql.push(sql);
        if (sql.includes('public.roles')) {
          roleQueries.push({ sql, values });
        }
        if (sql.includes('FROM public.permissions')) {
          return allM27Codes.map((code, idx) => ({ id: idx + 1, code }));
        }
        if (sql.includes('SELECT id FROM public.roles')) {
          return [];
        }
        return [{ id: 1 }];
      }),
      $executeRaw: jest.fn(async (strings) => {
        executedSql.push(strings.join('?'));
        return 1;
      }),
      $executeRawUnsafe: jest.fn(async (sql) => {
        executedSql.push(sql);
        return 1;
      }),
    };

    const mockClient = {
      // Intentionally omit HEAD Prisma model delegates like `organizations` to prove raw-SQL path does not touch them.
      $queryRaw: jest.fn(async (strings) => {
        const sql = strings.join('?');
        if (sql.includes('FROM pg_roles')) {
          return [validRoleIdentity(histManifest.templateDatabaseName)];
        }
        if (sql.includes('FROM public.organizations')) {
          return [{ cnt: 0 }];
        }
        return [];
      }),
      $transaction: jest.fn(async (fn) => fn(mockTx)),
    };

    await populateIsolatedTestTemplateCatalog({
      client: mockClient,
      expectedDatabaseName: histManifest.templateDatabaseName,
      manifest: histManifest,
    });

    expect(mockClient.$transaction).toHaveBeenCalledTimes(1);
    expect(executedSql.some((s) => s.includes('INSERT INTO public._cfms_template_manifest'))).toBe(true);
    expect(executedSql.some((s) => s.includes('user_permission_overrides') || s.includes('approval_requests'))).toBe(false);

    // Verify parameterized enum cast (`?::public.enum_role_scope`) on both SELECT and INSERT for public.roles
    const roleSelects = roleQueries.filter((q) => q.sql.includes('SELECT id FROM public.roles'));
    const roleInserts = roleQueries.filter((q) => q.sql.includes('INSERT INTO public.roles'));
    expect(roleSelects).toHaveLength(3);
    expect(roleInserts).toHaveLength(3);
    for (const q of roleSelects) {
      expect(q.sql).toContain('scope = ?::public.enum_role_scope');
      expect(q.values).toHaveLength(2);
      expect(['tenant', 'platform']).toContain(q.values[1]);
    }
    for (const q of roleInserts) {
      expect(q.sql).toContain('?::public.enum_role_scope');
      expect(q.values).toHaveLength(4);
      expect(['tenant', 'platform']).toContain(q.values[3]);
      expect(q.sql).not.toContain("'tenant'");
      expect(q.sql).not.toContain("'platform'");
    }

    // Verify all tables referenced in historical catalog exist in M27 schema
    for (const tbl of [
      'countries',
      'governorates',
      'districts',
      'reference_lists',
      'reference_list_items',
      'roles',
      'permissions',
      'role_permissions',
      'workflow_definitions',
      'workflow_states',
      'workflow_transitions',
    ]) {
      expect(histSchema.schemaText).toContain(`model ${tbl}`);
    }

    await expect(
      populateHistoricalTestTemplateCatalog({
        client: mockClient,
        expectedDatabaseName: 'cfms_test_template_0000000000000000',
        manifest: histManifest,
      })
    ).rejects.toThrow(/Prisma migrations require the PostgreSQL database cfms_test_template_0000000000000000/);

    await expect(
      populateHistoricalTestTemplateCatalog({
        client: mockClient,
        expectedDatabaseName: histManifest.templateDatabaseName,
        manifest: { ...histManifest, untilMigration: undefined },
      })
    ).rejects.toThrow(/requires manifest\.untilMigration/);
  });

  it('3, 7, 8, 10. ensureIsolatedTestTemplate runs only M27 migrations, 0 post-cutoff grants, and stamps historical manifest', async () => {
    const histSchema = loadHistoricalPrismaSchemaFromGit();
    const expectedManifest = computeTemplateManifest({
      backendRoot: BACKEND_ROOT,
      untilMigration: HISTORICAL_M27_CUTOFF,
      schemaText: histSchema.schemaText,
      schemaDigest: histSchema.schemaDigest,
      historicalSchemaCommit: histSchema.commit,
    });

    const stagedMigrationLists = [];
    const stagedMigrationCounts = [];
    const stagedHasPost27 = [];
    const stagedSchemaMatchesHist = [];
    const executedSqlStrings = [];
    let grantSchemaMatchHist = false;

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
          return [];
        }
        if (sql.includes('pg_stat_activity')) {
          return [{ cnt: 0 }];
        }
        return [];
      }),
      $executeRawUnsafe: jest.fn(async (sql) => {
        executedSqlStrings.push(sql);
        return 0;
      }),
      $disconnect: jest.fn(async () => undefined),
    };

    const mockOwnerClient = {
      $queryRaw: jest.fn(async (query) => {
        const sql = Array.isArray(query)
          ? query.join('?')
          : (query && typeof query === 'object' && Array.isArray(query.strings))
            ? query.strings.join('?')
            : String(query);
        if (sql.includes('FROM pg_roles')) {
          return [validRoleIdentity(expectedManifest.templateDatabaseName)];
        }
        return [];
      }),
      $disconnect: jest.fn(async () => undefined),
    };

    const runMigrations = jest.fn(async ({ configPath }) => {
      expect(configPath).toBeTruthy();
      const cfg = fs.readFileSync(configPath, 'utf8');
      const migMatch = cfg.match(/migrations:\s*\{\s*path:\s*"([^"]+)"/);
      const schemaMatch = cfg.match(/schema:\s*"([^"]+)"/);
      const migDir = JSON.parse(`"${migMatch[1]}"`);
      const schemaFile = JSON.parse(`"${schemaMatch[1]}"`);
      const dirs = fs.readdirSync(migDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
      stagedMigrationLists.push(dirs);
      stagedMigrationCounts.push(dirs.length);
      stagedHasPost27.push(dirs.some((d) => d >= '20261125'));
      const stagedHash = crypto.createHash('sha256').update(fs.readFileSync(schemaFile)).digest('hex');
      stagedSchemaMatchesHist.push(stagedHash === HISTORICAL_M27_SCHEMA_SHA256);
    });

    const runSqlFile = jest.fn(({ schemaPath }) => {
      const schemaHash = crypto.createHash('sha256').update(fs.readFileSync(schemaPath)).digest('hex');
      grantSchemaMatchHist = schemaHash === HISTORICAL_M27_SCHEMA_SHA256;
    });
    const seedRolePrerequisite = jest.fn(async () => undefined);
    const populateCatalog = jest.fn(async () => undefined);
    const verifyRlsInventory = jest.fn(async () => ({}));

    // After template creation, assertTemplateMatchesManifest is called; simulate valid stamped comment on second call.
    let templateChecks = 0;
    mockProvisionerClient.$queryRaw.mockImplementation(async (strings) => {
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
        templateChecks += 1;
        if (templateChecks === 1) return [];
        return [{
          datname: expectedManifest.templateDatabaseName,
          owner_name: 'cfms_test_provisioner',
          app_can_connect: false,
          public_can_connect: false,
          description: JSON.stringify({
            templateTag: expectedManifest.templateTag,
            schemaDigest: expectedManifest.schemaDigest,
            migrationsDigest: expectedManifest.migrationsDigest,
            grantsDigest: expectedManifest.grantsDigest,
            catalogDigest: expectedManifest.catalogDigest,
            rlsTableCount: expectedManifest.rlsTableCount,
            rlsPolicyCount: expectedManifest.rlsPolicyCount,
            activeTableCount: expectedManifest.activeTableCount,
            untilMigration: HISTORICAL_M27_CUTOFF,
            historicalSchemaCommit: HISTORICAL_M27_SCHEMA_COMMIT,
            grantFiles: [HISTORICAL_M27_GRANT_FILE],
          }),
        }];
      }
      if (sql.includes('pg_stat_activity')) return [{ cnt: 0 }];
      return [];
    });

    const result = await ensureIsolatedTestTemplate({
      provisionerUrl: 'postgresql://cfms_test_provisioner:pw@127.0.0.1:55432/cfms_test_bootstrap_ctl',
      schemaOwnerPassword: 'owner_pw',
      untilMigration: HISTORICAL_M27_CUTOFF,
      clientFactory: (url) => (url.includes('cfms_test_provisioner') ? mockProvisionerClient : mockOwnerClient),
      runMigrations,
      runSqlFile,
      seedRolePrerequisite,
      populateCatalog,
      verifyRlsInventory,
    });

    expect(result.rebuilt).toBe(true);
    expect(result.manifest.templateDatabaseName).toBe(expectedManifest.templateDatabaseName);
    expect(stagedMigrationCounts).toEqual([26, 27]);
    expect(stagedMigrationLists[0]).not.toContain(HISTORICAL_M27_CUTOFF);
    expect(stagedMigrationLists[1]).toEqual([...stagedMigrationLists[0], HISTORICAL_M27_CUTOFF]);
    expect(stagedMigrationLists[1].filter((m) => m === HISTORICAL_M27_CUTOFF)).toHaveLength(1);
    expect(stagedHasPost27).toEqual([false, false]);
    expect(stagedSchemaMatchesHist).toEqual([true, true]);
    expect(grantSchemaMatchHist).toBe(true);
    expect(runSqlFile).toHaveBeenCalledTimes(1);
    expect(path.basename(runSqlFile.mock.calls[0][0].filePath)).toBe(HISTORICAL_M27_GRANT_FILE);
    expect(seedRolePrerequisite).toHaveBeenCalledTimes(1);
    expect(populateCatalog).toHaveBeenCalledTimes(1);
    expect(verifyRlsInventory).toHaveBeenCalledWith(mockOwnerClient, {
      backendRoot: BACKEND_ROOT,
      untilMigration: HISTORICAL_M27_CUTOFF,
      schemaText: histSchema.schemaText,
    });
    expect(executedSqlStrings.some((s) => s.includes(HISTORICAL_M27_CUTOFF) && s.includes(HISTORICAL_M27_GRANT_FILE))).toBe(true);

    // assertTemplateMatchesManifest rejects a DB comment missing grantFiles when historical manifest expects it.
    const missingGrantFilesStatus = await assertTemplateMatchesManifest({
      provisionerClient: {
        $queryRaw: async () => [{
          datname: expectedManifest.templateDatabaseName,
          owner_name: 'cfms_test_provisioner',
          app_can_connect: false,
          public_can_connect: false,
          description: JSON.stringify({
            templateTag: expectedManifest.templateTag,
            schemaDigest: expectedManifest.schemaDigest,
            migrationsDigest: expectedManifest.migrationsDigest,
            grantsDigest: expectedManifest.grantsDigest,
            catalogDigest: expectedManifest.catalogDigest,
            rlsTableCount: expectedManifest.rlsTableCount,
            rlsPolicyCount: expectedManifest.rlsPolicyCount,
            activeTableCount: expectedManifest.activeTableCount,
            untilMigration: HISTORICAL_M27_CUTOFF,
            historicalSchemaCommit: HISTORICAL_M27_SCHEMA_COMMIT,
          }),
        }],
      },
      manifest: expectedManifest,
    });
    expect(missingGrantFilesStatus.valid).toBe(false);
    expect(missingGrantFilesStatus.reason).toMatch(/grantFiles/);

    // assertTemplateMatchesManifest rejects a DB comment missing untilMigration when historical manifest is expected.
    const mismatchStatus = await assertTemplateMatchesManifest({
      provisionerClient: {
        $queryRaw: async () => [{
          datname: expectedManifest.templateDatabaseName,
          owner_name: 'cfms_test_provisioner',
          app_can_connect: false,
          public_can_connect: false,
          description: JSON.stringify({
            templateTag: expectedManifest.templateTag,
            schemaDigest: expectedManifest.schemaDigest,
            migrationsDigest: expectedManifest.migrationsDigest,
            grantsDigest: expectedManifest.grantsDigest,
            catalogDigest: expectedManifest.catalogDigest,
            rlsTableCount: expectedManifest.rlsTableCount,
            rlsPolicyCount: expectedManifest.rlsPolicyCount,
            activeTableCount: expectedManifest.activeTableCount,
          }),
        }],
      },
      manifest: expectedManifest,
    });
    expect(mismatchStatus.valid).toBe(false);
    expect(mismatchStatus.reason).toMatch(/untilMigration/);

    // Verify failure in stage 1 stops all subsequent steps and cleans temporary stage directory
    const capturedDirs = [];
    const failingRunMigrations = jest.fn(async ({ configPath }) => {
      capturedDirs.push(path.dirname(configPath));
      throw new Error('simulated stage-1 migration error');
    });
    const afterErrorRunSqlFile = jest.fn();
    const afterErrorPopulateCatalog = jest.fn();
    const errProvisioner = {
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
        if (sql.includes('shobj_description')) return [];
        return [{ cnt: 0 }];
      }),
      $executeRawUnsafe: jest.fn(async () => 0),
      $disconnect: jest.fn(async () => undefined),
    };
    await expect(
      ensureIsolatedTestTemplate({
        provisionerUrl: 'postgresql://cfms_test_provisioner:pw@127.0.0.1:55432/cfms_test_bootstrap_ctl',
        schemaOwnerPassword: 'owner_pw',
        untilMigration: HISTORICAL_M27_CUTOFF,
        clientFactory: () => errProvisioner,
        runMigrations: failingRunMigrations,
        runSqlFile: afterErrorRunSqlFile,
        seedRolePrerequisite: jest.fn(async () => undefined),
        populateCatalog: afterErrorPopulateCatalog,
        verifyRlsInventory: jest.fn(async () => ({})),
      })
    ).rejects.toThrow(/simulated stage-1 migration error/);
    expect(capturedDirs).toHaveLength(1);
    expect(fs.existsSync(capturedDirs[0])).toBe(false);
    expect(afterErrorRunSqlFile).not.toHaveBeenCalled();
    expect(afterErrorPopulateCatalog).not.toHaveBeenCalled();
  });
});
