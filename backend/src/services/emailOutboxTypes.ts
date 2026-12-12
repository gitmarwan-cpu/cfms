import crypto from 'node:crypto';
import ApiError from '../utils/ApiError';
import type { EmailClass, EmailScope, TenantEmailPolicy, TenantNotificationCategory } from './emailPolicyService';

/**
 * Explicit lifecycle states for the Email Outbox.
 * Delivery semantics are AT-LEAST-ONCE; consumers and providers must treat
 * deliveries as potentially retried and use the idempotency key when supported.
 */
export type EmailOutboxStatus =
  | 'pending'
  | 'processing'
  | 'sent'
  | 'failed_retryable'
  | 'failed_terminal'
  | 'suppressed'
  | 'cancelled';

/**
 * Documented state transition table. Any transition not listed here is invalid
 * and must be rejected.
 */
export const EMAIL_OUTBOX_TRANSITIONS: Readonly<Record<EmailOutboxStatus, readonly EmailOutboxStatus[]>> = {
  pending: ['processing', 'suppressed', 'cancelled'],
  processing: ['sent', 'failed_retryable', 'failed_terminal', 'suppressed', 'cancelled', 'pending'],
  failed_retryable: ['processing', 'suppressed', 'cancelled', 'failed_terminal'],
  sent: [],
  failed_terminal: [],
  suppressed: [],
  cancelled: [],
};

export const isValidOutboxTransition = (
  from: EmailOutboxStatus,
  to: EmailOutboxStatus
): boolean => EMAIL_OUTBOX_TRANSITIONS[from].includes(to);

export const assertValidOutboxTransition = (
  from: EmailOutboxStatus,
  to: EmailOutboxStatus
): void => {
  if (!isValidOutboxTransition(from, to)) {
    throw new ApiError(409, `انتقال حالة صندوق البريد غير صالح من ${from} إلى ${to}`, {
      code: 'INVALID_OUTBOX_TRANSITION',
      from,
      to,
    });
  }
};

export type OutboxTemplateVariableValue = string | number | boolean | null;

export interface EmailOutboxPayload {
  templateKey: string;
  variables: Record<string, OutboxTemplateVariableValue>;
  language?: 'ar' | 'en';
  timezone?: string;
}

const FORBIDDEN_PAYLOAD_KEYS = new Set([
  'body',
  'html',
  'text',
  'renderedbody',
  'rendered_body',
  'reseturl',
  'reset_url',
  'resetlink',
  'reset_link',
  'token',
  'secret',
  'password',
  'credentials',
  'complaintdetails',
  'complaint_details',
  'notes',
  'attachments',
  'attachment',
]);

const SAFE_TEMPLATE_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{1,99}$/;

export const OUTBOX_TEMPLATE_VARIABLE_ALLOWLISTS: Readonly<Record<string, ReadonlySet<string>>> = {
  'security.mfa_notice': new Set(['event', 'occurredAt']),
  'security.account_invitation': new Set(['organizationName', 'inviteUrl', 'expiresAt']),
};

const assertNoForbiddenKeysRecursive = (value: unknown, depth = 0): void => {
  if (depth > 8 || value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoForbiddenKeysRecursive(item, depth + 1);
    }
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_PAYLOAD_KEYS.has(key.trim().toLowerCase())) {
      throw new ApiError(422, `حقل غير مسموح بتخزينه في صندوق البريد: ${key}`, {
        code: 'FORBIDDEN_OUTBOX_PAYLOAD_FIELD',
      });
    }
    assertNoForbiddenKeysRecursive(nested, depth + 1);
  }
};

/**
 * Validates that outbox payloads store only a registered template key and
 * allowlisted minimal non-secret variables (recursive check) — never rendered
 * bodies, reset links, tokens, credentials, complaint details, notes, or attachments.
 */
export const validateOutboxPayload = (payload: EmailOutboxPayload): EmailOutboxPayload => {
  if (!payload || typeof payload !== 'object') {
    throw new ApiError(422, 'حمولة صندوق البريد غير صالحة');
  }

  const templateKey = typeof payload.templateKey === 'string' ? payload.templateKey.trim() : '';
  if (!SAFE_TEMPLATE_KEY_PATTERN.test(templateKey)) {
    throw new ApiError(422, 'مفتاح قالب البريد غير صالح', {
      code: 'INVALID_OUTBOX_TEMPLATE_KEY',
    });
  }

  if (templateKey === 'security.password_reset') {
    throw new ApiError(422, 'مسار إعادة تعيين كلمة المرور يعمل بالإرسال المباشر في هذه المرحلة', {
      code: 'PASSWORD_RESET_OUTBOX_DISABLED',
    });
  }

  if (!payload.variables || typeof payload.variables !== 'object' || Array.isArray(payload.variables)) {
    throw new ApiError(422, 'متغيرات قالب البريد غير صالحة');
  }

  assertNoForbiddenKeysRecursive(payload.variables);

  const allowlist = OUTBOX_TEMPLATE_VARIABLE_ALLOWLISTS[templateKey];
  if (!allowlist) {
    throw new ApiError(422, `قالب صندوق البريد غير مسموح به: ${templateKey}`, {
      code: 'UNKNOWN_OUTBOX_TEMPLATE_KEY',
    });
  }

  const sanitizedVariables: Record<string, OutboxTemplateVariableValue> = {};
  for (const [key, value] of Object.entries(payload.variables)) {
    const normalizedKey = key.trim().toLowerCase();
    if (FORBIDDEN_PAYLOAD_KEYS.has(normalizedKey)) {
      throw new ApiError(422, `حقل غير مسموح بتخزينه في صندوق البريد: ${key}`, {
        code: 'FORBIDDEN_OUTBOX_PAYLOAD_FIELD',
      });
    }
    if (!allowlist.has(key)) {
      throw new ApiError(422, `متغير غير مدرج في القائمة المسموحة للقالب: ${key}`, {
        code: 'DISALLOWED_OUTBOX_TEMPLATE_VARIABLE',
      });
    }
    if (
      value !== null &&
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    ) {
      throw new ApiError(422, `قيمة متغير غير مسموحة في صندوق البريد للحقل: ${key}`, {
        code: 'INVALID_OUTBOX_VARIABLE_VALUE',
      });
    }
    sanitizedVariables[key] = value;
  }

  return {
    templateKey,
    variables: sanitizedVariables,
    ...(payload.language ? { language: payload.language } : {}),
    ...(payload.timezone ? { timezone: payload.timezone } : {}),
  };
};

export const computePayloadFingerprint = (payload: EmailOutboxPayload): string => {
  const sortedVariables = Object.keys(payload.variables)
    .sort()
    .reduce<Record<string, OutboxTemplateVariableValue>>((acc, key) => {
      acc[key] = payload.variables[key];
      return acc;
    }, {});

  const canonical = JSON.stringify({
    templateKey: payload.templateKey,
    variables: sortedVariables,
    language: payload.language ?? null,
    timezone: payload.timezone ?? null,
  });

  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
};

/**
 * Default per-class Time-To-Live (TTL). Expired messages are never sent and
 * transition to `cancelled` with reason code `TTL_EXPIRED`.
 */
export const DEFAULT_OUTBOX_TTL_MS: Readonly<Record<EmailClass, number>> = {
  security: 24 * 60 * 60 * 1000,
  notification: 72 * 60 * 60 * 1000,
};

export const MIN_OUTBOX_PII_RETENTION_DAYS = 1;
export const DEFAULT_OUTBOX_PII_RETENTION_DAYS = 30;
export const MAX_OUTBOX_PII_RETENTION_DAYS = 365;
export const DEFAULT_OUTBOX_PURGE_BATCH_SIZE = 100;
export const MAX_OUTBOX_PURGE_BATCH_SIZE = 500;

export interface RetryPolicyConfig {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterRatio: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicyConfig = {
  maxAttempts: 5,
  baseDelayMs: 30_000,
  maxDelayMs: 3_600_000,
  jitterRatio: 0.2,
};

/**
 * Computes bounded exponential backoff with jitter.
 * Uses an injectable `randomFn` for deterministic unit testing.
 */
export const computeRetryBackoffMs = (
  attempt: number,
  config: RetryPolicyConfig = DEFAULT_RETRY_POLICY,
  randomFn: () => number = Math.random
): number => {
  const safeAttempt = Math.max(1, attempt);
  const exponential = config.baseDelayMs * Math.pow(2, safeAttempt - 1);
  const capped = Math.min(config.maxDelayMs, exponential);
  const jitterRange = capped * Math.max(0, Math.min(1, config.jitterRatio));
  const jitterOffset = (randomFn() * 2 - 1) * jitterRange;
  return Math.max(0, Math.round(Math.min(config.maxDelayMs, capped + jitterOffset)));
};

export type OutboxErrorClassification = 'transient' | 'permanent';

export interface ClassifiedOutboxError {
  classification: OutboxErrorClassification;
  reasonCode: string;
  isConfirmedHardBounce: boolean;
  smtpEnhancedCode?: string;
}

const PERMANENT_ERROR_CODES = new Set([
  'EENVELOPE',
  'EINVALIDRECIPIENT',
  'HARD_BOUNCE',
  'INVALID_RECIPIENT',
]);

const TRANSIENT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ETIME',
  'ECONNREFUSED',
  'ECONNECTION',
  'ESOCKET',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNRESET',
]);

const HARD_BOUNCE_51X_PATTERN = /\b(5\.1\.\d{1,3})\b/;

/**
 * Classifies delivery errors into transient (retryable) vs permanent (terminal).
 *
 * Confirmed hard-bounce evidence (`isConfirmedHardBounce`) is restricted strictly
 * to permanent recipient rejections in the RFC 3463 `5.1.x` enhanced status class.
 * Generic 5xx errors (e.g., 550 5.7.1 policy/spam, 552 5.2.2 size, 500/503) do NOT
 * classify as confirmed hard bounces.
 */
export const classifyOutboxError = (error: unknown): ClassifiedOutboxError => {
  const errObj = error as {
    statusCode?: number;
    code?: string;
    responseCode?: number;
    response?: string;
    enhancedStatusCode?: string;
    message?: string;
    details?: { code?: string; responseCode?: number; smtpEnhancedCode?: string };
  } | null;
  const code = String(errObj?.code ?? errObj?.details?.code ?? '').toUpperCase();
  const statusCode = Number(errObj?.statusCode ?? 0);
  const responseCode = Number(errObj?.responseCode ?? errObj?.details?.responseCode ?? 0);
  const message = String(errObj?.message ?? '').toLowerCase();

  const candidateEnhanced = String(
    errObj?.details?.smtpEnhancedCode ??
      errObj?.enhancedStatusCode ??
      `${errObj?.response ?? ''} ${errObj?.message ?? ''}`
  );
  const enhanced51xMatch = candidateEnhanced.match(HARD_BOUNCE_51X_PATTERN);
  const isPermanentSmtp5xx = responseCode >= 500 && responseCode < 600;
  const isConfirmedHardBounce = Boolean(
    enhanced51xMatch &&
      (isPermanentSmtp5xx ||
        responseCode === 0 ||
        PERMANENT_ERROR_CODES.has(code))
  );
  const smtpEnhancedCode = isConfirmedHardBounce ? enhanced51xMatch![1] : undefined;

  if (
    isConfirmedHardBounce ||
    PERMANENT_ERROR_CODES.has(code) ||
    statusCode === 400 ||
    statusCode === 401 ||
    statusCode === 403 ||
    statusCode === 404 ||
    statusCode === 422 ||
    isPermanentSmtp5xx ||
    message.includes('invalid address') ||
    message.includes('hard bounce') ||
    message.includes('user unknown') ||
    message.includes('mailbox unavailable') ||
    message.includes('envelope rejected')
  ) {
    return {
      classification: 'permanent',
      reasonCode: isConfirmedHardBounce
        ? `HARD_BOUNCE_${smtpEnhancedCode!.replace(/\./g, '_')}`
        : code || (responseCode ? `SMTP_${responseCode}` : 'PERMANENT_DELIVERY_FAILURE'),
      isConfirmedHardBounce,
      ...(smtpEnhancedCode ? { smtpEnhancedCode } : {}),
    };
  }

  if (TRANSIENT_ERROR_CODES.has(code) || (responseCode >= 400 && responseCode < 500)) {
    return {
      classification: 'transient',
      reasonCode: code || (responseCode ? `SMTP_${responseCode}` : 'TRANSIENT_DELIVERY_FAILURE'),
      isConfirmedHardBounce: false,
    };
  }

  return {
    classification: 'transient',
    reasonCode: code || 'TRANSIENT_DELIVERY_FAILURE',
    isConfirmedHardBounce: false,
  };
};

export interface OutboxClock {
  now: () => Date;
}

export const SYSTEM_CLOCK: OutboxClock = {
  now: () => new Date(),
};

export interface EmailOutboxRecord {
  id: string;
  scope: EmailScope;
  messageClass: EmailClass;
  organizationId: number | null;
  category?: TenantNotificationCategory;
  recipientEmail: string;
  recipientUserId: number | null;
  recipientType: 'user' | 'beneficiary';
  beneficiaryConsent?: boolean;
  tenantPolicy?: Partial<TenantEmailPolicy> | null;
  allowedReplyToDomains?: readonly string[];
  eventType: string;
  entityId: number | string | null;
  idempotencyKey: string;
  payloadFingerprint: string;
  payload: EmailOutboxPayload;
  status: EmailOutboxStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: Date;
  expiresAt: Date;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  lastErrorCode: string | null;
  reasonCode: string | null;
  providerMessageId: string | null;
  adminAlert?: boolean;
  piiPurgedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EnqueueEmailOutboxInput {
  scope: EmailScope;
  messageClass: EmailClass;
  organizationId: number | null;
  category?: TenantNotificationCategory;
  recipientEmail: string;
  recipientUserId?: number | null;
  recipientType?: 'user' | 'beneficiary';
  beneficiaryConsent?: boolean;
  tenantPolicy?: Partial<TenantEmailPolicy> | null;
  allowedReplyToDomains?: readonly string[];
  eventType: string;
  entityId?: number | string | null;
  idempotencyKey: string;
  payloadFingerprint: string;
  payload: EmailOutboxPayload;
  maxAttempts: number;
  expiresAt: Date;
}

export interface EnqueueEmailOutboxResult {
  created: boolean;
  duplicate: boolean;
  record: EmailOutboxRecord;
}

/**
 * Port (Repository Interface) for the Email Outbox.
 *
 * Delivery Semantics & Unavoidable Duplicate-Send Window:
 * - Semantics are AT-LEAST-ONCE (never claim exactly-once).
 * - If a worker completes SMTP transmission right before or after its lease expires
 *   and fails before `markSent` commits, `recoverExpiredLeases` allows another
 *   worker to claim and re-send the message. Providers must treat deliveries as
 *   potentially duplicated (passing `X-Idempotency-Key` when supported mitigates
 *   downstream duplicates where honored).
 *
 * Lease Contract:
 * - `claimNextBatch` must atomically select eligible records (`pending` or
 *   `failed_retryable` with `nextAttemptAt <= now`), assign `status='processing'`,
 *   `leaseOwner=workerId`, `leaseExpiresAt=now + leaseDurationMs`, and increment
 *   `attempts`.
 * - `recoverExpiredLeases` must transition `processing` records whose
 *   `leaseExpiresAt <= now` back to `pending` so another worker can claim them.
 * - Note: The test-only in-memory adapter cannot prove cross-process atomicity;
 *   production durability and multi-worker safety require a PostgreSQL adapter
 *   using row-level locking (`SELECT ... FOR UPDATE SKIP LOCKED`) and a unique
 *   idempotency constraint on `(scope, organization_id, idempotency_key)`.
 */
export interface EmailOutboxRepository {
  readonly isInMemoryTestOnly: boolean;
  enqueue(input: EnqueueEmailOutboxInput, now: Date): Promise<EnqueueEmailOutboxResult>;
  getById(id: string): Promise<EmailOutboxRecord | null>;
  recoverExpiredLeases(input: { now: Date }): Promise<number>;
  claimNextBatch(input: {
    now: Date;
    limit: number;
    leaseDurationMs: number;
    workerId: string;
  }): Promise<EmailOutboxRecord[]>;
  markSent(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    messageId?: string;
  }): Promise<EmailOutboxRecord>;
  markRetryableFailure(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    nextAttemptAt: Date;
    reasonCode: string;
  }): Promise<EmailOutboxRecord>;
  markTerminalFailure(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    reasonCode: string;
  }): Promise<EmailOutboxRecord>;
  markSuppressed(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    reasonCode: string;
  }): Promise<EmailOutboxRecord>;
  markCancelled(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    reasonCode: string;
  }): Promise<EmailOutboxRecord>;
  transitionStatus(input: {
    id: string;
    to: EmailOutboxStatus;
    now: Date;
    reasonCode?: string;
  }): Promise<EmailOutboxRecord>;
  recordConfirmedHardBounce?(input: {
    outboxId: string;
    recipientEmail?: string;
    smtpCode: string;
    reasonCode: string;
    now: Date;
  }): Promise<RecordBounceResult>;
  lookupAndMigrateSuppression?(input: {
    scope: EmailScope;
    organizationId: number | null;
    messageClass: EmailClass;
    recipientEmail: string;
    now: Date;
  }): Promise<SuppressionLookupResult>;
  purgePiiBatch?(input: {
    now: Date;
    retentionDays?: number;
    batchSize?: number;
  }): Promise<OutboxPiiPurgeResult>;
  deactivateExpiredSuppressionsBatch?(input: {
    now: Date;
    batchSize?: number;
  }): Promise<number>;
  getLogicalSuppressionStats?(input?: {
    scope?: EmailScope;
    organizationId?: number | null;
    now?: Date;
  }): Promise<LogicalSuppressionStats>;
  offboardOrganizationEmailData?(input: {
    organizationId: number;
    mode: EmailOffboardingMode;
    actorUserId: number | null;
    now: Date;
  }): Promise<OrganizationOffboardingEmailResult>;
}

export type EmailOffboardingMode = 'cancel_only' | 'cancel_and_purge_pii';

export interface OrganizationOffboardingEmailResult {
  cancelledPendingCount: number;
  activeProcessingCount: number;
  deactivatedSuppressionsCount: number;
  purgedTerminalPiiCount: number;
}

export interface OutboxPiiPurgeResult {
  purgedCount: number;
  oldestPurgedCreatedAt: Date | null;
  newestPurgedCreatedAt: Date | null;
  cutoffAt: Date;
}

export interface LogicalSuppressionStats {
  logicalRecipientCount: number;
  activeRowCount: number;
}

export interface RecordBounceResult {
  recorded: boolean;
  duplicate: boolean;
  notificationSuppressed: boolean;
  securitySuppressed: boolean;
  adminAlertTriggered: boolean;
  bounceCount30d: number;
}

export interface SuppressionLookupResult {
  suppressed: boolean;
  reasonCode: string | null;
  adminAlert: boolean;
  matchedVersion: number | null;
  migratedToCurrent: boolean;
}
