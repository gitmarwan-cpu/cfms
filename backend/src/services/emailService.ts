import nodemailer from 'nodemailer';
import type { Transporter, SendMailOptions } from 'nodemailer';
import { getActiveSmtpCredentials, type InternalSmtpCredentials } from './platformSettingsService';
import ApiError from '../utils/ApiError';
import { passwordResetEmailTemplate, sanitizeHeaderText } from '../utils/emailTemplates';
import {
  assertActiveTenantMembershipForRecipient,
  buildEmailIdempotencyKey,
  checkAndConsumeEmailRateLimit,
  evaluateEmailPolicy,
  type EmailClass,
  type EmailScope,
  type TenantEmailPolicy,
  type TenantNotificationCategory,
} from './emailPolicyService';

const SAFE_EMAIL_ADDRESS_PATTERN = /^[^\s@<>(),;:"'\\]+@[^\s@<>(),;:"'\\]+\.[^\s@<>(),;:"'\\]{2,}$/;
const MAX_EMAIL_ADDRESS_LENGTH = 254;
const MAX_SUBJECT_LENGTH = 255;

export interface SendEmailInput {
  to: string;
  subject: string;
  text: string;
  html?: string;
  scope?: EmailScope;
  messageClass?: EmailClass;
  organizationId?: number | null;
  recipientUserId?: number | null;
  recipientType?: 'user' | 'beneficiary';
  beneficiaryConsent?: boolean;
  category?: TenantNotificationCategory;
  tenantPolicy?: Partial<TenantEmailPolicy> | null;
  allowedReplyToDomains?: readonly string[];
  eventType?: string;
  entityId?: number | string | null;
  passIdempotencyHeader?: boolean;
}

export type EmailDeliveryStatus =
  | 'sent'
  | 'mocked_local'
  | 'blocked_kill_switch'
  | 'blocked_tenant_policy'
  | 'blocked_consent_missing'
  | 'rate_limited'
  | 'provider_unconfigured';

export interface SendEmailResult {
  accepted: boolean;
  status: EmailDeliveryStatus;
  reason?: string;
  messageId?: string;
  idempotencyKey?: string;
}

/**
 * Validates and normalizes a single recipient email address, rejecting control
 * characters, header-injection delimiters, and malformed addresses.
 */
export const validateRecipientEmail = (email: unknown): string => {
  if (typeof email !== 'string') {
    throw new ApiError(422, 'عنوان البريد الإلكتروني للمستلم غير صالح');
  }
  if (/[\r\n\0\t]/.test(email)) {
    throw new ApiError(422, 'عنوان البريد الإلكتروني للمستلم غير صالح');
  }
  const trimmed = email.trim();
  if (
    !trimmed
    || trimmed.length > MAX_EMAIL_ADDRESS_LENGTH
    || !SAFE_EMAIL_ADDRESS_PATTERN.test(trimmed)
  ) {
    throw new ApiError(422, 'عنوان البريد الإلكتروني للمستلم غير صالح');
  }
  return trimmed;
};

const validateEmailSubject = (subject: unknown): string => {
  if (typeof subject !== 'string' || /[\r\n\0]/.test(subject)) {
    throw new ApiError(422, 'عنوان رسالة البريد الإلكتروني غير صالح');
  }
  const normalized = sanitizeHeaderText(subject);
  if (!normalized || normalized.length > MAX_SUBJECT_LENGTH) {
    throw new ApiError(422, 'عنوان رسالة البريد الإلكتروني غير صالح');
  }
  return normalized;
};

const buildFromHeader = (
  credentials: InternalSmtpCredentials,
  displayNameOverride?: string | null
): string => {
  const senderEmail = validateRecipientEmail(credentials.senderEmail);
  const rawName = displayNameOverride ?? credentials.senderName;
  const senderName = sanitizeHeaderText(rawName).replace(/["\\]/g, '');
  return senderName ? `"${senderName}" <${senderEmail}>` : senderEmail;
};

const isMockedNodemailer = (): boolean =>
  Boolean((nodemailer.createTransport as any)?.mock || (nodemailer as any)?.default?.createTransport?.mock);

/**
 * Validates and normalizes the frontend application origin for password reset links.
 * In production, strictly requires a valid FRONTEND_URL.
 * Never uses untrusted request Host headers.
 */
export const validateFrontendUrl = (): string => {
  const isProduction = process.env.NODE_ENV === 'production';
  const configuredUrl = process.env.FRONTEND_URL?.trim();

  if (isProduction && !configuredUrl) {
    throw new ApiError(500, 'متغير البيئة FRONTEND_URL مطلوب في البيئة الإنتاجية لإنشاء روابط الاسترداد');
  }

  const rawUrl = configuredUrl || process.env.CORS_ORIGIN || 'http://localhost:5173';

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ApiError(500, 'عنوان FRONTEND_URL غير صالح: يجب أن يكون رابطاً كاملاً يبدأ بـ http:// أو https://');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new ApiError(500, 'بروتوكول FRONTEND_URL يجب أن يكون http أو https');
  }

  return parsed.origin;
};

/**
 * Maps Nodemailer errors to clean, localized Arabic messages without exposing
 * internal hostnames, stack traces, or credentials.
 */
export const sanitizeEmailError = (error: any): string => {
  const code = String(error?.code || '').toUpperCase();
  const message = String(error?.message || '');

  if (code === 'EAUTH' || message.includes('Invalid login') || message.includes('Username and Password not accepted')) {
    return 'فشل التحقق من اسم المستخدم أو كلمة المرور الخاصة بخادم البريد (Authentication Failed)';
  }

  if (code === 'ESOCKET' || code === 'ECONNREFUSED' || code === 'ECONNECTION') {
    return 'تعذر الاتصال بخادم البريد: يرجى التحقق من صحة عنوان الخادم والمنفذ (Connection Failed)';
  }

  if (code === 'ETIMEDOUT' || code === 'ETIME') {
    return 'انتهت مهلة الاتصال بخادم البريد (Connection Timed Out)';
  }

  if (code === 'EENVELOPE') {
    return 'تم رفض عنوان البريد المرسل أو المستلم من قبل خادم البريد (Envelope Rejected)';
  }

  return 'فشل إرسال البريد الإلكتروني. يرجى مراجعة إعدادات خادم البريد.';
};

/**
 * Creates a Nodemailer transport instance using the authoritative platform settings.
 * Validates host, port, security mode, and credentials.
 */
export const createSmtpTransporter = (credentials: InternalSmtpCredentials): Transporter => {
  if (!credentials.host || !credentials.username || !credentials.password) {
    throw new ApiError(503, 'إعدادات خادم البريد غير مكتملة (المضيف، اسم المستخدم، وكلمة المرور مطلوبة)');
  }

  const isGmail = credentials.host.toLowerCase().includes('gmail.com');
  const port = credentials.port || (credentials.secure ? 465 : 587);

  // STARTTLS configuration for port 587 (RFC 6409 standard for submission)
  const transportOptions: nodemailer.TransportOptions = {
    host: credentials.host,
    port,
    secure: credentials.secure, // true for port 465, false for 587
    auth: {
      user: credentials.username,
      pass: credentials.password,
    },
    requireTLS: !credentials.secure && port === 587,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  } as any;

  if (isGmail) {
    (transportOptions as any).service = undefined; // Rely on explicit host/port
  }

  return nodemailer.createTransport(transportOptions);
};

/**
 * Reusable internal email delivery helper backed by authoritative platform SMTP
 * credentials (`getActiveSmtpCredentials`), scope/class policy governance,
 * tenant membership verification, and sanitized error mapping.
 * Never logs email bodies, credentials, tokens, or personal recipient details.
 */
export const sendEmail = async (
  input: SendEmailInput,
  options: { logContext?: string; preloadedCredentials?: InternalSmtpCredentials | null } = {}
): Promise<SendEmailResult> => {
  const scope: EmailScope = input?.scope ?? 'platform';
  const messageClass: EmailClass = input?.messageClass ?? 'security';
  const to = validateRecipientEmail(input?.to);
  const subject = validateEmailSubject(input?.subject);

  if (typeof input?.text !== 'string' || !input.text.trim()) {
    throw new ApiError(422, 'محتوى البريد النصي مطلوب');
  }
  if (input.html !== undefined && (typeof input.html !== 'string' || !input.html.trim())) {
    throw new ApiError(422, 'محتوى البريد HTML غير صالح');
  }

  let verifiedOrganizationId: number | null = null;
  let verifiedRecipientUserId: number | null = input.recipientUserId ?? null;

  if (scope === 'tenant') {
    if (input.recipientType === 'beneficiary') {
      if (!input.organizationId || !Number.isSafeInteger(Number(input.organizationId)) || Number(input.organizationId) <= 0) {
        throw new ApiError(422, 'معرّف المؤسسة إلزامي لرسائل البريد على مستوى المؤسسة', {
          code: 'TENANT_ORGANIZATION_ID_REQUIRED',
        });
      }
      verifiedOrganizationId = Number(input.organizationId);
    } else {
      const membership = await assertActiveTenantMembershipForRecipient({
        organizationId: input.organizationId,
        recipientEmail: to,
        recipientUserId: input.recipientUserId,
      });
      verifiedOrganizationId = membership.organizationId;
      verifiedRecipientUserId = membership.userId;
    }
  }

  const idempotencyKey = buildEmailIdempotencyKey({
    scope,
    messageClass,
    eventType: input.eventType ?? 'generic',
    organizationId: verifiedOrganizationId,
    entityId: input.entityId,
    recipientUserId: verifiedRecipientUserId,
    recipientIdentifier: to,
  });

  const policy = evaluateEmailPolicy({
    scope,
    messageClass,
    organizationId: verifiedOrganizationId,
    category: input.category,
    recipientType: input.recipientType,
    beneficiaryConsent: input.beneficiaryConsent,
    tenantPolicy: input.tenantPolicy,
    allowedReplyToDomains: input.allowedReplyToDomains,
  });

  if (!policy.allowed) {
    return {
      accepted: false,
      status: policy.status as Exclude<EmailDeliveryStatus, 'sent' | 'mocked_local' | 'rate_limited' | 'provider_unconfigured'>,
      reason: policy.reason,
      idempotencyKey,
    };
  }

  const rateLimit = checkAndConsumeEmailRateLimit({
    scope,
    messageClass,
    organizationId: verifiedOrganizationId,
    recipientEmail: to,
  });
  if (!rateLimit.allowed) {
    return {
      accepted: false,
      status: 'rate_limited',
      reason: 'EMAIL_RATE_LIMIT_EXCEEDED',
      idempotencyKey,
    };
  }

  const credentials = options.preloadedCredentials !== undefined
    ? options.preloadedCredentials
    : await getActiveSmtpCredentials();
  if (!credentials) {
    if (process.env.NODE_ENV === 'production') {
      throw new ApiError(503, 'إعدادات خادم البريد غير مهيأة في بيئة الإنتاج');
    }
    console.warn(`[EmailService] ${options.logContext ?? 'Outbound email'} skipped: SMTP is not configured`);
    return { accepted: false, status: 'provider_unconfigured', reason: 'SMTP_NOT_CONFIGURED', idempotencyKey };
  }

  const isProduction = process.env.NODE_ENV === 'production';
  const isTest = process.env.NODE_ENV === 'test';
  const isPasswordReset =
    messageClass === 'security' &&
    (input.eventType === 'auth.password_reset' || input.eventType === 'security.password_reset');

  if (isTest && isPasswordReset && !isMockedNodemailer()) {
    console.warn(
      `[EmailService] ${options.logContext ?? 'Password reset email'} skipped in test environment: real SMTP network dispatch is disabled`
    );
    return {
      accepted: false,
      status: 'provider_unconfigured',
      reason: 'SMTP_TEST_NON_NETWORKED',
      idempotencyKey,
    };
  }

  const useLocalJsonMockTransport = !isProduction && !isPasswordReset && !isMockedNodemailer();
  const transporter = useLocalJsonMockTransport
    ? nodemailer.createTransport({ jsonTransport: true })
    : createSmtpTransporter(credentials);

  const tenantDisplayName = scope === 'tenant'
    ? policy.normalizedTenantPolicy?.branding.displayName
    : null;
  const tenantReplyTo = scope === 'tenant'
    ? policy.normalizedTenantPolicy?.branding.replyTo
    : null;

  const mailOptions: SendMailOptions = {
    from: buildFromHeader(credentials, tenantDisplayName),
    to,
    subject,
    text: input.text,
    ...(input.html !== undefined ? { html: input.html } : {}),
    ...(tenantReplyTo ? { replyTo: tenantReplyTo } : {}),
    ...(input.passIdempotencyHeader ? { headers: { 'X-Idempotency-Key': idempotencyKey } } : {}),
  };

  try {
    const info = await transporter.sendMail(mailOptions);
    console.log(
      `[EmailService] ${options.logContext ?? 'Email'} accepted (scope=${scope}, class=${messageClass}, messageId=${info?.messageId ?? 'unknown'})`
    );
    return {
      accepted: true,
      status: useLocalJsonMockTransport ? 'mocked_local' : 'sent',
      messageId: info?.messageId,
      idempotencyKey,
    };
  } catch (error: any) {
    const sanitized = sanitizeEmailError(error);
    const rawSmtpText = `${String(error?.enhancedStatusCode || '')} ${String(error?.response || '')} ${String(error?.message || '')}`;
    const enhancedMatch = rawSmtpText.match(/\b([45]\.\d{1,3}\.\d{1,3})\b/);
    console.error(
      `[EmailService] ${options.logContext ?? 'Email'} SMTP delivery failed (scope=${scope}, class=${messageClass}): ${error?.code || 'UNKNOWN'} - ${sanitized}`
    );
    throw new ApiError(502, sanitized, {
      code: error?.code ? String(error.code) : undefined,
      responseCode: typeof error?.responseCode === 'number' ? error.responseCode : undefined,
      smtpEnhancedCode: enhancedMatch ? enhancedMatch[1] : undefined,
    });
  }
};

/**
 * Composes and dispatches a password-reset email to the recipient.
 * Awaits delivery synchronously within the request lifecycle to catch errors.
 * Never logs raw reset tokens or complete reset URLs.
 */
export const sendPasswordResetEmail = async (
  recipientEmail: string,
  resetToken: string,
  userId?: number
): Promise<{ accepted: boolean }> => {
  const credentials = await getActiveSmtpCredentials();
  if (!credentials) {
    if (process.env.NODE_ENV === 'production') {
      throw new ApiError(503, 'إعدادات خادم البريد غير مهيأة في بيئة الإنتاج');
    }
    console.warn(`[EmailService] Password reset requested for user id=${userId ?? 'unknown'}, but SMTP is not configured`);
    return { accepted: false };
  }

  const frontendUrl = validateFrontendUrl();
  const resetUrl = `${frontendUrl}/reset-password?token=${encodeURIComponent(resetToken)}`;
  const rendered = passwordResetEmailTemplate.render(
    { resetUrl },
    { language: 'ar' }
  );

  const result = await sendEmail(
    {
      to: recipientEmail,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      scope: 'platform',
      messageClass: 'security',
      eventType: 'auth.password_reset',
      entityId: userId ?? null,
      recipientUserId: userId ?? null,
    },
    {
      logContext: `Password reset email for user id=${userId ?? 'unknown'}`,
      preloadedCredentials: credentials,
    }
  );
  return { accepted: result.accepted };
};

/**
 * Validates active email configuration for testing purposes.
 * In Phase 2, this function strictly validates configuration without calling sendMail()
 * or initiating network connections, keeping test email dispatch disabled.
 */
export const testEmailConnection = async (adminEmail: string): Promise<{ success: boolean; message: string }> => {
  if (!adminEmail) {
    throw new ApiError(400, 'البريد الإلكتروني لمدير المنصة غير محدد');
  }

  const credentials = await getActiveSmtpCredentials();
  if (!credentials) {
    throw new ApiError(503, 'إعدادات خادم البريد غير مهيأة أو غير متوفرة');
  }

  if (!credentials.host || !credentials.username || !credentials.password) {
    throw new ApiError(400, 'إعدادات خادم البريد غير مكتملة (تأكد من ضبط المضيف واسم المستخدم وكلمة المرور)');
  }

  // Phase 2: Configuration validated successfully, transport test kept disabled per policy
  return {
    success: true,
    message: `تم التحقق من اكتمال إعدادات خادم البريد بنجاح (${credentials.host}:${credentials.port}). اختبار الإرسال الفعلي معطل في هذه المرحلة بانتظار الاعتماد.`,
  };
};
