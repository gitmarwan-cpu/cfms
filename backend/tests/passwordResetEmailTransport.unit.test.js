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

const { resetInMemoryEmailRateLimits } = require('../src/services/emailPolicyService');
const { sendEmail, sendPasswordResetEmail } = require('../src/services/emailService');
const { getActiveSmtpCredentials } = require('../src/services/platformSettingsService');
const { issuePasswordResetToken } = require('../src/services/passwordRecoveryService');
const { forgotPassword } = require('../src/controllers/authController');

const VALID_MOCK_CREDENTIALS = {
  source: 'database',
  host: 'smtp.example.test',
  port: 587,
  secure: false,
  username: 'mailer@example.test',
  password: 'mock-smtp-password',
  senderEmail: 'noreply@example.test',
  senderName: 'CFMS Platform',
};

describe('Password Reset SMTP Transport Regression (Unit)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    resetInMemoryEmailRateLimits();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      EMAIL_GLOBAL_KILL_SWITCH: 'false',
      FRONTEND_URL: 'https://portal.cfms.test',
      FORGOT_PASSWORD_MIN_DELAY_MS: '0',
    };
    delete process.env.ALLOW_DEV_RESET_LINK;
    getActiveSmtpCredentials.mockResolvedValue(VALID_MOCK_CREDENTIALS);
    mockSendMail.mockResolvedValue({ messageId: '<msg-1@example.test>' });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('1. Development + password-reset + valid mocked SMTP credentials selects SMTP transport (not jsonTransport)', async () => {
    await jest.isolateModulesAsync(async () => {
      process.env.NODE_ENV = 'development';
      process.env.EMAIL_GLOBAL_KILL_SWITCH = 'false';
      process.env.FRONTEND_URL = 'https://portal.cfms.test';

      const transportConfigs = [];
      const sentPayloads = [];
      jest.dontMock('nodemailer');
      const realNodemailer = require('nodemailer');
      realNodemailer.createTransport = (opts) => {
        transportConfigs.push(opts);
        return {
          sendMail: async (mail) => {
            sentPayloads.push(mail);
            return { messageId: '<dev-smtp-1@example.test>' };
          },
        };
      };
      if (realNodemailer.default) {
        realNodemailer.default.createTransport = realNodemailer.createTransport;
      }
      jest.doMock('../src/prisma/client', () => ({
        __esModule: true,
        default: mockPrisma,
        prisma: mockPrisma,
      }));
      jest.doMock('../src/services/platformSettingsService', () => ({
        getActiveSmtpCredentials: jest.fn().mockResolvedValue(VALID_MOCK_CREDENTIALS),
      }));

      const isolatedEmailService = require('../src/services/emailService');
      const result = await isolatedEmailService.sendPasswordResetEmail('user@example.test', 'dev-reset-tok-1', 101);

      expect(result).toEqual({ accepted: true });
      expect(transportConfigs).toHaveLength(1);
      expect(transportConfigs[0]).not.toHaveProperty('jsonTransport');
      expect(transportConfigs[0]).toMatchObject({
        host: VALID_MOCK_CREDENTIALS.host,
        port: VALID_MOCK_CREDENTIALS.port,
        secure: false,
        auth: {
          user: VALID_MOCK_CREDENTIALS.username,
          pass: VALID_MOCK_CREDENTIALS.password,
        },
      });
      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0].to).toBe('user@example.test');
    });
  });

  it('2. Development + ordinary notification retains local JSON transport', async () => {
    await jest.isolateModulesAsync(async () => {
      process.env.NODE_ENV = 'development';
      process.env.EMAIL_GLOBAL_KILL_SWITCH = 'false';

      const transportConfigs = [];
      jest.dontMock('nodemailer');
      const realNodemailer = require('nodemailer');
      realNodemailer.createTransport = (opts) => {
        transportConfigs.push(opts);
        return {
          sendMail: async () => ({ messageId: '<dev-json-1@example.test>' }),
        };
      };
      if (realNodemailer.default) {
        realNodemailer.default.createTransport = realNodemailer.createTransport;
      }
      jest.doMock('../src/prisma/client', () => ({
        __esModule: true,
        default: mockPrisma,
        prisma: mockPrisma,
      }));
      jest.doMock('../src/services/platformSettingsService', () => ({
        getActiveSmtpCredentials: jest.fn().mockResolvedValue(VALID_MOCK_CREDENTIALS),
      }));

      const isolatedEmailService = require('../src/services/emailService');
      const result = await isolatedEmailService.sendEmail({
        to: 'user@example.test',
        subject: 'Ordinary Notification',
        text: 'Hello from development notification.',
        scope: 'platform',
        messageClass: 'notification',
        eventType: 'complaint.created',
      });

      expect(result.accepted).toBe(true);
      expect(result.status).toBe('mocked_local');
      expect(transportConfigs).toEqual([{ jsonTransport: true }]);
    });
  });

  it('3. Test environment never opens a real SMTP connection and never reports accepted:true or mocked_local for unmocked password-reset', async () => {
    await jest.isolateModulesAsync(async () => {
      process.env.NODE_ENV = 'test';
      process.env.EMAIL_GLOBAL_KILL_SWITCH = 'false';
      process.env.FRONTEND_URL = 'https://portal.cfms.test';

      jest.dontMock('nodemailer');
      jest.doMock('../src/prisma/client', () => ({
        __esModule: true,
        default: mockPrisma,
        prisma: mockPrisma,
      }));
      jest.doMock('../src/services/platformSettingsService', () => ({
        getActiveSmtpCredentials: jest.fn().mockResolvedValue({
          ...VALID_MOCK_CREDENTIALS,
          host: '192.0.2.1',
          port: 59999,
        }),
      }));

      const isolatedEmailService = require('../src/services/emailService');
      const directResult = await isolatedEmailService.sendEmail({
        to: 'user@example.test',
        subject: 'Reset Password',
        text: 'Reset link',
        scope: 'platform',
        messageClass: 'security',
        eventType: 'auth.password_reset',
      });

      expect(directResult.accepted).toBe(false);
      expect(directResult.status).toBe('provider_unconfigured');
      expect(directResult.status).not.toBe('mocked_local');

      const helperResult = await isolatedEmailService.sendPasswordResetEmail('user@example.test', 'test-tok-1', 55);
      expect(helperResult).toEqual({ accepted: false });
    });
  });

  it('4. SMTP failure and decryption failure are not reported as successful delivery', async () => {
    process.env.NODE_ENV = 'development';
    mockSendMail.mockRejectedValueOnce(Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' }));

    await expect(
      sendPasswordResetEmail('user@example.test', 'fail-tok-1', 77)
    ).rejects.toMatchObject({ statusCode: 502 });

    getActiveSmtpCredentials.mockRejectedValueOnce(new Error('Decryption failed'));
    await expect(
      sendPasswordResetEmail('user@example.test', 'fail-tok-2', 78)
    ).rejects.toThrow('Decryption failed');
  });

  it('5. authController does not suppress development fallback when password-reset delivery genuinely fails', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    process.env.NODE_ENV = 'development';
    process.env.ALLOW_DEV_RESET_LINK = 'true';

    const secretToken = 'dev-fallback-tok-999';
    issuePasswordResetToken.mockResolvedValue(secretToken);
    mockSendMail.mockRejectedValueOnce(Object.assign(new Error('Auth failed'), { code: 'EAUTH' }));

    const req = {
      body: { email: 'user@example.test' },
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
      resetUrl: 'https://portal.cfms.test/reset-password?token=dev-fallback-tok-999',
      devResetUrl: 'https://portal.cfms.test/reset-password?token=dev-fallback-tok-999',
    });

    errorSpy.mockRestore();
  });

  it('6. Preserves rate-limit enforcement and generic HTTP 200 response without leaking secrets', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    process.env.NODE_ENV = 'development';

    for (let i = 0; i < 60; i += 1) {
      const attempt = await sendPasswordResetEmail('rate@example.test', `tok-rate-${i}`, 10);
      expect(attempt).toEqual({ accepted: true });
    }

    const rateLimited = await sendPasswordResetEmail('rate@example.test', 'tok-rate-61', 10);
    expect(rateLimited).toEqual({ accepted: false });

    const secretToken = 'generic-secret-tok-555';
    issuePasswordResetToken.mockResolvedValue(secretToken);
    mockSendMail.mockRejectedValueOnce(Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }));

    const req = {
      body: { email: 'rate@example.test' },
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
    ].map(String).join(' ');
    expect(allLogs).not.toContain(secretToken);
    expect(allLogs).not.toContain('rate@example.test');
    expect(allLogs).not.toContain(VALID_MOCK_CREDENTIALS.password);

    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
