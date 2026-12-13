import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { decryptSecret, encryptSecret } from '../utils/encryption';
import { recordAuditEvent } from './auditService';
import { revokeAllSessionsForUser } from './sessionService';

type DbClient = typeof prisma | Prisma.TransactionClient;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const DEFAULT_TOTP_WINDOW = 1;
export const RECENT_MFA_WINDOW_MS = 10 * 60 * 1000;

export const base32Encode = (buffer: Buffer): string => {
  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return output;
};

export const base32Decode = (encoded: string): Buffer => {
  const cleaned = encoded.toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const char of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) {
      throw new ApiError(400, 'رمز المفتاح السري للمصادقة الثنائية غير صالح');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
};

export const generateTotpSecret = (byteLength = 20): string =>
  base32Encode(crypto.randomBytes(byteLength));

export const generateTotpCode = (
  secretBase32: string,
  timestampMs: number = Date.now(),
  stepOffset: number = 0
): string => {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(timestampMs / 1000 / TOTP_STEP_SECONDS) + stepOffset;
  const counterBuffer = Buffer.alloc(8);
  counterBuffer.writeBigUInt64BE(BigInt(counter));

  const hmac = crypto.createHmac('sha1', key).update(counterBuffer).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);

  const otp = binary % 10 ** TOTP_DIGITS;
  return String(otp).padStart(TOTP_DIGITS, '0');
};

export const verifyTotpCode = (
  secretBase32: string,
  candidateCode: unknown,
  window: number = DEFAULT_TOTP_WINDOW,
  timestampMs: number = Date.now()
): boolean => {
  if (typeof candidateCode !== 'string') return false;
  const normalized = candidateCode.trim();
  if (!/^\d{6}$/.test(normalized)) return false;

  const candidateBuf = Buffer.from(normalized, 'utf8');
  for (let offset = -window; offset <= window; offset += 1) {
    const expected = generateTotpCode(secretBase32, timestampMs, offset);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (candidateBuf.length === expectedBuf.length && crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
};

export const buildOtpAuthUri = ({
  secret,
  accountName,
  issuer = 'CFMS',
}: {
  secret: string;
  accountName: string;
  issuer?: string;
}): string => {
  const label = encodeURIComponent(`${issuer}:${accountName}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
};

const hashRecoveryCode = (code: string): string =>
  crypto.createHash('sha256').update(code.trim().toUpperCase(), 'utf8').digest('hex');

const generateRecoveryCodes = (count = 8): string[] =>
  Array.from({ length: count }, () => crypto.randomBytes(5).toString('hex').toUpperCase());

export const beginTotpEnrollment = async (userId: number) => {
  const user = await prisma.users.findUnique({
    where: { id: userId },
    select: { id: true, email: true, is_active: true, mfa_enabled: true },
  });
  if (!user || !user.is_active) throw new ApiError(401, 'المستخدم غير موجود أو غير مفعّل');
  if (user.mfa_enabled) {
    throw new ApiError(409, 'المصادقة متعددة العوامل مفعّلة مسبقاً لهذا الحساب');
  }

  const secret = generateTotpSecret();
  const encrypted = encryptSecret(secret);

  await prisma.users.update({
    where: { id: user.id },
    data: {
      mfa_secret_encrypted: encrypted,
      write_date: new Date(),
    },
    select: { id: true },
  });

  return {
    secret,
    otpauthUri: buildOtpAuthUri({ secret, accountName: user.email }),
    // QR image rendering requires external dependency approval (`qrcode`).
    qrRenderingSupported: false,
  };
};

const lockUserRowForUpdate = async (tx: DbClient, userId: number): Promise<void> => {
  if (typeof (tx as any).$queryRaw === 'function') {
    await (tx as any).$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
  }
};

export const confirmTotpEnrollment = async (
  userId: number,
  code: unknown,
  currentSessionId?: string | null
) => {
  const recoveryCodes = generateRecoveryCodes();
  const recoveryHashes = recoveryCodes.map(hashRecoveryCode);

  await prisma.$transaction(async (tx) => {
    await lockUserRowForUpdate(tx, userId);

    const user = await tx.users.findUnique({
      where: { id: userId },
      select: {
        id: true,
        is_active: true,
        is_super_admin: true,
        default_organization_id: true,
        mfa_enabled: true,
        mfa_secret_encrypted: true,
      },
    });
    if (!user || !user.is_active) throw new ApiError(401, 'المستخدم غير موجود أو غير مفعّل');
    if (user.mfa_enabled) throw new ApiError(409, 'المصادقة متعددة العوامل مفعّلة مسبقاً');
    if (!user.mfa_secret_encrypted) {
      throw new ApiError(400, 'يجب بدء إعداد المصادقة متعددة العوامل أولاً');
    }

    const secret = decryptSecret(user.mfa_secret_encrypted);
    if (!verifyTotpCode(secret, code)) {
      throw new ApiError(401, 'رمز التحقق غير صحيح أو منتهي الصلاحية', {
        code: 'MFA_INVALID_CODE',
      });
    }

    const now = new Date();
    await tx.users.update({
      where: { id: user.id },
      data: {
        mfa_enabled: true,
        mfa_enrolled_at: now,
        mfa_recovery_hashes: recoveryHashes,
        write_date: now,
      },
      select: { id: true },
    });

    if (currentSessionId) {
      await tx.user_sessions.updateMany({
        where: { id: currentSessionId, user_id: user.id, revoked_at: null },
        data: { mfa_verified_at: now },
      });
    }

    await tx.user_sessions.updateMany({
      where: {
        user_id: user.id,
        revoked_at: null,
        ...(currentSessionId ? { id: { not: currentSessionId } } : {}),
      },
      data: {
        revoked_at: now,
        revoked_by_user_id: user.id,
        revocation_reason: 'mfa_enrolled',
      },
    });

    await recordAuditEvent(tx, {
      organizationId: user.is_super_admin ? null : user.default_organization_id,
      actorUserId: user.id,
      action: 'auth.mfa.enrolled',
      entityType: 'user',
      entityId: user.id,
      metadata: {
        method: 'totp',
        ...(user.is_super_admin ? { source: 'platform' } : {}),
      },
    });
  });

  return { mfaEnabled: true, recoveryCodes };
};

interface MfaVerificationResult {
  method: 'totp' | 'recovery';
  isSuperAdmin: boolean;
  defaultOrganizationId: number | null;
}

const findMatchingRecoveryCodeIndex = (storedHashes: readonly string[], candidateCode: string): number => {
  const candidateHash = hashRecoveryCode(candidateCode);
  const candidateBuf = Buffer.from(candidateHash, 'utf8');
  let matchIndex = -1;

  for (let idx = 0; idx < storedHashes.length; idx += 1) {
    const storedBuf = Buffer.from(storedHashes[idx], 'utf8');
    if (storedBuf.length === candidateBuf.length && crypto.timingSafeEqual(storedBuf, candidateBuf)) {
      if (matchIndex === -1) {
        matchIndex = idx;
      }
    }
  }

  return matchIndex;
};

/**
 * Verifies a user's TOTP or one-time recovery code inside an active transaction.
 * Recovery codes remain evaluable when TOTP secret decryption is unavailable or fails,
 * and are consumed atomically with audit logging under row-level locking.
 */
export const verifyUserMfaCodeInTransaction = async (
  tx: DbClient,
  userId: number,
  candidateCode: unknown
): Promise<MfaVerificationResult> => {
  if (typeof candidateCode !== 'string' || !candidateCode.trim()) {
    throw new ApiError(401, 'رمز المصادقة متعددة العوامل مطلوب', {
      code: 'MFA_CODE_REQUIRED',
    });
  }

  const normalized = candidateCode.trim();
  await lockUserRowForUpdate(tx, userId);

  const user = await tx.users.findUnique({
    where: { id: userId },
    select: {
      id: true,
      is_active: true,
      is_super_admin: true,
      default_organization_id: true,
      mfa_enabled: true,
      mfa_secret_encrypted: true,
      mfa_recovery_hashes: true,
    },
  });
  if (!user || user.is_active === false) {
    throw new ApiError(401, 'المستخدم غير موجود أو غير مفعّل');
  }
  if (!user.mfa_enabled) {
    throw new ApiError(400, 'المصادقة متعددة العوامل غير مفعّلة لهذا الحساب');
  }

  const isSuperAdmin = Boolean(user.is_super_admin);
  const defaultOrganizationId = user.default_organization_id ?? null;

  let totpDecryptionError: unknown = null;
  if (typeof user.mfa_secret_encrypted === 'string' && user.mfa_secret_encrypted.length > 0) {
    try {
      const secret = decryptSecret(user.mfa_secret_encrypted);
      if (verifyTotpCode(secret, normalized)) {
        return { method: 'totp', isSuperAdmin, defaultOrganizationId };
      }
    } catch (error: unknown) {
      // Preserve error so TOTP attempts fail closed, while still allowing valid recovery codes.
      totpDecryptionError = error;
    }
  }

  const storedHashes = Array.isArray(user.mfa_recovery_hashes)
    ? user.mfa_recovery_hashes.filter((h): h is string => typeof h === 'string' && h.length > 0)
    : [];
  const matchIndex = findMatchingRecoveryCodeIndex(storedHashes, normalized);

  if (matchIndex !== -1) {
    const remaining = storedHashes.filter((_, idx) => idx !== matchIndex);
    const now = new Date();
    await tx.users.update({
      where: { id: user.id },
      data: { mfa_recovery_hashes: remaining, write_date: now },
      select: { id: true },
    });

    await recordAuditEvent(tx, {
      organizationId: isSuperAdmin ? null : defaultOrganizationId,
      actorUserId: user.id,
      action: 'auth.mfa.recovery_code_used',
      entityType: 'user',
      entityId: user.id,
      metadata: {
        method: 'recovery',
        remainingRecoveryCodes: remaining.length,
        totpDecryptionUnavailable: Boolean(totpDecryptionError || !user.mfa_secret_encrypted),
        ...(isSuperAdmin ? { source: 'platform' } : {}),
      },
    });

    return { method: 'recovery', isSuperAdmin, defaultOrganizationId };
  }

  const isSixDigitTotpCandidate = /^\d{6}$/.test(normalized);
  if (totpDecryptionError && (isSixDigitTotpCandidate || storedHashes.length === 0)) {
    throw totpDecryptionError;
  }
  if (!user.mfa_secret_encrypted && storedHashes.length === 0) {
    throw new ApiError(503, 'تعذر التحقق من المصادقة متعددة العوامل حالياً؛ يرجى التواصل مع مدير النظام لإعادة التعيين', {
      code: 'MFA_VERIFICATION_UNAVAILABLE',
    });
  }

  throw new ApiError(401, 'رمز المصادقة متعددة العوامل غير صحيح', {
    code: 'MFA_INVALID_CODE',
  });
};

export const verifyUserMfaCode = async (userId: number, candidateCode: unknown): Promise<{ method: 'totp' | 'recovery' }> => {
  const result = await prisma.$transaction((tx) => verifyUserMfaCodeInTransaction(tx, userId, candidateCode));
  return { method: result.method };
};

export const verifySessionStepUpMfa = async (
  userId: number,
  sessionId: string,
  candidateCode: unknown
): Promise<{ mfaVerifiedAt: Date; method: 'totp' | 'recovery' }> => {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new ApiError(401, 'الجلسة غير صالحة');
  }

  return prisma.$transaction(async (tx) => {
    const result = await verifyUserMfaCodeInTransaction(tx, userId, candidateCode);
    const now = new Date();
    const updated = await tx.user_sessions.updateMany({
      where: { id: sessionId, user_id: userId, revoked_at: null, expires_at: { gt: now } },
      data: { mfa_verified_at: now },
    });
    if (updated.count !== 1) {
      throw new ApiError(401, 'الجلسة غير صالحة أو منتهية');
    }

    await recordAuditEvent(tx, {
      organizationId: result.isSuperAdmin ? null : result.defaultOrganizationId,
      actorUserId: userId,
      action: 'auth.mfa.step_up_verified',
      entityType: 'user_session',
      entityId: userId,
      metadata: {
        method: result.method,
        ...(result.isSuperAdmin ? { source: 'platform' } : {}),
      },
    });

    return { mfaVerifiedAt: now, method: result.method };
  });
};

export const disableTotp = async (
  userId: number,
  currentPassword: string,
  candidateCode: unknown
): Promise<void> => {
  if (typeof currentPassword !== 'string' || !currentPassword) {
    throw new ApiError(401, 'كلمة المرور الحالية غير صحيحة');
  }

  const user = await prisma.users.findUnique({
    where: { id: userId },
    select: {
      id: true,
      password_hash: true,
      is_active: true,
      mfa_enabled: true,
    },
  });
  if (!user || !user.is_active) throw new ApiError(401, 'المستخدم غير موجود أو غير مفعّل');
  if (!user.mfa_enabled) throw new ApiError(400, 'المصادقة متعددة العوامل غير مفعّلة');

  const passwordValid = await bcrypt.compare(currentPassword, user.password_hash);
  if (!passwordValid) {
    throw new ApiError(401, 'كلمة المرور الحالية غير صحيحة');
  }

  await prisma.$transaction(async (tx) => {
    const verification = await verifyUserMfaCodeInTransaction(tx, user.id, candidateCode);
    const now = new Date();

    await tx.users.update({
      where: { id: user.id },
      data: {
        mfa_enabled: false,
        mfa_secret_encrypted: null,
        mfa_recovery_hashes: [],
        mfa_enrolled_at: null,
        write_date: now,
      },
      select: { id: true },
    });
    await revokeAllSessionsForUser(tx, user.id, user.id, 'mfa_disabled');
    await recordAuditEvent(tx, {
      organizationId: verification.isSuperAdmin ? null : verification.defaultOrganizationId,
      actorUserId: user.id,
      action: 'auth.mfa.disabled',
      entityType: 'user',
      entityId: user.id,
      metadata: {
        method: verification.method,
        ...(verification.isSuperAdmin ? { source: 'platform' } : {}),
      },
    });
  });
};

export const assertRecentMfaVerification = async (
  sessionId: string | null | undefined,
  userId: number,
  maxAgeMs: number = RECENT_MFA_WINDOW_MS
): Promise<Date> => {
  const user = await prisma.users.findUnique({
    where: { id: userId },
    select: { id: true, is_active: true, mfa_enabled: true },
  });
  if (!user || !user.is_active || !user.mfa_enabled) {
    throw new ApiError(403, 'يتطلب هذا الإجراء تفعيل المصادقة متعددة العوامل (MFA)', {
      code: 'MFA_ENROLLMENT_REQUIRED',
    });
  }
  if (!sessionId) {
    throw new ApiError(403, 'يتطلب هذا الإجراء التحقق الحديث من المصادقة متعددة العوامل', {
      code: 'MFA_STEP_UP_REQUIRED',
    });
  }

  const session = await prisma.user_sessions.findFirst({
    where: { id: sessionId, user_id: userId, revoked_at: null },
    select: { mfa_verified_at: true },
  });
  const now = Date.now();
  if (!session?.mfa_verified_at || now - session.mfa_verified_at.getTime() > maxAgeMs) {
    throw new ApiError(403, 'انتهت صلاحية التحقق الحديث من المصادقة متعددة العوامل؛ أعد التحقق خلال آخر 10 دقائق', {
      code: 'MFA_STEP_UP_REQUIRED',
    });
  }

  return session.mfa_verified_at;
};
