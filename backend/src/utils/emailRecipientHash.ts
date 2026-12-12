import crypto from 'node:crypto';
import ApiError from './ApiError';

export interface EmailHashKeyConfig {
  currentVersion: number;
  currentPepper: string;
  previousVersion?: number;
  previousPepper?: string;
}

const MIN_PEPPER_LENGTH = 16;

export const normalizeRecipientAddress = (email: string): string =>
  email.trim().toLowerCase();

export const extractRecipientDomain = (email: string): string | null => {
  const normalized = normalizeRecipientAddress(email);
  const atIdx = normalized.lastIndexOf('@');
  if (atIdx <= 0 || atIdx === normalized.length - 1) return null;
  return normalized.slice(atIdx + 1).slice(0, 253);
};

const parseStrictPositiveVersion = (raw: string, label: string): number => {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new ApiError(500, `نسخة مفتاح تجزئة البريد غير صالحة (${label})`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new ApiError(500, `نسخة مفتاح تجزئة البريد يجب أن تكون موجبة (${label})`);
  }
  return parsed;
};

const assertSafePepper = (
  pepper: string,
  label: string,
  env: NodeJS.ProcessEnv
): void => {
  if (!pepper) {
    throw new ApiError(500, `متغير البيئة ${label} غير مهيأ لتجزئة عناوين البريد`);
  }
  if (pepper.length < MIN_PEPPER_LENGTH) {
    throw new ApiError(500, `قيمة ${label} أقصر من الحد الأدنى الآمن`);
  }
  if (env.SETTINGS_ENCRYPTION_KEY && pepper === env.SETTINGS_ENCRYPTION_KEY.trim()) {
    throw new ApiError(500, `يجب فصل ${label} عن SETTINGS_ENCRYPTION_KEY`);
  }
};

/**
 * Resolves dedicated HMAC-SHA256 pepper configuration from environment variables.
 * Strictly separate from `SETTINGS_ENCRYPTION_KEY`, never stored in PostgreSQL,
 * and fails closed on missing or invalid current/previous key configuration.
 * Never includes pepper secret material in thrown errors.
 */
export const resolveEmailHashKeyConfig = (
  env: NodeJS.ProcessEnv = process.env
): EmailHashKeyConfig => {
  const rawPepper = env.EMAIL_HASH_PEPPER?.trim() ?? '';
  assertSafePepper(rawPepper, 'EMAIL_HASH_PEPPER', env);

  const rawCurrVer = env.EMAIL_HASH_KEY_VERSION?.trim();
  const currentVersion =
    rawCurrVer !== undefined && rawCurrVer !== ''
      ? parseStrictPositiveVersion(rawCurrVer, 'EMAIL_HASH_KEY_VERSION')
      : 1;

  const prevPepper = env.EMAIL_HASH_PREVIOUS_PEPPER?.trim() ?? '';
  const rawPrevVer = env.EMAIL_HASH_PREVIOUS_KEY_VERSION?.trim() ?? '';

  // Both unset => previous key cleanly retired
  if (!prevPepper && !rawPrevVer) {
    return {
      currentVersion,
      currentPepper: rawPepper,
    };
  }

  // Half-configured rotation metadata => fail closed
  if (!prevPepper || !rawPrevVer) {
    throw new ApiError(
      500,
      'إعدادات مفتاح التجزئة السابق غير مكتملة: يجب ضبط EMAIL_HASH_PREVIOUS_PEPPER و EMAIL_HASH_PREVIOUS_KEY_VERSION معاً أو إزالتهما معاً'
    );
  }

  assertSafePepper(prevPepper, 'EMAIL_HASH_PREVIOUS_PEPPER', env);
  if (prevPepper === rawPepper) {
    throw new ApiError(
      500,
      'يجب أن يختلف EMAIL_HASH_PREVIOUS_PEPPER عن EMAIL_HASH_PEPPER الحالي'
    );
  }

  const previousVersion = parseStrictPositiveVersion(
    rawPrevVer,
    'EMAIL_HASH_PREVIOUS_KEY_VERSION'
  );
  if (previousVersion === currentVersion) {
    throw new ApiError(
      500,
      'يجب أن تختلف نسخة EMAIL_HASH_PREVIOUS_KEY_VERSION عن EMAIL_HASH_KEY_VERSION'
    );
  }

  return {
    currentVersion,
    currentPepper: rawPepper,
    previousVersion,
    previousPepper: prevPepper,
  };
};

/**
 * Computes deterministic HMAC-SHA256 hex digest of a normalized recipient address
 * using the specified pepper. Stored hashes cannot be recomputed from stored
 * hashes alone on key rotation.
 */
export const computeRecipientEmailHmac = (email: string, pepper: string): string => {
  if (!pepper || pepper.length < MIN_PEPPER_LENGTH) {
    throw new ApiError(500, 'مفتاح التجزئة غير صالح');
  }
  const normalized = normalizeRecipientAddress(email);
  return crypto.createHmac('sha256', pepper).update(normalized, 'utf8').digest('hex');
};

/**
 * Computes hashes for the current key version and (if configured during rotation)
 * the previous key version from the plaintext address.
 */
export const computeRecipientEmailHashesForLookup = (
  email: string,
  config: EmailHashKeyConfig = resolveEmailHashKeyConfig()
): {
  current: { version: number; hash: string };
  previous?: { version: number; hash: string };
} => ({
  current: {
    version: config.currentVersion,
    hash: computeRecipientEmailHmac(email, config.currentPepper),
  },
  ...(config.previousVersion && config.previousPepper
    ? {
        previous: {
          version: config.previousVersion,
          hash: computeRecipientEmailHmac(email, config.previousPepper),
        },
      }
    : {}),
});
