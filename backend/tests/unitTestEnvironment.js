'use strict';

// Unit tests must not load database configuration or construct a database
// client. PostgreSQL validation is owned by integrationTestEnvironment.js.
process.env.NODE_ENV = 'test';
delete process.env.CFMS_TEST_INTEGRATION;
process.env.JWT_SECRET ||= 'test_secret_key_for_jest_only';
process.env.JWT_EXPIRES_IN ||= '1h';
