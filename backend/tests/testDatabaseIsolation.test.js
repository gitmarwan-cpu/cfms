const {
  parseTestDatabaseUrl,
  assertTestApplicationDatabaseTarget,
  assertSameTestDatabaseTarget,
  assertSeparateTestDatabaseCredentials,
  getOptionalTestAdminDatabaseTarget,
} = require('../src/config/testDatabaseUrl.ts');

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

  it('rejects remote or unapproved test hosts', () => {
    expect(() => parseTestDatabaseUrl(
      'postgresql://tester@db.example.test:5432/cfms_test',
      'CFMS_TEST_DATABASE_URL'
    )).toThrow(/local database/);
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
});
