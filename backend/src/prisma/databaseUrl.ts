import { getRequiredTestDatabaseUrl } from '../config/testDatabaseUrl';

const TEST_DATABASE_NAME_PATTERN = /^cfms_test(?:_[a-z0-9][a-z0-9_-]*)?$/i;
export const RUNTIME_DATABASE_NAME = 'cfms_db';

const getDatabaseNameFromUrl = (value: string): string | null => {
  try {
    const parsed = new URL(value);
    return decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  } catch {
    return null;
  }
};

const assertRuntimeDatabaseUrl = (value: string): void => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`CFMS_APP_DATABASE_URL must target the PostgreSQL database ${RUNTIME_DATABASE_NAME}`);
  }

  const databaseName = getDatabaseNameFromUrl(value);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !parsed.hostname || databaseName !== RUNTIME_DATABASE_NAME) {
    throw new Error(`CFMS_APP_DATABASE_URL must target the PostgreSQL database ${RUNTIME_DATABASE_NAME}`);
  }
};

export const buildPrismaDatabaseUrl = (): string => {
  if (process.env.NODE_ENV === 'test') {
    return getRequiredTestDatabaseUrl();
  }

  const appDatabaseUrl = process.env.CFMS_APP_DATABASE_URL?.trim();
  if (!appDatabaseUrl) {
    throw new Error(
      'CFMS_APP_DATABASE_URL is required for non-test Prisma runtime; DATABASE_URL is reserved for migrations'
    );
  }

  assertRuntimeDatabaseUrl(appDatabaseUrl);
  return appDatabaseUrl;
};

export const ensurePrismaDatabaseUrl = (): string => buildPrismaDatabaseUrl();
