'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mockPrisma = {
  $queryRaw: jest.fn(),
  stored_files: {
    findFirst: jest.fn(),
    count: jest.fn(),
    delete: jest.fn(),
  },
  $transaction: jest.fn(async (cb) => cb(mockPrisma)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(1),
}));

const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-p51-unit-'));
const originalStorageRoot = process.env.CFMS_STORAGE_ROOT;
process.env.CFMS_STORAGE_ROOT = storageRoot;

const fileStorageService = require('../src/services/fileStorageService.ts');
const { registerDurablePostCommitCleanupHandler } = require('../src/services/storageGovernanceService.ts');
const {
  isStorageCleanupWorkerRunning,
  startStorageCleanupWorker,
  stopStorageCleanupWorker,
} = require('../src/workers/storageCleanupWorker.ts');

const makeFileRow = (id, key) => ({
  id,
  organization_id: 1,
  entity_type: 'evidence',
  entity_id: 10,
  field_name: 'documents',
  cardinality: 'multiple',
  storage_backend: 'local',
  storage_key: key,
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
});

const makeJobRow = (row) => ({
  id: '00000000-0000-4000-8000-000000000051',
  scope: 'tenant',
  organization_id: 1,
  file_id: row.id,
  operation: 'delete',
  storage_backend: 'local',
  storage_key: row.storage_key,
  status: 'pending',
  attempts: 0,
  max_attempts: 5,
  next_attempt_at: new Date(),
  lease_owner: null,
  lease_expires_at: null,
  last_error: '42501 global check failed',
  created_by_uid: null,
  created_at: new Date(),
  updated_at: new Date(),
  completed_at: null,
});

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

describe('Phase 5.1: durable post-commit handler decoupled from worker lifecycle', () => {
  it('enqueues retry job when cleanup worker is disabled', async () => {
    registerDurablePostCommitCleanupHandler(mockPrisma);
    expect(isStorageCleanupWorkerRunning()).toBe(false);

    const row = makeFileRow(11, 'aa/111111111111111111111111111111111111111111111111.png');
    mockPrisma.stored_files.findFirst.mockResolvedValue(row);
    mockPrisma.stored_files.count.mockResolvedValue(0);
    mockPrisma.stored_files.delete.mockResolvedValue(row);
    mockPrisma.$queryRaw
      .mockResolvedValueOnce([{ id: row.id }]) // FOR UPDATE lock
      .mockRejectedValueOnce(new Error('42501 global check failed')) // post-commit check fails
      .mockResolvedValueOnce([makeJobRow(row)]); // INSERT INTO stored_file_cleanup_jobs succeeds

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const deleted = await fileStorageService.deleteFile({
        fileId: row.id,
        actor: { scope: 'tenant', organizationId: 1, userId: 1 },
        authorize: () => true,
        storageOptions: { storageRoot },
      });
      expect(deleted.id).toBe(row.id);
      const insertCall = mockPrisma.$queryRaw.mock.calls[2];
      const sql = Array.isArray(insertCall[0]) ? insertCall[0].join('?') : String(insertCall[0]);
      expect(sql).toMatch(/INSERT\s+INTO\s+public\.stored_file_cleanup_jobs/i);
      expect(JSON.parse(warnSpy.mock.calls[0][0]).queuedForRetry).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('enqueues retry job when cleanup worker is enabled', async () => {
    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      registerDurablePostCommitCleanupHandler(mockPrisma);
      const timer = startStorageCleanupWorker({ enabled: true, pollIntervalMs: 60_000, storageOptions: { storageRoot } });
      expect(timer).not.toBeNull();
      expect(isStorageCleanupWorkerRunning()).toBe(true);

      const row = makeFileRow(12, 'bb/222222222222222222222222222222222222222222222222.png');
      mockPrisma.stored_files.findFirst.mockResolvedValue(row);
      mockPrisma.stored_files.count.mockResolvedValue(0);
      mockPrisma.stored_files.delete.mockResolvedValue(row);
      mockPrisma.$queryRaw
        .mockResolvedValueOnce([{ id: row.id }])
        .mockRejectedValueOnce(new Error('42501 global check failed'))
        .mockResolvedValueOnce([makeJobRow(row)]);

      const deleted = await fileStorageService.deleteFile({
        fileId: row.id,
        actor: { scope: 'tenant', organizationId: 1, userId: 1 },
        authorize: () => true,
        storageOptions: { storageRoot },
      });
      expect(deleted.id).toBe(row.id);
      expect(JSON.parse(warnSpy.mock.calls[0][0]).queuedForRetry).toBe(true);
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('preserves committed DB deletion and logs queuedForRetry=false when job enqueue fails', async () => {
    registerDurablePostCommitCleanupHandler(mockPrisma);

    const row = makeFileRow(13, 'cc/333333333333333333333333333333333333333333333333.png');
    mockPrisma.stored_files.findFirst.mockResolvedValue(row);
    mockPrisma.stored_files.count.mockResolvedValue(0);
    mockPrisma.stored_files.delete.mockResolvedValue(row);
    mockPrisma.$queryRaw
      .mockResolvedValueOnce([{ id: row.id }])
      .mockRejectedValueOnce(new Error('42501 global check failed'))
      .mockRejectedValueOnce(new Error('relation stored_file_cleanup_jobs does not exist'));

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const deleted = await fileStorageService.deleteFile({
        fileId: row.id,
        actor: { scope: 'tenant', organizationId: 1, userId: 1 },
        authorize: () => true,
        storageOptions: { storageRoot },
      });
      expect(deleted.id).toBe(row.id);
      const logged = JSON.parse(warnSpy.mock.calls[0][0]);
      expect(logged.event).toBe('stored_file_post_commit_cleanup_failed');
      expect(logged.queuedForRetry).toBe(false);
      expect(logged.retryable).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
