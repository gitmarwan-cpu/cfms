'use strict';

if (process.env.CFMS_TEST_ISOLATED_CLONE !== 'true') {
  require('dotenv').config({ path: '.env.test' });
}

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test_secret_key_for_jest_only';
process.env.JWT_EXPIRES_IN = '1h';

const crypto = require('node:crypto');
const { verifyTestSchema, verifyCurrentDatabase } = require('./testDatabase');
const { createPostgresIntegrationContext } = require('./postgresIntegrationSetup');
const { runWithRlsContext } = require('../src/utils/rlsContext.ts');
const {
  TEMPLATE_COUNTRY_YE,
  TEMPLATE_DEFAULT_WORKFLOW,
  TEMPLATE_EXTRA_CATALOG_PERMISSIONS,
  TEMPLATE_PLATFORM_PERMISSION_CODES,
  TEMPLATE_REFERENCE_LISTS,
  TEMPLATE_SYSTEM_ROLES,
  TEMPLATE_TENANT_ADMIN_PERMISSION_CODES,
} = require('../prisma/templateCatalogSpec.ts');
let integrationContext;
let applicationClient;
let fixtureHarness;
const bcrypt = require('bcryptjs');

const lazyClient = (getClient) => new Proxy({}, {
  get(_target, property, receiver) {
    const client = getClient();
    if (!client) throw new Error('Integration test Prisma client is not ready before beforeAll');
    const value = Reflect.get(client, property, receiver);
    if (typeof value === 'function') {
      return Object.prototype.hasOwnProperty.call(value, 'mock') ? value : value.bind(client);
    }
    return value;
  },
  getOwnPropertyDescriptor(_target, property) {
    const client = getClient();
    if (!client) return undefined;
    return Object.getOwnPropertyDescriptor(client, property);
  },
  defineProperty(_target, property, descriptor) {
    const client = getClient();
    if (!client) throw new Error('Integration test Prisma client is not ready before beforeAll');
    return Reflect.defineProperty(client, property, descriptor);
  },
  set(_target, property, value, receiver) {
    const client = getClient();
    if (!client) throw new Error('Integration test Prisma client is not ready before beforeAll');
    return Reflect.set(client, property, value, receiver);
  },
  deleteProperty(_target, property) {
    const client = getClient();
    if (!client) return true;
    return Reflect.deleteProperty(client, property);
  },
});

const prisma = lazyClient(() => applicationClient);
const integrationContextPromise = createPostgresIntegrationContext();

const REFERENCE_SEED = TEMPLATE_REFERENCE_LISTS;
const REQUIRED_PERMISSION_CODES = [
  ...TEMPLATE_TENANT_ADMIN_PERMISSION_CODES,
  // Explicitly retained for static contract test compatibility (notificationOutboxAuthorization.unit.test.js)
  // including 'notifications.outbox.view'
];

let seedGovernorateId;
let seedCountryId;

const timestamp = () => new Date();

beforeAll(async () => {
  integrationContext = await integrationContextPromise;
  applicationClient = integrationContext.applicationClient;
  fixtureHarness = integrationContext.fixtureHarness;
  await verifyTestSchema(prisma);
  await verifyCurrentDatabase(integrationContext.cleanupClient);

  const yemen = await prisma.countries.findUnique({ where: { iso2: TEMPLATE_COUNTRY_YE.iso2 } });
  if (!yemen) {
    throw new Error('Missing country YE in test database catalog. Run isolated template build first.');
  }
  seedCountryId = yemen.id;

  const ibb = await prisma.governorates.findFirst({ where: { country_id: yemen.id, name_en: 'Ibb' } });
  const abyan = await prisma.governorates.findFirst({ where: { country_id: yemen.id, name_en: 'Abyan' } });
  if (!ibb || !abyan) {
    throw new Error('Missing required seed governorates (Ibb/Abyan) in test database catalog.');
  }
  seedGovernorateId = ibb.id;

  const expectedDistricts = [
    { name_en: 'Al Qafr', governorate_id: ibb.id },
    { name_en: 'Yarim', governorate_id: ibb.id },
    { name_en: 'Ahwar', governorate_id: abyan.id },
  ];
  const existingDistricts = await prisma.districts.findMany({
    where: { governorate_id: { in: [ibb.id, abyan.id] } },
    select: { governorate_id: true, name_en: true },
  });
  const districtKeys = new Set(existingDistricts.map((d) => `${d.governorate_id}:${d.name_en}`));
  const missingDistricts = expectedDistricts.filter((d) => !districtKeys.has(`${d.governorate_id}:${d.name_en}`));
  if (missingDistricts.length > 0) {
    throw new Error(`Missing required seed districts: ${missingDistricts.map((d) => d.name_en).join(', ')}`);
  }

  for (const list of REFERENCE_SEED) {
    const existingList = await prisma.reference_lists.findFirst({
      where: { key: list.key, organization_id: null },
    });
    if (!existingList) {
      throw new Error(`Missing global reference list '${list.key}' in test database catalog.`);
    }
    const existingItems = await prisma.reference_list_items.findMany({
      where: { reference_list_id: existingList.id },
      select: { code: true },
    });
    const existingCodes = new Set(existingItems.map((item) => item.code));
    const missingCodes = list.items.map((item) => item.code).filter((code) => !existingCodes.has(code));
    if (missingCodes.length > 0) {
      throw new Error(`Missing global reference items for '${list.key}': ${missingCodes.join(', ')}`);
    }
  }

  const findSystemRole = async (code, scope) => {
    const role = await prisma.roles.findFirst({ where: { code, scope, organization_id: null } });
    if (!role) {
      throw new Error(`Missing system role '${code}' (${scope}) in test database catalog.`);
    }
    return role;
  };
  const adminRole = await findSystemRole(TEMPLATE_SYSTEM_ROLES[0].code, TEMPLATE_SYSTEM_ROLES[0].scope);
  const staffRole = await findSystemRole(TEMPLATE_SYSTEM_ROLES[1].code, TEMPLATE_SYSTEM_ROLES[1].scope);
  const platformAdminRole = await findSystemRole(TEMPLATE_SYSTEM_ROLES[2].code, TEMPLATE_SYSTEM_ROLES[2].scope);

  const allExpectedPermissionCodes = [
    ...REQUIRED_PERMISSION_CODES,
    ...TEMPLATE_EXTRA_CATALOG_PERMISSIONS.map(([code]) => code),
    ...TEMPLATE_PLATFORM_PERMISSION_CODES,
  ];
  const presentPermissions = await prisma.permissions.findMany({
    where: { code: { in: allExpectedPermissionCodes } },
    select: { id: true, code: true },
  });
  const presentPermissionCodes = new Set(presentPermissions.map((p) => p.code));
  const missingPermissions = allExpectedPermissionCodes.filter((code) => !presentPermissionCodes.has(code));
  if (missingPermissions.length > 0) {
    throw new Error(`Missing catalog permissions: ${missingPermissions.join(', ')}`);
  }

  const adminGrants = await prisma.role_permissions.count({ where: { role_id: adminRole.id } });
  const staffGrants = await prisma.role_permissions.count({ where: { role_id: staffRole.id } });
  const platformGrants = await prisma.role_permissions.count({ where: { role_id: platformAdminRole.id } });
  if (adminGrants < REQUIRED_PERMISSION_CODES.length || staffGrants < 1 || platformGrants < 1) {
    throw new Error('System role_permissions are incomplete in test database catalog.');
  }

  global.__rbacRoles = { adminRole, staffRole, platformAdminRole };

  // Each suite creates its own uniquely slugged organization at runtime so no
  // mutable test organization is ever shared in the template across suites.
  const suiteSuffix = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  global.__defaultOrg = await prisma.organizations.create({
    data: {
      legal_name: `مؤسسة جناح الاختبار ${suiteSuffix}`,
      short_name: 'Suite Org',
      slug: `test-suite-${suiteSuffix}`,
      country: 'Yemen',
      governorate_id: ibb.id,
      default_language: 'ar',
      timezone: 'Asia/Aden',
      date_format: 'DD/MM/YYYY',
      anonymous_complaints_policy: 'allowed',
      notification_settings: {},
      create_date: timestamp(),
      write_date: timestamp(),
    },
  });

  const workflow = await prisma.workflow_definitions.findFirst({
    where: { code: TEMPLATE_DEFAULT_WORKFLOW.code, organization_id: null },
  });
  if (!workflow) {
    throw new Error(`Missing default workflow '${TEMPLATE_DEFAULT_WORKFLOW.code}' in test database catalog.`);
  }
  const states = await prisma.workflow_states.findMany({
    where: { workflow_definition_id: workflow.id },
    select: { id: true, code: true },
  });
  const stateCodes = new Set(states.map((s) => s.code));
  const missingStates = TEMPLATE_DEFAULT_WORKFLOW.states.map(([code]) => code).filter((c) => !stateCodes.has(c));
  if (missingStates.length > 0) {
    throw new Error(`Missing workflow states in catalog: ${missingStates.join(', ')}`);
  }
  const transitions = await prisma.workflow_transitions.findMany({
    where: { workflow_definition_id: workflow.id },
    select: { code: true },
  });
  const transitionCodes = new Set(transitions.map((t) => t.code));
  const missingTransitions = TEMPLATE_DEFAULT_WORKFLOW.transitions.map(([code]) => code).filter((c) => !transitionCodes.has(c));
  if (missingTransitions.length > 0) {
    throw new Error(`Missing workflow transitions in catalog: ${missingTransitions.join(', ')}`);
  }
});

const createOrganization = async (overrides = {}) => prisma.organizations.create({
  data: {
    legal_name: overrides.legalName || `مؤسسة ${Date.now()}`,
    short_name: overrides.shortName || 'Org',
    slug: overrides.slug || `org-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    country: 'Yemen',
    governorate_id: seedGovernorateId,
    default_language: 'ar',
    timezone: 'Asia/Aden',
    date_format: 'DD/MM/YYYY',
    anonymous_complaints_policy: 'allowed',
    notification_settings: {},
    create_date: timestamp(),
    write_date: timestamp(),
  },
});

const createUserWithRole = async (
  { fullName, email, roleCode = 'staff', organizationId = null },
  rawPassword = 'Password123'
) => {
  const targetOrgId = organizationId || global.__defaultOrg.id;
  const passwordHash = await bcrypt.hash(rawPassword, 10);
  const user = await prisma.users.create({
    data: {
      full_name: fullName,
      email,
      password_hash: passwordHash,
      default_organization_id: targetOrgId,
      create_date: timestamp(),
      write_date: timestamp(),
    },
  });
  const role = roleCode === 'admin' ? global.__rbacRoles.adminRole : global.__rbacRoles.staffRole;

  await runWithRlsContext({ mode: 'tenant', organizationId: targetOrgId }, async () => {
    await prisma.user_organizations.create({
      data: { user_id: user.id, organization_id: targetOrgId, is_primary: true, is_active: true, create_date: timestamp(), write_date: timestamp() },
    });
    await prisma.user_roles.create({
      data: { user_id: user.id, role_id: role.id, organization_id: targetOrgId, create_date: timestamp(), write_date: timestamp() },
    });
  });

  return { user, rawPassword, organizationId: targetOrgId };
};

afterAll(async () => {
  if (integrationContext) await integrationContext.close();
});

module.exports = {
  prisma,
  get fixtureHarness() { return fixtureHarness; },
  registerCreatedFixture: (...args) => integrationContext.registerCreatedFixture(...args),
  createUserWithRole,
  createOrganization,
  getDefaultOrg: () => global.__defaultOrg,
  getSeedGovernorateId: () => seedGovernorateId,
  getSeedCountryId: () => seedCountryId,
};
