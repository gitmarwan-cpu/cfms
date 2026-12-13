import axiosClient from './axiosClient';

export interface EmailSettings {
  source: 'database' | 'environment' | 'none';
  status: 'active' | 'error' | 'unconfigured';
  errorDetail: 'decryption_failed' | 'database_unavailable' | 'migration_missing' | 'key_missing' | null;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  senderEmail: string;
  senderName: string;
  hasPassword: boolean;
  updatedAt: string | null;
}

export interface EncryptionKeyStatus {
  status: 'valid' | 'missing' | 'invalid' | 'provider_unavailable';
  configured: boolean;
  valid: boolean;
  provider: 'deployment_env' | 'secret_file' | 'local_env_file';
  providerLabel: string;
  persistenceMode: 'deployment_secret' | 'secret_file' | 'local_env_file';
  canInitialize: boolean;
  writable: boolean;
  lastConfiguredAt: string | null;
  guidance: string;
}

export interface UpdateEmailSettingsPayload {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  senderEmail: string;
  senderName?: string;
  password?: string;
}

interface ApiEnvelope<T> {
  success: boolean;
  message?: string;
  data: T;
}

const unwrap = async <T>(request: Promise<{ data: ApiEnvelope<T> }>): Promise<T> => (await request).data.data;

export const fetchEmailSettings = (): Promise<EmailSettings> =>
  unwrap<EmailSettings>(axiosClient.get('/platform/settings/email'));

export const updateEmailSettings = (payload: UpdateEmailSettingsPayload): Promise<EmailSettings> =>
  unwrap<EmailSettings>(axiosClient.put('/platform/settings/email', payload));

export const sendTestEmail = async (): Promise<{ message: string }> => {
  const response = await axiosClient.post<{ success: boolean; message: string }>('/platform/settings/email/test', {});
  return { message: response.data.message };
};

export const fetchEncryptionKeyStatus = (): Promise<EncryptionKeyStatus> =>
  unwrap<EncryptionKeyStatus>(axiosClient.get('/platform/settings/encryption-key'));

export const initializeEncryptionKey = async (): Promise<{ status: EncryptionKeyStatus; message: string }> => {
  const response = await axiosClient.post<ApiEnvelope<EncryptionKeyStatus>>(
    '/platform/settings/encryption-key/initialize',
    { confirmInitialize: true }
  );
  return {
    status: response.data.data,
    message: response.data.message || 'تم توليد وتهيئة مفتاح التشفير بنجاح على الخادم الخلفي',
  };
};
