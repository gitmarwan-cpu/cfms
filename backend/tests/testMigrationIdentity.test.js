const {
  MIGRATION_ROLE,
  MIGRATION_DATABASE,
  TEST_MIGRATION_DATABASE,
  TEST_MIGRATION_DATABASE_ENV,
  TEST_MIGRATION_PORT,
  assertMigrationDatabaseIdentity,
  assertTestMigrationDatabaseIdentity,
  getRequiredTestMigrationDatabaseUrl,
  runTestMigrationsWithIdentity,
  verifyTestMigrationDatabaseIdentity,
} = require('../src/prisma/migrationIdentity');

describe('isolated test migration identity enforcement', () => {
  const approvedTestIdentity = {
    database_name: TEST_MIGRATION_DATABASE,
    session_user: MIGRATION_ROLE,
    runtime_user: MIGRATION_ROLE,
    is_superuser: false,
    can_create_database: false,
    can_create_role: false,
    is_replication: false,
    bypasses_rls: false,
    inherits_roles: false,
    has_role_membership: false,
  };

  test('requires the explicit test migration URL without falling back to other URLs', () => {
    expect(() => getRequiredTestMigrationDatabaseUrl({
      DATABASE_URL: 'postgresql://schema-owner@localhost:5432/cfms_db',
      CFMS_TEST_DATABASE_URL: 'postgresql://app@localhost:5432/cfms_test',
    })).toThrow(new RegExp(TEST_MIGRATION_DATABASE_ENV));
  });

  test.each([
    'postgresql://schema-owner@localhost:5432/cfms_db',
    'postgresql://schema-owner@localhost:5432/other_db',
  ])('rejects non-test database targets: %s', (databaseUrl) => {
    expect(() => getRequiredTestMigrationDatabaseUrl({
      [TEST_MIGRATION_DATABASE_ENV]: databaseUrl,
    })).toThrow(new RegExp(TEST_MIGRATION_DATABASE));
  });

  test('rejects remote hosts', () => {
    expect(() => getRequiredTestMigrationDatabaseUrl({
      [TEST_MIGRATION_DATABASE_ENV]: 'postgresql://schema-owner@db.example.test:5432/cfms_test',
    })).toThrow(/local PostgreSQL host/);
  });

  test('rejects the wrong PostgreSQL port', () => {
    expect(() => getRequiredTestMigrationDatabaseUrl({
      [TEST_MIGRATION_DATABASE_ENV]: 'postgresql://schema-owner@localhost:5433/cfms_test',
    })).toThrow(new RegExp(String(TEST_MIGRATION_PORT)));
  });

  test('rejects malformed URLs and connection target overrides', () => {
    expect(() => getRequiredTestMigrationDatabaseUrl({
      [TEST_MIGRATION_DATABASE_ENV]: 'not-a-database-url',
    })).toThrow(/valid local PostgreSQL URL/);
    expect(() => getRequiredTestMigrationDatabaseUrl({
      [TEST_MIGRATION_DATABASE_ENV]: 'postgresql://schema-owner@localhost:5432/cfms_test?host=remote',
    })).toThrow(/connection target overrides/);
  });

  test('accepts the approved local cfms_test target', () => {
    const databaseUrl = 'postgresql://schema-owner@localhost:5432/cfms_test';
    expect(getRequiredTestMigrationDatabaseUrl({
      [TEST_MIGRATION_DATABASE_ENV]: databaseUrl,
    })).toBe(databaseUrl);
  });

  test('rejects a wrong role identity', () => {
    expect(() => assertTestMigrationDatabaseIdentity({
      ...approvedTestIdentity,
      session_user: 'postgres',
      runtime_user: 'postgres',
    })).toThrow(new RegExp(MIGRATION_ROLE));
  });

  test('rejects a superuser even when the role name is correct', () => {
    expect(() => assertTestMigrationDatabaseIdentity({
      ...approvedTestIdentity,
      is_superuser: true,
    })).toThrow(/non-superuser/);
  });

  test('fails closed when superuser status is missing', () => {
    expect(() => assertTestMigrationDatabaseIdentity({
      ...approvedTestIdentity,
      is_superuser: undefined,
    })).toThrow(/non-superuser/);
  });

  test('accepts the correct non-superuser identity', () => {
    expect(() => assertTestMigrationDatabaseIdentity(approvedTestIdentity)).not.toThrow();
  });

  test('verifies test identity through the injected connection and disconnects', async () => {
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([{
        ...approvedTestIdentity,
      }]),
      $disconnect: jest.fn().mockResolvedValue(undefined),
    };
    const factory = jest.fn().mockReturnValue(client);
    const databaseUrl = 'postgresql://schema-owner@localhost:5432/cfms_test';

    await verifyTestMigrationDatabaseIdentity(databaseUrl, factory);

    expect(factory).toHaveBeenCalledWith(databaseUrl);
    expect(client.$queryRaw).toHaveBeenCalledTimes(1);
    expect(client.$disconnect).toHaveBeenCalledTimes(1);
  });

  test('does not invoke Prisma until test identity verification succeeds', async () => {
    const databaseUrl = 'postgresql://schema-owner@localhost:5432/cfms_test';
    const verifyIdentity = jest.fn().mockRejectedValue(new Error('wrong test role'));
    const runCommand = jest.fn();

    await expect(runTestMigrationsWithIdentity({
      environment: { [TEST_MIGRATION_DATABASE_ENV]: databaseUrl },
      verifyIdentity,
      runCommand,
    })).rejects.toThrow('wrong test role');

    expect(verifyIdentity).toHaveBeenCalledWith(databaseUrl);
    expect(runCommand).not.toHaveBeenCalled();
  });

  test('passes only the validated test URL to Prisma without fallback substitution', async () => {
    const databaseUrl = 'postgresql://schema-owner@localhost:5432/cfms_test';
    const verifyIdentity = jest.fn().mockResolvedValue(undefined);
    const runCommand = jest.fn().mockReturnValue({ status: 0, error: undefined });

    await runTestMigrationsWithIdentity({
      environment: {
        [TEST_MIGRATION_DATABASE_ENV]: databaseUrl,
        DATABASE_URL: 'postgresql://schema-owner@localhost:5432/cfms_db',
        CFMS_TEST_DATABASE_URL: 'postgresql://app@localhost:5432/cfms_test',
      },
      verifyIdentity,
      runCommand,
    });

    expect(verifyIdentity).toHaveBeenCalledWith(databaseUrl);
    expect(runCommand).toHaveBeenCalledWith(
      process.execPath,
      [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'],
      expect.objectContaining({
        env: expect.objectContaining({ DATABASE_URL: databaseUrl }),
        stdio: 'inherit',
      })
    );
  });

  test('keeps the production guard rejecting a test database', () => {
    expect(() => assertMigrationDatabaseIdentity({
      database_name: TEST_MIGRATION_DATABASE,
      session_user: MIGRATION_ROLE,
      runtime_user: MIGRATION_ROLE,
    })).toThrow(new RegExp(MIGRATION_DATABASE));
  });
});
