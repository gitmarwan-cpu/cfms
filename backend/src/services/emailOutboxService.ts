import ApiError from '../utils/ApiError';
import {
  accountInvitationEmailTemplate,
  mfaSecurityEmailTemplate,
  type RenderedEmailTemplate,
} from '../utils/emailTemplates';
import {
  buildEmailIdempotencyKey,
  type EmailClass,
  type EmailScope,
  type TenantEmailPolicy,
  type TenantNotificationCategory,
} from './emailPolicyService';
import { validateRecipientEmail } from './emailService';
import {
  computePayloadFingerprint,
  DEFAULT_OUTBOX_PII_RETENTION_DAYS,
  DEFAULT_OUTBOX_PURGE_BATCH_SIZE,
  DEFAULT_OUTBOX_TTL_MS,
  DEFAULT_RETRY_POLICY,
  MAX_OUTBOX_PII_RETENTION_DAYS,
  MAX_OUTBOX_PURGE_BATCH_SIZE,
  MIN_OUTBOX_PII_RETENTION_DAYS,
  SYSTEM_CLOCK,
  validateOutboxPayload,
  type EmailOutboxPayload,
  type EmailOutboxRepository,
  type EmailOffboardingMode,
  type EnqueueEmailOutboxResult,
  type OrganizationOffboardingEmailResult,
  type OutboxClock,
  type OutboxPiiPurgeResult,
} from './emailOutboxTypes';

export interface EnqueueOutboxEmailInput {
  scope: EmailScope;
  messageClass: EmailClass;
  organizationId?: number | null;
  category?: TenantNotificationCategory;
  recipientEmail: string;
  recipientUserId?: number | null;
  recipientType?: 'user' | 'beneficiary';
  beneficiaryConsent?: boolean;
  tenantPolicy?: Partial<TenantEmailPolicy> | null;
  allowedReplyToDomains?: readonly string[];
  eventType: string;
  entityId?: number | string | null;
  idempotencyKey?: string;
  payload: EmailOutboxPayload;
  ttlMs?: number;
  maxAttempts?: number;
}

const assertPiiFreeIdempotencyKey = (key: string, recipientEmail: string): string => {
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > 200) {
    throw new ApiError(422, 'مفتاح التكرار غير صالح', {
      code: 'INVALID_OUTBOX_IDEMPOTENCY_KEY',
    });
  }
  const lower = trimmed.toLowerCase();
  if (lower.includes('@') || lower.includes(recipientEmail.trim().toLowerCase())) {
    throw new ApiError(422, 'يجب ألا يحتوي مفتاح التكرار على بيانات شخصية', {
      code: 'PII_IN_IDEMPOTENCY_KEY',
    });
  }
  return trimmed;
};

/**
 * Enqueues an email into the Outbox repository.
 *
 * - Delivery semantics: AT-LEAST-ONCE (never claim exactly-once).
 * - Enforces payload hygiene (template key + minimal non-secret variables only).
 * - Enforces PII-free idempotency keys unique per (scope, organization_id, key).
 * - Note: Password reset remains on its direct-send path in Phase 2.
 */
export const enqueueOutboxEmail = async (
  repository: EmailOutboxRepository,
  input: EnqueueOutboxEmailInput,
  options: { clock?: OutboxClock } = {}
): Promise<EnqueueEmailOutboxResult> => {
  const clock = options.clock ?? SYSTEM_CLOCK;
  const now = clock.now();
  const recipientEmail = validateRecipientEmail(input.recipientEmail);

  let organizationId: number | null = null;
  if (input.scope === 'tenant') {
    const parsedOrg = Number(input.organizationId);
    if (!Number.isSafeInteger(parsedOrg) || parsedOrg <= 0) {
      throw new ApiError(422, 'معرّف المؤسسة إلزامي لرسائل البريد على مستوى المؤسسة', {
        code: 'TENANT_ORGANIZATION_ID_REQUIRED',
      });
    }
    organizationId = parsedOrg;
  }

  const payload = validateOutboxPayload(input.payload);
  if (payload.templateKey === 'security.password_reset') {
    throw new ApiError(422, 'مسار إعادة تعيين كلمة المرور يعمل بالإرسال المباشر في هذه المرحلة', {
      code: 'PASSWORD_RESET_OUTBOX_DISABLED',
    });
  }

  const rawKey =
    input.idempotencyKey ??
    buildEmailIdempotencyKey({
      scope: input.scope,
      messageClass: input.messageClass,
      eventType: input.eventType,
      organizationId,
      entityId: input.entityId,
      recipientUserId: input.recipientUserId,
      recipientIdentifier: recipientEmail,
    });
  const idempotencyKey = assertPiiFreeIdempotencyKey(rawKey, recipientEmail);
  const payloadFingerprint = computePayloadFingerprint(payload);

  const ttlMs = input.ttlMs ?? DEFAULT_OUTBOX_TTL_MS[input.messageClass];
  const expiresAt = new Date(now.getTime() + Math.max(1, ttlMs));
  const maxAttempts = Math.max(1, input.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts);

  return repository.enqueue(
    {
      scope: input.scope,
      messageClass: input.messageClass,
      organizationId,
      category: input.category,
      recipientEmail,
      recipientUserId: input.recipientUserId ?? null,
      recipientType: input.recipientType ?? 'user',
      beneficiaryConsent: input.beneficiaryConsent,
      tenantPolicy: input.tenantPolicy,
      allowedReplyToDomains: input.allowedReplyToDomains,
      eventType: input.eventType,
      entityId: input.entityId ?? null,
      idempotencyKey,
      payloadFingerprint,
      payload,
      maxAttempts,
      expiresAt,
    },
    now
  );
};

/**
 * Renders a registered Outbox template key from minimal non-secret variables.
 */
export const renderOutboxTemplate = (payload: EmailOutboxPayload): RenderedEmailTemplate => {
  const locale = {
    language: payload.language,
    timezone: payload.timezone,
  };

  switch (payload.templateKey) {
    case 'security.mfa_notice': {
      const event = String(payload.variables.event ?? 'enrolled') as
        | 'enrolled'
        | 'disabled'
        | 'admin_reset'
        | 'recovery_used';
      return mfaSecurityEmailTemplate.render(
        {
          event,
          occurredAt: (payload.variables.occurredAt ?? new Date().toISOString()) as string | number,
        },
        locale
      );
    }
    case 'security.account_invitation': {
      return accountInvitationEmailTemplate.render(
        {
          organizationName: String(payload.variables.organizationName ?? ''),
          inviteUrl: String(payload.variables.inviteUrl ?? ''),
          expiresAt: payload.variables.expiresAt as string | number | null | undefined,
        },
        locale
      );
    }
    default:
      throw new ApiError(422, `قالب صندوق البريد غير معروف: ${payload.templateKey}`, {
        code: 'UNKNOWN_OUTBOX_TEMPLATE_KEY',
      });
  }
};

/**
 * Bounded batch PII purge for terminal outbox rows.
 * Enforces retentionDays in [1, 365] and batchSize in [1, 500].
 */
export const purgeExpiredOutboxPii = async (
  repository: EmailOutboxRepository,
  options: {
    retentionDays?: number;
    batchSize?: number;
    clock?: OutboxClock;
  } = {}
): Promise<OutboxPiiPurgeResult> => {
  if (!repository.purgePiiBatch) {
    throw new ApiError(501, 'مستودع صندوق البريد لا يدعم التطهير المرحلي للبيانات الشخصية');
  }
  const retentionDays = options.retentionDays ?? DEFAULT_OUTBOX_PII_RETENTION_DAYS;
  if (
    !Number.isInteger(retentionDays) ||
    retentionDays < MIN_OUTBOX_PII_RETENTION_DAYS ||
    retentionDays > MAX_OUTBOX_PII_RETENTION_DAYS
  ) {
    throw new ApiError(
      422,
      `مدة الاحتفاظ بالبيانات الشخصية يجب أن تكون بين ${MIN_OUTBOX_PII_RETENTION_DAYS} و ${MAX_OUTBOX_PII_RETENTION_DAYS} يوماً`,
      { code: 'INVALID_PII_RETENTION_DAYS' }
    );
  }
  const rawBatchSize = options.batchSize ?? DEFAULT_OUTBOX_PURGE_BATCH_SIZE;
  if (!Number.isInteger(rawBatchSize) || rawBatchSize < 1 || rawBatchSize > MAX_OUTBOX_PURGE_BATCH_SIZE) {
    throw new ApiError(
      422,
      `حجم دفعة التطهير يجب أن يكون بين 1 و ${MAX_OUTBOX_PURGE_BATCH_SIZE}`,
      { code: 'INVALID_PII_PURGE_BATCH_SIZE' }
    );
  }
  const clock = options.clock ?? SYSTEM_CLOCK;
  return repository.purgePiiBatch({
    now: clock.now(),
    retentionDays,
    batchSize: rawBatchSize,
  });
};

/**
 * Bounded batch deactivation of expired email suppressions (never touches permanent hard_bounce rows).
 */
export const deactivateExpiredSuppressions = async (
  repository: EmailOutboxRepository,
  options: {
    batchSize?: number;
    clock?: OutboxClock;
  } = {}
): Promise<number> => {
  if (!repository.deactivateExpiredSuppressionsBatch) {
    throw new ApiError(501, 'مستودع صندوق البريد لا يدعم تعطيل قوائم الحجب المنتهية');
  }
  const rawBatchSize = options.batchSize ?? DEFAULT_OUTBOX_PURGE_BATCH_SIZE;
  if (!Number.isInteger(rawBatchSize) || rawBatchSize < 1 || rawBatchSize > MAX_OUTBOX_PURGE_BATCH_SIZE) {
    throw new ApiError(
      422,
      `حجم دفعة تعطيل الحجب يجب أن يكون بين 1 و ${MAX_OUTBOX_PURGE_BATCH_SIZE}`,
      { code: 'INVALID_SUPPRESSION_BATCH_SIZE' }
    );
  }
  const clock = options.clock ?? SYSTEM_CLOCK;
  return repository.deactivateExpiredSuppressionsBatch({
    now: clock.now(),
    batchSize: rawBatchSize,
  });
};

/**
 * Safely offboards an organization's email-outbox data lifecycle.
 * Strictly scoped to `scope = 'tenant'` for the target `organizationId`.
 */
export const offboardOrganizationEmailData = async (
  repository: EmailOutboxRepository,
  input: {
    organizationId: number;
    mode?: EmailOffboardingMode;
    actorUserId?: number | null;
    clock?: OutboxClock;
  }
): Promise<OrganizationOffboardingEmailResult> => {
  if (!repository.offboardOrganizationEmailData) {
    throw new ApiError(501, 'مستودع صندوق البريد لا يدعم إنهاء بيانات البريد للمؤسسة');
  }
  const organizationId = Number(input.organizationId);
  if (!Number.isSafeInteger(organizationId) || organizationId <= 0) {
    throw new ApiError(422, 'معرّف المؤسسة غير صالح', {
      code: 'INVALID_ORGANIZATION_ID',
    });
  }
  const mode: EmailOffboardingMode = input.mode ?? 'cancel_and_purge_pii';
  if (mode !== 'cancel_only' && mode !== 'cancel_and_purge_pii') {
    throw new ApiError(422, 'وضع إنهاء بيانات البريد للمؤسسة غير صالح', {
      code: 'INVALID_OFFBOARDING_MODE',
    });
  }
  const clock = input.clock ?? SYSTEM_CLOCK;
  return repository.offboardOrganizationEmailData({
    organizationId,
    mode,
    actorUserId: input.actorUserId ?? null,
    now: clock.now(),
  });
};
