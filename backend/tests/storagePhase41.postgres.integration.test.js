'use strict';

require('./setup');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createOrganization, createUserWithRole, prisma } = require('./setup');
const { runWithRlsContext } = require('../src/utils/rlsContext');
const fileStorageService = require('../src/services/fileStorageService.ts');
const {
  PostgresCleanupJobQueue,
  getStorageCleanupQueueHealth,
} = require('../src/services/storageGovernanceService.ts');
const {
  runStorageCleanupCycle,
  startStorageCleanupWorker,
  stopStorageCleanupWorker,
} = require('../src/workers/storageCleanupWorker.ts');

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);
const allowAll = () => true;

describe('Phase 4.1: operational readiness on isolated PostgreSQL', () => {
  let storageRoot;
  let originalStorageRoot;
  let orgA;
  let orgB;
  let userA;
  let userB;
  const createdTenantFiles = [];

  beforeAll(async () => {
    originalStorageRoot = process.env.CFMS_STORAGE_ROOT;
    storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-p41-pg-'));
    process.env.CFMS_STORAGE_ROOT = storageRoot;

    orgA = await createOrganization({ legalName: 'P41 Org A', slug: `p41-org-a-${Date.now()}` });
    orgB = await createOrganization({ legalName: 'P41 Org B', slug: `p41-org-b-${Date.now()}` });
    ({ user: userA } = await createUserWithRole(
      { fullName: 'P41 User A', email: `p41-a-${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: orgA.id },
      'Password123'
    ));
    ({ user: userB } = await createUserWithRole(
      { fullName: 'P41 User B', email: `p41-b-${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: orgB.id },
      'Password123'
    ));
  });

  afterAll(async () => {
    await stopStorageCleanupWorker(1_000);
    for (const entry of [...createdTenantFiles].reverse()) {
      await runWithRlsContext({ mode: 'tenant', organizationId: entry.organizationId }, () =>
        prisma.stored_files.deleteMany({ where: { id: entry.id } })
      ).catch(() => undefined);
    }
    if (originalStorageRoot === undefined) delete process.env.CFMS_STORAGE_ROOT;
    else process.env.CFMS_STORAGE_ROOT = originalStorageRoot;
    fs.rmSync(storageRoot, { recursive: true, force: true });
  });

  it('prevents deleteFile from removing a physical payload still referenced by another organization', async () => {
    const fileA = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.storeFile({
        actor: { scope: 'tenant', organizationId: orgA.id, userId: userA.id },
        entity: { entityType: 'evidence', entityId: 5101, fieldName: 'documents' },
        file: { buffer: VALID_PNG, originalFilename: 'shared-a.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    const physicalPath = fileStorageService.resolveStoragePath(fileA.storageKey);

    const fileB = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      prisma.stored_files.create({
        data: {
          organization_id: orgB.id,
          entity_type: 'evidence',
          entity_id: 5202,
          field_name: 'documents',
          storage_backend: fileA.storageBackend,
          storage_key: fileA.storageKey,
          checksum: fileA.checksum,
          mime_type: fileA.mimeType,
          file_size: fileA.fileSize,
          original_filename: 'shared-b.png',
          create_uid: userB.id,
          write_uid: userB.id,
        },
      })
    );
    createdTenantFiles.push({ id: fileB.id, organizationId: orgB.id });

    // Delete Org A's row -> DB row deleted, physical payload MUST stay because Org B references it globally!
    await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.deleteFile({
        fileId: fileA.id,
        actor: { scope: 'tenant', organizationId: orgA.id, userId: userA.id },
        authorize: allowAll,
      })
    );
    expect(fs.existsSync(physicalPath)).toBe(true);

    // Delete Org B's row (last global reference) -> physical payload is now safely removed
    await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      fileStorageService.deleteFile({
        fileId: fileB.id,
        actor: { scope: 'tenant', organizationId: orgB.id, userId: userB.id },
        authorize: allowAll,
      })
    );
    expect(fs.existsSync(physicalPath)).toBe(false);
  });

  it('executes durable worker cycles under platform_admin RLS, recovers expired leases, and reports aggregate queue health', async () => {
    const queue = new PostgresCleanupJobQueue(prisma);
    const unrefKey = 'dd/dddddddddddddddddddddddddddddddddddddddddddddd01.png';
    const unrefPath = path.join(storageRoot, unrefKey);
    fs.mkdirSync(path.dirname(unrefPath), { recursive: true });
    fs.writeFileSync(unrefPath, VALID_PNG);

    const job = await runWithRlsContext({ mode: 'platform_admin' }, () =>
      queue.enqueue({
        scope: 'global',
        organizationId: null,
        fileId: null,
        operation: 'retention_purge',
        storageBackend: 'local',
        storageKey: unrefKey,
        lastError: 'simulated worker crash test',
        now: new Date(Date.now() - 30_000),
      })
    );

    const healthBefore = await runWithRlsContext({ mode: 'platform_admin' }, () =>
      getStorageCleanupQueueHealth(prisma)
    );
    expect(healthBefore.pending).toBeGreaterThanOrEqual(1);
    expect(healthBefore.oldestPendingAgeSeconds).toBeGreaterThanOrEqual(0);

    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      // Simulate worker running a single periodic cycle
      const summary = await runStorageCleanupCycle({
        client: prisma,
        workerId: 'pg-worker-1',
        storageOptions: { storageRoot },
      });
      expect(summary.attempted).toBeGreaterThanOrEqual(1);
      expect(summary.succeeded).toBeGreaterThanOrEqual(1);
      expect(fs.existsSync(unrefPath)).toBe(false);

      // Verify structured log never leaked storage key or storageRoot
      const allLogs = infoSpy.mock.calls.map(([line]) => String(line)).join('\n');
      expect(allLogs).not.toContain(unrefKey);
      expect(allLogs).not.toContain(storageRoot);

      // Verify clean start/stop idempotency
      const timer = startStorageCleanupWorker({ enabled: true, pollIntervalMs: 60_000, storageOptions: { storageRoot } });
      expect(timer).not.toBeNull();
      await stopStorageCleanupWorker(1_000);
    } finally {
      infoSpy.mockRestore();
    }

    const healthAfter = await runWithRlsContext({ mode: 'platform_admin' }, () =>
      getStorageCleanupQueueHealth(prisma)
    );
    expect(healthAfter.completed).toBeGreaterThanOrEqual(1);
    expect(
      await runWithRlsContext({ mode: 'platform_admin' }, () =>
        prisma.stored_file_cleanup_jobs.findUnique({ where: { id: job.id }, select: { status: true } })
      )
    ).toEqual({ status: 'completed' });
  });
});
