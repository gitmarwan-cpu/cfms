'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mockPrisma = {
  $queryRaw: jest.fn(),
  stored_files: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  },
  organizations: {
    findMany: jest.fn(),
  },
  $transaction: jest.fn(async (cb) => cb(mockPrisma)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(1),
}));

const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-p5-unit-'));
const originalStorageRoot = process.env.CFMS_STORAGE_ROOT;
process.env.CFMS_STORAGE_ROOT = storageRoot;

const { getRlsContext } = require('../src/utils/rlsContext.ts');
const fileStorageService = require('../src/services/fileStorageService.ts');
const {
  resolveStorageCleanupWorkerConfig,
  runStorageCleanupCycle,
  stopStorageCleanupWorker,
} = require('../src/workers/storageCleanupWorker.ts');

beforeEach(() => {
  jest.clearAllMocks();
  fileStorageService.setPostCommitCleanupFailureHandler(null);
});

afterEach(async () => {
  fileStorageService.setPostCommitCleanupFailureHandler(null);
  await stopStorageCleanupWorker(1_000);
});

afterAll(() => {
  if (originalStorageRoot === undefined) delete process.env.CFMS_STORAGE_ROOT;
  else process.env.CFMS_STORAGE_ROOT = originalStorageRoot;
  fs.rmSync(storageRoot, { recursive: true, force: true });
});

describe('Phase 5: multi-tenant cleanup worker and post-commit durable enqueue hook', () => {
  it('defaults includeTenants to false and parses STORAGE_CLEANUP_INCLUDE_TENANTS', () => {
    expect(resolveStorageCleanupWorkerConfig({}, {}).includeTenants).toBe(false);
    expect(
      resolveStorageCleanupWorkerConfig({}, { STORAGE_CLEANUP_INCLUDE_TENANTS: 'true' }).includeTenants
    ).toBe(true);
    expect(
      resolveStorageCleanupWorkerConfig({}, { STORAGE_CLEANUP_INCLUDE_TENANTS: 'false' }).includeTenants
    ).toBe(false);
  });

  it('processes platform_admin first and each active root organization in its own tenant RLS context with isolated errors', async () => {
    const observedContexts = [];
    mockPrisma.organizations.findMany.mockResolvedValueOnce([{ id: 101 }, { id: 202 }]);

    mockPrisma.$queryRaw.mockImplementation(async () => {
      const ctx = getRlsContext();
      observedContexts.push(ctx);
      if (ctx?.mode === 'tenant' && ctx.organizationId === 101) {
        throw new Error('simulated tenant db failure');
      }
      return [];
    });

    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const summary = await runStorageCleanupCycle({
        client: mockPrisma,
        includeTenants: true,
        workerId: 'p5-multi',
        storageOptions: { storageRoot },
      });

      expect(observedContexts).toEqual([
        { mode: 'platform_admin' },
        { mode: 'tenant', organizationId: 101 },
        { mode: 'tenant', organizationId: 202 },
      ]);
      expect(summary).toMatchObject({
        scope: 'multi_scope',
        tenantsProcessed: 1,
        tenantErrors: 1,
      });

      // Verify tenant IDs are never leaked in aggregate error/info logs
      const allLogs = [...errSpy.mock.calls, ...infoSpy.mock.calls].flat().map(String).join('\n');
      expect(allLogs).not.toContain('101');
      expect(allLogs).not.toContain('202');
      expect(allLogs).not.toContain(storageRoot);
    } finally {
      errSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it('invokes the registered post-commit cleanup failure handler without failing committed deleteFile', async () => {
    const row = {
      id: 55,
      organization_id: 1,
      entity_type: 'evidence',
      entity_id: 10,
      field_name: 'documents',
      cardinality: 'multiple',
      storage_backend: 'local',
      storage_key: 'aa/555555555555555555555555555555555555555555555555.png',
      checksum: 'a'.repeat(64),
      mime_type: 'image/png',
      file_size: 10,
      original_filename: 'doc.png',
      is_public: false,
      parent_file_id: null,
      variant_kind: null,
      deleted_at: null,
      deleted_uid: null,
      create_date: new Date(),
      write_date: new Date(),
      create_uid: 1,
      write_uid: 1,
    };

    mockPrisma.stored_files.findFirst.mockResolvedValue(row);
    mockPrisma.stored_files.count.mockResolvedValue(0);
    mockPrisma.stored_files.delete.mockResolvedValue(row);
    mockPrisma.$queryRaw
      .mockResolvedValueOnce([{ id: row.id }]) // FOR UPDATE lock
      .mockRejectedValueOnce(new Error('42501 global check failed')); // post-commit check throws

    const enqueued = [];
    fileStorageService.setPostCommitCleanupFailureHandler(async (details) => {
      enqueued.push(details);
      return true;
    });

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const deleted = await fileStorageService.deleteFile({
        fileId: row.id,
        actor: { scope: 'tenant', organizationId: 1, userId: 1 },
        authorize: () => true,
        storageOptions: { storageRoot },
      });
      expect(deleted.id).toBe(row.id);
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]).toMatchObject({
        operation: 'delete',
        fileId: row.id,
        organizationId: 1,
        storageBackend: 'local',
        storageKey: row.storage_key,
      });

      const logged = JSON.parse(warnSpy.mock.calls[0][0]);
      expect(logged.queuedForRetry).toBe(true);
      expect(logged.retryable).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }

    // Even if the enqueue handler itself throws, deleteFile still succeeds after commit
    mockPrisma.$queryRaw
      .mockResolvedValueOnce([{ id: row.id }])
      .mockRejectedValueOnce(new Error('42501 global check failed'));
    fileStorageService.setPostCommitCleanupFailureHandler(async () => {
      throw new Error('queue table missing');
    });

    const warnSpy2 = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const deleted2 = await fileStorageService.deleteFile({
        fileId: row.id,
        actor: { scope: 'tenant', organizationId: 1, userId: 1 },
        authorize: () => true,
        storageOptions: { storageRoot },
      });
      expect(deleted2.id).toBe(row.id);
      expect(JSON.parse(warnSpy2.mock.calls[0][0]).queuedForRetry).toBe(false);
    } finally {
      warnSpy2.mockRestore();
    }
  });
});
