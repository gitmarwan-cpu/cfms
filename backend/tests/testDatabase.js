'use strict';

const { Prisma } = require('@prisma/client');
const { parseTestDatabaseUrl } = require('../src/config/testDatabaseUrl');

// Explicit allowlist from the reviewed PostgreSQL baseline. This module only
// verifies an injected application client; it does not own cleanup clients.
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
  'user_platform_roles',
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
];

const getTestDatabase = () => parseTestDatabaseUrl();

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
  const testClient = requireClient(client);
  const target = getTestDatabase();
  const { databaseName } = target;
  if (databaseName !== 'cfms_test') {
    throw new Error('Jest requires the dedicated PostgreSQL database cfms_test');
  }

  const [row] = await testClient.$queryRaw`SELECT current_database() AS database_name, inet_server_port() AS server_port`;

  if (!row || row.database_name !== databaseName || Number(row.server_port) !== target.port) {
    throw new Error('Connected PostgreSQL database does not match CFMS_TEST_DATABASE_URL');
  }

  return row.database_name;
};

const verifyTestSchema = async (client) => {
  const testClient = requireClient(client);
  await verifyCurrentDatabase(testClient);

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
      + 'Prepare cfms_test separately; Jest will not run Prisma migrations automatically.'
    );
  }

  return { databaseName: 'cfms_test', tables: TEST_TABLES };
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
