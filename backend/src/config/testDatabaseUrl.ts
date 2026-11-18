const TEST_DATABASE_ENV = 'CFMS_TEST_DATABASE_URL';
const TEST_ADMIN_DATABASE_ENV = 'CFMS_TEST_ADMIN_DATABASE_URL';
const TEST_APPLICATION_ROLE = 'cfms_app';
const SCHEMA_OWNER_ROLE = 'cfms_schema_owner';
const POSTGRES_ROLE = 'postgres';
const TEST_DATABASE_NAME_PATTERN = /^cfms_test(?:_[a-z0-9][a-z0-9_-]*)?$/i;
const TEST_DATABASE_HOST_ALLOWLIST = new Set(['localhost', '127.0.0.1', '::1']);

const invalidTestDatabaseUrl = (environmentName: string): never => {
  throw new Error(`${environmentName} must be a PostgreSQL URL for local database cfms_test or cfms_test_*`);
};

export type TestDatabaseTarget = {
  url: string;
  databaseName: string;
  hostname: string;
  port: number;
};

const getDatabaseRole = (target: TestDatabaseTarget): string => {
  try {
    return decodeURIComponent(new URL(target.url).username);
  } catch {
    throw new Error(`${TEST_DATABASE_ENV} must contain a valid PostgreSQL role`);
  }
};

export const parseTestDatabaseUrl = (
  value = process.env[TEST_DATABASE_ENV],
  environmentName = TEST_DATABASE_ENV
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
  if (!TEST_DATABASE_HOST_ALLOWLIST.has(hostname)) {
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

export const assertTestApplicationDatabaseTarget = (target: TestDatabaseTarget): void => {
  if (target.databaseName !== 'cfms_test') {
    throw new Error(`${TEST_DATABASE_ENV} must target the PostgreSQL database cfms_test`);
  }

  const role = getDatabaseRole(target);
  if (role !== TEST_APPLICATION_ROLE) {
    throw new Error(`${TEST_DATABASE_ENV} must use the PostgreSQL role ${TEST_APPLICATION_ROLE} for application tests`);
  }
};

export const getRequiredTestDatabaseTarget = (
  environment: NodeJS.ProcessEnv = process.env
): TestDatabaseTarget => {
  const target = parseTestDatabaseUrl(environment[TEST_DATABASE_ENV], TEST_DATABASE_ENV);
  assertTestApplicationDatabaseTarget(target);
  return target;
};

export const getOptionalTestAdminDatabaseTarget = (
  environment: NodeJS.ProcessEnv = process.env
): TestDatabaseTarget | undefined => {
  const value = environment[TEST_ADMIN_DATABASE_ENV]?.trim();
  if (!value) return undefined;

  const application = getRequiredTestDatabaseTarget(environment);
  const admin = parseTestDatabaseUrl(value, TEST_ADMIN_DATABASE_ENV);
  assertSameTestDatabaseTarget(application, admin);
  assertSeparateTestDatabaseCredentials(application, admin);

  const role = getDatabaseRole(admin);
  if (role === TEST_APPLICATION_ROLE) {
    throw new Error(`${TEST_ADMIN_DATABASE_ENV} must use a separate PostgreSQL role from ${TEST_APPLICATION_ROLE}`);
  }
  if (role === SCHEMA_OWNER_ROLE) {
    throw new Error(`${TEST_ADMIN_DATABASE_ENV} must not use the PostgreSQL migration role ${SCHEMA_OWNER_ROLE}`);
  }
  if (role === POSTGRES_ROLE) {
    throw new Error(`${TEST_ADMIN_DATABASE_ENV} must not use the PostgreSQL superuser role ${POSTGRES_ROLE}`);
  }

  return admin;
};

export const getRequiredTestDatabaseUrl = (): string => getRequiredTestDatabaseTarget().url;

export {
  TEST_DATABASE_ENV,
  TEST_ADMIN_DATABASE_ENV,
  TEST_APPLICATION_ROLE,
  SCHEMA_OWNER_ROLE,
  POSTGRES_ROLE,
};
