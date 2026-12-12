const mockSendMail = jest.fn();
const mockCreateTransport = jest.fn(() => ({
  sendMail: mockSendMail,
  verify: jest.fn().mockResolvedValue(true),
}));

jest.mock('nodemailer', () => ({
  __esModule: true,
  default: {
    createTransport: mockCreateTransport,
  },
  createTransport: mockCreateTransport,
}));

const mockPrisma = {
  user_organizations: {
    findFirst: jest.fn(),
  },
  platform_settings: {
    findUnique: jest.fn(),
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

jest.mock('../src/services/platformSettingsService', () => ({
  getActiveSmtpCredentials: jest.fn(),
}));

jest.mock('../src/services/passwordRecoveryService', () => ({
  issuePasswordResetToken: jest.fn(),
}));

const {
  DEFAULT_TENANT_EMAIL_POLICY,
  isEmailKillSwitchActive,
  validateReplyToEmail,
  normalizeTenantEmailPolicy,
  evaluateEmailPolicy,
  assertActiveTenantMembershipForRecipient,
  buildEmailIdempotencyKey,
  checkAndConsumeEmailRateLimit,
  resetInMemoryEmailRateLimits,
} = require('../src/services/emailPolicyService');
const {
  passwordResetEmailTemplate,
  mfaSecurityEmailTemplate,
  accountInvitationEmailTemplate,
} = require('../src/utils/emailTemplates');
const {
  sendEmail,
  sendPasswordResetEmail,
} = require('../src/services/emailService');
const { getActiveSmtpCredentials } = require('../src/services/platformSettingsService');
const { issuePasswordResetToken } = require('../src/services/passwordRecoveryService');
const { forgotPassword } = require('../src/controllers/authController');

describe('Platform/Tenant Email Architecture (Unit)', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    resetInMemoryEmailRateLimits();
    process.env = {
      ...savedEnv,
      NODE_ENV: 'test',
      EMAIL_GLOBAL_KILL_SWITCH: 'false',
      DISABLE_ALL_EMAILS: 'false',
      EMAIL_ALLOWED_REPLY_TO_DOMAINS: 'agency.example.org,support.example.org',
      FRONTEND_URL: 'https://cfms.example.org',
      DEV_EXPOSE_RESET_LINK: 'false',
    };
    getActiveSmtpCredentials.mockResolvedValue({
      host: 'smtp.example.org',
      port: 587,
      secure: false,
      username: 'noreply@cfms.example.org',
      password: 'secret-smtp-password',
      senderEmail: 'noreply@cfms.example.org',
      senderName: 'CFMS Platform',
    });
    mockSendMail.mockResolvedValue({
      messageId: '<msg-123@cfms.example.org>',
      accepted: ['user@example.org'],
      rejected: [],
    });
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  describe('Policy separation & kill switch', () => {
    it('never allows tenant policy to disable class="security" emails', () => {
      const disabledTenantPolicy = normalizeTenantEmailPolicy({
        enabled: false,
        categories: {
          complaint_acknowledgement: false,
          complaint_status_change: false,
          complaint_assignment: false,
          sla_alert: false,
          escalation: false,
        },
      });

      const decision = evaluateEmailPolicy({
        scope: 'platform',
        messageClass: 'security',
        tenantPolicy: disabledTenantPolicy,
      });

      expect(decision.allowed).toBe(true);
      expect(decision.status).toBe('allowed');
    });

    it('blocks tenant notification categories disabled by tenant policy', () => {
      const policy = normalizeTenantEmailPolicy({
        categories: {
          sla_alert: false,
        },
      });

      const decision = evaluateEmailPolicy({
        scope: 'tenant',
        messageClass: 'notification',
        category: 'sla_alert',
        organizationId: 10,
        tenantPolicy: policy,
      });

      expect(decision.allowed).toBe(false);
      expect(decision.status).toBe('blocked_tenant_policy');
    });

    it('enforces beneficiary consent for beneficiary_updates', () => {
      const policy = normalizeTenantEmailPolicy({
        beneficiaryNotifications: {
          enabled: true,
          consentRequired: true,
          allowedFields: ['referenceCode', 'status'],
        },
      });

      const missingConsent = evaluateEmailPolicy({
        scope: 'tenant',
        messageClass: 'notification',
        category: 'complaint_status_change',
        recipientType: 'beneficiary',
        organizationId: 10,
        tenantPolicy: policy,
        beneficiaryConsent: false,
      });
      expect(missingConsent.allowed).toBe(false);
      expect(missingConsent.status).toBe('blocked_consent_missing');

      const withConsent = evaluateEmailPolicy({
        scope: 'tenant',
        messageClass: 'notification',
        category: 'complaint_status_change',
        recipientType: 'beneficiary',
        organizationId: 10,
        tenantPolicy: policy,
        beneficiaryConsent: true,
      });
      expect(withConsent.allowed).toBe(true);
      expect(withConsent.status).toBe('allowed');
    });

    it('returns explicit blocked_kill_switch status when global kill switch is active', async () => {
      process.env.EMAIL_GLOBAL_KILL_SWITCH = 'true';
      expect(isEmailKillSwitchActive()).toBe(true);

      const result = await sendEmail({
        to: 'user@example.org',
        subject: 'Security Notice',
        text: 'Hello',
        scope: 'platform',
        messageClass: 'security',
      });

      expect(result.accepted).toBe(false);
      expect(result.status).toBe('blocked_kill_switch');
      expect(mockSendMail).not.toHaveBeenCalled();
    });
  });

  describe('Tenant isolation & Reply-To sanitization', () => {
    it('rejects tenant-scoped email without explicit organizationId', async () => {
      await expect(
        assertActiveTenantMembershipForRecipient({
          organizationId: null,
          recipientEmail: 'staff@example.org',
        })
      ).rejects.toMatchObject({
        statusCode: 422,
        details: { code: 'TENANT_ORGANIZATION_ID_REQUIRED' },
      });
    });

    it('rejects tenant-scoped email when recipient is not an active member of organizationId', async () => {
      mockPrisma.user_organizations.findFirst.mockResolvedValue(null);

      await expect(
        assertActiveTenantMembershipForRecipient({
          organizationId: 42,
          recipientEmail: 'outsider@example.org',
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'TENANT_EMAIL_RECIPIENT_MISMATCH' },
      });

      expect(mockPrisma.user_organizations.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organization_id: 42,
            is_active: true,
          }),
        })
      );
    });

    it('allows tenant-scoped email only when active membership matches and sanitizes Reply-To', async () => {
      mockPrisma.user_organizations.findFirst.mockResolvedValue({
        id: 1,
        organization_id: 42,
        user_id: 7,
      });

      const result = await sendEmail({
        to: 'staff@example.org',
        subject: 'Assignment Update',
        text: 'You have a new assignment.',
        scope: 'tenant',
        messageClass: 'notification',
        category: 'complaint_assignment',
        organizationId: 42,
        tenantPolicy: {
          ...DEFAULT_TENANT_EMAIL_POLICY,
          branding: {
            displayName: 'Org\r\nSupport',
            replyTo: 'help@agency.example.org',
          },
        },
      });

      expect(result.accepted).toBe(true);
      expect(result.status).toBe('sent');
      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          replyTo: 'help@agency.example.org',
          from: expect.not.stringContaining('\r'),
        })
      );
      expect(mockSendMail.mock.calls[0][0].from).not.toContain('\n');
    });

    it('rejects Reply-To with CR/LF injection or unapproved domain', () => {
      expect(() =>
        validateReplyToEmail('help@agency.example.org\r\nBcc: evil@attacker.tld', [
          'agency.example.org',
        ])
      ).toThrow();

      expect(() =>
        validateReplyToEmail('help@unapproved.tld', ['agency.example.org'])
      ).toThrow();

      expect(
        validateReplyToEmail('help@agency.example.org', ['agency.example.org'])
      ).toBe('help@agency.example.org');
    });
  });

  describe('Idempotency key & in-memory rate limiting', () => {
    it('builds deterministic PII-free idempotency keys', () => {
      const keyA = buildEmailIdempotencyKey({
        scope: 'tenant',
        messageClass: 'notification',
        eventType: 'sla_warning',
        organizationId: 12,
        entityId: 99,
        recipientUserId: 5,
      });
      const keyB = buildEmailIdempotencyKey({
        scope: 'tenant',
        messageClass: 'notification',
        eventType: 'sla_warning',
        organizationId: 12,
        entityId: 99,
        recipientUserId: 5,
      });

      expect(keyA).toBe(keyB);
      expect(keyA).toBe('email:tenant:notification:sla_warning:org-12:ent-99:rcpt-u5');

      const withEmail = buildEmailIdempotencyKey({
        scope: 'platform',
        messageClass: 'security',
        eventType: 'password_reset',
        recipientIdentifier: 'secret.user@example.org',
      });
      expect(withEmail).not.toContain('secret.user@example.org');
    });

    it('enforces per-instance in-memory rate limits with explicit status', async () => {
      for (let i = 0; i < 3; i += 1) {
        const check = checkAndConsumeEmailRateLimit({
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: 'burst@example.org',
          maxAttempts: 3,
          windowMs: 60000,
        });
        expect(check.allowed).toBe(true);
      }

      const exceeded = checkAndConsumeEmailRateLimit({
        scope: 'platform',
        messageClass: 'security',
        recipientEmail: 'burst@example.org',
        maxAttempts: 3,
        windowMs: 60000,
      });
      expect(exceeded.allowed).toBe(false);
      expect(exceeded.remaining).toBe(0);
    });
  });

  describe('Environment transport & production safety', () => {
    it('fails explicitly with 503 in production when SMTP credentials are missing', async () => {
      process.env.NODE_ENV = 'production';
      getActiveSmtpCredentials.mockResolvedValue(null);

      await expect(
        sendEmail({
          to: 'user@example.org',
          subject: 'Production Alert',
          text: 'Body',
          scope: 'platform',
          messageClass: 'security',
        })
      ).rejects.toMatchObject({
        statusCode: 503,
      });
    });

    it.each([
      ['development', 'localhost'],
      ['development', '127.0.0.1'],
      ['development', '::1'],
      ['test', '192.168.1.50'],
      ['staging', '10.0.0.5'],
    ])(
      'never opens a real SMTP/network connection in %s for host %s even with valid credentials and kill switch off',
      async (envName, host) => {
        await jest.isolateModulesAsync(async () => {
          process.env.NODE_ENV = envName;
          process.env.EMAIL_GLOBAL_KILL_SWITCH = 'false';
          jest.dontMock('nodemailer');
          jest.doMock('../src/prisma/client', () => ({
            __esModule: true,
            default: mockPrisma,
            prisma: mockPrisma,
          }));
          jest.doMock('../src/services/platformSettingsService', () => ({
            getActiveSmtpCredentials: jest.fn().mockResolvedValue({
              host,
              port: 59999,
              secure: false,
              username: 'smtp-user@cfms.example.org',
              password: 'valid-smtp-password',
              senderEmail: 'noreply@cfms.example.org',
              senderName: 'CFMS Platform',
            }),
          }));

          const isolatedEmailService = require('../src/services/emailService');
          const result = await isolatedEmailService.sendEmail({
            to: 'user@example.org',
            subject: 'Non-Prod Isolation Check',
            text: 'No network dispatch expected.',
            scope: 'platform',
            messageClass: 'security',
          });

          expect(result.accepted).toBe(true);
          expect(result.status).toBe('mocked_local');
        });
      }
    );
  });

  describe('Bilingual security templates', () => {
    it('renders Arabic RTL and English LTR for mfaSecurityEmailTemplate and accountInvitationEmailTemplate with escaped variables', () => {
      const mfaAr = mfaSecurityEmailTemplate.render(
        {
          event: 'admin_reset',
          occurredAt: '2026-12-07T00:00:00Z',
        },
        { language: 'ar', timezone: 'UTC' }
      );
      expect(mfaAr.html).toContain('dir="rtl"');
      expect(mfaAr.subject).toContain('المصادقة متعددة العوامل');

      const inviteEn = accountInvitationEmailTemplate.render(
        {
          organizationName: 'Acme & Co <script>alert(1)</script>',
          inviteUrl: 'https://cfms.example.org/invite?token=abc',
          expiresAt: '2026-12-10T00:00:00Z',
        },
        { language: 'en', timezone: 'UTC' }
      );
      expect(inviteEn.html).toContain('dir="ltr"');
      expect(inviteEn.html).toContain('Acme &amp; Co &lt;script&gt;alert(1)&lt;/script&gt;');
      expect(inviteEn.html).not.toContain('<script>');
      expect(inviteEn.html).toContain('https://cfms.example.org/invite?token=abc');
    });

    it('renders passwordResetEmailTemplate in Arabic and English', () => {
      const reset = passwordResetEmailTemplate.render(
        { resetUrl: 'https://cfms.example.org/reset-password?token=tok-1' },
        { language: 'ar' }
      );
      expect(reset.html).toContain('dir="rtl"');
      expect(reset.text).toContain('https://cfms.example.org/reset-password?token=tok-1');
    });
  });

  describe('forgotPassword & sendPasswordResetEmail characterization', () => {
    it('keeps forgotPassword response unchanged and never logs reset tokens or URLs', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      const secretToken = 'raw-secret-reset-token-999';
      issuePasswordResetToken.mockResolvedValue(secretToken);

      const req = {
        body: { email: 'user@example.org' },
        ip: '127.0.0.1',
        get: jest.fn(() => 'jest-agent'),
      };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };

      await new Promise((resolve) => {
        res.json = jest.fn(() => resolve());
        forgotPassword(req, res, () => resolve());
      });

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        message: 'إذا كان البريد الإلكتروني مرتبطاً بحساب، فسيتم إرسال تعليمات إعادة التعيين إليه',
      });

      const allLogs = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errorSpy.mock.calls.flat(),
      ]
        .map((v) => String(v))
        .join(' ');
      expect(allLogs).not.toContain(secretToken);

      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it('returns accepted: false for sendPasswordResetEmail when kill switch is active without leaking token', async () => {
      process.env.EMAIL_GLOBAL_KILL_SWITCH = 'true';
      const result = await sendPasswordResetEmail('user@example.org', 'secret-tok', 15);
      expect(result).toEqual({ accepted: false });
      expect(mockSendMail).not.toHaveBeenCalled();
    });

    it('returns identical generic 200 response for nonexistent account and on SMTP delivery failure without logging token or URL', async () => {
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      // Nonexistent account
      issuePasswordResetToken.mockResolvedValue(null);
      const reqMissing = {
        body: { email: 'missing@example.org' },
        ip: '127.0.0.1',
        get: jest.fn(() => 'jest-agent'),
      };
      const resMissing = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await new Promise((resolve) => {
        resMissing.json = jest.fn(() => resolve());
        forgotPassword(reqMissing, resMissing, () => resolve());
      });

      // Existing account with SMTP delivery failure
      const secretToken = 'raw-secret-fail-token-777';
      issuePasswordResetToken.mockResolvedValue(secretToken);
      mockSendMail.mockRejectedValue(new Error('ECONNREFUSED'));
      const reqFail = {
        body: { email: 'user@example.org' },
        ip: '127.0.0.1',
        get: jest.fn(() => 'jest-agent'),
      };
      const resFail = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      await new Promise((resolve) => {
        resFail.json = jest.fn(() => resolve());
        forgotPassword(reqFail, resFail, () => resolve());
      });

      const expectedBody = {
        success: true,
        message: 'إذا كان البريد الإلكتروني مرتبطاً بحساب، فسيتم إرسال تعليمات إعادة التعيين إليه',
      };
      expect(resMissing.status).toHaveBeenCalledWith(200);
      expect(resFail.status).toHaveBeenCalledWith(200);
      expect(resMissing.json.mock.calls[0][0]).toEqual(expectedBody);
      expect(resFail.json.mock.calls[0][0]).toEqual(expectedBody);

      const allLogs = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errorSpy.mock.calls.flat(),
      ]
        .map((v) => String(v))
        .join(' ');
      expect(allLogs).not.toContain(secretToken);
      expect(allLogs).not.toContain('reset-password?token=');

      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });
  });
});
