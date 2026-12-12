const TEST_DATABASE_ENV = 'CFMS_TEST_DATABASE_URL';
const TEST_ADMIN_DATABASE_ENV = 'CFMS_TEST_ADMIN_DATABASE_URL';
const TEST_BOOTSTRAP_DATABASE_ENV = 'CFMS_TEST_BOOTSTRAP_DATABASE_URL';
const TEST_PROVISIONER_DATABASE_ENV = 'CFMS_TEST_PROVISIONER_DATABASE_URL';
const TEST_TEMPLATE_MIGRATION_DATABASE_ENV = 'CFMS_TEST_TEMPLATE_MIGRATION_DATABASE_URL';
const TEST_ROLE_VERIFIER_DATABASE_ENV = 'CFMS_TEST_ROLE_VERIFIER_DATABASE_URL';
const TEST_APPLICATION_ROLE = 'cfms_app';
const SCHEMA_OWNER_ROLE = 'cfms_schema_owner';
const POSTGRES_ROLE = 'postgres';
const TEST_ADMIN_ROLE = 'cfms_test_admin';
const TEST_PROVISIONER_ROLE = 'cfms_test_provisioner';
const TEST_ROLE_VERIFIER_ROLE = 'cfms_test_role_verifier';
const TEST_DATABASE_NAME_PATTERN = /^cfms_test(?:_[a-z0-9][a-z0-9_-]*)?$/i;
const ISOLATED_TEST_RUN_DB_PATTERN = /^cfms_test_run_[a-z0-9_]{6,48}$/;
const ISOLATED_TEST_TEMPLATE_DB_PATTERN = /^cfms_test_template_[a-z0-9_]{8,40}$/;
const ISOLATED_TEST_CONTROL_DB = 'cfms_test_bootstrap_ctl';
const DEFAULT_ISOLATED_POSTGRES_PORT = 55432;
const SHARED_LOCAL_POSTGRES_PORT = 5432;
const FORBIDDEN_SHARED_DATABASES = new Set(['cfms_db', 'postgres', 'template0', 'template1', 'odoo']);
const TEST_DATABASE_HOST_ALLOWLIST = new Set(['localhost', '127.0.0.1', '::1']);
const DISALLOWED_BOOTSTRAP_QUERY_PARAMS = new Set([
  'host',
  'hostaddr',
  'port',
  'dbname',
  'user',
  'options',
  'service',
  'target_session_attrs',
]);

const invalidTestDatabaseUrl = (environmentName: string): never => {
  throw new Error(`${environmentName} must be a PostgreSQL URL for local database cfms_test or cfms_test_*`);
};

export type TestDatabaseTarget = {
  url: string;
  databaseName: string;
  hostname: string;
  port: number;
};

export type TestBootstrapDatabaseTarget = TestDatabaseTarget & {
  expectedRole: string;
};

const getDatabaseRole = (target: TestDatabaseTarget, environmentName = TEST_DATABASE_ENV): string => {
  try {
    return decodeURIComponent(new URL(target.url).username);
  } catch {
    throw new Error(`${environmentName} must contain a valid PostgreSQL role`);
  }
};

const assertSafeTestUrlParameters = (url: string, environmentName: string): void => {
  const parsed = new URL(url);
  if (parsed.hash) {
    throw new Error(`${environmentName} must not contain URL fragments`);
  }
  for (const paramKey of parsed.searchParams.keys()) {
    const normalized = paramKey.toLowerCase();
    if (DISALLOWED_BOOTSTRAP_QUERY_PARAMS.has(normalized)) {
      throw new Error(`${environmentName} must not contain connection target override '${paramKey}'`);
    }
    if (normalized === 'schema' && parsed.searchParams.getAll(paramKey).some((value) => value !== 'public')) {
      throw new Error(`${environmentName} schema parameter must be 'public' when specified`);
    }
  }
};

const isAllowedHost = (hostname: string, environment: NodeJS.ProcessEnv = process.env): boolean => {
  if (TEST_DATABASE_HOST_ALLOWLIST.has(hostname)) return true;
  if (environment.CI === 'true' && environment.CFMS_CI_POSTGRES_HOST?.trim()) {
    return hostname === environment.CFMS_CI_POSTGRES_HOST.trim().toLowerCase();
  }
  return false;
};

export const getExpectedIsolatedPostgresPort = (environment: NodeJS.ProcessEnv = process.env): number => {
  const raw = environment.CFMS_TEST_CONTAINER_PORT?.trim();
  if (!raw) return DEFAULT_ISOLATED_POSTGRES_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('CFMS_TEST_CONTAINER_PORT must be a valid unprivileged TCP port (1024-65535)');
  }
  if (port === SHARED_LOCAL_POSTGRES_PORT && environment.CFMS_ALLOW_ISOLATED_PORT_5432 !== 'true') {
    throw new Error(
      `Refusing port ${SHARED_LOCAL_POSTGRES_PORT} for isolated test PostgreSQL unless CFMS_ALLOW_ISOLATED_PORT_5432=true in a dedicated container`
    );
  }
  return port;
};

const getRequiredIsolatedClonePort = (environment: NodeJS.ProcessEnv): number => {
  const raw = environment.CFMS_TEST_CONTAINER_PORT;
  if (typeof raw !== 'string' || !/^[1-9]\d{0,4}$/.test(raw)) {
    throw new Error('CFMS_TEST_CONTAINER_PORT must be explicitly set to a valid isolated TCP port');
  }
  return getExpectedIsolatedPostgresPort(environment);
};

const parseStrictIsolatedUrl = (
  value: string | undefined,
  environmentName: string,
  environment: NodeJS.ProcessEnv
): TestDatabaseTarget => {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${environmentName} is required for isolated PostgreSQL testing`);
  }
  const url = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`${environmentName} must be a valid isolated PostgreSQL URL`);
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new Error(`${environmentName} must use postgres:// or postgresql:// with a valid host`);
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!isAllowedHost(hostname, environment)) {
    throw new Error(`${environmentName} must target an approved local or CI isolated PostgreSQL host`);
  }
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  if (!databaseName || databaseName.includes('/') || FORBIDDEN_SHARED_DATABASES.has(databaseName.toLowerCase()) || databaseName.toLowerCase().startsWith('odoo')) {
    throw new Error(`${environmentName} refuses shared, production, or Odoo database '${databaseName}'`);
  }
  const expectedPort = getExpectedIsolatedPostgresPort(environment);
  const port = parsed.port ? Number(parsed.port) : 5432;
  if (port !== expectedPort) {
    throw new Error(`${environmentName} must target isolated PostgreSQL port ${expectedPort} (got ${port})`);
  }
  assertSafeTestUrlParameters(url, environmentName);
  return { url, databaseName, hostname, port };
};

export const parseTestDatabaseUrl = (
  value = process.env[TEST_DATABASE_ENV],
  environmentName = TEST_DATABASE_ENV,
  environment: NodeJS.ProcessEnv = process.env
): TestDatabaseTarget => {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${environmentName} is required when NODE_ENV=test`);
  }

  const url = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return invalidTestDatabaseUrl(environmentName);
  }

  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname) {
    return invalidTestDatabaseUrl(environmentName);
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!isAllowedHost(hostname, environment)) {
    return invalidTestDatabaseUrl(environmentName);
  }

  const encodedDatabaseName = parsed.pathname.replace(/^\/+/, '');
  let databaseName: string;
  try {
    databaseName = decodeURIComponent(encodedDatabaseName);
  } catch {
    return invalidTestDatabaseUrl(environmentName);
  }

  if (!databaseName || databaseName.includes('/') || !TEST_DATABASE_NAME_PATTERN.test(databaseName)) {
    return invalidTestDatabaseUrl(environmentName);
  }

  assertSafeTestUrlParameters(url, environmentName);
  return { url, databaseName, hostname, port: parsed.port ? Number(parsed.port) : 5432 };
};

export const assertSameTestDatabaseTarget = (application: TestDatabaseTarget, admin: TestDatabaseTarget): void => {
  if (
    application.databaseName !== admin.databaseName
    || application.hostname !== admin.hostname
    || application.port !== admin.port
  ) {
    throw new Error('Application and admin test URLs must target the same approved local PostgreSQL server and database');
  }
};

export const assertSeparateTestDatabaseCredentials = (
  application: TestDatabaseTarget,
  admin: TestDatabaseTarget
): void => {
  const applicationUrl = new URL(application.url);
  const adminUrl = new URL(admin.url);
  if (applicationUrl.username === adminUrl.username && applicationUrl.password === adminUrl.password) {
    throw new Error('Application and admin test URLs must use separate PostgreSQL credentials');
  }
};

export const assertTestApplicationDatabaseTarget = (
  target: TestDatabaseTarget,
  environment: NodeJS.ProcessEnv = process.env
): void => {
  const isolatedCloneMode = environment.CFMS_TEST_ISOLATED_CLONE === 'true';
  if (isolatedCloneMode) {
    const pinnedDb = environment.CFMS_TEST_ISOLATED_DB_NAME;
    if (typeof pinnedDb !== 'string' || !pinnedDb || pinnedDb !== pinnedDb.trim()) {
      throw new Error('CFMS_TEST_ISOLATED_DB_NAME is required for isolated clone testing');
    }
    if (!ISOLATED_TEST_RUN_DB_PATTERN.test(pinnedDb)) {
      throw new Error('CFMS_TEST_ISOLATED_DB_NAME must be a cfms_test_run_* clone database name');
    }

    const expectedPort = getRequiredIsolatedClonePort(environment);
    if (!new URL(target.url).port) {
      throw new Error(`${TEST_DATABASE_ENV} must explicitly specify the isolated PostgreSQL port in clone mode`);
    }
    if (!ISOLATED_TEST_RUN_DB_PATTERN.test(target.databaseName)) {
      throw new Error(
        `${TEST_DATABASE_ENV} must target a disposable cfms_test_run_* clone database (not static cfms_test or cfms_db)`
      );
    }
    if (target.databaseName !== pinnedDb) {
      throw new Error(`${TEST_DATABASE_ENV} database '${target.databaseName}' does not match pinned clone '${pinnedDb}'`);
    }
    if (target.port !== expectedPort) {
      throw new Error(`${TEST_DATABASE_ENV} must target isolated PostgreSQL port ${expectedPort} in clone mode`);
    }
    assertSafeTestUrlParameters(target.url, TEST_DATABASE_ENV);
  } else if (target.databaseName !== 'cfms_test') {
    throw new Error(`${TEST_DATABASE_ENV} must target the PostgreSQL database cfms_test`);
  }

  const role = getDatabaseRole(target, TEST_DATABASE_ENV);
  if (role !== TEST_APPLICATION_ROLE) {
    throw new Error(`${TEST_DATABASE_ENV} must use the PostgreSQL role ${TEST_APPLICATION_ROLE} for application tests`);
  }
};

export const getRequiredTestDatabaseTarget = (
  environment: NodeJS.ProcessEnv = process.env
): TestDatabaseTarget => {
  const target = parseTestDatabaseUrl(environment[TEST_DATABASE_ENV], TEST_DATABASE_ENV, environment);
  assertTestApplicationDatabaseTarget(target, environment);
  return target;
};

const assertSeparatePrivilegedTestRole = (
  target: TestDatabaseTarget,
  environmentName: string
): string => {
  const role = getDatabaseRole(target, environmentName);
  if (role === TEST_APPLICATION_ROLE) {
    throw new Error(`${environmentName} must use a separate PostgreSQL role from ${TEST_APPLICATION_ROLE}`);
  }
  if (role === SCHEMA_OWNER_ROLE) {
    throw new Error(`${environmentName} must not use the PostgreSQL migration role ${SCHEMA_OWNER_ROLE}`);
  }
  if (role === POSTGRES_ROLE) {
    throw new Error(`${environmentName} must not use the PostgreSQL superuser role ${POSTGRES_ROLE}`);
  }
  if (role === TEST_PROVISIONER_ROLE) {
    throw new Error(`${environmentName} must not reuse lifecycle provisioner role ${TEST_PROVISIONER_ROLE}`);
  }
  return role;
};

export const getOptionalTestAdminDatabaseTarget = (
  environment: NodeJS.ProcessEnv = process.env
): TestDatabaseTarget | undefined => {
  const value = environment[TEST_ADMIN_DATABASE_ENV]?.trim();
  if (!value) return undefined;

  const application = getRequiredTestDatabaseTarget(environment);
  const admin = parseTestDatabaseUrl(value, TEST_ADMIN_DATABASE_ENV, environment);
  assertSameTestDatabaseTarget(application, admin);
  assertSeparateTestDatabaseCredentials(application, admin);
  assertSeparatePrivilegedTestRole(admin, TEST_ADMIN_DATABASE_ENV);
  if (environment.CFMS_TEST_ISOLATED_CLONE === 'true') {
    assertSafeTestUrlParameters(admin.url, TEST_ADMIN_DATABASE_ENV);
    if (getDatabaseRole(admin, TEST_ADMIN_DATABASE_ENV) === TEST_ROLE_VERIFIER_ROLE) {
      throw new Error(`${TEST_ADMIN_DATABASE_ENV} must not use CREATEROLE verifier role ${TEST_ROLE_VERIFIER_ROLE}`);
    }
  }

  return admin;
};

export const getRequiredTestBootstrapDatabaseTarget = (
  environment: NodeJS.ProcessEnv = process.env
): TestBootstrapDatabaseTarget => {
  const value = environment[TEST_BOOTSTRAP_DATABASE_ENV]?.trim();
  if (!value) {
    throw new Error(`${TEST_BOOTSTRAP_DATABASE_ENV} is required for test database bootstrap`);
  }

  const target = parseTestDatabaseUrl(value, TEST_BOOTSTRAP_DATABASE_ENV, environment);
  if (target.databaseName !== 'cfms_test') {
    throw new Error(`${TEST_BOOTSTRAP_DATABASE_ENV} must target the PostgreSQL database cfms_test`);
  }

  const expectedRole = assertSeparatePrivilegedTestRole(target, TEST_BOOTSTRAP_DATABASE_ENV);
  if (!expectedRole) {
    throw new Error(`${TEST_BOOTSTRAP_DATABASE_ENV} must specify an explicit PostgreSQL role`);
  }

  assertSafeTestUrlParameters(target.url, TEST_BOOTSTRAP_DATABASE_ENV);

  return { ...target, expectedRole };
};

export const getRequiredIsolatedProvisionerTarget = (
  environment: NodeJS.ProcessEnv = process.env
): TestBootstrapDatabaseTarget => {
  const target = parseStrictIsolatedUrl(
    environment[TEST_PROVISIONER_DATABASE_ENV],
    TEST_PROVISIONER_DATABASE_ENV,
    environment
  );
  if (target.databaseName !== ISOLATED_TEST_CONTROL_DB) {
    throw new Error(
      `${TEST_PROVISIONER_DATABASE_ENV} must connect to control database ${ISOLATED_TEST_CONTROL_DB} (got ${target.databaseName})`
    );
  }
  const role = getDatabaseRole(target, TEST_PROVISIONER_DATABASE_ENV);
  if (role !== TEST_PROVISIONER_ROLE) {
    throw new Error(`${TEST_PROVISIONER_DATABASE_ENV} must use role ${TEST_PROVISIONER_ROLE}`);
  }
  return { ...target, expectedRole: role };
};

export const getRequiredIsolatedTemplateTarget = (
  environment: NodeJS.ProcessEnv = process.env
): TestBootstrapDatabaseTarget => {
  const target = parseStrictIsolatedUrl(
    environment[TEST_TEMPLATE_MIGRATION_DATABASE_ENV],
    TEST_TEMPLATE_MIGRATION_DATABASE_ENV,
    environment
  );
  if (!ISOLATED_TEST_TEMPLATE_DB_PATTERN.test(target.databaseName)) {
    throw new Error(
      `${TEST_TEMPLATE_MIGRATION_DATABASE_ENV} must target a cfms_test_template_* database (got ${target.databaseName})`
    );
  }
  const role = getDatabaseRole(target, TEST_TEMPLATE_MIGRATION_DATABASE_ENV);
  if (role !== SCHEMA_OWNER_ROLE) {
    throw new Error(`${TEST_TEMPLATE_MIGRATION_DATABASE_ENV} must use role ${SCHEMA_OWNER_ROLE}`);
  }
  return { ...target, expectedRole: role };
};

export const getOptionalTestRoleVerifierDatabaseTarget = (
  environment: NodeJS.ProcessEnv = process.env
): TestDatabaseTarget | undefined => {
  const value = environment[TEST_ROLE_VERIFIER_DATABASE_ENV]?.trim();
  if (!value) return undefined;

  const application = getRequiredTestDatabaseTarget(environment);
  const verifier = parseTestDatabaseUrl(value, TEST_ROLE_VERIFIER_DATABASE_ENV, environment);
  assertSameTestDatabaseTarget(application, verifier);
  assertSeparateTestDatabaseCredentials(application, verifier);
  const role = assertSeparatePrivilegedTestRole(verifier, TEST_ROLE_VERIFIER_DATABASE_ENV);
  if (role === TEST_ADMIN_ROLE) {
    throw new Error(`${TEST_ROLE_VERIFIER_DATABASE_ENV} must stay separate from cleanup role ${TEST_ADMIN_ROLE}`);
  }
  assertSafeTestUrlParameters(verifier.url, TEST_ROLE_VERIFIER_DATABASE_ENV);
  return verifier;
};

export const getRequiredTestDatabaseUrl = (): string => getRequiredTestDatabaseTarget().url;

export {
  TEST_DATABASE_ENV,
  TEST_ADMIN_DATABASE_ENV,
  TEST_BOOTSTRAP_DATABASE_ENV,
  TEST_PROVISIONER_DATABASE_ENV,
  TEST_TEMPLATE_MIGRATION_DATABASE_ENV,
  TEST_ROLE_VERIFIER_DATABASE_ENV,
  TEST_APPLICATION_ROLE,
  SCHEMA_OWNER_ROLE,
  POSTGRES_ROLE,
  TEST_ADMIN_ROLE,
  TEST_PROVISIONER_ROLE,
  TEST_ROLE_VERIFIER_ROLE,
  ISOLATED_TEST_RUN_DB_PATTERN,
  ISOLATED_TEST_TEMPLATE_DB_PATTERN,
  ISOLATED_TEST_CONTROL_DB,
  DEFAULT_ISOLATED_POSTGRES_PORT,
};
