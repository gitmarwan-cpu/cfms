import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestAuditContext {
  ipAddress: string | null;
}

const requestContextStorage = new AsyncLocalStorage<RequestAuditContext>();

export const runWithRequestContext = <T>(context: RequestAuditContext, callback: () => T): T =>
  requestContextStorage.run(context, callback);

export const getRequestContext = (): RequestAuditContext | undefined => requestContextStorage.getStore();

export const getRequestIpAddress = (): string | null => requestContextStorage.getStore()?.ipAddress ?? null;
