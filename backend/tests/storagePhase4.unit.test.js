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
    findMany: jest.fn(),
    count: jest.fn(),
  },
  organizations: {
    findMany: jest.fn(),
  },
  stored_file_cleanup_jobs: {
    updateMany: jest.fn(),
    findUnique: jest.fn(),
  },
  $transaction: jest.fn(async (cb) => cb(mockPrisma)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(1),
}));

const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-phase4-unit-'));
const originalStorageRoot = process.env.CFMS_STORAGE_ROOT;
process.env.CFMS_STORAGE_ROOT = storageRoot;

const fileStorageService = require('../src/services/fileStorageService.ts');
const { scanStorageIntegrity } = require('../src/services/storageIntegrityService.ts');
const {
  PostgresCleanupJobQueue,
  createDefaultGlobalReferenceChecker,
  sanitizeCleanupErrorMessage,
  processCleanupRetryQueue,
  runRetentionPurge,
} = require('../src/services/storageGovernanceService.ts');

beforeEach(() => {
  jest.clearAllMocks();
  for (const entry of fs.readdirSync(storageRoot)) {
    fs.rmSync(path.join(storageRoot, entry), { recursive: true, force: true });
  }
});

afterAll(() => {
  if (originalStorageRoot === undefined) delete process.env.CFMS_STORAGE_ROOT;
  else process.env.CFMS_STORAGE_ROOT = originalStorageRoot;
  fs.rmSync(storageRoot, { recursive: true, force: true });
});

describe('Phase 4 unit: global reference verification, error sanitization, and scanner integration', () => {
  it('validates inputs and fails closed on invalid or unexpected results from cfms_count_storage_key_references', async () => {
    await expect(
      fileStorageService.getGlobalStorageKeyReferenceCount({ storageBackend: 'BAD BACKEND!', storageKey: 'aa/file.png' }, mockPrisma)
    ).rejects.toThrow(/Invalid storage backend/i);

    await expect(
      fileStorageService.getGlobalStorageKeyReferenceCount({ storageBackend: 'local', storageKey: '../escape.png' }, mockPrisma)
    ).rejects.toThrow(/Invalid or unsafe storage key/i);

    mockPrisma.$queryRaw.mockResolvedValueOnce([{ ref_count: -1 }]);
    await expect(
      fileStorageService.getGlobalStorageKeyReferenceCount({ storageBackend: 'local', storageKey: 'aa/file.png' }, mockPrisma)
    ).rejects.toThrow(/invalid count/i);

    mockPrisma.$queryRaw.mockResolvedValueOnce([]);
    await expect(
      fileStorageService.getGlobalStorageKeyReferenceCount({ storageBackend: 'local', storageKey: 'aa/file.png' }, mockPrisma)
    ).rejects.toThrow(/unexpected result shape/i);

    mockPrisma.$queryRaw.mockResolvedValueOnce([{ ref_count: 3n }]);
    expect(
      await fileStorageService.getGlobalStorageKeyReferenceCount({ storageBackend: 'local', storageKey: 'aa/file.png' }, mockPrisma)
    ).toBe(3);
  });

  it('sanitizes absolute Windows/POSIX paths and truncates persisted cleanup error messages', () => {
    const winMsg = sanitizeCleanupErrorMessage(new Error("EACCES: permission denied, unlink 'C:\\CFMS\\filestore\\aa\\secret.png'"));
    expect(winMsg).not.toContain('C:\\CFMS');
    expect(winMsg).toContain('<path>');

    const posixMsg = sanitizeCleanupErrorMessage(new Error('EIO reading /var/lib/cfms/filestore/aa/secret.png'));
    expect(posixMsg).not.toContain('/var/lib/cfms');
    expect(posixMsg).toContain('<path>');

    const longMsg = sanitizeCleanupErrorMessage('x'.repeat(1000));
    expect(longMsg.length).toBeLessThanOrEqual(400);
  });

  it('uses global reference check in scanStorageIntegrity and fails closed to inconclusive_rls on verification error', async () => {
    const orphanKey = 'aa/000000000000000000000000000000000000000000000001.png';
    const otherOrgKey = 'bb/000000000000000000000000000000000000000000000002.png';
    const errorKey = 'cc/000000000000000000000000000000000000000000000003.png';

    for (const k of [orphanKey, otherOrgKey, errorKey]) {
      const full = path.join(storageRoot, k);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, Buffer.from('data'));
    }

    mockPrisma.stored_files.findMany.mockResolvedValue([]);
    mockPrisma.complaint_attachments.findMany.mockResolvedValue([]);
    mockPrisma.organizations.findMany.mockResolvedValue([]);
    mockPrisma.$queryRaw
      .mockResolvedValueOnce([{ ref_count: 0 }]) // orphanKey -> confirmed_orphan
      .mockResolvedValueOnce([{ ref_count: 1 }]) // otherOrgKey -> referenced elsewhere, silently skipped
      .mockRejectedValueOnce(new Error('function unavailable')); // errorKey -> inconclusive_rls

    const report = await scanStorageIntegrity({
      client: mockPrisma,
      storageOptions: { storageRoot },
      hasGlobalVisibility: false,
      useGlobalReferenceCheck: true,
    });

    expect(report.counts.byCategory.confirmed_orphan).toBe(1);
    expect(report.issues.some((i) => i.category === 'confirmed_orphan' && i.relativePath === orphanKey)).toBe(true);
    expect(report.issues.some((i) => i.relativePath === otherOrgKey)).toBe(false);
    expect(report.counts.byCategory.inconclusive_rls).toBe(1);
    expect(report.issues.some((i) => i.category === 'inconclusive_rls' && i.relativePath === errorKey)).toBe(true);
  });

  it('fails closed in runRetentionPurge when globalReferenceChecker is missing or errors', async () => {
    const expired = new Date('2026-01-01T00:00:00Z');
    mockPrisma.stored_files.findMany.mockResolvedValue([
      {
        id: 10,
        organization_id: 1,
        entity_type: 'report',
        storage_backend: 'local',
        storage_key: 'aa/111111111111111111111111111111111111111111111111.pdf',
        deleted_at: expired,
      },
    ]);
    mockPrisma.stored_files.count.mockResolvedValue(0);

    await expect(
      runRetentionPurge({
        actor: { scope: 'tenant', organizationId: 1, userId: 1 },
        client: mockPrisma,
        dryRun: false,
        storageOptions: { storageRoot },
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    mockPrisma.$queryRaw.mockRejectedValueOnce(new Error('42501 permission denied'));
    await expect(
      runRetentionPurge({
        actor: { scope: 'tenant', organizationId: 1, userId: 1 },
        client: mockPrisma,
        dryRun: false,
        globalReferenceChecker: createDefaultGlobalReferenceChecker(mockPrisma),
        storageOptions: { storageRoot },
      })
    ).rejects.toThrow(/42501|permission denied/i);

    expect(mockPrisma.stored_files.delete).not.toHaveBeenCalled();
  });

  it('guards PostgresCleanupJobQueue stale-worker lease fencing in processCleanupRetryQueue', async () => {
    const queue = new PostgresCleanupJobQueue(mockPrisma);
    const key = 'aa/222222222222222222222222222222222222222222222222.png';
    const full = path.join(storageRoot, key);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Buffer.from('img'));

    const jobRow = {
      id: '00000000-0000-4000-8000-000000000001',
      scope: 'tenant',
      organization_id: 1,
      file_id: 5,
      operation: 'delete',
      storage_backend: 'local',
      storage_key: key,
      status: 'processing',
      attempts: 0,
      max_attempts: 3,
      next_attempt_at: new Date(),
      lease_owner: 'worker-a',
      lease_expires_at: new Date(Date.now() + 60_000),
      last_error: 'transient',
      created_by_uid: 1,
      created_at: new Date(),
      updated_at: new Date(),
      completed_at: null,
    };

    // First query claims the job; second query returns [] simulating lease lost to another worker
    mockPrisma.$queryRaw
      .mockResolvedValueOnce([jobRow])
      .mockResolvedValueOnce([]);

    const result = await processCleanupRetryQueue({
      queue,
      workerId: 'worker-a',
      referenceChecker: async () => 0,
      storageOptions: { storageRoot },
    });

    expect(result.attempted).toBe(1);
    expect(result.leaseLost).toBe(1);
    expect(result.succeeded).toBe(0);
  });
});
