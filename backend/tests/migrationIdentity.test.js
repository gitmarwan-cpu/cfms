const {
  MIGRATION_ROLE,
  MIGRATION_DATABASE,
  assertMigrationDatabaseIdentity,
  getRequiredMigrationDatabaseUrl,
  runMigrationsWithIdentity,
  verifyMigrationDatabaseIdentity,
} = require('../src/prisma/migrationIdentity');

const approvedRoleIdentity = {
  database_name: 'cfms_db',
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

  test.each(['cfms_test', 'odoo_db', ''])('rejects PostgreSQL database %s', (databaseName) => {
    expect(() =>
      assertMigrationDatabaseIdentity({
        database_name: databaseName,
        session_user: MIGRATION_ROLE,
        runtime_user: MIGRATION_ROLE,
      })
    ).toThrow(new RegExp(MIGRATION_DATABASE));
  });

  test('accepts the designated schema-owner role', () => {
    expect(() => assertMigrationDatabaseIdentity(approvedRoleIdentity)).not.toThrow();
  });

  test.each([
    ['superuser', { is_superuser: true }, /non-superuser/],
    ['database creation', { can_create_database: true }, /CREATEDB/],
    ['role creation', { can_create_role: true }, /CREATEROLE/],
    ['replication', { is_replication: true }, /replication/],
    ['RLS bypass', { bypasses_rls: true }, /bypass row-level security/],
    ['role inheritance', { inherits_roles: true }, /NOINHERIT/],
    ['role membership', { has_role_membership: true }, /role memberships/],
  ])('rejects migration role with %s capability', (_name, override, expected) => {
    expect(() => assertMigrationDatabaseIdentity({ ...approvedRoleIdentity, ...override })).toThrow(expected);
  });

  test.each([
    'postgresql://schema-owner@localhost:5432/cfms_test',
    'postgresql://schema-owner@localhost:5432/odoo_db',
    'not-a-database-url',
  ])('rejects a migration URL that does not target cfms_db: %s', (databaseUrl) => {
    expect(() => getRequiredMigrationDatabaseUrl({ DATABASE_URL: databaseUrl })).toThrow(/cfms_db/);
  });

  test('does not invoke Prisma when DATABASE_URL targets another database', async () => {
    const runCommand = jest.fn();

    await expect(
      runMigrationsWithIdentity({
        environment: { DATABASE_URL: 'postgresql://schema-owner@localhost:5432/cfms_test' },
        runCommand,
      })
    ).rejects.toThrow(/cfms_db/);
    expect(runCommand).not.toHaveBeenCalled();
  });

  test('rejects a queried non-migration role and still disconnects', async () => {
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([
        { ...approvedRoleIdentity, session_user: 'cfms_app', runtime_user: 'cfms_app' },
      ]),
      $disconnect: jest.fn().mockResolvedValue(undefined),
    };

    await expect(
      verifyMigrationDatabaseIdentity('postgresql://app@localhost:5432/cfms_db', () => client)
    ).rejects.toThrow(new RegExp(MIGRATION_ROLE));
    expect(client.$disconnect).toHaveBeenCalledTimes(1);
  });

  test('rejects a queried non-approved database and still disconnects', async () => {
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([
        { database_name: 'cfms_test', session_user: MIGRATION_ROLE, runtime_user: MIGRATION_ROLE },
      ]),
      $disconnect: jest.fn().mockResolvedValue(undefined),
    };

    await expect(
      verifyMigrationDatabaseIdentity('postgresql://schema-owner@localhost:5432/cfms_db', () => client)
    ).rejects.toThrow(/cfms_db/);
    expect(client.$disconnect).toHaveBeenCalledTimes(1);
  });

  test('verifies identity through the same injected connection URL and disconnects', async () => {
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([
        approvedRoleIdentity,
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
        ...approvedRoleIdentity,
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

  test('queries PostgreSQL role security attributes and membership state', async () => {
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([approvedRoleIdentity]),
      $disconnect: jest.fn().mockResolvedValue(undefined),
    };

    await verifyMigrationDatabaseIdentity('postgresql://schema-owner@localhost:5432/cfms_db', () => client);

    const query = client.$queryRaw.mock.calls[0][0].strings.join(' ');
    expect(query).toMatch(/rolsuper/);
    expect(query).toMatch(/rolcreatedb/);
    expect(query).toMatch(/rolcreaterole/);
    expect(query).toMatch(/rolreplication/);
    expect(query).toMatch(/rolbypassrls/);
    expect(query).toMatch(/pg_auth_members/);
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
      process.execPath,
      [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'],
      expect.objectContaining({
        env: expect.objectContaining({ DATABASE_URL: migrationUrl }),
        stdio: 'inherit',
      })
    );
  });

  test('reports a Prisma launcher error without bypassing identity validation', async () => {
    const migrationUrl = 'postgresql://schema-owner@localhost:5432/cfms_db';
    const verifyIdentity = jest.fn().mockResolvedValue(undefined);
    const runCommand = jest.fn().mockReturnValue({
      status: null,
      error: new Error('spawn failed'),
    });

    await expect(
      runMigrationsWithIdentity({
        environment: { DATABASE_URL: migrationUrl },
        verifyIdentity,
        runCommand,
      })
    ).rejects.toThrow('spawn failed');

    expect(verifyIdentity).toHaveBeenCalledWith(migrationUrl);
    expect(runCommand).toHaveBeenCalledWith(
      process.execPath,
      [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'],
      expect.objectContaining({ stdio: 'inherit' })
    );
  });

  test('reports a non-zero Prisma exit code', async () => {
    const migrationUrl = 'postgresql://schema-owner@localhost:5432/cfms_db';
    const verifyIdentity = jest.fn().mockResolvedValue(undefined);
    const runCommand = jest.fn().mockReturnValue({ status: 1, error: undefined });

    await expect(
      runMigrationsWithIdentity({
        environment: { DATABASE_URL: migrationUrl },
        verifyIdentity,
        runCommand,
      })
    ).rejects.toThrow('exit code 1');
  });
});
