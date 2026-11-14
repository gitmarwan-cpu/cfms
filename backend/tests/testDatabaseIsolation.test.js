const {
  parseTestDatabaseUrl,
  assertSameTestDatabaseTarget,
  assertSeparateTestDatabaseCredentials,
} = require('../src/config/testDatabaseUrl.ts');

const mockApplicationPrisma = {
  $queryRaw: jest.fn(),
  $executeRawUnsafe: jest.fn(),
  $disconnect: jest.fn(),
};

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: mockApplicationPrisma,
}));

const { resetTestDatabase } = require('./testDatabase');
const originalEnvironment = { ...process.env };

describe('test database target isolation', () => {
  beforeEach(() => {
    process.env = {
      ...originalEnvironment,
      NODE_ENV: 'test',
      CFMS_TEST_DATABASE_URL: 'postgresql://app@127.0.0.1:5432/cfms_test',
    };
    mockApplicationPrisma.$queryRaw.mockReset();
    mockApplicationPrisma.$executeRawUnsafe.mockReset();
    mockApplicationPrisma.$queryRaw.mockResolvedValue([
      { database_name: 'cfms_test', server_port: 5432 },
    ]);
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

  it('rejects application and admin URLs that do not target the same local server', () => {
    const application = parseTestDatabaseUrl('postgresql://app@127.0.0.1:5432/cfms_test');
    const admin = parseTestDatabaseUrl('postgresql://admin@localhost:5433/cfms_test', 'CFMS_TEST_ADMIN_DATABASE_URL');
    expect(() => assertSameTestDatabaseTarget(application, admin)).toThrow(/same approved local PostgreSQL server/);
  });

  it('rejects identical application and admin credentials', () => {
    const application = parseTestDatabaseUrl('postgresql://app@127.0.0.1:5432/cfms_test');
    const admin = parseTestDatabaseUrl('postgresql://app@127.0.0.1:5432/cfms_test', 'CFMS_TEST_ADMIN_DATABASE_URL');
    expect(() => assertSeparateTestDatabaseCredentials(application, admin))
      .toThrow(/separate PostgreSQL credentials/);
  });

  it('fails closed before TRUNCATE when the admin URL is missing', async () => {
    await expect(resetTestDatabase()).rejects.toThrow(/CFMS_TEST_ADMIN_DATABASE_URL is required/);
    expect(mockApplicationPrisma.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('fails closed before TRUNCATE when the admin target is different', async () => {
    process.env.CFMS_TEST_ADMIN_DATABASE_URL = 'postgresql://admin@127.0.0.1:5433/cfms_test';
    await expect(resetTestDatabase()).rejects.toThrow(/same approved local PostgreSQL server/);
    expect(mockApplicationPrisma.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('accepts distinct credentials for the same approved local target', () => {
    const application = parseTestDatabaseUrl('postgresql://app@localhost:5432/cfms_test');
    const admin = parseTestDatabaseUrl('postgresql://admin@localhost:5432/cfms_test', 'CFMS_TEST_ADMIN_DATABASE_URL');
    expect(() => assertSameTestDatabaseTarget(application, admin)).not.toThrow();
    expect(() => assertSeparateTestDatabaseCredentials(application, admin)).not.toThrow();
  });
});
