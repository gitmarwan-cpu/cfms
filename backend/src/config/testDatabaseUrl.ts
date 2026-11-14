const TEST_DATABASE_ENV = 'CFMS_TEST_DATABASE_URL';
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

export const getRequiredTestDatabaseUrl = (): string => parseTestDatabaseUrl().url;

export { TEST_DATABASE_ENV };
