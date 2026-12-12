'use strict';

if (process.env.CFMS_TEST_ISOLATED_CLONE !== 'true') {
  require('dotenv').config({ path: '.env.test' });
}

const validateRoleVerificationTestEnvironment = ({ environment = process.env } = {}) => {
  if (environment.CFMS_TEST_ISOLATED_CLONE !== 'true') {
    throw new Error('Runtime role-verification tests must run through the isolated clone runner');
  }
  if (!environment.CFMS_TEST_ISOLATED_DB_NAME?.trim()) {
    throw new Error('CFMS_TEST_ISOLATED_DB_NAME is required for runtime role-verification tests');
  }
  if (!environment.CFMS_TEST_CONTAINER_PORT?.trim()) {
    throw new Error('CFMS_TEST_CONTAINER_PORT is required for runtime role-verification tests');
  }
  if (environment.CFMS_APP_ROLE_VERIFICATION !== 'true') {
    throw new Error('CFMS_APP_ROLE_VERIFICATION=true is required for runtime role-verification tests');
  }

  const {
    assertSameTestDatabaseTarget,
    assertTestApplicationDatabaseTarget,
    getOptionalTestRoleVerifierDatabaseTarget,
    getRequiredTestDatabaseTarget,
    parseTestDatabaseUrl,
    TEST_ROLE_VERIFIER_ROLE,
  } = require('../src/config/testDatabaseUrl');

  const application = getRequiredTestDatabaseTarget(environment);
  const runtime = parseTestDatabaseUrl(
    environment.CFMS_APP_DATABASE_URL,
    'CFMS_APP_DATABASE_URL',
    environment
  );
  assertTestApplicationDatabaseTarget(runtime, environment);
  assertSameTestDatabaseTarget(application, runtime);

  const roleVerifier = getOptionalTestRoleVerifierDatabaseTarget(environment);
  if (!roleVerifier) {
    throw new Error('CFMS_TEST_ROLE_VERIFIER_DATABASE_URL is required for runtime role-verification tests');
  }
  const verifierRole = decodeURIComponent(new URL(roleVerifier.url).username);
  if (verifierRole !== TEST_ROLE_VERIFIER_ROLE) {
    throw new Error(`CFMS_TEST_ROLE_VERIFIER_DATABASE_URL must use role ${TEST_ROLE_VERIFIER_ROLE}`);
  }
  assertSameTestDatabaseTarget(application, roleVerifier);

  return { application, runtime, roleVerifier };
};

const validateM27ForwardMigrationTestEnvironment = ({ environment = process.env } = {}) => {
  if (environment.NODE_ENV !== 'test') {
    throw new Error('M27 forward-migration validation requires NODE_ENV=test');
  }
  if (environment.CFMS_TEST_ISOLATED_CLONE !== 'true') {
    throw new Error('M27 forward-migration validation must run through the isolated clone runner');
  }
  if (!environment.CFMS_TEST_ISOLATED_DB_NAME?.trim()) {
    throw new Error('CFMS_TEST_ISOLATED_DB_NAME is required for M27 forward-migration validation');
  }
  if (!environment.CFMS_TEST_CONTAINER_PORT?.trim()) {
    throw new Error('CFMS_TEST_CONTAINER_PORT is required for M27 forward-migration validation');
  }

  const {
    assertSameTestDatabaseTarget,
    assertTestApplicationDatabaseTarget,
    getExpectedIsolatedPostgresPort,
    parseTestDatabaseUrl,
  } = require('../src/config/testDatabaseUrl');

  const expectedPort = getExpectedIsolatedPostgresPort(environment);
  if (expectedPort === 5432) {
    throw new Error('M27 forward-migration validation refuses shared PostgreSQL port 5432');
  }
  if (Number(environment.CFMS_TEST_CONTAINER_PORT) !== expectedPort) {
    throw new Error(`CFMS_TEST_CONTAINER_PORT must match isolated PostgreSQL port ${expectedPort}`);
  }

  const { application, cleanup: admin } = validateTestEnvironment({ environment, requireCleanup: true });
  const runtime = parseTestDatabaseUrl(
    environment.CFMS_APP_DATABASE_URL,
    'CFMS_APP_DATABASE_URL',
    environment
  );
  assertTestApplicationDatabaseTarget(runtime, environment);
  assertSameTestDatabaseTarget(application, runtime);

  return { application, runtime, admin };
};

const validateTestEnvironment = ({
  environment = process.env,
  requireCleanup = environment.CFMS_TEST_INTEGRATION === 'true',
} = {}) => {
  if ((requireCleanup || environment.CFMS_TEST_INTEGRATION === 'true')
    && environment.CFMS_TEST_ISOLATED_CLONE !== 'true') {
    throw new Error('PostgreSQL integration tests must run through the isolated clone runner');
  }
  if (environment.NODE_ENV !== 'test') return undefined;

  const {
    getRequiredTestDatabaseTarget,
    getOptionalTestAdminDatabaseTarget,
  } = require('../src/config/testDatabaseUrl');

  const application = getRequiredTestDatabaseTarget(environment);
  const cleanup = getOptionalTestAdminDatabaseTarget(environment);
  if (requireCleanup && !cleanup) {
    throw new Error('CFMS_TEST_ADMIN_DATABASE_URL is required for PostgreSQL integration tests');
  }
  return { application, cleanup };
};

if (process.env.NODE_ENV === 'test' && process.env.CFMS_TEST_INTEGRATION === 'true') {
  validateTestEnvironment({ requireCleanup: true });
}

module.exports = {
  validateM27ForwardMigrationTestEnvironment,
  validateRoleVerificationTestEnvironment,
  validateTestEnvironment,
};
