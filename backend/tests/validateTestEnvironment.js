'use strict';

require('dotenv').config({ path: '.env.test' });

const validateTestEnvironment = ({
  environment = process.env,
  requireCleanup = environment.CFMS_TEST_INTEGRATION === 'true',
} = {}) => {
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

module.exports = { validateTestEnvironment };
