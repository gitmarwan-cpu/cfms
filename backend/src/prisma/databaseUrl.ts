import { getRequiredTestDatabaseUrl } from '../config/testDatabaseUrl';

const TEST_DATABASE_NAME_PATTERN = /^cfms_test(?:_[a-z0-9][a-z0-9_-]*)?$/i;

const getDatabaseNameFromUrl = (value: string): string | null => {
  try {
    const parsed = new URL(value);
    return decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  } catch {
    return null;
  }
};

const assertNonTestDatabase = (databaseName: string | null | undefined): void => {
  if (databaseName && TEST_DATABASE_NAME_PATTERN.test(databaseName)) {
    throw new Error('Non-test Prisma runtime cannot use a cfms_test database');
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

  assertNonTestDatabase(getDatabaseNameFromUrl(appDatabaseUrl));
  return appDatabaseUrl;
};

export const ensurePrismaDatabaseUrl = (): string => buildPrismaDatabaseUrl();
