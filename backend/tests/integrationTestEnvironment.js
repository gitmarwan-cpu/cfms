'use strict';

if (process.env.CFMS_TEST_ISOLATED_CLONE !== 'true') {
  require('dotenv').config({ path: '.env.test' });
}
process.env.NODE_ENV = 'test';
process.env.CFMS_TEST_INTEGRATION = 'true';
process.env.JWT_SECRET ||= 'test_secret_key_for_jest_only';
process.env.JWT_EXPIRES_IN ||= '1h';

require('./validateTestEnvironment');
