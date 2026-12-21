'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mockPrisma = {
  $queryRaw: jest.fn(),
  stored_files: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    count: jest.fn(),
    delete: jest.fn(),
  },
  complaint_attachments: {
    count: jest.fn(),
  },
  $transaction: jest.fn(async (cb) => cb(mockPrisma)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(1),
}));

const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-p41-unit-'));
const originalStorageRoot = process.env.CFMS_STORAGE_ROOT;
process.env.CFMS_STORAGE_ROOT = storageRoot;

const fileStorageService = require('../src/services/fileStorageService.ts');
const {
  PostgresCleanupJobQueue,
  getStorageCleanupQueueHealth,
  processCleanupRetryQueue,
  runOperationalRetentionPurge,
  runRetentionPurge,
} = require('../src/services/storageGovernanceService.ts');
const {
  isStorageCleanupWorkerRunning,
  resolveStorageCleanupWorkerConfig,
  runStorageCleanupCycle,
  startStorageCleanupWorker,
  stopStorageCleanupWorker,
} = require('../src/workers/storageCleanupWorker.ts');

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(async () => {
  await stopStorageCleanupWorker(1_000);
});

afterAll(() => {
  if (originalStorageRoot === undefined) delete process.env.CFMS_STORAGE_ROOT;
  else process.env.CFMS_STORAGE_ROOT = originalStorageRoot;
  fs.rmSync(storageRoot, { recursive: true, force: true });
});

describe('Phase 4.1: storage operational readiness unit tests', () => {
  it('enforces global reference verification in deletePhysicalFileIfUnreferenced and fails closed on error', async () => {
    const key = 'aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa11.png';
    const full = path.join(storageRoot, key);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Buffer.from('keep-cross-tenant'));

    // Cross-tenant reference exists (global count = 1) -> MUST NOT unlink
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ ref_count: 1 }]);
    expect(await fileStorageService.deletePhysicalFileIfUnreferenced(key, mockPrisma, { storageRoot }, 'local')).toBe(false);
    expect(fs.existsSync(full)).toBe(true);

    // Verification fails (e.g. missing RLS context / 42501) -> MUST throw and keep file
    mockPrisma.$queryRaw.mockRejectedValueOnce(new Error('42501 Missing RLS context'));
    await expect(
      fileStorageService.deletePhysicalFileIfUnreferenced(key, mockPrisma, { storageRoot }, 'local')
    ).rejects.toThrow(/42501/);
    expect(fs.existsSync(full)).toBe(true);

    // Global count = 0 -> safely unlinks
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ ref_count: 0 }]);
    expect(await fileStorageService.deletePhysicalFileIfUnreferenced(key, mockPrisma, { storageRoot }, 'local')).toBe(true);
    expect(fs.existsSync(full)).toBe(false);
  });

  it('rejects missing referenceChecker in processCleanupRetryQueue and runRetentionPurge, and wires it in runOperationalRetentionPurge', async () => {
    const queue = new PostgresCleanupJobQueue(mockPrisma);

    await expect(
      processCleanupRetryQueue({
        queue,
        referenceChecker: undefined,
        storageOptions: { storageRoot },
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    await expect(
      runRetentionPurge({
        actor: { scope: 'tenant', organizationId: 1, userId: 1 },
        client: mockPrisma,
        dryRun: false,
        storageOptions: { storageRoot },
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    mockPrisma.stored_files.findMany.mockResolvedValueOnce([]);
    const opDry = await runOperationalRetentionPurge({
      actor: { scope: 'platform', userId: 1, hasPlatformPermission: true },
      client: mockPrisma,
      storageOptions: { storageRoot },
    });
    expect(opDry.dryRun).toBe(true);

    // Non-dry run invokes global reference check when an expired candidate exists
    mockPrisma.stored_files.findMany.mockResolvedValueOnce([
      {
        id: 77,
        organization_id: null,
        entity_type: 'platform_branding',
        storage_backend: 'local',
        storage_key: 'bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb22.png',
        deleted_at: new Date('2026-01-01T00:00:00Z'),
      },
    ]);
    mockPrisma.stored_files.count.mockResolvedValue(0);
    mockPrisma.$queryRaw.mockRejectedValueOnce(new Error('42501 global check unavailable'));
    await expect(
      runOperationalRetentionPurge({
        actor: { scope: 'platform', userId: 1, hasPlatformPermission: true },
        client: mockPrisma,
        dryRun: false,
        storageOptions: { storageRoot },
      })
    ).rejects.toThrow(/42501/);
  });

  it('never auto-starts in NODE_ENV=test, enforces bounded config, starts only once, and logs zero sensitive details', async () => {
    expect(isStorageCleanupWorkerRunning()).toBe(false);
    // NODE_ENV=test blocks start without explicit options.enabled=true
    expect(startStorageCleanupWorker()).toBeNull();
    expect(isStorageCleanupWorkerRunning()).toBe(false);

    // Bounded config clamping falls back safely on invalid/out-of-range env values
    const cfg = resolveStorageCleanupWorkerConfig({}, {
      STORAGE_CLEANUP_WORKER_ENABLED: 'true',
      STORAGE_CLEANUP_POLL_INTERVAL_MS: '10',
      STORAGE_CLEANUP_BATCH_SIZE: '99999',
      STORAGE_CLEANUP_LEASE_MS: 'not-a-number',
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.pollIntervalMs).toBe(60_000);
    expect(cfg.batchSize).toBe(25);
    expect(cfg.leaseDurationMs).toBe(60_000);

    // Idempotent single start
    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const t1 = startStorageCleanupWorker({ enabled: true, pollIntervalMs: 60_000 });
      const t2 = startStorageCleanupWorker({ enabled: true, pollIntervalMs: 60_000 });
      expect(t1).not.toBeNull();
      expect(t2).toBe(t1);
      expect(isStorageCleanupWorkerRunning()).toBe(true);
      await stopStorageCleanupWorker(1_000);
      expect(isStorageCleanupWorkerRunning()).toBe(false);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('runs a cleanup cycle safely, prevents overlapping cycles, and never leaks storage keys or paths in worker logs', async () => {
    const secretKey = 'cc/secretkeyvalue00000000000000000000000000000000.png';
    const jobRow = {
      id: '00000000-0000-4000-8000-000000000099',
      scope: 'platform',
      organization_id: null,
      file_id: 1,
      operation: 'purge',
      storage_backend: 'local',
      storage_key: secretKey,
      status: 'processing',
      attempts: 0,
      max_attempts: 3,
      next_attempt_at: new Date(),
      lease_owner: 'w-test',
      lease_expires_at: new Date(Date.now() + 60_000),
      last_error: null,
      created_by_uid: null,
      created_at: new Date(),
      updated_at: new Date(),
      completed_at: null,
    };

    let releaseClaim;
    mockPrisma.$queryRaw
      .mockImplementationOnce(() => new Promise((resolve) => {
        releaseClaim = () => resolve([jobRow]);
      }))
      .mockResolvedValueOnce([{ ref_count: 1 }]) // referenced -> skip
      .mockResolvedValueOnce([{ ...jobRow, status: 'skipped_referenced', attempts: 1 }]);

    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      const p1 = runStorageCleanupCycle({ client: mockPrisma, workerId: 'w-test', storageOptions: { storageRoot } });
      // Overlapping invocation returns null immediately
      const p2 = await runStorageCleanupCycle({ client: mockPrisma, workerId: 'w-test', storageOptions: { storageRoot } });
      expect(p2).toBeNull();

      releaseClaim();
      const summary = await p1;
      expect(summary).toMatchObject({
        workerId: 'w-test',
        scope: 'platform_admin',
        attempted: 1,
        skippedReferenced: 1,
        succeeded: 0,
      });

      const logged = infoSpy.mock.calls.map(([line]) => String(line)).join('\n');
      expect(logged).toContain('storage_cleanup_worker_cycle');
      expect(logged).not.toContain(secretKey);
      expect(logged).not.toContain(storageRoot);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('returns aggregate-only queue health metrics without exposing keys or error text', async () => {
    const oldest = new Date(Date.now() - 125_000);
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      {
        pending: 3n,
        processing: 1n,
        retrying: 2n,
        completed: 10n,
        skipped_referenced: 4n,
        dead_letter: 1n,
        expired_processing: 1n,
        oldest_pending_at: oldest,
      },
    ]);

    const health = await getStorageCleanupQueueHealth(mockPrisma, new Date());
    expect(health.pending).toBe(3);
    expect(health.processing).toBe(1);
    expect(health.retrying).toBe(2);
    expect(health.completed).toBe(10);
    expect(health.skippedReferenced).toBe(4);
    expect(health.deadLetter).toBe(1);
    expect(health.expiredProcessing).toBe(1);
    expect(health.oldestPendingAgeSeconds).toBeGreaterThanOrEqual(120);
  });
});
