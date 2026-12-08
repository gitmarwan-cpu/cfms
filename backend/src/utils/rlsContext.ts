import { AsyncLocalStorage } from 'node:async_hooks';

export type RlsContext =
  | { mode: 'tenant'; organizationId: number }
  | { mode: 'auth_user'; userId: number }
  | { mode: 'auth_anonymous' }
  | { mode: 'platform_admin' }
  | { mode: 'worker_outbox' }
  | { mode: 'worker_email_outbox' };

interface RlsStoreState {
  context: RlsContext | null;
  inTransaction: boolean;
}

const rlsStorage = new AsyncLocalStorage<RlsStoreState>();

export const runWithRlsContext = <T>(context: RlsContext, callback: () => T): T => {
  const current = rlsStorage.getStore();
  return rlsStorage.run(
    {
      context,
      inTransaction: current?.inTransaction ?? false,
    },
    callback
  );
};

export const runInsideRlsTransaction = <T>(callback: () => T): T => {
  const current = rlsStorage.getStore();
  return rlsStorage.run(
    {
      context: current?.context ?? null,
      inTransaction: true,
    },
    callback
  );
};

export const getRlsContext = (): RlsContext | null => rlsStorage.getStore()?.context ?? null;

export const isInsideRlsTransaction = (): boolean => rlsStorage.getStore()?.inTransaction ?? false;

export const toRlsGucParameters = (context: RlsContext | null): {
  mode: string;
  organizationId: string;
  userId: string;
} => {
  if (!context) {
    return { mode: '', organizationId: '', userId: '' };
  }
  switch (context.mode) {
    case 'tenant':
      return {
        mode: 'tenant',
        organizationId: String(context.organizationId),
        userId: '',
      };
    case 'auth_user':
      return {
        mode: 'auth_user',
        organizationId: '',
        userId: String(context.userId),
      };
    case 'auth_anonymous':
      return { mode: 'auth_anonymous', organizationId: '', userId: '' };
    case 'platform_admin':
      return { mode: 'platform_admin', organizationId: '', userId: '' };
    case 'worker_outbox':
      return { mode: 'worker_outbox', organizationId: '', userId: '' };
    case 'worker_email_outbox':
      return { mode: 'worker_email_outbox', organizationId: '', userId: '' };
  }
};
