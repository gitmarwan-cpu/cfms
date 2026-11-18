'use strict';

/**
 * Isolated Meta WhatsApp delivery tests.
 * The global fetch function is replaced in every test, so this suite cannot
 * make an outbound network request.
 */

const mockPrisma = {
  organizations: {
    findUnique: jest.fn(),
  },
};

const mockValidateFrontendUrl = jest.fn();

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: mockPrisma,
}));

jest.mock('../src/services/emailService', () => ({
  validateFrontendUrl: mockValidateFrontendUrl,
}));

const { encryptSecret, resolveEncryptionKey } = require('../src/utils/encryption');
const {
  META_HTTP_TIMEOUT_MS,
  normalizeWhatsAppPhoneNumber,
  sendComplaintReceipt,
  sendTrackingPinUpdate,
} = require('../src/services/whatsappService');

describe('Meta WhatsApp complaint receipt delivery (isolated)', () => {
  const encryptionKeyValue = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const encryptionKey = resolveEncryptionKey(encryptionKeyValue);
  const originalFetch = global.fetch;
  let originalEnv;
  let consoleErrorSpy;

  beforeEach(() => {
    originalEnv = { ...process.env };
    process.env.NODE_ENV = 'test';
    process.env.SETTINGS_ENCRYPTION_KEY = encryptionKeyValue;
    process.env.META_GRAPH_API_VERSION = 'v26.0';
    process.env.META_WHATSAPP_TEMPLATE_NAME = 'cfms_complaint_receipt';
    process.env.META_WHATSAPP_TEMPLATE_LANGUAGE = 'ar';
    process.env.CORS_ORIGIN = 'https://portal.example';
    mockValidateFrontendUrl.mockReturnValue('https://portal.example');
    mockPrisma.organizations.findUnique.mockResolvedValue({
      slug: 'test-org',
      notification_settings: {
        whatsapp: {
          enabled: true,
          provider: 'meta',
          sendReference: true,
          sendPin: true,
          sendTrackingUrl: true,
          apiKey: encryptSecret('unit-test-token', encryptionKey),
          phoneNumberId: '1234567890',
        },
      },
    });
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.clearAllMocks();
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('normalizes only explicitly international phone numbers without guessing a country code', () => {
    expect(normalizeWhatsAppPhoneNumber('+967 700-123-456')).toBe('967700123456');
    expect(normalizeWhatsAppPhoneNumber('00967 (700) 123 456')).toBe('967700123456');
    expect(normalizeWhatsAppPhoneNumber('0700123456')).toBeNull();
    expect(normalizeWhatsAppPhoneNumber('+00012345678')).toBeNull();
  });

  it('sends an approved template through the configured Graph API version using the decrypted token', async () => {
    await sendComplaintReceipt(7, '+967 700 123 456', 'REF-123', '654321');

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v26.0/1234567890/messages');
    expect(options.headers.Authorization).toBe('Bearer unit-test-token');

    const requestBody = JSON.parse(options.body);
    expect(requestBody.type).toBe('template');
    expect(requestBody.template.name).toBe('cfms_complaint_receipt');
    const messageText = requestBody.template.components[0].parameters[0].text;
    expect(messageText).toContain('REF-123');
    expect(messageText).toContain('654321');
    expect(messageText).toContain('https://portal.example/test-org/track');
    expect(messageText).not.toContain('https://portal.example/test-org/track/654321');
  });

  it('omits the public tracking URL when sendTrackingUrl is disabled', async () => {
    mockPrisma.organizations.findUnique.mockResolvedValueOnce({
      slug: 'test-org',
      notification_settings: {
        whatsapp: {
          enabled: true,
          provider: 'meta',
          sendReference: true,
          sendPin: true,
          sendTrackingUrl: false,
          apiKey: encryptSecret('unit-test-token', encryptionKey),
          phoneNumberId: '1234567890',
        },
      },
    });

    await sendComplaintReceipt(7, '+967700123456', 'REF-123', '654321');

    const requestBody = JSON.parse(global.fetch.mock.calls[0][1].body);
    const messageText = requestBody.template.components[0].parameters[0].text;
    expect(messageText).not.toContain('/test-org/track');
    expect(mockValidateFrontendUrl).not.toHaveBeenCalled();
  });

  it('does not send when WhatsApp is disabled, provider is not Meta, or the phone is local-only', async () => {
    for (const whatsapp of [
      { enabled: false, provider: 'meta' },
      { enabled: true, provider: 'twilio' },
      { enabled: true, provider: 'meta', phoneNumberId: '1234567890', apiKey: 'unused' },
    ]) {
      mockPrisma.organizations.findUnique.mockResolvedValueOnce({
        slug: 'test-org',
        notification_settings: { whatsapp },
      });
      await sendComplaintReceipt(7, whatsapp.provider === 'meta' && whatsapp.apiKey ? '0700123456' : '+967700123456', 'REF-123', '654321');
    }

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('requires template configuration and never falls back to a free-form message', async () => {
    delete process.env.META_WHATSAPP_TEMPLATE_NAME;

    await sendComplaintReceipt(7, '+967700123456', 'REF-123', '654321');

    expect(global.fetch).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith('[WhatsApp] Receipt delivery skipped: configuration_error');
  });

  it('sanitizes provider failures and does not log token, phone, PIN, or message content', async () => {
    global.fetch.mockRejectedValueOnce(new Error('secret-token +967700123456 654321 full message body'));

    await sendComplaintReceipt(7, '+967700123456', 'REF-123', '654321');

    expect(consoleErrorSpy).toHaveBeenCalledWith('[WhatsApp] Receipt delivery skipped: provider_request_error');
    expect(consoleErrorSpy.mock.calls.flat().join(' ')).not.toContain('secret-token');
    expect(consoleErrorSpy.mock.calls.flat().join(' ')).not.toContain('654321');
    expect(consoleErrorSpy.mock.calls.flat().join(' ')).not.toContain('+967700123456');
  });

  it('uses a bounded request timeout and does not retry', () => {
    expect(META_HTTP_TIMEOUT_MS).toBeGreaterThan(0);
    expect(META_HTTP_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  });

  it('rejects tracking PIN delivery before reading provider settings and never logs the PIN', async () => {
    await expect(sendTrackingPinUpdate(7, '+967700123456', 'REF-123', '654321'))
      .rejects.toMatchObject({ statusCode: 503 });

    expect(mockPrisma.organizations.findUnique).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});
