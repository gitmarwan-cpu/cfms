'use strict';

const mockPrisma = {
  $transaction: jest.fn(),
};
jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const {
  runWithRlsContext,
  runInsideRlsTransaction,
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
const {
  authenticate,
  authorizePlatformPermission,
  authorizeAnyPlatformPermission,
  authorizeSuperAdmin,
} = require('../src/middlewares/auth.ts');
const {
  resolvePublicTenant,
  resolveAuthenticatedTenant,
} = require('../src/middlewares/tenant.ts');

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

  describe('Middleware & multipart upload RLS context propagation', () => {
    it('authorizePlatformPermission, authorizeAnyPlatformPermission, and authorizeSuperAdmin enter platform_admin mode', () => {
      const req = {
        user: {
          id: 1,
          isActive: true,
          isSuperAdmin: true,
          platformPermissions: ['platform.roles.manage', 'platform.audit.view'],
        },
      };

      let observedMode1 = null;
      authorizePlatformPermission('platform.roles.manage')(req, {}, (err) => {
        expect(err).toBeUndefined();
        observedMode1 = getRlsContext();
      });
      expect(observedMode1).toEqual({ mode: 'platform_admin' });

      let observedMode2 = null;
      authorizeAnyPlatformPermission('platform.audit.view')(req, {}, (err) => {
        expect(err).toBeUndefined();
        observedMode2 = getRlsContext();
      });
      expect(observedMode2).toEqual({ mode: 'platform_admin' });

      let observedMode3 = null;
      authorizeSuperAdmin(req, {}, (err) => {
        expect(err).toBeUndefined();
        observedMode3 = getRlsContext();
      });
      expect(observedMode3).toEqual({ mode: 'platform_admin' });
    });

    it('refuses platform_admin RLS context when authorization fails', () => {
      const req = {
        user: {
          id: 2,
          isActive: true,
          isSuperAdmin: false,
          platformPermissions: [],
        },
      };
      let observedContext = 'not-called';
      let capturedError = null;
      authorizePlatformPermission('platform.roles.manage')(req, {}, (err) => {
        capturedError = err;
        observedContext = getRlsContext();
      });
      expect(capturedError).toBeTruthy();
      expect(capturedError.statusCode).toBe(403);
      expect(observedContext).toBeNull();
    });

    it('exports authenticate, resolvePublicTenant, and resolveAuthenticatedTenant', () => {
      expect(typeof authenticate).toBe('function');
      expect(typeof resolvePublicTenant).toBe('function');
      expect(typeof resolveAuthenticatedTenant).toBe('function');
      expect(typeof runInsideRlsTransaction).toBe('function');
    });

    it('preserves tenant RlsContext across real multer upload.array and validateUploadedFileSignatures stream parsing', async () => {
      const fs = require('node:fs');
      const os = require('node:os');
      const path = require('node:path');
      const express = require('express');
      const request = require('supertest');

      const tempUploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-rls-upload-'));
      const previousUploadDir = process.env.CFMS_UPLOAD_DIR;
      process.env.CFMS_UPLOAD_DIR = tempUploadDir;

      try {
        let uploadModule;
        jest.isolateModules(() => {
          uploadModule = require('../src/middlewares/upload.ts');
        });
        const uploadMiddleware = uploadModule.default;
        const { validateUploadedFileSignatures, cleanupUploadedFiles } = uploadModule;

        const app = express();
        app.post(
          '/test-upload/:orgId',
          (req, _res, next) => {
            const organizationId = Number(req.params.orgId);
            runWithRlsContext({ mode: 'tenant', organizationId }, () => next());
          },
          uploadMiddleware.array('attachments', 3),
          validateUploadedFileSignatures,
          async (req, res) => {
            const contextAtController = getRlsContext();
            const fileCount = Array.isArray(req.files) ? req.files.length : 0;
            await cleanupUploadedFiles(req.files);
            res.status(200).json({ context: contextAtController, fileCount });
          }
        );

        const pdfPayload = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');
        const [respA, respB] = await Promise.all([
          request(app)
            .post('/test-upload/303')
            .attach('attachments', pdfPayload, { filename: 'a.pdf', contentType: 'application/pdf' }),
          request(app)
            .post('/test-upload/404')
            .attach('attachments', pdfPayload, { filename: 'b.pdf', contentType: 'application/pdf' }),
        ]);

        expect(respA.status).toBe(200);
        expect(respA.body).toEqual({
          context: { mode: 'tenant', organizationId: 303 },
          fileCount: 1,
        });
        expect(respB.status).toBe(200);
        expect(respB.body).toEqual({
          context: { mode: 'tenant', organizationId: 404 },
          fileCount: 1,
        });
        expect(getRlsContext()).toBeNull();
      } finally {
        if (previousUploadDir === undefined) {
          delete process.env.CFMS_UPLOAD_DIR;
        } else {
          process.env.CFMS_UPLOAD_DIR = previousUploadDir;
        }
        fs.rmSync(tempUploadDir, { recursive: true, force: true });
      }
    });
  });

  describe('Service background access-path RLS contexts', () => {
    it('sets worker_outbox mode inside notificationService.processNextNotificationOutbox', async () => {
      let observedContext = null;
      mockPrisma.$transaction.mockImplementationOnce(async (cb) => cb({
        notification_outbox: {
          findFirst: jest.fn(async () => {
            observedContext = getRlsContext();
            return null;
          }),
        },
      }));
      const notificationService = require('../src/services/notificationService.ts');
      const result = await notificationService.processNextNotificationOutbox();
      expect(result).toBe('idle');
      expect(observedContext).toEqual({ mode: 'worker_outbox' });
      expect(getRlsContext()).toBeNull();
    });

    it('sets tenant mode inside slaService.evaluateOrganizationSla', async () => {
      let observedContext = null;
      mockPrisma.$transaction.mockImplementationOnce(async (cb) => cb({
        complaints: {
          findMany: jest.fn(async () => {
            observedContext = getRlsContext();
            return [];
          }),
        },
      }));
      const slaService = require('../src/services/slaService.ts');
      const result = await slaService.evaluateOrganizationSla(515);
      expect(result).toEqual({ evaluated: 0, overdue: 0, escalated: 0, complaints: [] });
      expect(observedContext).toEqual({ mode: 'tenant', organizationId: 515 });
      expect(getRlsContext()).toBeNull();
    });
  });
});
