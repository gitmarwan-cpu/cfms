'use strict';

module.exports = {
  testEnvironment: 'node',
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json'],
  setupFiles: ['<rootDir>/tests/unitTestEnvironment.js'],
  // The default project is database-independent. PostgreSQL integration tests
  // require the explicit integration config and are never discovered here.
  testMatch: ['**/*.unit.test.js', '**/testDatabaseIsolation.test.js'],
  testPathIgnorePatterns: [
    '/node_modules/',
    '\\.postgres\\.integration\\.test\\.js$',
  ],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.json' }],
  },
};
