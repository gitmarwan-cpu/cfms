'use strict';

require('./setup');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createOrganization, createUserWithRole, prisma } = require('./setup');
const { runWithRlsContext } = require('../src/utils/rlsContext');
const fileStorageService = require('../src/services/fileStorageService.ts');
const organizationService = require('../src/services/organizationService.ts');
const { scanStorageIntegrity } = require('../src/services/storageIntegrityService.ts');
const { PostgresCleanupJobQueue } = require('../src/services/storageGovernanceService.ts');
const {
  runStorageCleanupCycle,
  stopStorageCleanupWorker,
} = require('../src/workers/storageCleanupWorker.ts');

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);
const allowAll = () => true;

describe('Phase 5: multi-tenant worker isolation, post-commit durable retry, and backup integrity verification', () => {
  let storageRoot;
  let originalStorageRoot;
  let orgA;
  let orgB;
  let userA;
  let userB;
  const createdTenantFiles = [];

  beforeAll(async () => {
    originalStorageRoot = process.env.CFMS_STORAGE_ROOT;
    storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-p5-pg-'));
    process.env.CFMS_STORAGE_ROOT = storageRoot;

    orgA = await createOrganization({ legalName: 'P5 Org A', slug: `p5-org-a-${Date.now()}` });
    orgB = await createOrganization({ legalName: 'P5 Org B', slug: `p5-org-b-${Date.now()}` });
    ({ user: userA } = await createUserWithRole(
      { fullName: 'P5 User A', email: `p5-a-${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: orgA.id },
      'Password123'
    ));
    ({ user: userB } = await createUserWithRole(
      { fullName: 'P5 User B', email: `p5-b-${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: orgB.id },
      'Password123'
    ));
  });

  afterAll(async () => {
    fileStorageService.setPostCommitCleanupFailureHandler(null);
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

  it('keeps platform_admin isolated from tenant jobs, and processes platform + Org A + Org B strictly in their own RLS scopes when includeTenants=true', async () => {
    const queue = new PostgresCleanupJobQueue(prisma);

    const keyPlatform = 'aa/p50000000000000000000000000000000000000000000001.png';
    const keyOrgA = 'bb/p50000000000000000000000000000000000000000000002.png';
    const keyOrgB = 'cc/p50000000000000000000000000000000000000000000003.png';

    for (const key of [keyPlatform, keyOrgA, keyOrgB]) {
      const full = path.join(storageRoot, key);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, VALID_PNG);
    }

    // Create an active file in Org B sharing keyOrgA to verify cross-tenant protection during Org A tenant cleanup!
    const crossTenantRef = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      prisma.stored_files.create({
        data: {
          organization_id: orgB.id,
          entity_type: 'evidence',
          entity_id: 6001,
          field_name: 'documents',
          storage_backend: 'local',
          storage_key: keyOrgA,
          checksum: '1'.repeat(64),
          mime_type: 'image/png',
          file_size: VALID_PNG.length,
          original_filename: 'shared-ref-b.png',
          create_uid: userB.id,
          write_uid: userB.id,
        },
      })
    );
    createdTenantFiles.push({ id: crossTenantRef.id, organizationId: orgB.id });

    const past = new Date(Date.now() - 10_000);
    const jobPlatform = await runWithRlsContext({ mode: 'platform_admin' }, () =>
      queue.enqueue({
        scope: 'global',
        organizationId: null,
        fileId: null,
        operation: 'retention_purge',
        storageBackend: 'local',
        storageKey: keyPlatform,
        lastError: 'p5 platform test',
        now: past,
      })
    );
    const jobOrgA = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      queue.enqueue({
        scope: 'tenant',
        organizationId: orgA.id,
        fileId: null,
        operation: 'delete',
        storageBackend: 'local',
        storageKey: keyOrgA,
        lastError: 'p5 orgA test',
        createdByUid: userA.id,
        now: past,
      })
    );
    const jobOrgB = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      queue.enqueue({
        scope: 'tenant',
        organizationId: orgB.id,
        fileId: null,
        operation: 'delete',
        storageBackend: 'local',
        storageKey: keyOrgB,
        lastError: 'p5 orgB test',
        createdByUid: userB.id,
        now: past,
      })
    );

    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      // 1. Platform-only cycle MUST process jobPlatform and MUST NOT touch Org A or Org B jobs
      const platOnly = await runStorageCleanupCycle({
        client: prisma,
        includeTenants: false,
        workerId: 'p5-plat-only',
        storageOptions: { storageRoot },
      });
      expect(platOnly.scope).toBe('platform_admin');
      expect(platOnly.succeeded).toBe(1);
      expect(fs.existsSync(path.join(storageRoot, keyPlatform))).toBe(false);
      expect(fs.existsSync(path.join(storageRoot, keyOrgB))).toBe(true);

      const jobOrgAAfterPlat = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        prisma.stored_file_cleanup_jobs.findUnique({ where: { id: jobOrgA.id }, select: { status: true } })
      );
      expect(jobOrgAAfterPlat).toEqual({ status: 'pending' });

      // 2. Multi-scope cycle processes Org A and Org B strictly inside their own tenant RLS scopes:
      //    - Org A job references a key held by Org B -> MUST be skipped_referenced, file preserved!
      //    - Org B job references an unreferenced key -> MUST be completed, file deleted!
      const multi = await runStorageCleanupCycle({
        client: prisma,
        includeTenants: true,
        workerId: 'p5-multi',
        storageOptions: { storageRoot },
      });
      expect(multi.scope).toBe('multi_scope');
      expect(multi.tenantsProcessed).toBeGreaterThanOrEqual(2);
      expect(multi.skippedReferenced).toBe(1);
      expect(multi.succeeded).toBe(1);

      expect(fs.existsSync(path.join(storageRoot, keyOrgA))).toBe(true);
      expect(fs.existsSync(path.join(storageRoot, keyOrgB))).toBe(false);

      expect(
        await runWithRlsContext({ mode: 'platform_admin' }, () =>
          prisma.stored_file_cleanup_jobs.findUnique({ where: { id: jobPlatform.id }, select: { status: true } })
        )
      ).toEqual({ status: 'completed' });
      expect(
        await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
          prisma.stored_file_cleanup_jobs.findUnique({ where: { id: jobOrgA.id }, select: { status: true } })
        )
      ).toEqual({ status: 'skipped_referenced' });
      expect(
        await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
          prisma.stored_file_cleanup_jobs.findUnique({ where: { id: jobOrgB.id }, select: { status: true } })
        )
      ).toEqual({ status: 'completed' });

      const logs = infoSpy.mock.calls.map(([line]) => String(line)).join('\n');
      expect(logs).not.toContain(keyPlatform);
      expect(logs).not.toContain(keyOrgA);
      expect(logs).not.toContain(keyOrgB);
      expect(logs).not.toContain(storageRoot);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('verifies backup/restore integrity using checksums and catches corrupted payload after restore simulation', async () => {
    const logo = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      organizationService.uploadOrganizationLogo(
        orgA.id,
        { buffer: VALID_PNG, originalname: 'p5-logo.png', mimetype: 'image/png' },
        userA.id
      )
    );
    createdTenantFiles.push({ id: logo.file.id, organizationId: orgA.id });
    const row = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      prisma.stored_files.findUnique({ where: { id: logo.file.id } })
    );
    const logoPath = fileStorageService.resolveStoragePath(row.storage_key);

    // Clean state passes checksum & logo consistency verification
    const cleanReport = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      scanStorageIntegrity({
        client: prisma,
        organizationId: orgA.id,
        storageOptions: { storageRoot },
        verifyChecksums: true,
        useGlobalReferenceCheck: true,
      })
    );
    expect(cleanReport.counts.bySeverity.critical).toBe(0);
    expect(cleanReport.counts.byCategory.logo_inconsistency).toBe(0);

    // Corrupt a byte while preserving exact file size -> checksum_mismatch MUST fire
    const tampered = Buffer.from(VALID_PNG);
    tampered[tampered.length - 1] ^= 0xff;
    fs.writeFileSync(logoPath, tampered);

    const corruptReport = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      scanStorageIntegrity({
        client: prisma,
        organizationId: orgA.id,
        storageOptions: { storageRoot },
        verifyChecksums: true,
        useGlobalReferenceCheck: true,
      })
    );
    expect(corruptReport.counts.byCategory.checksum_mismatch).toBe(1);

    // Restore original bytes -> clean again
    fs.writeFileSync(logoPath, VALID_PNG);
  });
});
