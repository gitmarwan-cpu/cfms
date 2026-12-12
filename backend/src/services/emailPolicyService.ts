import crypto from 'node:crypto';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { sanitizeHeaderText } from '../utils/emailTemplates';

export type EmailScope = 'platform' | 'tenant';
export type EmailClass = 'security' | 'notification';

export type TenantNotificationCategory =
  | 'complaint_acknowledgement'
  | 'complaint_status_change'
  | 'complaint_assignment'
  | 'sla_alert'
  | 'escalation';

export interface TenantEmailPolicy {
  enabled: boolean;
  categories: Record<TenantNotificationCategory, boolean>;
  escalationRules: {
    notifyAssignee: boolean;
    notifyEscalationTarget: boolean;
    notifyPolicyRecipients: boolean;
  };
  branding: {
    displayName: string | null;
    replyTo: string | null;
  };
  templateCustomization: {
    footerNote: string | null;
    supportContactLabel: string | null;
  };
  beneficiaryNotifications: {
    enabled: boolean;
    consentRequired: boolean;
    allowedFields: readonly ['referenceCode', 'status'];
  };
}

export const DEFAULT_TENANT_EMAIL_POLICY: TenantEmailPolicy = {
  enabled: true,
  categories: {
    complaint_acknowledgement: true,
    complaint_status_change: true,
    complaint_assignment: true,
    sla_alert: true,
    escalation: true,
  },
  escalationRules: {
    notifyAssignee: true,
    notifyEscalationTarget: true,
    notifyPolicyRecipients: true,
  },
  branding: {
    displayName: null,
    replyTo: null,
  },
  templateCustomization: {
    footerNote: null,
    supportContactLabel: null,
  },
  beneficiaryNotifications: {
    enabled: false,
    consentRequired: true,
    allowedFields: ['referenceCode', 'status'],
  },
};

const SAFE_EMAIL_PATTERN = /^[^\s@<>(),;:"'\\]+@[^\s@<>(),;:"'\\]+\.[^\s@<>(),;:"'\\]{2,}$/;

const toPositiveInt = (value: unknown): number | null => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

export const isEmailKillSwitchActive = (): boolean => {
  const raw = (process.env.EMAIL_GLOBAL_KILL_SWITCH ?? process.env.DISABLE_ALL_EMAILS ?? '').trim().toLowerCase();
  return raw === 'true' || raw === '1';
};

export const getAllowedReplyToDomains = (explicitDomains?: readonly string[]): string[] => {
  const source = explicitDomains
    ? [...explicitDomains]
    : (process.env.EMAIL_ALLOWED_REPLY_TO_DOMAINS ?? '')
        .split(',')
        .map((d) => d.trim().toLowerCase())
        .filter(Boolean);
  return [...new Set(source.map((d) => d.toLowerCase()))];
};

/**
 * Validates and sanitizes a Reply-To address against header injection and the
 * platform-configured allowed-domain list.
 */
export const validateReplyToEmail = (
  replyTo: unknown,
  allowedDomains?: readonly string[]
): string => {
  if (typeof replyTo !== 'string' || /[\r\n\0\t]/.test(replyTo)) {
    throw new ApiError(422, 'عنوان Reply-To غير صالح');
  }
  const trimmed = replyTo.trim();
  if (!trimmed || trimmed.length > 254 || !SAFE_EMAIL_PATTERN.test(trimmed)) {
    throw new ApiError(422, 'عنوان Reply-To غير صالح');
  }
  const domain = trimmed.split('@')[1]?.toLowerCase() ?? '';
  const allowList = getAllowedReplyToDomains(allowedDomains);
  if (allowList.length === 0 || !allowList.includes(domain)) {
    throw new ApiError(403, 'نطاق عنوان Reply-To غير مسموح به ضمن سياسة المنصة', {
      code: 'EMAIL_REPLY_TO_DOMAIN_FORBIDDEN',
    });
  }
  return trimmed;
};

const sanitizeOptionalPlainText = (value: unknown, maxLength: number): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return null;
  const cleaned = sanitizeHeaderText(value).replace(/["\\<>]/g, '');
  if (!cleaned) return null;
  return cleaned.slice(0, maxLength);
};

export const normalizeTenantEmailPolicy = (
  rawPolicy?: Partial<TenantEmailPolicy> | null,
  options: { allowedReplyToDomains?: readonly string[] } = {}
): TenantEmailPolicy => {
  const raw = rawPolicy && typeof rawPolicy === 'object' ? rawPolicy : {};
  const rawReplyTo = raw.branding?.replyTo;
  const validatedReplyTo = rawReplyTo
    ? validateReplyToEmail(rawReplyTo, options.allowedReplyToDomains)
    : null;

  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_TENANT_EMAIL_POLICY.enabled,
    categories: {
      complaint_acknowledgement:
        raw.categories?.complaint_acknowledgement ?? DEFAULT_TENANT_EMAIL_POLICY.categories.complaint_acknowledgement,
      complaint_status_change:
        raw.categories?.complaint_status_change ?? DEFAULT_TENANT_EMAIL_POLICY.categories.complaint_status_change,
      complaint_assignment:
        raw.categories?.complaint_assignment ?? DEFAULT_TENANT_EMAIL_POLICY.categories.complaint_assignment,
      sla_alert:
        raw.categories?.sla_alert ?? DEFAULT_TENANT_EMAIL_POLICY.categories.sla_alert,
      escalation:
        raw.categories?.escalation ?? DEFAULT_TENANT_EMAIL_POLICY.categories.escalation,
    },
    escalationRules: {
      notifyAssignee:
        raw.escalationRules?.notifyAssignee ?? DEFAULT_TENANT_EMAIL_POLICY.escalationRules.notifyAssignee,
      notifyEscalationTarget:
        raw.escalationRules?.notifyEscalationTarget ?? DEFAULT_TENANT_EMAIL_POLICY.escalationRules.notifyEscalationTarget,
      notifyPolicyRecipients:
        raw.escalationRules?.notifyPolicyRecipients ?? DEFAULT_TENANT_EMAIL_POLICY.escalationRules.notifyPolicyRecipients,
    },
    branding: {
      displayName: sanitizeOptionalPlainText(raw.branding?.displayName, 100),
      replyTo: validatedReplyTo,
    },
    templateCustomization: {
      footerNote: sanitizeOptionalPlainText(raw.templateCustomization?.footerNote, 200),
      supportContactLabel: sanitizeOptionalPlainText(raw.templateCustomization?.supportContactLabel, 120),
    },
    beneficiaryNotifications: {
      enabled: raw.beneficiaryNotifications?.enabled === true,
      consentRequired: true,
      allowedFields: ['referenceCode', 'status'],
    },
  };
};

export interface EmailPolicyEvaluationInput {
  scope: EmailScope;
  messageClass: EmailClass;
  organizationId?: number | null;
  category?: TenantNotificationCategory;
  recipientType?: 'user' | 'beneficiary';
  beneficiaryConsent?: boolean;
  tenantPolicy?: Partial<TenantEmailPolicy> | null;
  allowedReplyToDomains?: readonly string[];
}

export interface EmailPolicyEvaluationResult {
  allowed: boolean;
  status: 'allowed' | 'blocked_kill_switch' | 'blocked_tenant_policy' | 'blocked_consent_missing';
  reason?: string;
  normalizedTenantPolicy?: TenantEmailPolicy;
}

export const evaluateEmailPolicy = (input: EmailPolicyEvaluationInput): EmailPolicyEvaluationResult => {
  if (isEmailKillSwitchActive()) {
    return {
      allowed: false,
      status: 'blocked_kill_switch',
      reason: 'EMAIL_GLOBAL_KILL_SWITCH',
    };
  }

  const normalizedPolicy = input.scope === 'tenant'
    ? normalizeTenantEmailPolicy(input.tenantPolicy, {
        allowedReplyToDomains: input.allowedReplyToDomains,
      })
    : undefined;

  // Security-class messages can NEVER be disabled by tenant policy, regardless of scope.
  if (input.messageClass === 'security') {
    return {
      allowed: true,
      status: 'allowed',
      normalizedTenantPolicy: normalizedPolicy,
    };
  }

  if (input.scope === 'tenant' && normalizedPolicy) {
    if (!normalizedPolicy.enabled) {
      return {
        allowed: false,
        status: 'blocked_tenant_policy',
        reason: 'TENANT_NOTIFICATIONS_DISABLED',
        normalizedTenantPolicy: normalizedPolicy,
      };
    }

    if (!input.category || !(input.category in normalizedPolicy.categories)) {
      return {
        allowed: false,
        status: 'blocked_tenant_policy',
        reason: 'TENANT_CATEGORY_REQUIRED',
        normalizedTenantPolicy: normalizedPolicy,
      };
    }

    if (normalizedPolicy.categories[input.category] === false) {
      return {
        allowed: false,
        status: 'blocked_tenant_policy',
        reason: 'TENANT_CATEGORY_DISABLED',
        normalizedTenantPolicy: normalizedPolicy,
      };
    }

    if (input.recipientType === 'beneficiary') {
      if (!normalizedPolicy.beneficiaryNotifications.enabled || input.beneficiaryConsent !== true) {
        return {
          allowed: false,
          status: 'blocked_consent_missing',
          reason: 'BENEFICIARY_CONSENT_REQUIRED',
          normalizedTenantPolicy: normalizedPolicy,
        };
      }
    }
  }

  return {
    allowed: true,
    status: 'allowed',
    normalizedTenantPolicy: normalizedPolicy,
  };
};

/**
 * Verifies that a user recipient is an active member of the explicit event
 * organization_id. Never derives organization_id from the recipient.
 */
export const assertActiveTenantMembershipForRecipient = async (input: {
  organizationId: unknown;
  recipientEmail: string;
  recipientUserId?: unknown;
}): Promise<{ organizationId: number; userId: number }> => {
  const organizationId = toPositiveInt(input.organizationId);
  if (!organizationId) {
    throw new ApiError(422, 'معرّف المؤسسة إلزامي لرسائل البريد على مستوى المؤسسة', {
      code: 'TENANT_ORGANIZATION_ID_REQUIRED',
    });
  }

  const parsedUserId = input.recipientUserId !== undefined && input.recipientUserId !== null
    ? toPositiveInt(input.recipientUserId)
    : null;
  if (input.recipientUserId !== undefined && input.recipientUserId !== null && !parsedUserId) {
    throw new ApiError(422, 'معرّف المستخدم المستلم غير صالح');
  }

  const normalizedEmail = input.recipientEmail.trim().toLowerCase();
  const membership = await prisma.user_organizations.findFirst({
    where: {
      organization_id: organizationId,
      is_active: true,
      ...(parsedUserId ? { user_id: parsedUserId } : {}),
      users: {
        is_active: true,
        email: { equals: normalizedEmail, mode: 'insensitive' },
      },
    },
    select: {
      id: true,
      user_id: true,
      organization_id: true,
    },
  });

  if (!membership) {
    throw new ApiError(403, 'المستلم غير مخوّل أو لا يملك عضوية نشطة في هذه المؤسسة', {
      code: 'TENANT_EMAIL_RECIPIENT_MISMATCH',
    });
  }

  return {
    organizationId: membership.organization_id,
    userId: membership.user_id,
  };
};

/**
 * Builds a deterministic, PII-free idempotency key for a logical email event.
 * Note: Durable deduplication is deferred to the persistent Outbox layer.
 */
export const buildEmailIdempotencyKey = (input: {
  scope: EmailScope;
  messageClass: EmailClass;
  eventType: string;
  organizationId?: number | null;
  entityId?: number | string | null;
  recipientUserId?: number | null;
  recipientIdentifier?: string | null;
}): string => {
  const eventType = input.eventType.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '_');
  const orgPart = input.scope === 'tenant' && input.organizationId ? String(input.organizationId) : 'platform';
  const entityPart = input.entityId !== undefined && input.entityId !== null ? String(input.entityId) : 'none';
  const recipientPart = input.recipientUserId
    ? `u${input.recipientUserId}`
    : crypto
        .createHash('sha256')
        .update(String(input.recipientIdentifier ?? 'unknown').trim().toLowerCase(), 'utf8')
        .digest('hex')
        .slice(0, 16);

  return `email:${input.scope}:${input.messageClass}:${eventType}:org-${orgPart}:ent-${entityPart}:rcpt-${recipientPart}`;
};

// In-memory, per-instance sliding window rate limiter (NOT distributed protection).
const DEFAULT_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_RATE_LIMIT_MAX = 60;
const rateLimitBuckets = new Map<string, number[]>();

export const checkAndConsumeEmailRateLimit = (input: {
  scope: EmailScope;
  messageClass: EmailClass;
  organizationId?: number | null;
  recipientEmail: string;
  windowMs?: number;
  maxAttempts?: number;
  nowMs?: number;
}): { allowed: boolean; remaining: number } => {
  const windowMs = input.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
  const maxAttempts = input.maxAttempts ?? DEFAULT_RATE_LIMIT_MAX;
  const now = input.nowMs ?? Date.now();
  const recipientHash = crypto
    .createHash('sha256')
    .update(input.recipientEmail.trim().toLowerCase(), 'utf8')
    .digest('hex')
    .slice(0, 16);

  const key = `${input.scope}:${input.messageClass}:${input.organizationId ?? 'platform'}:${recipientHash}`;
  const cutoff = now - windowMs;
  const recent = (rateLimitBuckets.get(key) ?? []).filter((ts) => ts > cutoff);

  if (recent.length >= maxAttempts) {
    rateLimitBuckets.set(key, recent);
    return { allowed: false, remaining: 0 };
  }

  recent.push(now);
  rateLimitBuckets.set(key, recent);
  return { allowed: true, remaining: Math.max(0, maxAttempts - recent.length) };
};

export const resetInMemoryEmailRateLimits = (): void => {
  rateLimitBuckets.clear();
};
