import ApiError from './ApiError';
import {
  formatOrganizationDateTime,
  getLanguageDirection,
  resolveOrganizationLanguage,
  resolveOrganizationTimeZone,
  type SupportedOrganizationLanguage,
  type TextDirection,
} from './organizationLocale';

export interface RenderedEmailTemplate {
  subject: string;
  text: string;
  html: string;
  language: SupportedOrganizationLanguage;
  direction: TextDirection;
  timeZone: string;
}

export interface EmailTemplateDetailItem {
  label: string;
  value: string;
}

export interface EmailTemplateAction {
  label: string;
  url: string;
  showFallbackUrl?: boolean;
  fallbackIntro?: string;
}

export interface EmailTemplateInput {
  language?: unknown;
  timezone?: unknown;
  brandName?: string;
  subject: string;
  heading: string;
  greeting?: string;
  paragraphs: string[];
  details?: EmailTemplateDetailItem[];
  action?: EmailTemplateAction;
  footerNotes?: string[];
  timestamp?: Date | string | number | null;
  timestampLabel?: string;
}

export interface EmailTemplateLocaleContext {
  language: SupportedOrganizationLanguage;
  direction: TextDirection;
  timeZone: string;
  formatDateTime: (
    value: Date | string | number | null | undefined,
    options?: { includeTime?: boolean; includeTimeZoneName?: boolean }
  ) => string;
}

export interface EmailTemplateDefinition<TContext> {
  id: string;
  build: (context: TContext, locale: EmailTemplateLocaleContext) => EmailTemplateInput;
}

const DEFAULT_BRAND_NAMES: Record<SupportedOrganizationLanguage, string> = {
  ar: 'نظام إدارة الشكاوى والمقترحات (CFMS)',
  en: 'Complaints & Feedback Management System (CFMS)',
};

const DEFAULT_FALLBACK_LINK_INTRO: Record<SupportedOrganizationLanguage, string> = {
  ar: 'إذا واجهت مشكلة في النقر على الزر، يمكنك نسخ الرابط التالي ولصقه في متصفحك مباشرة:',
  en: 'If you have trouble clicking the button, copy and paste the link below into your browser:',
};

const DEFAULT_TIMESTAMP_LABEL: Record<SupportedOrganizationLanguage, string> = {
  ar: 'التاريخ والوقت',
  en: 'Date & Time',
};

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
};

/**
 * Escapes HTML special characters in any dynamic string so user-controlled or
 * database-sourced text cannot inject markup or scripts into email HTML.
 */
export const escapeHtml = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"'`]/g, (char) => HTML_ESCAPE_MAP[char] ?? char);
};

/**
 * Strips CR, LF, and NUL characters to prevent email header injection.
 */
export const sanitizeHeaderText = (value: unknown): string => {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\0]+/g, ' ').trim();
};

/**
 * Validates that a URL intended for an email template uses strictly http/https,
 * contains no control characters or embedded credentials, and optionally matches
 * an allow-list of origins.
 */
export const validateSafeEmailUrl = (
  rawUrl: unknown,
  options: { allowedOrigins?: readonly string[] } = {}
): string => {
  if (typeof rawUrl !== 'string') {
    throw new ApiError(400, 'رابط البريد الإلكتروني غير صالح');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0\t ]/.test(trimmed)) {
    throw new ApiError(400, 'رابط البريد الإلكتروني غير صالح');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ApiError(400, 'رابط البريد الإلكتروني غير صالح');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ApiError(400, 'بروتوكول رابط البريد الإلكتروني غير مسموح');
  }

  if (parsed.username || parsed.password) {
    throw new ApiError(400, 'لا يُسمح ببيانات الاعتماد داخل رابط البريد الإلكتروني');
  }

  if (options.allowedOrigins && !options.allowedOrigins.includes(parsed.origin)) {
    throw new ApiError(400, 'نطاق رابط البريد الإلكتروني غير مسموح');
  }

  return parsed.toString();
};

const normalizePlainTextLine = (value: unknown): string => {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\0/g, '').trim();
};

/**
 * Renders a bilingual (Arabic RTL / English LTR) email containing sanitized
 * subject, structured plain-text body, and escaped HTML body.
 */
export const renderEmailTemplate = (input: EmailTemplateInput): RenderedEmailTemplate => {
  const language = resolveOrganizationLanguage(input.language);
  const direction = getLanguageDirection(language);
  const { timeZone } = resolveOrganizationTimeZone(input.timezone);
  const textAlign = direction === 'rtl' ? 'right' : 'left';

  const subject = sanitizeHeaderText(input.subject);
  if (!subject) {
    throw new ApiError(400, 'عنوان رسالة البريد الإلكتروني مطلوب');
  }

  const brandName = normalizePlainTextLine(input.brandName) || DEFAULT_BRAND_NAMES[language];
  const heading = normalizePlainTextLine(input.heading);
  const greeting = normalizePlainTextLine(input.greeting);
  const paragraphs = (input.paragraphs || []).map(normalizePlainTextLine).filter(Boolean);
  const details = (input.details || [])
    .map((item) => ({
      label: normalizePlainTextLine(item.label),
      value: normalizePlainTextLine(item.value),
    }))
    .filter((item) => item.label && item.value);
  const footerNotes = (input.footerNotes || []).map(normalizePlainTextLine).filter(Boolean);

  const safeAction = input.action
    ? {
        label: normalizePlainTextLine(input.action.label),
        url: validateSafeEmailUrl(input.action.url),
        showFallbackUrl: input.action.showFallbackUrl !== false,
        fallbackIntro:
          normalizePlainTextLine(input.action.fallbackIntro) || DEFAULT_FALLBACK_LINK_INTRO[language],
      }
    : null;

  const formattedTimestamp = input.timestamp
    ? formatOrganizationDateTime(input.timestamp, {
        timezone: timeZone,
        language,
        includeTime: true,
        includeTimeZoneName: true,
      })
    : '';
  const timestampLabel = normalizePlainTextLine(input.timestampLabel) || DEFAULT_TIMESTAMP_LABEL[language];

  // Plain-text output
  const textLines: string[] = [];
  if (greeting) {
    textLines.push(greeting, '');
  } else if (heading) {
    textLines.push(heading, '');
  }
  for (const paragraph of paragraphs) {
    textLines.push(paragraph);
  }
  if (details.length > 0) {
    if (textLines.length > 0) textLines.push('');
    for (const detail of details) {
      textLines.push(`${detail.label}: ${detail.value}`);
    }
  }
  if (formattedTimestamp) {
    textLines.push(`${timestampLabel}: ${formattedTimestamp}`);
  }
  if (safeAction) {
    if (textLines.length > 0) textLines.push('');
    if (safeAction.label) textLines.push(`${safeAction.label}:`);
    textLines.push(safeAction.url);
  }
  if (footerNotes.length > 0) {
    textLines.push('');
    for (const note of footerNotes) {
      textLines.push(`- ${note}`);
    }
  }
  textLines.push('', brandName);

  // Escaped HTML output
  const escapedBrandName = escapeHtml(brandName);
  const escapedHeading = escapeHtml(heading);
  const escapedGreeting = escapeHtml(greeting);
  const escapedUrl = safeAction ? escapeHtml(safeAction.url) : '';

  const paragraphsHtml = paragraphs
    .map((p) => `<p style="margin: 0 0 12px 0;">${escapeHtml(p)}</p>`)
    .join('\n        ');

  const detailsRows = [
    ...details.map(
      (item) =>
        `<tr><td style="padding: 6px 10px; font-weight: bold; color: #0a464b; border-bottom: 1px solid #eef2f3;">${escapeHtml(item.label)}</td><td style="padding: 6px 10px; color: #333333; border-bottom: 1px solid #eef2f3;">${escapeHtml(item.value)}</td></tr>`
    ),
    ...(formattedTimestamp
      ? [
          `<tr><td style="padding: 6px 10px; font-weight: bold; color: #0a464b; border-bottom: 1px solid #eef2f3;">${escapeHtml(timestampLabel)}</td><td style="padding: 6px 10px; color: #333333; border-bottom: 1px solid #eef2f3;">${escapeHtml(formattedTimestamp)}</td></tr>`,
        ]
      : []),
  ];

  const detailsHtml = detailsRows.length > 0
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse; margin: 16px 0; background-color: #f8fbfb; border: 1px solid #e0ecec; border-radius: 6px;">
          ${detailsRows.join('\n          ')}
        </table>`
    : '';

  const actionHtml = safeAction
    ? `<div style="text-align: center; margin: 28px 0;">
          <a href="${escapedUrl}" style="background-color: #0e5f66; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 4px; font-weight: bold; display: inline-block;">
            ${escapeHtml(safeAction.label)}
          </a>
        </div>
        ${
          safeAction.showFallbackUrl
            ? `<p style="font-size: 0.9em; color: #666666; margin: 0 0 16px 0;">
          ${escapeHtml(safeAction.fallbackIntro)}<br/>
          <a href="${escapedUrl}" style="color: #0e5f66; word-break: break-all;">${escapedUrl}</a>
        </p>`
            : ''
        }`
    : '';

  const footerHtml = footerNotes.length > 0
    ? `<hr style="border: none; border-top: 1px solid #eeeeee; margin: 24px 0;" />
        <p style="font-size: 0.85em; color: #888888; margin: 0 0 12px 0;">
          ${footerNotes.map((note) => `&bull; ${escapeHtml(note)}`).join('<br/>\n          ')}
        </p>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="${language}" dir="${direction}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
</head>
<body style="margin: 0; padding: 16px; background-color: #f4f7f7; font-family: Arial, Tahoma, sans-serif; color: #333333;">
  <div dir="${direction}" style="text-align: ${textAlign}; font-family: Arial, Tahoma, sans-serif; line-height: 1.6; color: #333333; max-width: 600px; margin: 0 auto; padding: 24px; background-color: #ffffff; border: 1px solid #e0e0e0; border-radius: 8px;">
    ${escapedHeading ? `<h2 style="color: #0e5f66; margin-top: 0; margin-bottom: 16px;">${escapedHeading}</h2>` : ''}
    ${escapedGreeting ? `<p style="margin: 0 0 12px 0;">${escapedGreeting}</p>` : ''}
    ${paragraphsHtml}
    ${detailsHtml}
    ${actionHtml}
    ${footerHtml}
    <p style="font-size: 0.85em; color: #666666; margin: 16px 0 0 0;">${escapedBrandName}</p>
  </div>
</body>
</html>`;

  return {
    subject,
    text: textLines.join('\n'),
    html,
    language,
    direction,
    timeZone,
  };
};

/**
 * Defines a typed, reusable email template bound to organization language and
 * timezone normalization.
 */
export const createEmailTemplate = <TContext>(
  definition: EmailTemplateDefinition<TContext>
) => ({
  id: definition.id,
  render: (
    context: TContext,
    localeInput: { language?: unknown; timezone?: unknown } = {}
  ): RenderedEmailTemplate => {
    const language = resolveOrganizationLanguage(localeInput.language);
    const direction = getLanguageDirection(language);
    const { timeZone } = resolveOrganizationTimeZone(localeInput.timezone);
    const locale: EmailTemplateLocaleContext = {
      language,
      direction,
      timeZone,
      formatDateTime: (value, formatOpts) =>
        formatOrganizationDateTime(value, {
          timezone: timeZone,
          language,
          includeTime: formatOpts?.includeTime,
          includeTimeZoneName: formatOpts?.includeTimeZoneName,
        }),
    };
    const templateInput = definition.build(context, locale);
    return renderEmailTemplate({
      ...templateInput,
      language,
      timezone: timeZone,
    });
  },
});

export interface PasswordResetTemplateContext {
  resetUrl: string;
}

export const passwordResetEmailTemplate = createEmailTemplate<PasswordResetTemplateContext>({
  id: 'security.password_reset',
  build: (ctx, locale) =>
    locale.language === 'en'
      ? {
          subject: 'Password Reset - Complaints & Feedback Management System (CFMS)',
          heading: 'Password Reset',
          greeting: 'Hello,',
          paragraphs: [
            'We received a request to reset the password for your account in the Complaints & Feedback Management System (CFMS).',
            'Please click the button below to set a new password for your account:',
          ],
          action: {
            label: 'Set New Password',
            url: ctx.resetUrl,
          },
          footerNotes: [
            'This link is valid for 60 minutes only and can be used once.',
            'If you did not request a password reset, you can safely ignore this email.',
          ],
        }
      : {
          subject: 'إعادة تعيين كلمة المرور - نظام إدارة الشكاوى والمقترحات (CFMS)',
          heading: 'إعادة تعيين كلمة المرور',
          greeting: 'مرحباً،',
          paragraphs: [
            'تلقينا طلباً لإعادة تعيين كلمة المرور الخاصة بحسابكم في نظام إدارة الشكاوى والمقترحات (CFMS).',
            'يرجى النقر على الزر أدناه لتعيين كلمة مرور جديدة لحسابك:',
          ],
          action: {
            label: 'تعيين كلمة مرور جديدة',
            url: ctx.resetUrl,
            fallbackIntro: 'إذا واجهت مشكلة في النقر على الزر، يمكنك نسخ الرابط التالي ولصقه في متصفحك مباشرة:',
          },
          footerNotes: [
            'هذا الرابط صالح لمدة 60 دقيقة فقط ولا يمكن استخدامه إلا لمرة واحدة.',
            'إذا لم تكن قد طلبت استرداد كلمة المرور بنفسك، يمكنك تجاهل هذا البريد ولن يطرأ أي تغيير على حسابك.',
          ],
        },
});

export interface MfaSecurityTemplateContext {
  event: 'enrolled' | 'disabled' | 'admin_reset' | 'recovery_used';
  occurredAt: Date | string | number;
}

export const mfaSecurityEmailTemplate = createEmailTemplate<MfaSecurityTemplateContext>({
  id: 'security.mfa_event',
  build: (ctx, locale) => {
    const isEn = locale.language === 'en';
    const eventText: Record<MfaSecurityTemplateContext['event'], { subject: string; heading: string; body: string }> = isEn
      ? {
          enrolled: {
            subject: 'Security Alert: Multi-Factor Authentication Enabled (CFMS)',
            heading: 'Multi-Factor Authentication Enabled',
            body: 'Multi-factor authentication (MFA) has been enabled on your CFMS account.',
          },
          disabled: {
            subject: 'Security Alert: Multi-Factor Authentication Disabled (CFMS)',
            heading: 'Multi-Factor Authentication Disabled',
            body: 'Multi-factor authentication (MFA) was disabled on your CFMS account.',
          },
          admin_reset: {
            subject: 'Security Alert: Multi-Factor Authentication Reset by Administrator (CFMS)',
            heading: 'MFA Reset by Platform Administrator',
            body: 'An authorized platform administrator has reset multi-factor authentication on your account. All active sessions have been revoked.',
          },
          recovery_used: {
            subject: 'Security Alert: MFA Recovery Code Used (CFMS)',
            heading: 'MFA Recovery Code Used',
            body: 'A one-time MFA recovery code was used to verify your CFMS account.',
          },
        }
      : {
          enrolled: {
            subject: 'تنبيه أمني: تم تفعيل المصادقة متعددة العوامل (CFMS)',
            heading: 'تفعيل المصادقة متعددة العوامل',
            body: 'تم تفعيل المصادقة متعددة العوامل (MFA) على حسابك في نظام CFMS.',
          },
          disabled: {
            subject: 'تنبيه أمني: تم تعطيل المصادقة متعددة العوامل (CFMS)',
            heading: 'تعطيل المصادقة متعددة العوامل',
            body: 'تم تعطيل المصادقة متعددة العوامل (MFA) على حسابك في نظام CFMS.',
          },
          admin_reset: {
            subject: 'تنبيه أمني: إعادة تعيين المصادقة متعددة العوامل إدارياً (CFMS)',
            heading: 'إعادة تعيين المصادقة متعددة العوامل',
            body: 'قام مدير أعلى مخوّل في المنصة بإعادة تعيين المصادقة متعددة العوامل لحسابك وإبطال جميع الجلسات النشطة.',
          },
          recovery_used: {
            subject: 'تنبيه أمني: استخدام رمز استرداد المصادقة متعددة العوامل (CFMS)',
            heading: 'استخدام رمز استرداد MFA',
            body: 'تم استخدام أحد رموز الاسترداد ذات الاستخدام الواحد للتحقق من حسابك في نظام CFMS.',
          },
        };

    const chosen = eventText[ctx.event];
    return {
      subject: chosen.subject,
      heading: chosen.heading,
      greeting: isEn ? 'Hello,' : 'مرحباً،',
      paragraphs: [chosen.body],
      timestamp: ctx.occurredAt,
      footerNotes: [
        isEn
          ? 'If you did not recognize this security activity, contact your platform administrator immediately.'
          : 'إذا لم تكن على علم بهذا الإجراء الأمني، يرجى التواصل مع مدير المنصة فوراً.',
      ],
    };
  },
});

export interface AccountInvitationTemplateContext {
  organizationName: string;
  inviteUrl: string;
  expiresAt?: Date | string | number | null;
}

export const accountInvitationEmailTemplate = createEmailTemplate<AccountInvitationTemplateContext>({
  id: 'security.account_invitation',
  build: (ctx, locale) => {
    const isEn = locale.language === 'en';
    const expiresLabel = ctx.expiresAt
      ? locale.formatDateTime(ctx.expiresAt, { includeTime: true, includeTimeZoneName: true })
      : null;

    return {
      subject: isEn
        ? `Account Invitation - ${ctx.organizationName}`
        : `دعوة لتفعيل الحساب - ${ctx.organizationName}`,
      heading: isEn ? 'Account Activation Invitation' : 'دعوة تفعيل الحساب',
      greeting: isEn ? 'Hello,' : 'مرحباً،',
      paragraphs: [
        isEn
          ? `You have been invited to join ${ctx.organizationName} on the Complaints & Feedback Management System (CFMS).`
          : `تمت دعوتك للانضمام إلى «${ctx.organizationName}» في نظام إدارة الشكاوى والمقترحات (CFMS).`,
      ],
      details: expiresLabel
        ? [
            {
              label: isEn ? 'Invitation Expires' : 'تنتهي صلاحية الدعوة في',
              value: expiresLabel,
            },
          ]
        : undefined,
      action: {
        label: isEn ? 'Activate Account' : 'تفعيل الحساب',
        url: ctx.inviteUrl,
      },
      footerNotes: [
        isEn
          ? 'If you were not expecting this invitation, you can safely ignore this message.'
          : 'إذا لم تكن تتوقع هذه الدعوة، يمكنك تجاهل هذه الرسالة بأمان.',
      ],
    };
  },
});
