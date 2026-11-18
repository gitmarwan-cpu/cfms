'use strict';

const { validateTestEnvironment } = require('./validateTestEnvironment');

const applicationUrl = 'postgresql://cfms_app@127.0.0.1:5432/cfms_test';
const cleanupUrl = 'postgresql://cfms_cleanup@127.0.0.1:5432/cfms_test';

describe('PostgreSQL integration-test environment boundary', () => {
  it('accepts separate application and cleanup identities for the same local test target', () => {
    expect(() => validateTestEnvironment({
      requireCleanup: true,
      environment: {
        NODE_ENV: 'test',
        CFMS_TEST_DATABASE_URL: applicationUrl,
        CFMS_TEST_ADMIN_DATABASE_URL: cleanupUrl,
      },
    })).not.toThrow();
  });

  it('rejects integration execution when cleanup credentials are absent', () => {
    expect(() => validateTestEnvironment({
      requireCleanup: true,
      environment: { NODE_ENV: 'test', CFMS_TEST_DATABASE_URL: applicationUrl },
    })).toThrow(/CFMS_TEST_ADMIN_DATABASE_URL is required/);
  });

  it('rejects postgres and schema-owner application identities', () => {
    for (const role of ['postgres', 'cfms_schema_owner']) {
      expect(() => validateTestEnvironment({
        requireCleanup: true,
        environment: {
          NODE_ENV: 'test',
          CFMS_TEST_DATABASE_URL: `postgresql://${role}@127.0.0.1:5432/cfms_test`,
          CFMS_TEST_ADMIN_DATABASE_URL: cleanupUrl,
        },
      })).toThrow(/cfms_app/);
    }
  });

  it('rejects postgres as a cleanup identity', () => {
    expect(() => validateTestEnvironment({
      requireCleanup: true,
      environment: {
        NODE_ENV: 'test',
        CFMS_TEST_DATABASE_URL: applicationUrl,
        CFMS_TEST_ADMIN_DATABASE_URL: 'postgresql://postgres@127.0.0.1:5432/cfms_test',
      },
    })).toThrow(/superuser role postgres/);
  });

  it('rejects non-test databases and does not expose connection details', () => {
    let error;
    try {
      validateTestEnvironment({
        requireCleanup: true,
        environment: {
          NODE_ENV: 'test',
          CFMS_TEST_DATABASE_URL: 'postgresql://postgres:secret@127.0.0.1:5432/cfms_db',
          CFMS_TEST_ADMIN_DATABASE_URL: cleanupUrl,
        },
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/cfms_test/);
    expect(error.message).not.toMatch(/secret|postgresql:\/\//);
  });
});
