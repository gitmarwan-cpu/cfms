import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { EncryptionKeyError, resolveEncryptionKey } from '../utils/encryption';
import { runWithRlsContext } from '../utils/rlsContext';
import { recordAuditEvent } from './auditService';

export type EncryptionKeyStatusCode = 'valid' | 'missing' | 'invalid' | 'provider_unavailable';
export type EncryptionKeyProviderType = 'deployment_env' | 'secret_file' | 'local_env_file';
export type EncryptionKeyPersistenceMode = 'deployment_secret' | 'secret_file' | 'local_env_file';

export interface EncryptionKeyStatusDto {
  status: EncryptionKeyStatusCode;
  configured: boolean;
  valid: boolean;
  provider: EncryptionKeyProviderType;
  providerLabel: string;
  persistenceMode: EncryptionKeyPersistenceMode;
  canInitialize: boolean;
  writable: boolean;
  lastConfiguredAt: string | null;
  guidance: string;
}

export interface EncryptionKeyProviderOptions {
  envFilePath?: string;
  keyFilePath?: string;
  nodeEnv?: string;
}

const DEFAULT_BACKEND_ENV_PATH = path.resolve(__dirname, '../../.env');
const ENV_KEY_LINE_PATTERN = /^\s*(?:export\s+)?SETTINGS_ENCRYPTION_KEY\s*=(.*)$/;
const STALE_LOCK_MS = 30_000;

let inProcessLockChain: Promise<void> = Promise.resolve();

const withInProcessMutex = async <T>(fn: () => Promise<T>): Promise<T> => {
  let release!: () => void;
  const nextLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = inProcessLockChain;
  inProcessLockChain = previous.then(() => nextLock, () => nextLock);
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
};

/**
 * Generates 32 cryptographically secure random bytes formatted as 64 lowercase
 * hexadecimal characters, matching the canonical AES-256-GCM key parser.
 */
export const generateEncryptionKeyHex = (): string => crypto.randomBytes(32).toString('hex');

const toPositiveInt = (value: unknown): number | null => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const stripOptionalQuotes = (raw: string): string => {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    || (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  const commentIndex = trimmed.indexOf(' #');
  return (commentIndex !== -1 ? trimmed.slice(0, commentIndex) : trimmed).trim();
};

export const extractEnvKeyFromContent = (content: string): { found: boolean; value: string } => {
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const match = ENV_KEY_LINE_PATTERN.exec(line);
    if (match) {
      return { found: true, value: stripOptionalQuotes(match[1] ?? '') };
    }
  }
  return { found: false, value: '' };
};

export const upsertEmptyEnvKeyInContent = (content: string, newKeyHex: string): string => {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content ? content.split(/\r?\n/) : [];
  let replaced = false;

  const updatedLines = lines.map((line) => {
    const match = ENV_KEY_LINE_PATTERN.exec(line);
    if (!match) return line;
    const existingValue = stripOptionalQuotes(match[1] ?? '');
    if (existingValue.length > 0) {
      throw new ApiError(409, 'يوجد مفتاح تشفير مضبوط مسبقاً في ملف البيئة ولن يتم استبداله تلقائياً', {
        code: 'KEY_ALREADY_EXISTS',
      });
    }
    if (!replaced) {
      replaced = true;
      return `SETTINGS_ENCRYPTION_KEY=${newKeyHex}`;
    }
    return line;
  });

  if (replaced) {
    return updatedLines.join(eol);
  }

  const trimmedEnd = content.replace(/[\r\n]+$/, '');
  if (!trimmedEnd) {
    return `SETTINGS_ENCRYPTION_KEY=${newKeyHex}${eol}`;
  }
  return `${trimmedEnd}${eol}SETTINGS_ENCRYPTION_KEY=${newKeyHex}${eol}`;
};

const isPathWritable = (targetPath: string): boolean => {
  try {
    if (fs.existsSync(targetPath)) {
      fs.accessSync(targetPath, fs.constants.R_OK | fs.constants.W_OK);
      return true;
    }
    const parentDir = path.dirname(targetPath);
    if (!fs.existsSync(parentDir)) return false;
    fs.accessSync(parentDir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

const readSecretFileSafe = (
  filePath: string
): { exists: boolean; readable: boolean; content: string; mtimeIso: string | null } => {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { exists: true, readable: false, content: '', mtimeIso: null };
    }
    const content = fs.readFileSync(filePath, 'utf8');
    return {
      exists: true,
      readable: true,
      content,
      mtimeIso: stat.mtime.toISOString(),
    };
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      return { exists: false, readable: true, content: '', mtimeIso: null };
    }
    return { exists: true, readable: false, content: '', mtimeIso: null };
  }
};

const withExclusiveFileLock = <T>(targetPath: string, fn: () => T): T => {
  const parentDir = path.dirname(targetPath);
  if (!fs.existsSync(parentDir)) {
    throw new ApiError(503, 'مجلد تخزين مفتاح التشفير غير موجود على الخادم', {
      code: 'ENCRYPTION_PROVIDER_UNAVAILABLE',
    });
  }

  const lockPath = `${targetPath}.lock`;
  let lockFd: number;
  try {
    lockFd = fs.openSync(lockPath, 'wx', 0o600);
  } catch (error: any) {
    if (error?.code === 'EEXIST') {
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
          fs.unlinkSync(lockPath);
          lockFd = fs.openSync(lockPath, 'wx', 0o600);
        } else {
          throw new ApiError(409, 'عملية تهيئة مفتاح التشفير قيد التنفيذ حالياً؛ يرجى المحاولة بعد لحظات', {
            code: 'KEY_INITIALIZATION_IN_PROGRESS',
          });
        }
      } catch (innerError: any) {
        if (innerError instanceof ApiError) throw innerError;
        throw new ApiError(409, 'عملية تهيئة مفتاح التشفير قيد التنفيذ حالياً؛ يرجى المحاولة بعد لحظات', {
          code: 'KEY_INITIALIZATION_IN_PROGRESS',
        });
      }
    } else {
      throw new ApiError(503, 'تعذر قفل مزود تخزين مفتاح التشفير للكتابة الآمنة', {
        code: 'ENCRYPTION_PROVIDER_UNAVAILABLE',
      });
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(lockFd);
    } catch {
      // ignore close error
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore unlink error
    }
  }
};

const writeFileAtomically = (targetPath: string, content: string): void => {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeSync(fd, content, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, targetPath);
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {
      // Best-effort POSIX permission hardening
    }
  } catch (error: any) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    if (error instanceof ApiError) throw error;
    throw new ApiError(503, 'تعذر حفظ مفتاح التشفير بشكل آمن في مزود الخادم', {
      code: 'ENCRYPTION_PROVIDER_UNAVAILABLE',
    });
  }
};

const resolveProviderLabel = (provider: EncryptionKeyProviderType): string => {
  switch (provider) {
    case 'secret_file':
      return 'ملف أسرار الخادم المحمي (SETTINGS_ENCRYPTION_KEY_FILE)';
    case 'local_env_file':
      return 'ملف بيئة الخادم الخلفي المحلي (backend/.env)';
    case 'deployment_env':
    default:
      return 'متغيرات بيئة النشر / مدير الأسرار (Deployment Environment)';
  }
};

const fetchLastInitializationAuditTimestamp = async (): Promise<string | null> => {
  try {
    const repo = (prisma as any).audit_logs;
    if (typeof repo?.findFirst !== 'function') return null;
    const latest = await repo.findFirst({
      where: {
        organization_id: null,
        action: 'platform.encryption_key.initialized',
      },
      orderBy: { created_at: 'desc' },
      select: { created_at: true },
    });
    return latest?.created_at ? new Date(latest.created_at).toISOString() : null;
  } catch {
    return null;
  }
};

const recordKeyManagementAudit = async (input: {
  actorUserId: number | null;
  action: string;
  outcome: string;
  provider?: EncryptionKeyProviderType;
  reason?: string;
}): Promise<void> => {
  try {
    await runWithRlsContext(
      { mode: 'platform_admin', ...(input.actorUserId ? { userId: input.actorUserId } : {}) },
      () =>
        recordAuditEvent(prisma, {
          organizationId: null,
          actorUserId: input.actorUserId,
          action: input.action,
          entityType: 'platform_encryption_key',
          entityId: null,
          metadata: {
            source: 'platform',
            operation: 'platform.encryption_key',
            outcome: input.outcome,
            ...(input.provider ? { provider: input.provider } : {}),
            ...(input.reason ? { reason: input.reason } : {}),
          },
        })
    );
  } catch (error) {
    console.error(`[EncryptionKeyService] Failed to record ${input.action} audit event:`, (error as Error).message);
  }
};

export const recordUnauthorizedEncryptionKeyAttempt = async (
  actorUserId: number | null | undefined,
  operation: string,
  reason: string
): Promise<void> => {
  await recordKeyManagementAudit({
    actorUserId: toPositiveInt(actorUserId),
    action: 'platform.encryption_key.unauthorized_attempt',
    outcome: 'blocked',
    reason: `${operation}:${reason}`,
  });
};

const assertActiveSuperAdmin = async (actorUserId: unknown): Promise<number> => {
  const parsedId = toPositiveInt(actorUserId);
  if (!parsedId) {
    await recordUnauthorizedEncryptionKeyAttempt(null, 'encryption_key', 'AUTHENTICATION_REQUIRED');
    throw new ApiError(401, 'مطلوب تسجيل الدخول للوصول لهذا المورد');
  }

  if (typeof (prisma as any).users?.findUnique === 'function') {
    const actor = await prisma.users.findUnique({
      where: { id: parsedId },
      select: { id: true, is_active: true, is_super_admin: true },
    });
    if (!actor || !actor.is_active || !Boolean(actor.is_super_admin)) {
      await recordUnauthorizedEncryptionKeyAttempt(parsedId, 'encryption_key', 'PROTECTED_SUPER_ADMIN_REQUIRED');
      throw new ApiError(403, 'إدارة مفتاح تشفير المنصة محصورة بالمدير الأعلى النشط للمنصة', {
        code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
      });
    }
  }

  return parsedId;
};

const resolveProviderPaths = (options: EncryptionKeyProviderOptions = {}) => {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const keyFilePath = (options.keyFilePath ?? process.env.SETTINGS_ENCRYPTION_KEY_FILE ?? '').trim() || null;
  const envFilePath = options.envFilePath ?? DEFAULT_BACKEND_ENV_PATH;
  return { nodeEnv, keyFilePath, envFilePath };
};

const evaluateKeyString = (rawValue: string): 'valid' | 'invalid' => {
  try {
    resolveEncryptionKey(rawValue);
    return 'valid';
  } catch (error) {
    if (error instanceof EncryptionKeyError && error.code === 'KEY_INVALID') {
      return 'invalid';
    }
    return 'invalid';
  }
};

/**
 * Inspects the server-side encryption key state and storage provider without
 * ever returning or logging key material.
 */
export const getEncryptionKeyStatus = async (
  options: EncryptionKeyProviderOptions = {}
): Promise<EncryptionKeyStatusDto> => {
  const { nodeEnv, keyFilePath, envFilePath } = resolveProviderPaths(options);
  const directEnvKey = (process.env.SETTINGS_ENCRYPTION_KEY ?? '').trim();
  const auditTimestamp = await fetchLastInitializationAuditTimestamp();

  if (directEnvKey) {
    const keyValidity = evaluateKeyString(directEnvKey);
    let provider: EncryptionKeyProviderType = 'deployment_env';
    let persistenceMode: EncryptionKeyPersistenceMode = 'deployment_secret';

    if (keyFilePath) {
      provider = 'secret_file';
      persistenceMode = 'secret_file';
    } else if (nodeEnv !== 'production') {
      const envFile = readSecretFileSafe(envFilePath);
      if (envFile.exists && envFile.readable && extractEnvKeyFromContent(envFile.content).value) {
        provider = 'local_env_file';
        persistenceMode = 'local_env_file';
      }
    }

    return {
      status: keyValidity,
      configured: true,
      valid: keyValidity === 'valid',
      provider,
      providerLabel: resolveProviderLabel(provider),
      persistenceMode,
      canInitialize: false,
      writable: false,
      lastConfiguredAt: keyValidity === 'valid' ? auditTimestamp : null,
      guidance:
        keyValidity === 'valid'
          ? 'مفتاح التشفير مضبوط وصالح على الخادم الخلفي. لا يُسمح بالكتابة فوق المفتاح القائم أو تدويره تلقائياً.'
          : 'قيمة SETTINGS_ENCRYPTION_KEY الحالية غير صالحة (يجب أن تكون 32 بايت بصيغة 64 خانة ست عشرية). أصلحها في مزود الأسرار دون حذف البيانات المشفرة.',
    };
  }

  if (keyFilePath) {
    const fileState = readSecretFileSafe(keyFilePath);
    const writable = isPathWritable(keyFilePath);

    if (!fileState.readable) {
      return {
        status: 'provider_unavailable',
        configured: false,
        valid: false,
        provider: 'secret_file',
        providerLabel: resolveProviderLabel('secret_file'),
        persistenceMode: 'secret_file',
        canInitialize: false,
        writable: false,
        lastConfiguredAt: null,
        guidance: 'ملف مفتاح التشفير (SETTINGS_ENCRYPTION_KEY_FILE) غير قابل للقراءة من الخادم الخلفي.',
      };
    }

    if (fileState.exists && fileState.content.trim()) {
      const validity = evaluateKeyString(fileState.content.trim());
      return {
        status: validity,
        configured: true,
        valid: validity === 'valid',
        provider: 'secret_file',
        providerLabel: resolveProviderLabel('secret_file'),
        persistenceMode: 'secret_file',
        canInitialize: false,
        writable: false,
        lastConfiguredAt: validity === 'valid' ? (auditTimestamp ?? fileState.mtimeIso) : null,
        guidance:
          validity === 'valid'
            ? 'مفتاح التشفير محفوظ في ملف الأسرار المحمي وصالح للاستخدام.'
            : 'محتوى ملف مفتاح التشفير غير صالح. أصلح المفتاح يدوياً عبر مزود الأسرار لتجنب فقدان البيانات المشفرة.',
      };
    }

    if (!writable) {
      return {
        status: 'provider_unavailable',
        configured: false,
        valid: false,
        provider: 'secret_file',
        providerLabel: resolveProviderLabel('secret_file'),
        persistenceMode: 'secret_file',
        canInitialize: false,
        writable: false,
        lastConfiguredAt: null,
        guidance: 'مسار ملف مفتاح التشفير غير قابل للكتابة أو المجلد الأب غير موجود؛ قم بتوفير المفتاح عبر مدير الأسرار في بيئة النشر.',
      };
    }

    return {
      status: 'missing',
      configured: false,
      valid: false,
      provider: 'secret_file',
      providerLabel: resolveProviderLabel('secret_file'),
      persistenceMode: 'secret_file',
      canInitialize: true,
      writable: true,
      lastConfiguredAt: null,
      guidance: 'لا يوجد مفتاح تشفير مضبوط حالياً. يمكنك توليده وحفظه مباشرة في ملف أسرار الخادم المحمي.',
    };
  }

  if (nodeEnv === 'production') {
    return {
      status: 'missing',
      configured: false,
      valid: false,
      provider: 'deployment_env',
      providerLabel: resolveProviderLabel('deployment_env'),
      persistenceMode: 'deployment_secret',
      canInitialize: false,
      writable: false,
      lastConfiguredAt: null,
      guidance:
        'في بيئة الإنتاج، يجب حقن SETTINGS_ENCRYPTION_KEY عبر مدير الأسرار الخاص ببيئة النشر أو عبر SETTINGS_ENCRYPTION_KEY_FILE قابل للكتابة. لا يُسمح بالكتابة في ملف .env داخل الإنتاج.',
    };
  }

  // Local development (.env integration)
  const envFile = readSecretFileSafe(envFilePath);
  const writable = isPathWritable(envFilePath);

  if (!envFile.readable) {
    return {
      status: 'provider_unavailable',
      configured: false,
      valid: false,
      provider: 'local_env_file',
      providerLabel: resolveProviderLabel('local_env_file'),
      persistenceMode: 'local_env_file',
      canInitialize: false,
      writable: false,
      lastConfiguredAt: null,
      guidance: 'تعذر قراءة ملف البيئة المحلي للخادم الخلفي؛ تحقق من صلاحيات الملف.',
    };
  }

  if (envFile.exists) {
    const extracted = extractEnvKeyFromContent(envFile.content);
    if (extracted.value) {
      const validity = evaluateKeyString(extracted.value);
      return {
        status: validity,
        configured: true,
        valid: validity === 'valid',
        provider: 'local_env_file',
        providerLabel: resolveProviderLabel('local_env_file'),
        persistenceMode: 'local_env_file',
        canInitialize: false,
        writable: false,
        lastConfiguredAt: validity === 'valid' ? auditTimestamp : null,
        guidance:
          validity === 'valid'
            ? 'تم العثور على مفتاح تشفير صالح في ملف البيئة المحلي؛ أعد تشغيل الخادم إذا لم يكن محملاً في الذاكرة.'
            : 'يحتوي ملف البيئة المحلي على مفتاح تشفير غير صالح ولن يتم استبداله تلقائياً.',
      };
    }
  }

  if (!writable) {
    return {
      status: 'provider_unavailable',
      configured: false,
      valid: false,
      provider: 'local_env_file',
      providerLabel: resolveProviderLabel('local_env_file'),
      persistenceMode: 'local_env_file',
      canInitialize: false,
      writable: false,
      lastConfiguredAt: null,
      guidance: 'ملف البيئة المحلي للخادم الخلفي غير قابل للكتابة؛ اضبط SETTINGS_ENCRYPTION_KEY عبر بيئة الخادم.',
    };
  }

  return {
    status: 'missing',
    configured: false,
    valid: false,
    provider: 'local_env_file',
    providerLabel: resolveProviderLabel('local_env_file'),
    persistenceMode: 'local_env_file',
    canInitialize: true,
    writable: true,
    lastConfiguredAt: null,
    guidance: 'لم تتم تهيئة مفتاح التشفير بعد. يمكن للمدير الأعلى توليده وحفظه بأمان في ملف البيئة المحلي للخادم الخلفي.',
  };
};

/**
 * Generates and persists a new 256-bit SETTINGS_ENCRYPTION_KEY when no valid
 * or invalid key is currently configured. Strictly Super Admin only, atomic,
 * non-overwriting, and never exposes key material.
 */
export const initializeEncryptionKey = async (
  actorUserId: unknown,
  options: EncryptionKeyProviderOptions = {}
): Promise<EncryptionKeyStatusDto> => {
  const parsedActorId = await assertActiveSuperAdmin(actorUserId);
  const { nodeEnv, keyFilePath, envFilePath } = resolveProviderPaths(options);

  const initialProvider: EncryptionKeyProviderType = keyFilePath
    ? 'secret_file'
    : nodeEnv === 'production'
      ? 'deployment_env'
      : 'local_env_file';

  await recordKeyManagementAudit({
    actorUserId: parsedActorId,
    action: 'platform.encryption_key.initialize_attempted',
    outcome: 'attempted',
    provider: initialProvider,
  });

  try {
    return await withInProcessMutex(async () => {
      const existingEnv = (process.env.SETTINGS_ENCRYPTION_KEY ?? '').trim();
      if (existingEnv) {
        throw new ApiError(409, 'مفتاح التشفير مضبوط مسبقاً؛ لا يُسمح بالكتابة فوق المفتاح أو تدويره تلقائياً', {
          code: 'KEY_ALREADY_EXISTS',
        });
      }

      if (keyFilePath) {
        if (!isPathWritable(keyFilePath)) {
          throw new ApiError(503, 'مزود ملف الأسرار غير قابل للكتابة أو غير متاح؛ اضبط المفتاح عبر مدير الأسرار في بيئة النشر', {
            code: 'ENCRYPTION_PROVIDER_UNAVAILABLE',
          });
        }

        withExclusiveFileLock(keyFilePath, () => {
          if ((process.env.SETTINGS_ENCRYPTION_KEY ?? '').trim()) {
            throw new ApiError(409, 'مفتاح التشفير مضبوط مسبقاً؛ لا يُسمح بالكتابة فوق المفتاح أو تدويره تلقائياً', {
              code: 'KEY_ALREADY_EXISTS',
            });
          }

          const currentFile = readSecretFileSafe(keyFilePath);
          if (!currentFile.readable) {
            throw new ApiError(503, 'تعذر قراءة ملف مفتاح التشفير على الخادم', {
              code: 'ENCRYPTION_PROVIDER_UNAVAILABLE',
            });
          }
          if (currentFile.exists && currentFile.content.trim()) {
            throw new ApiError(409, 'ملف مفتاح التشفير يحتوي على مفتاح مضبوط مسبقاً ولن يتم استبداله', {
              code: 'KEY_ALREADY_EXISTS',
            });
          }

          const newKeyHex = generateEncryptionKeyHex();
          resolveEncryptionKey(newKeyHex);
          writeFileAtomically(keyFilePath, `${newKeyHex}\n`);
        });

        await recordKeyManagementAudit({
          actorUserId: parsedActorId,
          action: 'platform.encryption_key.initialized',
          outcome: 'success',
          provider: 'secret_file',
        });

        return getEncryptionKeyStatus(options);
      }

      if (nodeEnv === 'production') {
        throw new ApiError(503, 'في بيئة الإنتاج، يجب تهيئة SETTINGS_ENCRYPTION_KEY عبر مدير الأسرار أو SETTINGS_ENCRYPTION_KEY_FILE', {
          code: 'ENCRYPTION_PROVIDER_UNAVAILABLE',
        });
      }

      if (!isPathWritable(envFilePath)) {
        throw new ApiError(503, 'ملف البيئة المحلي للخادم الخلفي غير قابل للكتابة أو غير متاح', {
          code: 'ENCRYPTION_PROVIDER_UNAVAILABLE',
        });
      }

      withExclusiveFileLock(envFilePath, () => {
        if ((process.env.SETTINGS_ENCRYPTION_KEY ?? '').trim()) {
          throw new ApiError(409, 'مفتاح التشفير مضبوط مسبقاً؛ لا يُسمح بالكتابة فوق المفتاح أو تدويره تلقائياً', {
            code: 'KEY_ALREADY_EXISTS',
          });
        }

        const currentEnvFile = readSecretFileSafe(envFilePath);
        if (!currentEnvFile.readable) {
          throw new ApiError(503, 'تعذر قراءة ملف البيئة المحلي للخادم الخلفي', {
            code: 'ENCRYPTION_PROVIDER_UNAVAILABLE',
          });
        }

        const existingInFile = currentEnvFile.exists
          ? extractEnvKeyFromContent(currentEnvFile.content)
          : { found: false, value: '' };
        if (existingInFile.value) {
          throw new ApiError(409, 'ملف البيئة يحتوي على مفتاح تشفير مضبوط مسبقاً ولن يتم استبداله تلقائياً', {
            code: 'KEY_ALREADY_EXISTS',
          });
        }

        const newKeyHex = generateEncryptionKeyHex();
        resolveEncryptionKey(newKeyHex);
        const updatedContent = upsertEmptyEnvKeyInContent(currentEnvFile.content, newKeyHex);
        writeFileAtomically(envFilePath, updatedContent);
        process.env.SETTINGS_ENCRYPTION_KEY = newKeyHex;
      });

      await recordKeyManagementAudit({
        actorUserId: parsedActorId,
        action: 'platform.encryption_key.initialized',
        outcome: 'success',
        provider: 'local_env_file',
      });

      return getEncryptionKeyStatus(options);
    });
  } catch (error: any) {
    const reason =
      error instanceof ApiError && (error.details as { code?: string } | undefined)?.code
        ? String((error.details as { code?: string }).code)
        : 'INITIALIZATION_FAILED';
    await recordKeyManagementAudit({
      actorUserId: parsedActorId,
      action: 'platform.encryption_key.initialize_failed',
      outcome: 'failed',
      provider: initialProvider,
      reason,
    });
    throw error;
  }
};
