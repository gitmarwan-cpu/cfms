'use strict';

const mockSendMail = jest.fn();
const mockCreateTransport = jest.fn(() => ({
  sendMail: mockSendMail,
}));

jest.mock('nodemailer', () => ({
  __esModule: true,
  default: { createTransport: mockCreateTransport },
  createTransport: mockCreateTransport,
}));

const mockPrisma = {
  user_organizations: {
    findFirst: jest.fn(),
  },
  audit_logs: {
    create: jest.fn().mockResolvedValue({}),
  },
};

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: mockPrisma,
  prisma: mockPrisma,
}));

const mockGetActiveSmtpCredentials = jest.fn();
jest.mock('../src/services/platformSettingsService', () => ({
  __esModule: true,
  getActiveSmtpCredentials: (...args) => mockGetActiveSmtpCredentials(...args),
}));

const ApiError = require('../src/utils/ApiError').default || require('../src/utils/ApiError');
const emailService = require('../src/services/emailService');
const {
  escapeHtml,
  sanitizeHeaderText,
  validateSafeEmailUrl,
  renderEmailTemplate,
  createEmailTemplate,
} = require('../src/utils/emailTemplates');
const {
  DEFAULT_ORGANIZATION_TIMEZONE,
  DEFAULT_ORGANIZATION_LANGUAGE,
  isValidIanaTimeZone,
  resolveOrganizationTimeZone,
  resolveOrganizationLanguage,
  getLanguageDirection,
  formatOrganizationDateTime,
} = require('../src/utils/organizationLocale');

describe('Phase 1 — Shared Email Delivery, Bilingual Templates & Organization Locale Foundation', () => {
  const sampleCredentials = {
    source: 'database',
    host: 'smtp.internal.local',
    port: 587,
    secure: false,
    username: 'mailer@cfms.local',
    password: 'super-secret-smtp-password',
    senderEmail: 'no-reply@cfms.local',
    senderName: 'CFMS Notifications',
  };

  let originalEnv;
  let logSpy;
  let warnSpy;
  let errorSpy;

  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env.FRONTEND_URL = 'https://portal.cfms.local';
    jest.clearAllMocks();
    mockGetActiveSmtpCredentials.mockResolvedValue(sampleCredentials);
    mockSendMail.mockResolvedValue({ messageId: '<msg-1@cfms.local>' });
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  describe('1. Shared Email Delivery & Error Sanitization (emailService.ts)', () => {
    it('delivers validated email using getActiveSmtpCredentials and mocked Nodemailer without logging secrets or PII', async () => {
      const result = await emailService.sendEmail({
        to: '  recipient@cfms.local  ',
        subject: 'CFMS Security Notice',
        text: 'Plain text body content',
        html: '<p>HTML body content</p>',
      });

      expect(result).toMatchObject({ accepted: true, messageId: '<msg-1@cfms.local>' });
      expect(mockCreateTransport).toHaveBeenCalledWith(
        expect.objectContaining({
          host: 'smtp.internal.local',
          port: 587,
          secure: false,
          requireTLS: true,
          connectionTimeout: 10000,
          greetingTimeout: 10000,
          socketTimeout: 15000,
          auth: {
            user: 'mailer@cfms.local',
            pass: 'super-secret-smtp-password',
          },
        })
      );
      expect(mockSendMail).toHaveBeenCalledWith({
        from: '"CFMS Notifications" <no-reply@cfms.local>',
        to: 'recipient@cfms.local',
        subject: 'CFMS Security Notice',
        text: 'Plain text body content',
        html: '<p>HTML body content</p>',
      });

      const allLogs = [...logSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
        .flat()
        .join(' ');
      expect(allLogs).not.toContain('super-secret-smtp-password');
      expect(allLogs).not.toContain('recipient@cfms.local');
      expect(allLogs).not.toContain('Plain text body content');
      expect(allLogs).not.toContain('HTML body content');
    });

    it('returns { accepted: false } safely when SMTP credentials are not configured', async () => {
      mockGetActiveSmtpCredentials.mockResolvedValueOnce(null);

      const result = await emailService.sendEmail({
        to: 'user@cfms.local',
        subject: 'Notice',
        text: 'Secret body should not be logged',
      });

      expect(result).toMatchObject({ accepted: false, status: 'provider_unconfigured' });
      expect(mockCreateTransport).not.toHaveBeenCalled();
      expect(mockSendMail).not.toHaveBeenCalled();
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('user@cfms.local');
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('Secret body');
    });

    it('sanitizes SMTP connection and delivery errors and never discloses credentials or host details', async () => {
      const scenarios = [
        { err: Object.assign(new Error('Invalid login for mailer@cfms.local pass=super-secret-smtp-password'), { code: 'EAUTH' }), expected: 'Authentication Failed' },
        { err: Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:587'), { code: 'ECONNREFUSED' }), expected: 'Connection Failed' },
        { err: Object.assign(new Error('Greeting never received'), { code: 'ETIMEDOUT' }), expected: 'Connection Timed Out' },
        { err: Object.assign(new Error('Recipient rejected'), { code: 'EENVELOPE' }), expected: 'Envelope Rejected' },
        { err: new Error('Internal secret leakage smtp://user:secret@host'), expected: 'فشل إرسال البريد الإلكتروني' },
      ];

      for (const { err, expected } of scenarios) {
        mockSendMail.mockRejectedValueOnce(err);
        let caught;
        try {
          await emailService.sendEmail({
            to: 'user@cfms.local',
            subject: 'Test',
            text: 'Body',
          });
        } catch (thrown) {
          caught = thrown;
        }
        expect(caught).toBeInstanceOf(ApiError);
        expect(caught.statusCode).toBe(502);
        expect(caught.message).toContain(expected);
        expect(caught.message).not.toContain('super-secret-smtp-password');
        expect(caught.message).not.toContain('10.0.0.5');
      }

      const loggedErrors = errorSpy.mock.calls.flat().join(' ');
      expect(loggedErrors).not.toContain('super-secret-smtp-password');
      expect(loggedErrors).not.toContain('10.0.0.5');
    });

    it('rejects malformed, multi-recipient, or header-injected recipient addresses and subjects', async () => {
      const badRecipients = [
        '',
        'not-an-email',
        'user@localhost',
        'victim@cfms.local\r\nBcc: attacker@evil.test',
        'a@b.com, c@d.com',
        'User <user@cfms.local>',
        'user@cfms.local;evil@cfms.local',
        `${'a'.repeat(250)}@cfms.local`,
        null,
      ];

      for (const badRecipient of badRecipients) {
        await expect(
          emailService.sendEmail({
            to: badRecipient,
            subject: 'Valid Subject',
            text: 'Body',
          })
        ).rejects.toMatchObject({ statusCode: 422 });
      }

      await expect(
        emailService.sendEmail({
          to: 'user@cfms.local',
          subject: 'Hello\r\nBcc: evil@attacker.test',
          text: 'Body',
        })
      ).rejects.toMatchObject({ statusCode: 422 });

      expect(mockSendMail).not.toHaveBeenCalled();
    });
  });

  describe('2. Bilingual Templates, HTML Escaping & URL Safety (emailTemplates.ts)', () => {
    it('escapes malicious HTML/XSS across all dynamic template fields', () => {
      const payload = '<script>alert("xss")</script><img src=x onerror="steal()">';
      expect(escapeHtml(payload)).toBe(
        '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&lt;img src=x onerror=&quot;steal()&quot;&gt;'
      );
      expect(sanitizeHeaderText('Subject\r\nBcc: attacker@evil.test')).toBe('Subject Bcc: attacker@evil.test');

      const rendered = renderEmailTemplate({
        language: 'en',
        timezone: 'Asia/Aden',
        brandName: 'CFMS <Org>',
        subject: 'Alert\r\nInjected',
        heading: `Heading ${payload}`,
        greeting: `Hello ${payload}`,
        paragraphs: [`Body ${payload}`],
        details: [{ label: `<b>Field</b>`, value: payload }],
        action: { label: `Open ${payload}`, url: 'https://portal.cfms.local/track?a=1&b=2' },
        footerNotes: [`Note ${payload}`],
      });

      expect(rendered.subject).toBe('Alert Injected');
      expect(rendered.html).not.toContain('<script>');
      expect(rendered.html).not.toContain('<img ');
      expect(rendered.html).not.toContain('<b>Field</b>');
      expect(rendered.html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
      expect(rendered.html).toContain('href="https://portal.cfms.local/track?a=1&amp;b=2"');
    });

    it('rejects unsafe URLs (javascript:, data:, embedded credentials, whitespace, disallowed origin)', () => {
      const unsafeUrls = [
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'ftp://files.cfms.local/file',
        'https://user:pass@portal.cfms.local/reset',
        'https://portal.cfms.local/reset\r\nX-Test: 1',
        'not a valid url',
        '',
        null,
      ];

      for (const badUrl of unsafeUrls) {
        expect(() => validateSafeEmailUrl(badUrl)).toThrow(ApiError);
        expect(() =>
          renderEmailTemplate({
            language: 'ar',
            subject: 'Test',
            heading: 'Test',
            paragraphs: ['Body'],
            action: { label: 'Click', url: badUrl },
          })
        ).toThrow(ApiError);
      }

      expect(() =>
        validateSafeEmailUrl('https://evil.example/phish', {
          allowedOrigins: ['https://portal.cfms.local'],
        })
      ).toThrow(ApiError);
      expect(
        validateSafeEmailUrl('https://portal.cfms.local/path?x=1', {
          allowedOrigins: ['https://portal.cfms.local'],
        })
      ).toBe('https://portal.cfms.local/path?x=1');
    });

    it('renders Arabic RTL and English LTR templates via createEmailTemplate with organization timezone formatting', () => {
      const sampleTemplate = createEmailTemplate({
        id: 'foundation.sample',
        build: (ctx, locale) => ({
          subject: locale.language === 'ar' ? `إشعار تجريبي - ${ctx.ref}` : `Sample Notice - ${ctx.ref}`,
          heading: locale.language === 'ar' ? 'إشعار النظام' : 'System Notice',
          greeting: locale.language === 'ar' ? `مرحباً ${ctx.name}،` : `Hello ${ctx.name},`,
          paragraphs: [
            locale.language === 'ar'
              ? 'هذا قالب تجريبي لاختبار بنية الرسائل.'
              : 'This is a foundation template test.',
          ],
          details: [
            { label: locale.language === 'ar' ? 'المرجع' : 'Reference', value: ctx.ref },
          ],
          timestamp: ctx.occurredAt,
          action: {
            label: locale.language === 'ar' ? 'فتح البوابة' : 'Open Portal',
            url: 'https://portal.cfms.local/admin',
          },
          footerNotes: [locale.language === 'ar' ? 'رسالة آلية' : 'Automated message'],
        }),
      });

      const instant = new Date('2026-12-06T20:15:00.000Z');

      const ar = sampleTemplate.render(
        { ref: 'REF-100', name: 'أحمد', occurredAt: instant },
        { language: 'ar', timezone: 'Asia/Aden' }
      );
      expect(ar.language).toBe('ar');
      expect(ar.direction).toBe('rtl');
      expect(ar.timeZone).toBe('Asia/Aden');
      expect(ar.html).toContain('<html lang="ar" dir="rtl">');
      expect(ar.html).toContain('text-align: right');
      expect(ar.text).toContain('مرحباً أحمد،');
      expect(ar.text).toContain('https://portal.cfms.local/admin');

      const en = sampleTemplate.render(
        { ref: 'REF-100', name: 'Alice', occurredAt: instant },
        { language: 'en', timezone: 'Asia/Aden' }
      );
      expect(en.language).toBe('en');
      expect(en.direction).toBe('ltr');
      expect(en.timeZone).toBe('Asia/Aden');
      expect(en.html).toContain('<html lang="en" dir="ltr">');
      expect(en.html).toContain('text-align: left');
      expect(en.text).toContain('Hello Alice,');
      expect(en.text).toContain('11:15 PM'); // 20:15 UTC = 23:15 Asia/Aden (UTC+3)
    });
  });

  describe('3. Organization Timezone & Language Utilities (organizationLocale.ts)', () => {
    it('validates IANA timezones, formats Asia/Aden accurately, and falls back safely on invalid/missing inputs', () => {
      expect(DEFAULT_ORGANIZATION_TIMEZONE).toBe('Asia/Aden');
      expect(DEFAULT_ORGANIZATION_LANGUAGE).toBe('ar');

      expect(isValidIanaTimeZone('Asia/Aden')).toBe(true);
      expect(isValidIanaTimeZone('UTC')).toBe(true);
      expect(isValidIanaTimeZone('Invalid/Timezone')).toBe(false);
      expect(isValidIanaTimeZone('')).toBe(false);
      expect(isValidIanaTimeZone(null)).toBe(false);

      expect(resolveOrganizationTimeZone('Asia/Aden')).toEqual({ timeZone: 'Asia/Aden', usedFallback: false });
      expect(resolveOrganizationTimeZone('Bad/Zone')).toEqual({ timeZone: 'Asia/Aden', usedFallback: true });
      expect(resolveOrganizationTimeZone(undefined)).toEqual({ timeZone: 'Asia/Aden', usedFallback: true });

      expect(resolveOrganizationLanguage('en-US')).toBe('en');
      expect(resolveOrganizationLanguage('ar-YE')).toBe('ar');
      expect(resolveOrganizationLanguage('fr')).toBe('ar');
      expect(resolveOrganizationLanguage(null)).toBe('ar');
      expect(getLanguageDirection('ar')).toBe('rtl');
      expect(getLanguageDirection('en')).toBe('ltr');

      const utcInstant = '2026-12-06T20:15:00.000Z';
      const adenFormatted = formatOrganizationDateTime(utcInstant, {
        timezone: 'Asia/Aden',
        language: 'en',
        includeTimeZoneName: true,
      });
      const nyFormatted = formatOrganizationDateTime(utcInstant, {
        timezone: 'America/New_York',
        language: 'en',
        includeTimeZoneName: true,
      });
      expect(adenFormatted).toContain('11:15 PM');
      expect(nyFormatted).toContain('03:15 PM');

      // Invalid timezone falls back to Asia/Aden safely without throwing
      const fallbackFormatted = formatOrganizationDateTime(utcInstant, {
        timezone: 'Not/A_Zone',
        language: 'unknown',
      });
      expect(fallbackFormatted).toBeTruthy();
      expect(fallbackFormatted).not.toBe('—');
      expect(formatOrganizationDateTime('not-a-date')).toBe('—');
    });
  });

  describe('4. Password Reset Compatibility & Phase 2 Test Endpoint Guard', () => {
    it('preserves sendPasswordResetEmail behavior, RTL template, and secret/token log omission', async () => {
      const res = await emailService.sendPasswordResetEmail(
        'user@cfms.local',
        'abcDEF1234567890_token',
        42
      );

      expect(res).toEqual({ accepted: true });
      expect(mockSendMail).toHaveBeenCalledTimes(1);
      const mailArg = mockSendMail.mock.calls[0][0];
      expect(mailArg.to).toBe('user@cfms.local');
      expect(mailArg.subject).toBe('إعادة تعيين كلمة المرور - نظام إدارة الشكاوى والمقترحات (CFMS)');
      expect(mailArg.text).toContain('https://portal.cfms.local/reset-password?token=abcDEF1234567890_token');
      expect(mailArg.html).toContain('dir="rtl"');
      expect(mailArg.html).toContain('https://portal.cfms.local/reset-password?token=abcDEF1234567890_token');

      const logs = logSpy.mock.calls.flat().join(' ');
      expect(logs).not.toContain('abcDEF1234567890_token');
      expect(logs).not.toContain('user@cfms.local');
    });

    it('keeps testEmailConnection strictly zero-dispatch in Phase 2', async () => {
      const result = await emailService.testEmailConnection('superadmin@cfms.local');
      expect(result.success).toBe(true);
      expect(result.message).toContain('اختبار الإرسال الفعلي معطل');
      expect(mockCreateTransport).not.toHaveBeenCalled();
      expect(mockSendMail).not.toHaveBeenCalled();
    });
  });
});
