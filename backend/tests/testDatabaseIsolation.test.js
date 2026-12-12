const {
  parseTestDatabaseUrl,
  getRequiredTestDatabaseTarget,
  assertTestApplicationDatabaseTarget,
  assertSameTestDatabaseTarget,
  assertSeparateTestDatabaseCredentials,
  getOptionalTestAdminDatabaseTarget,
  getRequiredTestBootstrapDatabaseTarget,
} = require('../src/config/testDatabaseUrl.ts');
const {
  getRequiredTestBootstrapTarget,
  assertBootstrapDatabaseIdentity,
  verifyDatabaseIdentity,
} = require('../prisma/bootstrapTestDb.ts');

const testDatabase = require('./testDatabase');
const originalEnvironment = { ...process.env };

describe('test database target isolation', () => {
  beforeEach(() => {
    process.env = {
      ...originalEnvironment,
      NODE_ENV: 'test',
      CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app@127.0.0.1:5432/cfms_test',
    };
  });

  afterAll(() => {
    process.env = originalEnvironment;
  });

  it('rejects remote or unapproved test hosts and honors an explicit approved CI host', () => {
    expect(() => parseTestDatabaseUrl(
      'postgresql://tester@db.example.test:5432/cfms_test',
      'CFMS_TEST_DATABASE_URL'
    )).toThrow(/local database/);

    expect(getRequiredTestDatabaseTarget({
      NODE_ENV: 'test',
      CI: 'true',
      CFMS_CI_POSTGRES_HOST: 'db.example.test',
      CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app@db.example.test:5432/cfms_test',
    }).hostname).toBe('db.example.test');
  });

  it('rejects PostgreSQL target overrides and conflicting schema query parameters on every test URL', () => {
    for (const url of [
      'postgresql://cfms_app@localhost:5432/cfms_test?host=remote',
      'postgresql://cfms_app@localhost:5432/cfms_test?hostaddr=192.0.2.1',
      'postgresql://cfms_app@localhost:5432/cfms_test?port=5432',
      'postgresql://cfms_app@localhost:5432/cfms_test?schema=public&schema=other',
    ]) {
      expect(() => parseTestDatabaseUrl(url, 'CFMS_TEST_DATABASE_URL'))
        .toThrow(/override|schema parameter must be 'public'/);
    }

    expect(() => getOptionalTestAdminDatabaseTarget({
      CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app@app.local:5432/cfms_test',
      CFMS_TEST_ADMIN_DATABASE_URL: 'postgresql://cfms_test_admin@app.local:5432/cfms_test?host=other',
      CI: 'true',
      CFMS_CI_POSTGRES_HOST: 'app.local',
    })).toThrow(/override/);
  });

  it('requires the restricted cfms_app role for application tests', () => {
    expect(() => assertTestApplicationDatabaseTarget(
      parseTestDatabaseUrl('postgresql://postgres@localhost:5432/cfms_test')
    )).toThrow(/cfms_app/);
    expect(() => assertTestApplicationDatabaseTarget(
      parseTestDatabaseUrl('postgresql://cfms_schema_owner@localhost:5432/cfms_test')
    )).toThrow(/cfms_app/);
    expect(() => assertTestApplicationDatabaseTarget(
      parseTestDatabaseUrl('postgresql://cfms_app@localhost:5432/cfms_test')
    )).not.toThrow();
  });

  it('requires the exact cfms_test database for application tests', () => {
    expect(() => assertTestApplicationDatabaseTarget(
      parseTestDatabaseUrl('postgresql://cfms_app@localhost:5432/cfms_test_worker_1')
    )).toThrow(/cfms_test/);
    expect(() => assertTestApplicationDatabaseTarget(
      parseTestDatabaseUrl('postgresql://cfms_app@localhost:5432/cfms_db')
    )).toThrow(/cfms_test/);
  });

  it('requires explicit isolated clone name and port pins to match the parsed target', () => {
    const cloneName = 'cfms_test_run_1700000000000_abcd1234';
    const cloneUrl = `postgresql://cfms_app@localhost:55432/${cloneName}`;
    const environment = {
      CFMS_TEST_ISOLATED_CLONE: 'true',
      CFMS_TEST_ISOLATED_DB_NAME: cloneName,
      CFMS_TEST_CONTAINER_PORT: '55432',
    };
    const target = parseTestDatabaseUrl(cloneUrl, 'CFMS_TEST_DATABASE_URL', environment);

    expect(() => assertTestApplicationDatabaseTarget(target, environment)).not.toThrow();
    expect(() => assertTestApplicationDatabaseTarget(target, {
      ...environment,
      CFMS_TEST_ISOLATED_DB_NAME: undefined,
    })).toThrow(/CFMS_TEST_ISOLATED_DB_NAME is required/);
    expect(() => assertTestApplicationDatabaseTarget(target, {
      ...environment,
      CFMS_TEST_CONTAINER_PORT: undefined,
    })).toThrow(/CFMS_TEST_CONTAINER_PORT must be explicitly set/);
    expect(() => assertTestApplicationDatabaseTarget(target, {
      ...environment,
      CFMS_TEST_ISOLATED_DB_NAME: 'cfms_test_run_1700000000000_abcd5678',
    })).toThrow(/does not match pinned clone/);
    expect(() => assertTestApplicationDatabaseTarget(target, {
      ...environment,
      CFMS_TEST_CONTAINER_PORT: '55433',
    })).toThrow(/must target isolated PostgreSQL port 55433/);
    expect(() => assertTestApplicationDatabaseTarget(
      parseTestDatabaseUrl('postgresql://cfms_app@localhost:55432/cfms_test', 'CFMS_TEST_DATABASE_URL', environment),
      { ...environment, CFMS_TEST_ISOLATED_DB_NAME: 'cfms_test' }
    )).toThrow(/cfms_test_run_\* clone database/);
  });

  it('rejects application and admin URLs that do not target the same local server', () => {
    const application = parseTestDatabaseUrl('postgresql://cfms_app@127.0.0.1:5432/cfms_test');
    const admin = parseTestDatabaseUrl('postgresql://admin@localhost:5433/cfms_test', 'CFMS_TEST_ADMIN_DATABASE_URL');
    expect(() => assertSameTestDatabaseTarget(application, admin)).toThrow(/same approved local PostgreSQL server/);
  });

  it('rejects identical application and admin credentials', () => {
    const application = parseTestDatabaseUrl('postgresql://cfms_app@127.0.0.1:5432/cfms_test');
    const admin = parseTestDatabaseUrl('postgresql://cfms_app@127.0.0.1:5432/cfms_test', 'CFMS_TEST_ADMIN_DATABASE_URL');
    expect(() => assertSeparateTestDatabaseCredentials(application, admin))
      .toThrow(/separate PostgreSQL credentials/);
  });

  it('validates integration clone mode and identity before requiring or querying an injected client', async () => {
    const query = jest.fn();
    process.env.CFMS_TEST_INTEGRATION = 'true';
    delete process.env.CFMS_TEST_ISOLATED_CLONE;

    await expect(testDatabase.verifyCurrentDatabase({ $queryRaw: query }))
      .rejects.toThrow(/isolated clone runner/);
    expect(query).not.toHaveBeenCalled();

    process.env.CFMS_TEST_ISOLATED_CLONE = 'true';
    delete process.env.CFMS_TEST_ISOLATED_DB_NAME;
    delete process.env.CFMS_TEST_CONTAINER_PORT;

    await expect(testDatabase.verifyCurrentDatabase({ $queryRaw: query }))
      .rejects.toThrow(/CFMS_TEST_ISOLATED_DB_NAME is required/);
    expect(query).not.toHaveBeenCalled();
  });

  it('does not expose the legacy global reset API', () => {
    expect(testDatabase.resetTestDatabase).toBeUndefined();
    expect(testDatabase.prepareTestDatabase).toBeUndefined();
  });

  it('accepts distinct credentials for the same approved local target', () => {
    const application = parseTestDatabaseUrl('postgresql://cfms_app@localhost:5432/cfms_test');
    const admin = parseTestDatabaseUrl('postgresql://admin@localhost:5432/cfms_test', 'CFMS_TEST_ADMIN_DATABASE_URL');
    expect(() => assertSameTestDatabaseTarget(application, admin)).not.toThrow();
    expect(() => assertSeparateTestDatabaseCredentials(application, admin)).not.toThrow();
  });

  it('does not require a cleanup identity until destructive cleanup is requested', () => {
    expect(getOptionalTestAdminDatabaseTarget({
      CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app@localhost:5432/cfms_test',
    })).toBeUndefined();
  });

  it('rejects application-role reuse and schema-owner reuse for cleanup', () => {
    expect(() => getOptionalTestAdminDatabaseTarget({
      CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app:app-secret@localhost:5432/cfms_test',
      CFMS_TEST_ADMIN_DATABASE_URL: 'postgresql://cfms_app:other-secret@localhost:5432/cfms_test',
    })).toThrow(/separate PostgreSQL role/);
    expect(() => getOptionalTestAdminDatabaseTarget({
      CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app@localhost:5432/cfms_test',
      CFMS_TEST_ADMIN_DATABASE_URL: 'postgresql://cfms_schema_owner@localhost:5432/cfms_test',
    })).toThrow(/migration role/);
  });

  it('requires CFMS_TEST_BOOTSTRAP_DATABASE_URL without falling back to other URLs', () => {
    expect(() => getRequiredTestBootstrapDatabaseTarget({
      DATABASE_URL: 'postgresql://cfms_test_bootstrap:pw@localhost:5432/cfms_test',
      CFMS_APP_DATABASE_URL: 'postgresql://cfms_test_bootstrap:pw@localhost:5432/cfms_db',
      CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app:pw@localhost:5432/cfms_test',
      CFMS_TEST_ADMIN_DATABASE_URL: 'postgresql://cfms_test_admin:pw@localhost:5432/cfms_test',
      CFMS_TEST_MIGRATION_DATABASE_URL: 'postgresql://cfms_schema_owner:pw@localhost:5432/cfms_test',
    })).toThrow(/CFMS_TEST_BOOTSTRAP_DATABASE_URL is required/);
    expect(() => getRequiredTestBootstrapDatabaseTarget({
      CFMS_TEST_BOOTSTRAP_DATABASE_URL: '   ',
    })).toThrow(/CFMS_TEST_BOOTSTRAP_DATABASE_URL is required/);
  });

  it('enforces local cfms_test and non-privileged role rules on CFMS_TEST_BOOTSTRAP_DATABASE_URL', () => {
    expect(() => getRequiredTestBootstrapDatabaseTarget({
      CFMS_TEST_BOOTSTRAP_DATABASE_URL: 'postgresql://cfms_test_bootstrap:pw@db.example.test:5432/cfms_test',
    })).toThrow(/local database cfms_test/);
    expect(() => getRequiredTestBootstrapDatabaseTarget({
      CFMS_TEST_BOOTSTRAP_DATABASE_URL: 'postgresql://cfms_test_bootstrap:pw@localhost:5432/cfms_db',
    })).toThrow(/cfms_test/);
    expect(() => getRequiredTestBootstrapDatabaseTarget({
      CFMS_TEST_BOOTSTRAP_DATABASE_URL: 'postgresql://cfms_test_bootstrap:pw@localhost:5432/cfms_test_worker',
    })).toThrow(/must target the PostgreSQL database cfms_test/);
    expect(() => getRequiredTestBootstrapDatabaseTarget({
      CFMS_TEST_BOOTSTRAP_DATABASE_URL: 'postgresql://cfms_app:pw@localhost:5432/cfms_test',
    })).toThrow(/separate PostgreSQL role/);
    expect(() => getRequiredTestBootstrapDatabaseTarget({
      CFMS_TEST_BOOTSTRAP_DATABASE_URL: 'postgresql://cfms_schema_owner:pw@localhost:5432/cfms_test',
    })).toThrow(/migration role/);
    expect(() => getRequiredTestBootstrapDatabaseTarget({
      CFMS_TEST_BOOTSTRAP_DATABASE_URL: 'postgresql://postgres:pw@localhost:5432/cfms_test',
    })).toThrow(/superuser role/);
    expect(() => getRequiredTestBootstrapDatabaseTarget({
      CFMS_TEST_BOOTSTRAP_DATABASE_URL: 'postgresql://localhost:5432/cfms_test',
    })).toThrow(/explicit PostgreSQL role/);
    expect(() => getRequiredTestBootstrapDatabaseTarget({
      CFMS_TEST_BOOTSTRAP_DATABASE_URL: 'postgresql://cfms_test_bootstrap:pw@localhost:5432/cfms_test?host=remote',
    })).toThrow(/override/);
    expect(() => getRequiredTestBootstrapDatabaseTarget({
      CFMS_TEST_BOOTSTRAP_DATABASE_URL: 'postgresql://cfms_test_bootstrap:pw@localhost:5432/cfms_test?schema=other',
    })).toThrow(/public/);
    expect(() => getRequiredTestBootstrapDatabaseTarget({
      CFMS_TEST_BOOTSTRAP_DATABASE_URL: 'postgresql://cfms_test_bootstrap:pw@localhost:5432/cfms_test#frag',
    })).toThrow(/URL fragments/);

    const target = getRequiredTestBootstrapTarget({
      CFMS_TEST_BOOTSTRAP_DATABASE_URL: 'postgresql://cfms_test_bootstrap:pw@localhost:5432/cfms_test?schema=public',
    });
    expect(target.databaseName).toBe('cfms_test');
    expect(target.expectedRole).toBe('cfms_test_bootstrap');
  });

  it('rejects CREATEROLE, privileged attributes, and privileged memberships in bootstrap identity verification', async () => {
    const baseIdentity = {
      database_name: 'cfms_test',
      session_user: 'cfms_test_bootstrap',
      current_user: 'cfms_test_bootstrap',
      database_schema: 'public',
      is_superuser: false,
      can_create_database: false,
      can_create_role: false,
      is_replication: false,
      bypasses_rls: false,
      has_privileged_membership: false,
    };

    expect(() => assertBootstrapDatabaseIdentity({ ...baseIdentity, can_create_role: true }, 'cfms_test', 'cfms_test_bootstrap'))
      .toThrow(/CREATEROLE/);
    expect(() => assertBootstrapDatabaseIdentity({ ...baseIdentity, is_superuser: true }, 'cfms_test', 'cfms_test_bootstrap'))
      .toThrow(/superuser/);
    expect(() => assertBootstrapDatabaseIdentity({ ...baseIdentity, can_create_database: true }, 'cfms_test', 'cfms_test_bootstrap'))
      .toThrow(/CREATEDB/);
    expect(() => assertBootstrapDatabaseIdentity({ ...baseIdentity, is_replication: true }, 'cfms_test', 'cfms_test_bootstrap'))
      .toThrow(/REPLICATION/);
    expect(() => assertBootstrapDatabaseIdentity({ ...baseIdentity, bypasses_rls: true }, 'cfms_test', 'cfms_test_bootstrap'))
      .toThrow(/BYPASSRLS/);
    expect(() => assertBootstrapDatabaseIdentity({ ...baseIdentity, has_privileged_membership: true }, 'cfms_test', 'cfms_test_bootstrap'))
      .toThrow(/privileged role membership/);
    expect(() => assertBootstrapDatabaseIdentity({ ...baseIdentity, session_user: 'postgres' }, 'cfms_test', 'cfms_test_bootstrap'))
      .toThrow(/mismatched/);
    expect(() => assertBootstrapDatabaseIdentity({ ...baseIdentity, database_name: 'cfms_db' }, 'cfms_db', 'cfms_test_bootstrap'))
      .toThrow(/cfms_db/);

    const mockClient = { $queryRaw: jest.fn().mockResolvedValue([baseIdentity]) };
    await expect(verifyDatabaseIdentity(mockClient, 'cfms_test', 'cfms_test_bootstrap')).resolves.toBeUndefined();
    expect(mockClient.$queryRaw).toHaveBeenCalledTimes(1);

    const createroleClient = { $queryRaw: jest.fn().mockResolvedValue([{ ...baseIdentity, can_create_role: true }]) };
    await expect(verifyDatabaseIdentity(createroleClient, 'cfms_test', 'cfms_test_bootstrap')).rejects.toThrow(/CREATEROLE/);
  });
});
