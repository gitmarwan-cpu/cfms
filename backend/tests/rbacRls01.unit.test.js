'use strict';

const mockPrisma = {
  $transaction: jest.fn(),
};
jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const {
  runWithRlsContext,
  getRlsContext,
  isInsideRlsTransaction,
  toRlsGucParameters,
} = require('../src/utils/rlsContext.ts');
const { createRlsAwarePrismaClient } = require('../src/prisma/rlsClientProxy.ts');
const {
  applyRlsGucsToTransaction,
  withRlsTransaction,
  withExplicitRlsTransaction,
} = require('../src/prisma/rlsTransaction.ts');
describe('RBAC-RLS-01 Context, GUC Injection & Middleware Wiring', () => {
  describe('rlsContext & toRlsGucParameters', () => {
    it('maps null/unset context to fail-closed empty strings', () => {
      expect(getRlsContext()).toBeNull();
      expect(isInsideRlsTransaction()).toBe(false);
      expect(toRlsGucParameters(null)).toEqual({
        mode: '',
        organizationId: '',
        userId: '',
      });
    });

    it('maps all six execution modes deterministically with existing modes unchanged', () => {
      expect(toRlsGucParameters({ mode: 'tenant', organizationId: 42 })).toEqual({
        mode: 'tenant',
        organizationId: '42',
        userId: '',
      });
      expect(toRlsGucParameters({ mode: 'auth_user', userId: 17 })).toEqual({
        mode: 'auth_user',
        organizationId: '',
        userId: '17',
      });
      expect(toRlsGucParameters({ mode: 'auth_anonymous' })).toEqual({
        mode: 'auth_anonymous',
        organizationId: '',
        userId: '',
      });
      expect(toRlsGucParameters({ mode: 'platform_admin' })).toEqual({
        mode: 'platform_admin',
        organizationId: '',
        userId: '',
      });
      expect(toRlsGucParameters({ mode: 'worker_outbox' })).toEqual({
        mode: 'worker_outbox',
        organizationId: '',
        userId: '',
      });
      expect(toRlsGucParameters({ mode: 'worker_email_outbox' })).toEqual({
        mode: 'worker_email_outbox',
        organizationId: '',
        userId: '',
      });
    });

    it('isolates AsyncLocalStorage state across concurrent async operations', async () => {
      const observed = await Promise.all([
        runWithRlsContext({ mode: 'tenant', organizationId: 10 }, async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          return getRlsContext();
        }),
        runWithRlsContext({ mode: 'tenant', organizationId: 20 }, async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return getRlsContext();
        }),
        runWithRlsContext({ mode: 'platform_admin' }, async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return getRlsContext();
        }),
      ]);

      expect(observed).toEqual([
        { mode: 'tenant', organizationId: 10 },
        { mode: 'tenant', organizationId: 20 },
        { mode: 'platform_admin' },
      ]);
      expect(getRlsContext()).toBeNull();
    });
  });

  describe('createRlsAwarePrismaClient & rlsTransaction', () => {
    const buildFakeBasePrisma = () => {
      const executed = [];
      const txClient = {
        $executeRaw: jest.fn(async (strings, ...values) => {
          executed.push({ sql: strings.join('?'), values });
          return 1;
        }),
        $queryRaw: jest.fn(async () => [{ ok: true }]),
        complaints: {
          findMany: jest.fn(async (args) => [{ id: 1, args }]),
        },
      };

      const basePrisma = {
        $transaction: jest.fn(async (fnOrOps) => {
          if (typeof fnOrOps === 'function') {
            return fnOrOps(txClient);
          }
          return Promise.all(fnOrOps);
        }),
        $executeRaw: jest.fn(async () => 1),
        $queryRaw: jest.fn(async () => [{ ok: 'direct' }]),
        complaints: {
          findMany: jest.fn(async () => [{ id: 'direct' }]),
        },
        _txClient: txClient,
        _executed: executed,
      };
      return basePrisma;
    };

    it('passes queries directly without opening a transaction when no RLS context is set', async () => {
      const base = buildFakeBasePrisma();
      const proxied = createRlsAwarePrismaClient(base);

      const rows = await proxied.complaints.findMany({ where: { id: 1 } });
      expect(rows).toEqual([{ id: 'direct' }]);
      expect(base.$transaction).not.toHaveBeenCalled();
      expect(base.complaints.findMany).toHaveBeenCalledTimes(1);

      const raw = await proxied.$queryRaw`SELECT 1`;
      expect(raw).toEqual([{ ok: 'direct' }]);
      expect(base.$transaction).not.toHaveBeenCalled();
    });

    it('wraps standalone model queries in a transaction with transaction-local set_config(..., true)', async () => {
      const base = buildFakeBasePrisma();
      const proxied = createRlsAwarePrismaClient(base);

      const rows = await runWithRlsContext({ mode: 'tenant', organizationId: 99 }, () =>
        proxied.complaints.findMany({ take: 5 })
      );

      expect(base.$transaction).toHaveBeenCalledTimes(1);
      expect(base._executed).toHaveLength(1);
      expect(base._executed[0].sql).toContain("set_config('app.rls_mode'");
      expect(base._executed[0].values).toEqual(['tenant', '99', '']);
      expect(rows).toEqual([{ id: 1, args: { take: 5 } }]);
    });

    it('wraps standalone $queryRaw in a transaction with set_config(..., true)', async () => {
      const base = buildFakeBasePrisma();
      const proxied = createRlsAwarePrismaClient(base);

      const result = await runWithRlsContext({ mode: 'tenant', organizationId: 55 }, () =>
        proxied.$queryRaw`SELECT COUNT(*) FROM complaints`
      );

      expect(base.$transaction).toHaveBeenCalledTimes(1);
      expect(base._executed[0].values).toEqual(['tenant', '55', '']);
      expect(result).toEqual([{ ok: true }]);
    });

    it('injects GUCs once for explicit $transaction and withExplicitRlsTransaction', async () => {
      const base = buildFakeBasePrisma();
      const proxied = createRlsAwarePrismaClient(base);

      await withExplicitRlsTransaction(proxied, { mode: 'platform_admin' }, async (tx) => {
        expect(isInsideRlsTransaction()).toBe(true);
        await tx.complaints.findMany();
      });

      expect(base.$transaction).toHaveBeenCalledTimes(1);
      expect(base._executed).toHaveLength(1);
      expect(base._executed[0].values).toEqual(['platform_admin', '', '']);
      expect(isInsideRlsTransaction()).toBe(false);
    });

    it('injects fail-closed empty GUCs when withRlsTransaction runs without context', async () => {
      const base = buildFakeBasePrisma();
      const proxied = createRlsAwarePrismaClient(base);

      await withRlsTransaction(proxied, async (tx) => {
        await applyRlsGucsToTransaction(tx, null);
      });

      expect(base._executed[0].values).toEqual(['', '', '']);
    });

    it('prepends GUC setup and strips it from array batch $transaction([...]) results', async () => {
      const base = buildFakeBasePrisma();
      const proxied = createRlsAwarePrismaClient(base);

      const results = await runWithRlsContext({ mode: 'tenant', organizationId: 88 }, () =>
        proxied.$transaction([
          Promise.resolve({ count: 2 }),
          Promise.resolve({ ok: true }),
        ])
      );

      expect(base.$transaction).toHaveBeenCalledTimes(1);
      expect(Array.isArray(base.$transaction.mock.calls[0][0])).toBe(true);
      expect(base.$transaction.mock.calls[0][0]).toHaveLength(3);
      expect(results).toEqual([{ count: 2 }, { ok: true }]);
    });

    it('preserves GUCs when global proxied model calls happen inside $transaction callback', async () => {
      const base = buildFakeBasePrisma();
      const proxied = createRlsAwarePrismaClient(base);

      const rows = await runWithRlsContext({ mode: 'tenant', organizationId: 66 }, () =>
        proxied.$transaction(async () => {
          expect(isInsideRlsTransaction()).toBe(true);
          return proxied.complaints.findMany({ where: { organization_id: 66 } });
        })
      );

      expect(base.$transaction).toHaveBeenCalledTimes(2);
      expect(base._executed).toHaveLength(2);
      expect(base._executed[0].values).toEqual(['tenant', '66', '']);
      expect(base._executed[1].values).toEqual(['tenant', '66', '']);
      expect(rows).toEqual([{ id: 1, args: { where: { organization_id: 66 } } }]);
      expect(isInsideRlsTransaction()).toBe(false);
    });
  });


});
