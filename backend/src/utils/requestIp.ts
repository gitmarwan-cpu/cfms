import type { AppRequest } from '../types/http';

const MAX_IP_LENGTH = 64;

export const normalizeClientIp = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_IP_LENGTH) : null;
};

/**
 * Extracts the client IP address without trusting client-spoofed
 * X-Forwarded-For headers unless Express `trust proxy` is explicitly enabled.
 */
export const extractClientIp = (
  req: Pick<AppRequest, 'headers' | 'ip' | 'socket' | 'app'> | undefined | null
): string | null => {
  if (!req) return null;
  const trustProxy = Boolean(req.app?.get?.('trust proxy'));
  const forwarded = trustProxy ? req.headers?.['x-forwarded-for'] : undefined;
  const forwardedIp = Array.isArray(forwarded)
    ? forwarded[0]
    : typeof forwarded === 'string'
      ? forwarded.split(',')[0]
      : undefined;

  return normalizeClientIp(forwardedIp) || normalizeClientIp(req.ip) || normalizeClientIp(req.socket?.remoteAddress);
};
