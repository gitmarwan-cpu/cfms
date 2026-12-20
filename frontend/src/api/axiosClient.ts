import axios, { type AxiosError, type AxiosInstance } from 'axios';

export interface ApiErrorDetail {
  field?: string;
  message?: string;
  [key: string]: unknown;
}

export interface ApiErrorResponse {
  message?: string;
  details?: ApiErrorDetail[] | { code?: string; [key: string]: unknown };
}

export interface ApiClientError {
  message: string;
  details: ApiErrorDetail[];
  status?: number;
  code?: string;
}

const NON_SESSION_EXPIRY_401_CODES = new Set([
  'MFA_INVALID_CODE',
  'MFA_CODE_REQUIRED',
  'INVALID_CURRENT_PASSWORD',
]);

const extractErrorCode = (details: ApiErrorResponse['details']): string | undefined => {
  if (!details) return undefined;
  if (!Array.isArray(details) && typeof details === 'object' && typeof details.code === 'string') {
    return details.code;
  }
  return undefined;
};

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:4000/api';

const axiosClient: AxiosInstance = axios.create({
  baseURL: API_BASE_URL,
  timeout: 15000,
});

/**
 * Resolves internal `/api/...` asset paths (such as managed organization logos)
 * against the configured API origin while preserving absolute external URLs.
 */
export const resolveApiAssetUrl = (url: string | null | undefined): string | null => {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  if (!url.startsWith('/api/')) return url;
  try {
    const apiOrigin = new URL(API_BASE_URL, window.location.origin).origin;
    return `${apiOrigin}${url}`;
  } catch {
    return url;
  }
};

/**
 * Session-scoped key holding the currently selected organization id. Written
 * only by AuthContext after validating the id against /auth/me memberships;
 * read by the request interceptor below. Never trust it for authorization —
 * the backend validates the header against active memberships server-side.
 */
export const ORGANIZATION_STORAGE_KEY = 'cfms_org_id';

/** Requests that are context-free by design: authentication, public portal, and platform scope. */
const NON_TENANT_PATH_MARKERS = ['/auth/', '/public/', '/locations/'];

axiosClient.interceptors.request.use((config) => {
  const token = localStorage.getItem('cfms_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }

  // Tenant context: tenant-scoped APIs always carry the selected organization.
  // The header is set unconditionally (overwriting any caller-supplied value)
  // so no API module can inject an unrelated organization id. The backend
  // remains authoritative: it validates the header against active memberships
  // and ignores it entirely for /auth/*, /public/:orgSlug/*, and /platform/* routes.
  const url = config.url ?? '';
  const isPlatformRequest = url === '/platform' || url.includes('/platform/');
  const isLocationRequest = url === '/locations' || url.includes('/locations/');
  const isTenantScoped = !NON_TENANT_PATH_MARKERS.some((marker) => url.includes(marker));
  if (isPlatformRequest || isLocationRequest) {
    delete config.headers['X-Organization-Id'];
    delete config.headers['x-organization-id'];
  } else if (isTenantScoped) {
    const organizationId = sessionStorage.getItem(ORGANIZATION_STORAGE_KEY);
    if (organizationId) {
      config.headers['X-Organization-Id'] = organizationId;
    }
  }
  return config;
});

axiosClient.interceptors.response.use(
  (response) => response,
  (error: AxiosError<ApiErrorResponse>) => {
    const rawDetails = error.response?.data?.details;
    const errorCode = extractErrorCode(rawDetails);
    if (error.response?.status === 401 && !(errorCode && NON_SESSION_EXPIRY_401_CODES.has(errorCode))) {
      window.dispatchEvent(new CustomEvent('cfms_unauthorized'));
    }
    const message =
      error.response?.data?.message || 'حدث خطأ في الاتصال بالخادم، الرجاء المحاولة لاحقاً';
    const details = Array.isArray(rawDetails) ? rawDetails : [];
    return Promise.reject({
      message,
      details,
      status: error.response?.status,
      code: errorCode,
    } satisfies ApiClientError);
  }
);

export default axiosClient;
