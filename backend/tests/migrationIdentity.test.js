const {
  MIGRATION_ROLE,
  assertMigrationDatabaseIdentity,
  getRequiredMigrationDatabaseUrl,
  runMigrationsWithIdentity,
  verifyMigrationDatabaseIdentity,
} = require('../src/prisma/migrationIdentity');

describe('Prisma migration identity enforcement', () => {
  test('requires DATABASE_URL and does not fall back to the application URL', () => {
    expect(() =>
      getRequiredMigrationDatabaseUrl({
        CFMS_APP_DATABASE_URL: 'postgresql://app@localhost:5432/cfms_db',
      })
    ).toThrow(/DATABASE_URL is required/);
  });

  test.each(['cfms_app', 'postgres', 'other_role'])('rejects PostgreSQL role %s', (currentUser) => {
    expect(() =>
      assertMigrationDatabaseIdentity({
        database_name: 'cfms_db',
        session_user: currentUser,
        runtime_user: currentUser,
      })
    ).toThrow(new RegExp(MIGRATION_ROLE));
  });

  test('accepts the designated schema-owner role', () => {
    expect(() =>
      assertMigrationDatabaseIdentity({
        database_name: 'cfms_db',
        session_user: MIGRATION_ROLE,
        runtime_user: MIGRATION_ROLE,
      })
    ).not.toThrow();
  });

  test('rejects a queried non-migration role and still disconnects', async () => {
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([
        { database_name: 'cfms_db', session_user: 'cfms_app', runtime_user: 'cfms_app' },
      ]),
      $disconnect: jest.fn().mockResolvedValue(undefined),
    };

    await expect(
      verifyMigrationDatabaseIdentity('postgresql://app@localhost:5432/cfms_db', () => client)
    ).rejects.toThrow(new RegExp(MIGRATION_ROLE));
    expect(client.$disconnect).toHaveBeenCalledTimes(1);
  });

  test('verifies identity through the same injected connection URL and disconnects', async () => {
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          database_name: 'cfms_db',
          session_user: MIGRATION_ROLE,
          runtime_user: MIGRATION_ROLE,
        },
      ]),
      $disconnect: jest.fn().mockResolvedValue(undefined),
    };
    const factory = jest.fn().mockReturnValue(client);
    const migrationUrl = 'postgresql://schema-owner@localhost:5432/cfms_db';

    await verifyMigrationDatabaseIdentity(migrationUrl, factory);

    expect(factory).toHaveBeenCalledWith(migrationUrl);
    expect(client.$queryRaw).toHaveBeenCalledTimes(1);
    expect(client.$disconnect).toHaveBeenCalledTimes(1);
  });

  test('rejects an application session that attempts SET ROLE to the migration role', () => {
    expect(() =>
      assertMigrationDatabaseIdentity({
        database_name: 'cfms_db',
        session_user: 'cfms_app',
        runtime_user: MIGRATION_ROLE,
      })
    ).toThrow(new RegExp(MIGRATION_ROLE));
  });

  test('does not invoke Prisma until identity verification succeeds', async () => {
    const migrationUrl = 'postgresql://schema-owner@localhost:5432/cfms_db';
    const verifyIdentity = jest.fn().mockRejectedValue(new Error('wrong role'));
    const runCommand = jest.fn();

    await expect(
      runMigrationsWithIdentity({
        environment: { DATABASE_URL: migrationUrl },
        verifyIdentity,
        runCommand,
      })
    ).rejects.toThrow('wrong role');

    expect(verifyIdentity).toHaveBeenCalledWith(migrationUrl);
    expect(runCommand).not.toHaveBeenCalled();
  });

  test('does not invoke Prisma when DATABASE_URL is absent', async () => {
    const runCommand = jest.fn();

    await expect(
      runMigrationsWithIdentity({
        environment: { CFMS_APP_DATABASE_URL: 'postgresql://app@localhost:5432/cfms_db' },
        runCommand,
      })
    ).rejects.toThrow(/DATABASE_URL is required/);

    expect(runCommand).not.toHaveBeenCalled();
  });

  test('passes the exact verified URL to Prisma without substitution', async () => {
    const migrationUrl = 'postgresql://schema-owner@localhost:5432/cfms_db';
    const verifyIdentity = jest.fn().mockResolvedValue(undefined);
    const runCommand = jest.fn().mockReturnValue({ status: 0, error: undefined });

    await runMigrationsWithIdentity({
      environment: {
        DATABASE_URL: migrationUrl,
        CFMS_APP_DATABASE_URL: 'postgresql://app@localhost:5432/cfms_db',
      },
      verifyIdentity,
      runCommand,
    });

    expect(verifyIdentity).toHaveBeenCalledWith(migrationUrl);
    expect(runCommand).toHaveBeenCalledWith(
      expect.any(String),
      ['prisma', 'migrate', 'deploy'],
      expect.objectContaining({
        env: expect.objectContaining({ DATABASE_URL: migrationUrl }),
        stdio: 'inherit',
      })
    );
  });
});
