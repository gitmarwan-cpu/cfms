'use strict';

const {
  validateRoleVerificationTestEnvironment,
  validateTestEnvironment,
} = require('./validateTestEnvironment');

const cloneDatabaseName = 'cfms_test_run_1700000000000_abcd1234';
const applicationUrl = `postgresql://cfms_app@127.0.0.1:55432/${cloneDatabaseName}`;
const cleanupUrl = `postgresql://cfms_cleanup@127.0.0.1:55432/${cloneDatabaseName}`;
const roleVerifierUrl = `postgresql://cfms_test_role_verifier:verifier-pw@127.0.0.1:55432/${cloneDatabaseName}`;
const isolatedEnvironment = (overrides = {}) => ({
  NODE_ENV: 'test',
  CFMS_TEST_ISOLATED_CLONE: 'true',
  CFMS_TEST_ISOLATED_DB_NAME: cloneDatabaseName,
  CFMS_TEST_CONTAINER_PORT: '55432',
  CFMS_TEST_DATABASE_URL: applicationUrl,
  CFMS_TEST_ADMIN_DATABASE_URL: cleanupUrl,
  CFMS_APP_ROLE_VERIFICATION: 'true',
  CFMS_APP_DATABASE_URL: applicationUrl,
  CFMS_TEST_ROLE_VERIFIER_DATABASE_URL: roleVerifierUrl,
  ...overrides,
});

describe('PostgreSQL integration-test environment boundary', () => {
  it('rejects direct role-verification execution before loading Prisma', () => {
    const prismaModuleFactory = jest.fn(() => ({ PrismaClient: jest.fn() }));
    const previousCloneMode = process.env.CFMS_TEST_ISOLATED_CLONE;
    delete process.env.CFMS_TEST_ISOLATED_CLONE;
    jest.resetModules();
    jest.doMock('@prisma/client', prismaModuleFactory);

    try {
      jest.isolateModules(() => {
        expect(() => require('./runtimeRoleVerification.test.js')).toThrow(/isolated clone runner/);
      });
      expect(prismaModuleFactory).not.toHaveBeenCalled();
    } finally {
      jest.dontMock('@prisma/client');
      jest.resetModules();
      if (previousCloneMode === undefined) delete process.env.CFMS_TEST_ISOLATED_CLONE;
      else process.env.CFMS_TEST_ISOLATED_CLONE = previousCloneMode;
    }
  });

  it('accepts the isolated runner child environment for role verification', () => {
    const { buildIsolatedRunnerChildEnv } = require('../scripts/runIsolatedPostgresTests.ts');
    const childEnvironment = buildIsolatedRunnerChildEnv({
      baseEnv: { PATH: process.env.PATH },
      cloneDatabaseName,
      port: 55432,
      testAppUrl: applicationUrl,
      testAdminUrl: cleanupUrl,
      testRoleVerifierUrl: roleVerifierUrl,
      includeRoleVerifier: true,
    });

    expect(childEnvironment.CFMS_TEST_ISOLATED_CLONE).toBe('true');
    expect(childEnvironment.CFMS_TEST_ISOLATED_DB_NAME).toBe(cloneDatabaseName);
    expect(childEnvironment.CFMS_TEST_CONTAINER_PORT).toBe('55432');
    expect(childEnvironment.CFMS_TEST_ROLE_VERIFIER_DATABASE_URL).toBe(roleVerifierUrl);
    expect(() => validateRoleVerificationTestEnvironment({ environment: childEnvironment })).not.toThrow();
  });

  it('rejects absent clone mode, missing clone identity, and shared or unpinned targets', () => {
    for (const overrides of [
      { CFMS_TEST_ISOLATED_CLONE: undefined },
      { CFMS_TEST_ISOLATED_CLONE: 'TRUE' },
      { CFMS_TEST_ISOLATED_DB_NAME: undefined },
      { CFMS_TEST_CONTAINER_PORT: undefined },
      {
        CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app@127.0.0.1:5432/cfms_test',
        CFMS_TEST_ISOLATED_DB_NAME: 'cfms_test',
        CFMS_TEST_CONTAINER_PORT: '5432',
      },
      {
        CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app@db.example.test:55432/cfms_test_run_1700000000000_abcd1234',
      },
      {
        CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app@127.0.0.1:55432/cfms_test_run_1700000000000_abcd5678',
      },
    ]) {
      expect(() => validateRoleVerificationTestEnvironment({
        environment: isolatedEnvironment(overrides),
      })).toThrow();
    }
  });

  it('requires runtime and verifier identities to target the pinned clone and rejects admin fallback', () => {
    expect(() => validateRoleVerificationTestEnvironment({
      environment: isolatedEnvironment({
        CFMS_APP_DATABASE_URL: `postgresql://cfms_app@127.0.0.1:55432/${cloneDatabaseName}_other`,
      }),
    })).toThrow(/pinned clone/);

    expect(() => validateRoleVerificationTestEnvironment({
      environment: isolatedEnvironment({
        CFMS_TEST_ROLE_VERIFIER_DATABASE_URL: `postgresql://cfms_test_role_verifier:pw@127.0.0.1:55432/${cloneDatabaseName}_other`,
      }),
    })).toThrow(/same approved local PostgreSQL server and database/);

    expect(() => validateRoleVerificationTestEnvironment({
      environment: isolatedEnvironment({
        CFMS_TEST_ROLE_VERIFIER_DATABASE_URL: undefined,
        CFMS_TEST_ADMIN_DATABASE_URL: cleanupUrl,
      }),
    })).toThrow(/CFMS_TEST_ROLE_VERIFIER_DATABASE_URL is required/);

    expect(() => validateRoleVerificationTestEnvironment({
      environment: isolatedEnvironment({
        CFMS_TEST_ROLE_VERIFIER_DATABASE_URL: `postgresql://cfms_test_admin:pw@127.0.0.1:55432/${cloneDatabaseName}`,
      }),
    })).toThrow(/separate from cleanup role/);
  });

  it('accepts separate application and cleanup identities for the pinned isolated clone', () => {
    const result = validateTestEnvironment({
      requireCleanup: true,
      environment: isolatedEnvironment(),
    });

    expect(result.application.databaseName).toBe(cloneDatabaseName);
    expect(result.application.port).toBe(55432);
    expect(result.cleanup.databaseName).toBe(cloneDatabaseName);
    expect(result.cleanup.port).toBe(55432);
  });

  it('requires an explicit clone database name and container port for generic integration validation', () => {
    for (const [key, value, message] of [
      ['CFMS_TEST_ISOLATED_DB_NAME', undefined, /CFMS_TEST_ISOLATED_DB_NAME is required/],
      ['CFMS_TEST_ISOLATED_DB_NAME', 'cfms_test_run_bad', /cfms_test_run_\* clone database name/],
      ['CFMS_TEST_CONTAINER_PORT', undefined, /CFMS_TEST_CONTAINER_PORT must be explicitly set/],
      ['CFMS_TEST_CONTAINER_PORT', '55432x', /CFMS_TEST_CONTAINER_PORT must be explicitly set/],
    ]) {
      expect(() => validateTestEnvironment({
        requireCleanup: true,
        environment: isolatedEnvironment({ [key]: value }),
      })).toThrow(message);
    }
  });

  it('requires URL database names and ports to match the explicit clone identity', () => {
    expect(() => validateTestEnvironment({
      requireCleanup: true,
      environment: isolatedEnvironment({
        CFMS_TEST_ISOLATED_DB_NAME: 'cfms_test_run_1700000000000_abcd5678',
      }),
    })).toThrow(/does not match pinned clone/);

    expect(() => validateTestEnvironment({
      requireCleanup: true,
      environment: isolatedEnvironment({ CFMS_TEST_CONTAINER_PORT: '55433' }),
    })).toThrow(/must target isolated PostgreSQL port 55433/);

    expect(() => validateTestEnvironment({
      requireCleanup: true,
      environment: isolatedEnvironment({
        CFMS_TEST_DATABASE_URL: `postgresql://cfms_app@127.0.0.1/${cloneDatabaseName}`,
      }),
    })).toThrow(/must explicitly specify the isolated PostgreSQL port/);

    expect(() => validateTestEnvironment({
      requireCleanup: true,
      environment: isolatedEnvironment({
        CFMS_TEST_ADMIN_DATABASE_URL: `postgresql://cfms_cleanup@127.0.0.1:55432/${cloneDatabaseName}_other`,
      }),
    })).toThrow(/same approved local PostgreSQL server and database/);
  });

  it('rejects a non-run database name even when it is pinned', () => {
    expect(() => validateTestEnvironment({
      requireCleanup: true,
      environment: isolatedEnvironment({
        CFMS_TEST_ISOLATED_DB_NAME: 'cfms_test',
        CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app@127.0.0.1:55432/cfms_test',
      }),
    })).toThrow(/cfms_test_run_\* clone database/);
  });

  it('rejects direct integration setup without isolated-runner clone mode', () => {
    expect(() => validateTestEnvironment({
      requireCleanup: true,
      environment: {
        NODE_ENV: 'test',
        CFMS_TEST_DATABASE_URL: 'postgresql://cfms_app@127.0.0.1:5432/cfms_test',
        CFMS_TEST_ADMIN_DATABASE_URL: 'postgresql://cfms_cleanup@127.0.0.1:5432/cfms_test',
      },
    })).toThrow(/isolated clone runner/);

    expect(() => validateTestEnvironment({
      requireCleanup: false,
      environment: {
        NODE_ENV: 'test',
        CFMS_TEST_INTEGRATION: 'true',
        CFMS_TEST_DATABASE_URL: applicationUrl,
      },
    })).toThrow(/isolated clone runner/);
  });

  it('rejects integration execution when cleanup credentials are absent', () => {
    expect(() => validateTestEnvironment({
      requireCleanup: true,
      environment: isolatedEnvironment({ CFMS_TEST_ADMIN_DATABASE_URL: undefined }),
    })).toThrow(/CFMS_TEST_ADMIN_DATABASE_URL is required/);
  });

  it('rejects postgres and schema-owner application identities', () => {
    for (const role of ['postgres', 'cfms_schema_owner']) {
      expect(() => validateTestEnvironment({
        requireCleanup: true,
        environment: isolatedEnvironment({
          CFMS_TEST_DATABASE_URL: `postgresql://${role}@127.0.0.1:55432/${cloneDatabaseName}`,
        }),
      })).toThrow(/cfms_app/);
    }
  });

  it('rejects postgres as a cleanup identity', () => {
    expect(() => validateTestEnvironment({
      requireCleanup: true,
      environment: isolatedEnvironment({
        CFMS_TEST_ADMIN_DATABASE_URL: `postgresql://postgres@127.0.0.1:55432/${cloneDatabaseName}`,
      }),
    })).toThrow(/superuser role postgres/);
  });

  it('rejects non-test databases and does not expose connection details', () => {
    let error;
    try {
      validateTestEnvironment({
        requireCleanup: true,
        environment: isolatedEnvironment({
          CFMS_TEST_DATABASE_URL: 'postgresql://postgres:secret@127.0.0.1:55432/cfms_db',
        }),
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/cfms_test/);
    expect(error.message).not.toMatch(/secret|postgresql:\/\//);
  });
});
