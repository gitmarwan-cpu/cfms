const { buildPrismaDatabaseUrl, ensurePrismaDatabaseUrl } = require('../src/prisma/databaseUrl');

const originalEnvironment = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnvironment };
});

describe('non-test Prisma runtime database identity', () => {
  test('requires CFMS_APP_DATABASE_URL even when migration settings exist', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.CFMS_APP_DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://migration@localhost:5432/cfms_db';
    process.env.DB_USER = 'legacy-user';
    process.env.DB_PASSWORD = 'legacy-password';
    process.env.DB_NAME = 'cfms_db';

    expect(() => buildPrismaDatabaseUrl()).toThrow(/CFMS_APP_DATABASE_URL is required/);
  });

  test('returns the application URL without copying or replacing DATABASE_URL', () => {
    process.env.NODE_ENV = 'development';
    process.env.CFMS_APP_DATABASE_URL = 'postgresql://app@localhost:5432/cfms_db';
    process.env.DATABASE_URL = 'postgresql://migration@localhost:5432/cfms_db';

    expect(ensurePrismaDatabaseUrl()).toBe(process.env.CFMS_APP_DATABASE_URL);
    expect(process.env.DATABASE_URL).toBe('postgresql://migration@localhost:5432/cfms_db');
  });

  test.each([
    'postgresql://app@localhost:5432/cfms_test',
    'postgresql://app@localhost:5432/odoo_db',
    'not-a-database-url',
  ])('rejects a runtime URL that does not target cfms_db: %s', (databaseUrl) => {
    process.env.NODE_ENV = 'development';
    process.env.CFMS_APP_DATABASE_URL = databaseUrl;

    expect(() => buildPrismaDatabaseUrl()).toThrow(/cfms_db/);
  });
});

describe('test Prisma database identity', () => {
  test('continues to use the dedicated approved test URL', () => {
    process.env.NODE_ENV = 'test';
    process.env.CFMS_TEST_DATABASE_URL = 'postgresql://cfms_app@127.0.0.1:5432/cfms_test';
    process.env.CFMS_APP_DATABASE_URL = 'postgresql://app@localhost:5432/cfms_db';
    process.env.DATABASE_URL = 'postgresql://migration@localhost:5432/cfms_db';

    expect(buildPrismaDatabaseUrl()).toBe(process.env.CFMS_TEST_DATABASE_URL);
  });
});
