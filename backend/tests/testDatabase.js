'use strict';

const { default: prisma } = require('../src/prisma/client');
const { PrismaClient } = require('@prisma/client');
const { Prisma } = require('@prisma/client');
const {
  parseTestDatabaseUrl,
  assertSameTestDatabaseTarget,
  assertSeparateTestDatabaseCredentials,
} = require('../src/config/testDatabaseUrl');

// Explicit allowlist from the reviewed PostgreSQL baseline. Prisma metadata is
// intentionally excluded and is never truncated by this utility.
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
  'sla_rules',
  'complaint_escalation_events',
  'complaint_sla_history',
];

const getTestDatabase = () => parseTestDatabaseUrl();

let adminPrisma;

const getAdminPrisma = () => {
  const adminUrl = process.env.CFMS_TEST_ADMIN_DATABASE_URL;
  if (!adminUrl) {
    throw new Error('CFMS_TEST_ADMIN_DATABASE_URL is required for destructive test database cleanup');
  }
  const parsed = parseTestDatabaseUrl(adminUrl, 'CFMS_TEST_ADMIN_DATABASE_URL');
  const applicationDatabase = getTestDatabase();
  assertSameTestDatabaseTarget(applicationDatabase, parsed);
  assertSeparateTestDatabaseCredentials(applicationDatabase, parsed);
  if (!adminPrisma) {
    adminPrisma = new PrismaClient({ datasources: { db: { url: parsed.url } } });
  }
  return adminPrisma;
};

const assertTestMode = () => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Test database operations require NODE_ENV=test');
  }
};

const verifyCurrentDatabase = async () => {
  assertTestMode();
  const target = getTestDatabase();
  const { databaseName } = target;
  if (databaseName !== 'cfms_test') {
    throw new Error('Jest requires the dedicated PostgreSQL database cfms_test');
  }

  const [row] = await prisma.$queryRaw`SELECT current_database() AS database_name, inet_server_port() AS server_port`;

  if (!row || row.database_name !== databaseName || Number(row.server_port) !== target.port) {
    throw new Error('Connected PostgreSQL database does not match CFMS_TEST_DATABASE_URL');
  }

  return row.database_name;
};

const verifyTestSchema = async () => {
  await verifyCurrentDatabase();

  const tables = await prisma.$queryRaw`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name IN (${Prisma.join(TEST_TABLES)})
  `;
  const presentTables = new Set(tables.map((table) => table.table_name));
  const missingTables = TEST_TABLES.filter((table) => !presentTables.has(table));

  const columns = await prisma.$queryRaw`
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

const resetTestDatabase = async () => {
  await verifyCurrentDatabase();

  const tableList = TEST_TABLES.map((table) => `"${table}"`).join(', ');
  const admin = getAdminPrisma();
  const target = getTestDatabase();
  const [row] = await admin.$queryRaw`SELECT current_database() AS database_name, inet_server_port() AS server_port`;
  if (!row || row.database_name !== target.databaseName || Number(row.server_port) !== target.port) {
    throw new Error('Privileged test connection identity does not match the approved application test target');
  }
  await admin.$executeRawUnsafe(`TRUNCATE TABLE ${tableList} RESTART IDENTITY CASCADE`);
};

const prepareTestDatabase = async () => {
  await verifyTestSchema();
  await resetTestDatabase();
};

const closeTestDatabase = async () => {
  let firstError;
  try {
    await prisma.$disconnect();
  } catch (error) {
    firstError = error;
  } finally {
    if (adminPrisma) {
      try {
        await adminPrisma.$disconnect();
      } catch (error) {
        firstError ||= error;
      }
    }
  }
  if (firstError) throw firstError;
};

module.exports = {
  getTestDatabase,
  verifyCurrentDatabase,
  verifyTestSchema,
  resetTestDatabase,
  prepareTestDatabase,
  closeTestDatabase,
};
