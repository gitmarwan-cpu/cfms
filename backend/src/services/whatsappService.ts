import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { decryptSecret, isEncryptedSecretFormat } from '../utils/encryption';
import { validateFrontendUrl } from './emailService';

export type WhatsAppProvider = 'twilio' | 'meta' | 'custom';

export interface WhatsAppConfig {
  enabled: boolean;
  provider: WhatsAppProvider;
  sendReference: boolean;
  sendPin: boolean;
  sendTrackingUrl: boolean;
  notifyOnStatusChange: boolean;
  notifyOnResolved: boolean;
  notifyOnClosed: boolean;
  apiKey?: string;
  phoneNumberId?: string;
}

export const DEFAULT_WHATSAPP_CONFIG: Omit<WhatsAppConfig, 'apiKey' | 'phoneNumberId'> = {
  enabled: false,
  provider: 'meta',
  sendReference: true,
  sendPin: true,
  sendTrackingUrl: false,
  notifyOnStatusChange: false,
  notifyOnResolved: false,
  notifyOnClosed: false,
};

const META_GRAPH_BASE_URL = 'https://graph.facebook.com';
export const META_HTTP_TIMEOUT_MS = 10_000;

class WhatsAppConfigurationError extends Error {}

class MetaHttpError extends Error {
  constructor(public readonly status: number) {
    super('Meta WhatsApp request failed');
    this.name = 'MetaHttpError';
  }
}

const normalizeWhatsAppPhoneNumber = (value: string): string | null => {
  const trimmed = value.trim();
  if (!trimmed.startsWith('+') && !trimmed.startsWith('00')) return null;

  const compact = trimmed.replace(/[\s().-]/g, '');
  const digits = compact.startsWith('+') ? compact.slice(1) : compact.slice(2);
  if (!/^[1-9]\d{7,14}$/.test(digits)) return null;
  return digits;
};

const resolveStoredApiToken = (value: unknown): string => {
  if (typeof value !== 'string' || !value.trim()) {
    throw new WhatsAppConfigurationError('Missing Meta credential');
  }

  const storedValue = value.trim();
  return isEncryptedSecretFormat(storedValue) ? decryptSecret(storedValue) : storedValue;
};

const getMetaConfiguration = (whatsappConfig: WhatsAppConfig) => {
  const graphApiVersion = process.env.META_GRAPH_API_VERSION?.trim();
  const templateName = process.env.META_WHATSAPP_TEMPLATE_NAME?.trim();
  const templateLanguage = process.env.META_WHATSAPP_TEMPLATE_LANGUAGE?.trim();
  const phoneNumberId = whatsappConfig.phoneNumberId?.trim();

  if (!graphApiVersion || !/^v\d+\.\d+$/.test(graphApiVersion)) {
    throw new WhatsAppConfigurationError('Invalid Meta Graph API version');
  }
  if (!templateName || !/^[a-z0-9_]+$/.test(templateName) || !templateLanguage) {
    throw new WhatsAppConfigurationError('Approved Meta WhatsApp template configuration is missing');
  }
  if (!phoneNumberId || !/^\d+$/.test(phoneNumberId)) {
    throw new WhatsAppConfigurationError('Invalid Meta WhatsApp phone number id');
  }

  return {
    apiToken: resolveStoredApiToken(whatsappConfig.apiKey),
    graphApiVersion,
    phoneNumberId,
    templateName,
    templateLanguage,
  };
};

const buildPublicTrackingUrl = (organizationSlug: string): string => {
  const origin = validateFrontendUrl();
  return new URL(`/${encodeURIComponent(organizationSlug)}/track`, `${origin}/`).toString();
};

const buildReceiptText = (
  whatsappConfig: WhatsAppConfig,
  referenceCode: string,
  trackingPin: string,
  trackingUrl?: string,
): string => {
  const lines = ['تم استلام طلبكم بنجاح.'];
  if (whatsappConfig.sendReference) lines.push(`رقم المرجع: ${referenceCode}`);
  if (whatsappConfig.sendPin) lines.push(`رمز التتبع: ${trackingPin}`);
  if (whatsappConfig.sendTrackingUrl && trackingUrl) lines.push(`رابط المتابعة: ${trackingUrl}`);
  return lines.join('\n');
};

const sendMetaTemplateMessage = async (
  configuration: ReturnType<typeof getMetaConfiguration>,
  recipient: string,
  messageText: string,
): Promise<void> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), META_HTTP_TIMEOUT_MS);

  try {
    const response = await fetch(
      `${META_GRAPH_BASE_URL}/${configuration.graphApiVersion}/${configuration.phoneNumberId}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${configuration.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: recipient,
          type: 'template',
          template: {
            name: configuration.templateName,
            language: { code: configuration.templateLanguage },
            components: [{
              type: 'body',
              parameters: [{ type: 'text', text: messageText }],
            }],
          },
        }),
        signal: controller.signal,
      },
    );

    if (!response.ok) throw new MetaHttpError(response.status);
  } finally {
    clearTimeout(timeout);
  }
};

const sanitizeMetaError = (error: unknown): string => {
  if (error instanceof MetaHttpError) return `provider_http_${error.status}`;
  if (error instanceof Error && error.name === 'AbortError') return 'provider_timeout';
  if (error instanceof WhatsAppConfigurationError) return 'configuration_error';
  return 'provider_request_error';
};

/**
 * Clean provider abstraction for WhatsApp messaging.
 * Currently disabled by default. Requires external configuration per organization.
 */
export const sendComplaintReceipt = async (
  organizationId: number,
  phone: string,
  referenceCode: string,
  trackingPin: string
): Promise<void> => {
  try {
    if (!phone) return;

    // 1. Fetch organization settings
    const org = await prisma.organizations.findUnique({
      where: { id: organizationId },
      select: { slug: true, notification_settings: true },
    });

    if (!org || !org.notification_settings) return;

    const settings = org.notification_settings as Record<string, any>;
    const whatsappConfig = {
      ...DEFAULT_WHATSAPP_CONFIG,
      ...(settings.whatsapp as Partial<WhatsAppConfig> | undefined),
    } as WhatsAppConfig;

    // 2. Check if enabled
    if (!whatsappConfig.enabled || whatsappConfig.provider !== 'meta') {
      return;
    }

    const normalizedPhone = normalizeWhatsAppPhoneNumber(phone);
    if (!normalizedPhone || !org.slug) return;

    const configuration = getMetaConfiguration(whatsappConfig);
    const trackingUrl = whatsappConfig.sendTrackingUrl ? buildPublicTrackingUrl(org.slug) : undefined;
    const messageText = buildReceiptText(whatsappConfig, referenceCode, trackingPin, trackingUrl);

    await sendMetaTemplateMessage(configuration, normalizedPhone, messageText);
  } catch (error) {
    // WhatsApp failure MUST NOT fail the complaint creation process
    console.error(`[WhatsApp] Receipt delivery skipped: ${sanitizeMetaError(error)}`);
  }
};

export const sendTrackingPinUpdate = async (
  organizationId: number,
  phone: string,
  referenceCode: string,
  trackingPin: string
): Promise<WhatsAppConfig['provider']> => {
  if (!phone) throw new ApiError(400, 'لا توجد وسيلة اتصال متاحة لإرسال رمز المتابعة.');
  
  const org = await prisma.organizations.findUnique({
    where: { id: organizationId },
    select: { notification_settings: true },
  });
  
  if (!org || !org.notification_settings) throw new ApiError(400, 'مزود الخدمة (WhatsApp) غير مهيأ أو غير مفعل.');
  
  const settings = org.notification_settings as Record<string, any>;
  const whatsappConfig = settings.whatsapp as WhatsAppConfig | undefined;
  
  if (!whatsappConfig || !whatsappConfig.enabled) {
    throw new ApiError(400, 'مزود الخدمة (WhatsApp) غير مفعل لإرسال الرمز.');
  }

  try {
    console.log('[WhatsApp:Update] Tracking PIN delivery is not implemented in this phase.');
    return whatsappConfig.provider;
  } catch (error) {
    console.error(`[WhatsApp] Tracking PIN delivery skipped: ${sanitizeMetaError(error)}`);
    throw new ApiError(500, 'فشل إرسال الرمز عبر مزود الخدمة.');
  }
};

export { normalizeWhatsAppPhoneNumber };
