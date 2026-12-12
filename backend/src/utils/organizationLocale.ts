export const DEFAULT_ORGANIZATION_TIMEZONE = 'Asia/Aden';
export const DEFAULT_ORGANIZATION_LANGUAGE = 'ar' as const;

export type SupportedOrganizationLanguage = 'ar' | 'en';
export type TextDirection = 'rtl' | 'ltr';

const MAX_TIMEZONE_LENGTH = 100;

export const isValidIanaTimeZone = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TIMEZONE_LENGTH || /[\s\r\n\0]/.test(trimmed)) {
    return false;
  }

  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
};

export const resolveOrganizationTimeZone = (
  timezone?: unknown
): { timeZone: string; usedFallback: boolean } => {
  if (isValidIanaTimeZone(timezone)) {
    return { timeZone: timezone.trim(), usedFallback: false };
  }
  return { timeZone: DEFAULT_ORGANIZATION_TIMEZONE, usedFallback: true };
};

export const resolveOrganizationLanguage = (
  language?: unknown
): SupportedOrganizationLanguage => {
  if (typeof language !== 'string') return DEFAULT_ORGANIZATION_LANGUAGE;
  const normalized = language.trim().toLowerCase();
  if (normalized === 'en' || normalized.startsWith('en-') || normalized.startsWith('en_')) {
    return 'en';
  }
  if (normalized === 'ar' || normalized.startsWith('ar-') || normalized.startsWith('ar_')) {
    return 'ar';
  }
  return DEFAULT_ORGANIZATION_LANGUAGE;
};

export const getLanguageDirection = (language: SupportedOrganizationLanguage): TextDirection =>
  language === 'en' ? 'ltr' : 'rtl';

export interface FormatOrganizationDateTimeOptions {
  timezone?: unknown;
  language?: unknown;
  includeTime?: boolean;
  includeTimeZoneName?: boolean;
  emptyFallback?: string;
}

const toValidDate = (value: Date | string | number | null | undefined): Date | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

/**
 * Formats a timestamp for server-side communications (such as email templates)
 * using the organization's validated IANA timezone and default language.
 */
export const formatOrganizationDateTime = (
  value: Date | string | number | null | undefined,
  options: FormatOrganizationDateTimeOptions = {}
): string => {
  const date = toValidDate(value);
  if (!date) return options.emptyFallback ?? '—';

  const language = resolveOrganizationLanguage(options.language);
  const { timeZone } = resolveOrganizationTimeZone(options.timezone);
  const locale = language === 'en' ? 'en-US' : 'ar';

  const formatOptions: Intl.DateTimeFormatOptions = {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    ...(options.includeTime !== false
      ? {
          hour: '2-digit',
          minute: '2-digit',
        }
      : {}),
    ...(options.includeTimeZoneName ? { timeZoneName: 'short' } : {}),
  };

  return new Intl.DateTimeFormat(locale, formatOptions).format(date);
};
