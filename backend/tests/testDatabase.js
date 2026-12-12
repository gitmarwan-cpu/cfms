'use strict';

const { Prisma } = require('@prisma/client');
const { parseTestDatabaseUrl, getRequiredTestDatabaseTarget } = require('../src/config/testDatabaseUrl');

// Explicit allowlist from the reviewed active PostgreSQL schema. This module only
// verifies an injected client; it never resets or mutates databases.
const TEST_TABLES = [
  'audit_logs',
  'notifications',
  'notification_outbox',
  'countries',
  'governorates',
  'districts',
  'organizations',
  'complainants',
  'reference_lists',
  'reference_list_items',
  'org_unit_types',
  'users',
  'roles',
  'permissions',
  'role_permissions',
  'user_roles',
  'user_permission_overrides',
  'user_sessions',
  'user_platform_roles',
  'platform_settings',
  'password_reset_tokens',
  'user_organizations',
  'workflow_definitions',
  'workflow_states',
  'workflow_transitions',
  'complaints',
  'complaint_attachments',
  'complaint_status_history',
  'complaint_feedback',
  'complaint_communication_outcomes',
  'sla_rules',
  'complaint_escalation_events',
  'complaint_sla_history',
  'approval_requests',
  'impersonation_sessions',
];

const getTestDatabase = () => getRequiredTestDatabaseTarget(process.env);

const assertTestMode = () => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Test database operations require NODE_ENV=test');
  }
};

const requireClient = (client) => {
  if (!client || typeof client.$queryRaw !== 'function') {
    throw new Error('A connected test Prisma client must be supplied explicitly');
  }
  return client;
};

const verifyCurrentDatabase = async (client) => {
  assertTestMode();
  const isolatedCloneMode = process.env.CFMS_TEST_ISOLATED_CLONE === 'true';
  if (process.env.CFMS_TEST_INTEGRATION === 'true' && !isolatedCloneMode) {
    throw new Error('PostgreSQL integration tests must run through the isolated clone runner');
  }
  const target = isolatedCloneMode
    ? getRequiredTestDatabaseTarget(process.env)
    : parseTestDatabaseUrl();
  const testClient = requireClient(client);
  const { databaseName } = target;
  if (process.env.CFMS_TEST_ISOLATED_CLONE !== 'true' && databaseName !== 'cfms_test') {
    throw new Error('Jest requires the dedicated PostgreSQL database cfms_test');
  }

  const [row] = await testClient.$queryRaw`SELECT current_database() AS database_name, inet_server_port() AS server_port`;

  if (!row || row.database_name !== databaseName) {
    throw new Error('Connected PostgreSQL database does not match CFMS_TEST_DATABASE_URL');
  }
  // Note: Inside containerized port-forwarded setups (host 55432 -> container 5432),
  // inet_server_port() reports the container-internal PostgreSQL port (5432), whereas
  // shared local PostgreSQL runs directly on target.port. In isolated clone mode we
  // also verify the isolated container marker explicitly.
  if (process.env.CFMS_TEST_ISOLATED_CLONE !== 'true' && Number(row.server_port) !== target.port) {
    throw new Error('Connected PostgreSQL server port does not match CFMS_TEST_DATABASE_URL');
  }

  return row.database_name;
};

const verifyTestSchema = async (client) => {
  const testClient = requireClient(client);
  const databaseName = await verifyCurrentDatabase(testClient);

  const tables = await testClient.$queryRaw`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name IN (${Prisma.join(TEST_TABLES)})
  `;
  const presentTables = new Set(tables.map((table) => table.table_name));
  const missingTables = TEST_TABLES.filter((table) => !presentTables.has(table));

  const columns = await testClient.$queryRaw`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'complainants'
      AND column_name = 'relationship_item_id'
  `;

  if (missingTables.length || columns.length !== 1) {
    const missing = [...missingTables];
    if (columns.length !== 1) missing.push('complainants.relationship_item_id');
    throw new Error(
      `Test database schema is not prepared. Missing: ${missing.join(', ')}. `
      + 'Prepare cfms_test or an isolated template separately; Jest will not run Prisma migrations automatically.'
    );
  }

  return { databaseName, tables: TEST_TABLES };
};

const closeTestDatabase = async (client) => {
  if (!client || typeof client.$disconnect !== 'function') return;
  await client.$disconnect();
};

module.exports = {
  getTestDatabase,
  verifyCurrentDatabase,
  verifyTestSchema,
  closeTestDatabase,
};
