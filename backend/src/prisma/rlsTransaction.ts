import { Prisma, PrismaClient } from '@prisma/client';
import {
  getRlsContext,
  isInsideRlsTransaction,
  runInsideRlsTransaction,
  runWithRlsContext,
  toRlsGucParameters,
  type RlsContext,
} from '../utils/rlsContext';

/**
 * Prisma interactive-transaction client type. Excludes connection-management
 * and $transaction (nesting Prisma interactive transactions is not supported).
 */
export type TransactionClient = Omit<
  PrismaClient,
  '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
>;

export interface RlsTransactionOptions {
  /** Maximum time (ms) the transaction may remain open. Default: 5000. */
  timeout?: number;
  /** Maximum wait (ms) for a connection from the pool. Default: 2000. */
  maxWait?: number;
  /** Prisma isolation level. Default: undefined (server default). */
  isolationLevel?: Prisma.TransactionIsolationLevel;
}

/**
 * Sets transaction-local RLS GUC parameters in a single PostgreSQL round-trip
 * using `set_config(..., true)` (`SET LOCAL` semantics). Values are discarded
 * automatically when the transaction commits or rolls back, preventing leakage
 * across pooled connections.
 */
export const applyRlsGucsToTransaction = async (
  tx: TransactionClient,
  context: RlsContext | null
): Promise<void> => {
  const gucs = toRlsGucParameters(context);
  await (tx as any).$executeRaw`
    SELECT
      set_config('app.rls_mode', ${gucs.mode}, true),
      set_config('app.current_organization_id', ${gucs.organizationId}, true),
      set_config('app.current_user_id', ${gucs.userId}, true)
  `;
};

/**
 * Injects RLS GUC parameters (`app.rls_mode`, `app.current_organization_id`,
 * `app.current_user_id`) at the start of a Prisma interactive transaction,
 * reading the current `RlsContext` from `AsyncLocalStorage`.
 */
export const withRlsTransaction = async <T>(
  prisma: PrismaClient,
  callback: (tx: TransactionClient) => Promise<T>,
  options?: RlsTransactionOptions
): Promise<T> => {
  const context = getRlsContext();
  return withExplicitRlsTransaction(prisma, context, callback, options);
};

/**
 * Runs an explicit Prisma interactive transaction with the supplied `RlsContext`
 * (or fail-closed empty GUCs when `context` is `null`). Safe whether `prisma`
 * is the RLS-aware singleton proxy or a raw `PrismaClient` instance.
 */
export const withExplicitRlsTransaction = async <T>(
  prisma: PrismaClient,
  context: RlsContext | null,
  callback: (tx: TransactionClient) => Promise<T>,
  options?: RlsTransactionOptions
): Promise<T> => {
  const execute = () =>
    prisma.$transaction(
      async (tx) => {
        if (!isInsideRlsTransaction()) {
          await applyRlsGucsToTransaction(tx, context);
          return runInsideRlsTransaction(() => callback(tx));
        }
        return callback(tx);
      },
      {
        timeout: options?.timeout ?? 5000,
        maxWait: options?.maxWait ?? 2000,
        isolationLevel: options?.isolationLevel,
      }
    );

  return context ? runWithRlsContext(context, execute) : execute();
};

/**
 * Read-back helper for integration tests: returns the effective GUC values
 * inside an active Prisma transaction. NOT for production use.
 */
export const readCurrentRlsGucs = async (
  tx: TransactionClient
): Promise<{ mode: string; organizationId: string; userId: string }> => {
  const rows = await (tx as any).$queryRaw`
    SELECT
      current_setting('app.rls_mode', true) AS mode,
      current_setting('app.current_organization_id', true) AS "organizationId",
      current_setting('app.current_user_id', true) AS "userId"
  `;
  const row = (rows as any[])[0];
  return {
    mode: row?.mode ?? '',
    organizationId: row?.organizationId ?? '',
    userId: row?.userId ?? '',
  };
};
