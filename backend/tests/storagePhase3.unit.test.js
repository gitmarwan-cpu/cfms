'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const mockStoredFiles = [];
const mockOrganizations = [];
const mockAttachments = [];
const mockAuditEvents = [];
let nextTxHook = null;

const matchesWhere = (row, where = {}) => {
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if ('not' in value) {
        if (row[key] === value.not) return false;
        continue;
      }
      if ('gt' in value) {
        if (!(row[key] > value.gt)) return false;
        continue;
      }
      if (Array.isArray(value.in)) {
        if (!value.in.includes(row[key])) return false;
        continue;
      }
    }
    if (row[key] !== value) return false;
  }
  return true;
};

const mockPrisma = {
  stored_files: {
    findMany: jest.fn(async ({ where, orderBy, take } = {}) => {
      let rows = mockStoredFiles.filter((r) => matchesWhere(r, where));
      if (orderBy) rows.sort((a, b) => a.id - b.id);
      if (typeof take === 'number') rows = rows.slice(0, take);
      return rows.map((r) => ({ ...r }));
    }),
    findFirst: jest.fn(async ({ where } = {}) => {
      const row = mockStoredFiles.find((r) => matchesWhere(r, where));
      return row ? { ...row } : null;
    }),
    count: jest.fn(async ({ where } = {}) =>
      mockStoredFiles.filter((r) => matchesWhere(r, where)).length
    ),
    delete: jest.fn(async ({ where }) => {
      const idx = mockStoredFiles.findIndex((r) => r.id === where.id);
      if (idx === -1) throw new Error('row not found');
      const [removed] = mockStoredFiles.splice(idx, 1);
      return { ...removed };
    }),
  },
  complaint_attachments: {
    findMany: jest.fn(async () => mockAttachments.map((a) => ({ ...a }))),
    count: jest.fn(async ({ where } = {}) => {
      const candidates = where?.stored_file_name?.in || [];
      return mockAttachments.filter((a) => candidates.includes(a.stored_file_name)).length;
    }),
  },
  organizations: {
    findMany: jest.fn(async ({ where } = {}) =>
      mockOrganizations.filter((o) => matchesWhere(o, where)).map((o) => ({ ...o }))
    ),
  },
  $queryRaw: jest.fn(async (strings, ...values) => {
    const sql = Array.isArray(strings) ? strings.join('?') : String(strings);
    if (/SELECT\s+id\s+FROM\s+stored_files\s+WHERE\s+id\s*=\s*\?\s+FOR\s+UPDATE/i.test(sql)) {
      const id = values[0];
      if (typeof nextTxHook === 'function') {
        const hook = nextTxHook;
        nextTxHook = null;
        await hook(id);
      }
      const row = mockStoredFiles.find((r) => r.id === id);
      return row ? [{ id: row.id }] : [];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  }),
  $transaction: jest.fn(async (cb) => {
    const snapshot = mockStoredFiles.map((r) => ({ ...r }));
    try {
      return await cb(mockPrisma);
    } catch (err) {
      mockStoredFiles.length = 0;
      snapshot.forEach((r) => mockStoredFiles.push(r));
      throw err;
    }
  }),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn(async (_client, evt) => {
    mockAuditEvents.push(evt);
    return mockAuditEvents.length;
  }),
}));

const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-phase3-unit-'));
const originalStorageRoot = process.env.CFMS_STORAGE_ROOT;
process.env.CFMS_STORAGE_ROOT = storageRoot;

const fileStorageService = require('../src/services/fileStorageService.ts');
const { scanStorageIntegrity } = require('../src/services/storageIntegrityService.ts');
const {
  InMemoryCleanupFailureQueue,
  computeBackoffDelayMs,
  evaluateFileRetentionEligibility,
  processCleanupRetryQueue,
  runRetentionPurge,
  validateRetentionPolicy,
  withCleanupJobLock,
} = require('../src/services/storageGovernanceService.ts');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const writeDiskFile = (key, buf, mtime) => {
  const full = path.join(storageRoot, key);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, buf);
  if (mtime) fs.utimesSync(full, mtime, mtime);
  return full;
};

beforeEach(() => {
  mockStoredFiles.length = 0;
  mockOrganizations.length = 0;
  mockAttachments.length = 0;
  mockAuditEvents.length = 0;
  nextTxHook = null;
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

describe('Phase 3A: storageIntegrityService (read-only dry-run scanner)', () => {
  it('distinguishes confirmed_orphan (global) from inconclusive_rls (scoped), detects missing/checksum/logo/metadata/temp issues without leaking absolute paths', async () => {
    const now = new Date('2026-12-21T12:00:00Z');
    const validBuf = Buffer.from('valid-payload');
    const tamperedBuf = Buffer.from('tampered-payload');

    // Valid active logo
    const logoKey = 'aa/111111111111111111111111111111111111111111111111.png';
    writeDiskFile(logoKey, validBuf);
    const logoHash = sha256(validBuf);
    mockStoredFiles.push({
      id: 1,
      organization_id: 1,
      entity_type: 'organization',
      entity_id: 1,
      field_name: 'logo',
      storage_backend: 'local',
      storage_key: logoKey,
      checksum: logoHash,
      file_size: validBuf.length,
      is_public: true,
      parent_file_id: null,
      deleted_at: null,
    });
    mockOrganizations.push({
      id: 1,
      parent_id: null,
      slug: 'org-ok',
      logo_url: `/api/public/org-ok/organization/logo?v=${logoHash.slice(0, 12)}`,
    });

    // Active file missing on disk
    const missingKey = 'bb/222222222222222222222222222222222222222222222222.png';
    mockStoredFiles.push({
      id: 2,
      organization_id: 1,
      entity_type: 'evidence',
      entity_id: 10,
      field_name: 'documents',
      storage_backend: 'local',
      storage_key: missingKey,
      checksum: 'a'.repeat(64),
      file_size: 12,
      is_public: false,
      parent_file_id: null,
      deleted_at: null,
    });

    // Soft-deleted file missing on disk
    mockStoredFiles.push({
      id: 3,
      organization_id: 1,
      entity_type: 'evidence',
      entity_id: 11,
      field_name: 'documents',
      storage_backend: 'local',
      storage_key: 'cc/333333333333333333333333333333333333333333333333.pdf',
      checksum: 'b'.repeat(64),
      file_size: 15,
      is_public: false,
      parent_file_id: null,
      deleted_at: new Date('2026-10-01T00:00:00Z'),
    });

    // Checksum mismatch (same size, different bytes)
    const badHashKey = 'dd/444444444444444444444444444444444444444444444444.png';
    writeDiskFile(badHashKey, tamperedBuf);
    mockStoredFiles.push({
      id: 4,
      organization_id: 1,
      entity_type: 'report',
      entity_id: 12,
      field_name: 'export',
      storage_backend: 'local',
      storage_key: badHashKey,
      checksum: 'c'.repeat(64),
      file_size: tamperedBuf.length,
      is_public: false,
      parent_file_id: null,
      deleted_at: null,
    });

    // Invalid metadata + different backend skipped safely
    mockStoredFiles.push({
      id: 5,
      organization_id: 1,
      entity_type: 'report',
      entity_id: 13,
      field_name: 'export',
      storage_backend: 'local',
      storage_key: '../escape.pdf',
      checksum: 'not-a-sha',
      file_size: -1,
      is_public: false,
      parent_file_id: null,
      deleted_at: null,
    });
    mockStoredFiles.push({
      id: 6,
      organization_id: 1,
      entity_type: 'report',
      entity_id: 14,
      field_name: 'export',
      storage_backend: 's3_future',
      storage_key: 'ee/555555555555555555555555555555555555555555555555.pdf',
      checksum: 'd'.repeat(64),
      file_size: 100,
      is_public: false,
      parent_file_id: null,
      deleted_at: null,
    });

    // Org 2 logo inconsistency: internal URL without active public record
    mockOrganizations.push({
      id: 2,
      parent_id: null,
      slug: 'org-broken',
      logo_url: '/api/public/org-wrong/organization/logo?v=1234567890ab',
    });

    // Legacy complaint attachment file (must NOT be flagged as orphan)
    const legacyKey = 'ff/legacy-file.pdf';
    writeDiskFile(legacyKey, validBuf);
    mockAttachments.push({ stored_file_name: 'legacy-file.pdf' });

    // Unmatched disk file & stale .tmp file & unexpected subdirectory
    const orphanKey = 'ab/999999999999999999999999999999999999999999999999.png';
    writeDiskFile(orphanKey, validBuf);
    const oldMtime = new Date(now.getTime() - 120 * 60 * 1000);
    writeDiskFile('.tmp/stale-upload.tmp', validBuf, oldMtime);
    fs.mkdirSync(path.join(storageRoot, 'unexpected_dir'), { recursive: true });

    // 1. Scoped scan (no global visibility) MUST classify unmatched disk file as inconclusive_rls
    const scopedReport = await scanStorageIntegrity({
      storageOptions: { storageRoot },
      verifyChecksums: true,
      hasGlobalVisibility: false,
      staleTempMinutes: 60,
      now,
    });
    expect(scopedReport.dryRun).toBe(true);
    expect(scopedReport.hasGlobalVisibility).toBe(false);
    expect(scopedReport.counts.byCategory.confirmed_orphan).toBe(0);
    expect(scopedReport.counts.byCategory.inconclusive_rls).toBe(1);
    expect(scopedReport.counts.skippedOtherBackend).toBe(1);
    expect(scopedReport.counts.byCategory.missing_physical_file).toBe(1);
    expect(scopedReport.counts.byCategory.soft_deleted_missing_payload).toBe(1);
    expect(scopedReport.counts.byCategory.checksum_mismatch).toBe(1);
    expect(scopedReport.counts.byCategory.invalid_storage_metadata).toBe(1);
    expect(scopedReport.counts.byCategory.temp_file_stale).toBe(1);
    expect(scopedReport.counts.byCategory.unexpected_path).toBe(1);
    expect(scopedReport.counts.byCategory.logo_inconsistency).toBe(2); // slug mismatch + url without record

    // No absolute host path leaked anywhere in serialized report
    const serialized = JSON.stringify(scopedReport);
    expect(serialized).not.toContain(storageRoot);
    expect(serialized).not.toContain(storageRoot.replace(/\\/g, '/'));

    // 2. Global scan classifies the exact same unmatched file as confirmed_orphan with stable issueIds
    const globalReport1 = await scanStorageIntegrity({
      storageOptions: { storageRoot },
      verifyChecksums: true,
      hasGlobalVisibility: true,
      staleTempMinutes: 60,
      now,
    });
    const globalReport2 = await scanStorageIntegrity({
      storageOptions: { storageRoot },
      verifyChecksums: true,
      hasGlobalVisibility: true,
      staleTempMinutes: 60,
      now,
    });
    expect(globalReport1.counts.byCategory.confirmed_orphan).toBe(1);
    expect(globalReport1.counts.byCategory.inconclusive_rls).toBe(0);
    expect(globalReport1.issues.map((i) => i.issueId)).toEqual(globalReport2.issues.map((i) => i.issueId));
    // Read-only guarantee: disk file still exists
    expect(fs.existsSync(path.join(storageRoot, orphanKey))).toBe(true);
  });

  it('detects and skips symlinks without following them outside storage root', async () => {
    const outsideFile = path.join(os.tmpdir(), `cfms-p3-outside-${Date.now()}.txt`);
    fs.writeFileSync(outsideFile, 'outside-secret');
    const bucket = path.join(storageRoot, 'aa');
    fs.mkdirSync(bucket, { recursive: true });
    const linkPath = path.join(bucket, 'escape-link.png');

    try {
      fs.symlinkSync(outsideFile, linkPath);
      const report = await scanStorageIntegrity({
        storageOptions: { storageRoot },
        hasGlobalVisibility: true,
      });
      expect(report.counts.byCategory.unexpected_path).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(report)).not.toContain(outsideFile);
    } catch (err) {
      if (!['EPERM', 'EACCES'].includes(err.code)) throw err;
    } finally {
      fs.rmSync(linkPath, { force: true });
      fs.rmSync(outsideFile, { force: true });
    }
  });
});

describe('Phase 3B & 3D: storageGovernanceService (retention, safe purge, retries, locking)', () => {
  const now = new Date('2026-12-21T12:00:00Z');
  const expiredDate = new Date('2026-10-01T00:00:00Z');
  const recentDate = new Date('2026-12-15T00:00:00Z');

  it('validates retention policy and evaluates eligibility across active, unexpired, variant-parent, referenced, and expired files', () => {
    const policy = validateRetentionPolicy({
      defaultRetentionDays: 30,
      byEntityType: { evidence: 90 },
      batchSize: 10,
    });
    expect(() => validateRetentionPolicy({ defaultRetentionDays: 0 })).toThrow();
    expect(() => validateRetentionPolicy({ byEntityType: { bad: 5000 } })).toThrow();

    expect(evaluateFileRetentionEligibility({ entityType: 'report', deletedAt: null }, policy, now).reason).toBe('file_is_active');
    expect(evaluateFileRetentionEligibility({ entityType: 'evidence', deletedAt: new Date('2026-11-01T00:00:00Z') }, policy, now).reason).toBe('retention_period_active');
    expect(evaluateFileRetentionEligibility({ entityType: 'report', deletedAt: expiredDate, variantCount: 1 }, policy, now).reason).toBe('has_variants');
    expect(evaluateFileRetentionEligibility({ entityType: 'report', deletedAt: expiredDate, referenceCount: 2 }, policy, now).reason).toBe('has_active_references');
    expect(evaluateFileRetentionEligibility({ entityType: 'report', deletedAt: expiredDate }, policy, now).eligible).toBe(true);
  });

  it('blocks destructive purge without global reference check and blocks tenant actors from global/platform cleanup', async () => {
    await expect(
      runRetentionPurge({
        actor: { scope: 'tenant', organizationId: 1, userId: 1 },
        dryRun: false,
        storageOptions: { storageRoot },
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    await expect(
      runRetentionPurge({
        actor: { scope: 'tenant', organizationId: 1, userId: 1 },
        hasGlobalVisibility: true,
        dryRun: true,
        storageOptions: { storageRoot },
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(
      runRetentionPurge({
        actor: { scope: 'platform', userId: 1, hasPlatformPermission: false },
        dryRun: true,
        storageOptions: { storageRoot },
      })
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('runs dry-run safely, revalidates under FOR UPDATE against concurrent restore, supports AbortSignal/cursor, routes cleanup failures to retry queue, and is idempotent', async () => {
    const expiredKey = 'aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.pdf';
    const restoredKey = 'bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.pdf';
    const failCleanupKey = 'cc/cccccccccccccccccccccccccccccccccccccccccccccccc.pdf';

    writeDiskFile(expiredKey, Buffer.from('%PDF-1.4\nexpired'));
    writeDiskFile(restoredKey, Buffer.from('%PDF-1.4\nrestored'));
    writeDiskFile(failCleanupKey, Buffer.from('%PDF-1.4\nfail-cleanup'));

    const failingBackend = 'mock_p3_cleanup_fail';
    fileStorageService.registerStorageDriver(failingBackend, () => ({
      backendName: failingBackend,
      ensureReady: async () => storageRoot,
      write: async (buf, mime) => fileStorageService.getStorageDriver('local').write(buf, mime),
      read: async (k) => fileStorageService.getStorageDriver('local').read(k),
      resolveLocalPath: async (k) => fileStorageService.getStorageDriver('local').resolveLocalPath(k),
      exists: async (k) => fileStorageService.getStorageDriver('local').exists(k),
      remove: async () => {
        throw new Error('simulated EACCES');
      },
    }));

    mockStoredFiles.push(
      { id: 1, organization_id: 1, entity_type: 'report', storage_backend: 'local', storage_key: expiredKey, deleted_at: expiredDate, parent_file_id: null },
      { id: 2, organization_id: 1, entity_type: 'report', storage_backend: 'local', storage_key: restoredKey, deleted_at: expiredDate, parent_file_id: null },
      { id: 3, organization_id: 1, entity_type: 'report', storage_backend: failingBackend, storage_key: failCleanupKey, deleted_at: expiredDate, parent_file_id: null },
      { id: 4, organization_id: 1, entity_type: 'report', storage_backend: 'local', storage_key: 'dd/recent.pdf', deleted_at: recentDate, parent_file_id: null }
    );

    // 1. Dry-run makes zero mutations
    const dryReport = await runRetentionPurge({
      actor: { scope: 'global_maintenance', userId: null, isSystem: true, hasGlobalPermission: true },
      dryRun: true,
      hasGlobalVisibility: true,
      storageOptions: { storageRoot },
      now,
    });
    expect(dryReport.metrics.eligible).toBe(3);
    expect(dryReport.metrics.purged).toBe(0);
    expect(mockStoredFiles).toHaveLength(4);
    expect(fs.existsSync(path.join(storageRoot, expiredKey))).toBe(true);

    // 2. AbortSignal stops cleanly with resumable cursor
    const controller = new AbortController();
    controller.abort();
    const abortedReport = await runRetentionPurge({
      actor: { scope: 'global_maintenance', userId: null, isSystem: true, hasGlobalPermission: true },
      dryRun: true,
      hasGlobalVisibility: true,
      signal: controller.signal,
      storageOptions: { storageRoot },
      now,
    });
    expect(abortedReport.interrupted).toBe(true);
    expect(abortedReport.metrics.scanned).toBe(0);

    // 3. Destructive run: row 2 restored concurrently before lock -> skipped!
    //    row 3 cleanup throws -> DB purge stays committed and item queued for retry!
    const retryQueue = new InMemoryCleanupFailureQueue();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // Simulate restoreFile committing on id=2 right when purge acquires its FOR UPDATE lock
      const origQueryRaw = mockPrisma.$queryRaw.getMockImplementation();
      mockPrisma.$queryRaw.mockImplementation(async (strings, ...values) => {
        if (values[0] === 2) {
          const target = mockStoredFiles.find((r) => r.id === 2);
          if (target) target.deleted_at = null;
        }
        return origQueryRaw(strings, ...values);
      });

      const runReport = await runRetentionPurge({
        actor: { scope: 'global_maintenance', userId: null, isSystem: true, hasGlobalPermission: true },
        dryRun: false,
        hasGlobalVisibility: true,
        retryQueue,
        storageOptions: { storageRoot },
        now,
      });

      expect(runReport.metrics.purged).toBe(2); // ids 1 and 3
      expect(runReport.metrics.physicalDeleted).toBe(1); // id 1
      expect(runReport.metrics.physicalCleanupQueued).toBe(1); // id 3
      expect(runReport.metrics.skipped).toBe(2); // id 2 restored + id 4 recent
      expect(fs.existsSync(path.join(storageRoot, expiredKey))).toBe(false);
      expect(fs.existsSync(path.join(storageRoot, restoredKey))).toBe(true);
      expect(retryQueue.getAll()).toHaveLength(1);
      expect(mockAuditEvents).toHaveLength(1);

      // Repeat run is idempotent (no additional purges)
      const secondRun = await runRetentionPurge({
        actor: { scope: 'global_maintenance', userId: null, isSystem: true, hasGlobalPermission: true },
        dryRun: false,
        hasGlobalVisibility: true,
        retryQueue,
        storageOptions: { storageRoot },
        now,
      });
      expect(secondRun.metrics.purged).toBe(0);

      // Process retry queue: bounded backoff -> exhausted after maxAttempts
      const retryPolicy = { maxAttempts: 2, baseDelayMs: 1000, maxDelayMs: 5000 };
      expect(computeBackoffDelayMs(1, retryPolicy)).toBe(1000);
      expect(computeBackoffDelayMs(2, retryPolicy)).toBe(2000);
      expect(computeBackoffDelayMs(10, retryPolicy)).toBe(5000);

      const attempt1 = await processCleanupRetryQueue({
        queue: retryQueue,
        retryPolicy,
        referenceChecker: async () => 0,
        storageOptions: { storageRoot },
        now,
      });
      expect(attempt1.retried).toBe(1);
      expect(retryQueue.getAll()[0].status).toBe('retrying');

      // Before backoff expires -> not due yet
      const notDue = await processCleanupRetryQueue({
        queue: retryQueue,
        retryPolicy,
        referenceChecker: async () => 0,
        storageOptions: { storageRoot },
        now: new Date(now.getTime() + 500),
      });
      expect(notDue.attempted).toBe(0);

      // After backoff expires -> attempt 2 exhausts job
      const attempt2 = await processCleanupRetryQueue({
        queue: retryQueue,
        retryPolicy,
        referenceChecker: async () => 0,
        storageOptions: { storageRoot },
        now: new Date(now.getTime() + 1500),
      });
      expect(attempt2.exhausted).toBe(1);
      expect(retryQueue.getAll()[0].status).toBe('exhausted');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('prevents overlapping cleanup jobs in the same scope and handles ENOENT/referenced items safely in retry queue', async () => {
    await expect(
      withCleanupJobLock('retention:global', async () =>
        withCleanupJobLock('retention:global', async () => 'nested')
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    const queue = new InMemoryCleanupFailureQueue();
    await queue.enqueue({
      operation: 'delete',
      fileId: 10,
      organizationId: 1,
      storageBackend: 'local',
      storageKey: 'aa/already-gone-000000000000000000000000000000000000.png',
      lastError: 'transient',
      now,
    });
    const refKey = 'bb/still-referenced-00000000000000000000000000000000.png';
    writeDiskFile(refKey, Buffer.from('keep'));
    await queue.enqueue({
      operation: 'delete',
      fileId: 11,
      organizationId: 1,
      storageBackend: 'local',
      storageKey: refKey,
      lastError: 'transient',
      now,
    });

    const result = await processCleanupRetryQueue({
      queue,
      referenceChecker: async ({ storageKey }) => (storageKey === refKey ? 1 : 0),
      storageOptions: { storageRoot },
      now,
    });
    expect(result.succeeded).toBe(1); // ENOENT resolved idempotently
    expect(result.skippedReferenced).toBe(1); // referenced file preserved
    expect(fs.existsSync(path.join(storageRoot, refKey))).toBe(true);
  });
});
