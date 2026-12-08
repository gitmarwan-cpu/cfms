import { PrismaClient } from '@prisma/client';
import { applyRlsGucsToTransaction } from './rlsTransaction';
import { getRlsContext, runInsideRlsTransaction } from '../utils/rlsContext';

const RAW_RLS_METHODS = new Set([
  '$queryRaw',
  '$queryRawUnsafe',
  '$executeRaw',
  '$executeRawUnsafe',
]);

/**
 * Wraps a PrismaClient instance so that whenever an `RlsContext` is active in
 * `AsyncLocalStorage`, every standalone query, raw SQL call, and `$transaction`
 * executes inside a PostgreSQL transaction whose `SET LOCAL` GUCs (`app.rls_mode`,
 * `app.current_organization_id`, `app.current_user_id`) are injected first.
 *
 * When no `RlsContext` is active (`null`), queries run without starting extra
 * transactions and PostgreSQL RLS remains fail-closed (`app.rls_mode = ''`).
 */
export const createRlsAwarePrismaClient = (basePrisma: PrismaClient): PrismaClient => {
  const modelProxies = new Map<string | symbol, unknown>();
  const overrides = new Map<string | symbol, PropertyDescriptor>();

  const defaultTransaction = (arg: unknown, options?: unknown) => {
    const context = getRlsContext();

    if (typeof arg === 'function') {
      return basePrisma.$transaction(async (tx) => {
        await applyRlsGucsToTransaction(tx, context);
        return runInsideRlsTransaction(() => (arg as (tx: unknown) => Promise<unknown>)(tx));
      }, options as any);
    }

    if (Array.isArray(arg) && context !== null) {
      const gucSetup = (basePrisma as any).$executeRaw`
        SELECT
          set_config('app.rls_mode', ${context.mode}, true),
          set_config('app.current_organization_id', ${context.mode === 'tenant' ? String(context.organizationId) : ''}, true),
          set_config('app.current_user_id', ${context.mode === 'auth_user' ? String(context.userId) : ''}, true)
      `;
      return basePrisma.$transaction([gucSetup, ...arg] as any, options as any).then((results) =>
        results.slice(1)
      );
    }

    return (basePrisma.$transaction as any)(arg, options);
  };

  return new Proxy(basePrisma, {
    get(target, prop, receiver) {
      if (overrides.has(prop)) {
        const descriptor = overrides.get(prop)!;
        if (descriptor.get) return descriptor.get.call(receiver);
        return descriptor.value;
      }

      if (prop === '$transaction') {
        return defaultTransaction;
      }

      if (typeof prop === 'string' && RAW_RLS_METHODS.has(prop)) {
        return (...args: unknown[]) => {
          const context = getRlsContext();
          if (context === null) {
            return (target as any)[prop](...args);
          }
          return target.$transaction(async (tx) => {
            await applyRlsGucsToTransaction(tx, context);
            return runInsideRlsTransaction(() => (tx as any)[prop](...args));
          });
        };
      }

      const value = Reflect.get(target, prop, target);

      if (typeof prop === 'string' && !prop.startsWith('$') && !prop.startsWith('_') && value && typeof value === 'object') {
        if (!modelProxies.has(prop)) {
          const modelProxy = new Proxy(value, {
            get(modelTarget, method) {
              const member = Reflect.get(modelTarget, method, modelTarget);
              if (typeof member !== 'function') return member;

              return (...args: unknown[]) => {
                const context = getRlsContext();
                if (context === null) {
                  return member.apply(modelTarget, args);
                }
                return target.$transaction(async (tx) => {
                  await applyRlsGucsToTransaction(tx, context);
                  return runInsideRlsTransaction(() => (tx as any)[prop][method](...args));
                });
              };
            },
          });
          modelProxies.set(prop, modelProxy);
        }
        return modelProxies.get(prop);
      }

      if (typeof value === 'function') {
        return value.bind(target);
      }
      return value ?? Reflect.get(target, prop, receiver);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (overrides.has(prop)) {
        return overrides.get(prop);
      }
      if (prop === '$transaction') {
        return {
          value: defaultTransaction,
          writable: true,
          enumerable: false,
          configurable: true,
        };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    defineProperty(_target, prop, descriptor) {
      overrides.set(prop, descriptor);
      return true;
    },
    set(_target, prop, newValue) {
      overrides.set(prop, {
        value: newValue,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      return true;
    },
    deleteProperty(target, prop) {
      if (overrides.has(prop)) {
        overrides.delete(prop);
        return true;
      }
      return Reflect.deleteProperty(target, prop);
    },
  });
};
