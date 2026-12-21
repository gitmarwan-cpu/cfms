'use strict';

require('./setup');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');
const { createOrganization, createUserWithRole, prisma } = require('./setup');
const { runWithRlsContext } = require('../src/utils/rlsContext');
const fileStorageService = require('../src/services/fileStorageService.ts');
const organizationService = require('../src/services/organizationService.ts');
const { scanStorageIntegrity } = require('../src/services/storageIntegrityService.ts');
const {
  InMemoryCleanupFailureQueue,
  runRetentionPurge,
} = require('../src/services/storageGovernanceService.ts');

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);
const allowAll = () => true;

describe('Phase 3 storage integrity scanner & retention governance on isolated PostgreSQL', () => {
  let storageRoot;
  let originalStorageRoot;
  let adminPrisma;
  let orgA;
  let orgB;
  let userA;
  let userB;
  const createdTenantFiles = [];

  beforeAll(async () => {
    originalStorageRoot = process.env.CFMS_STORAGE_ROOT;
    storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-phase3-pg-'));
    process.env.CFMS_STORAGE_ROOT = storageRoot;
    adminPrisma = new PrismaClient({
      datasources: { db: { url: process.env.CFMS_TEST_ADMIN_DATABASE_URL } },
    });

    orgA = await createOrganization({ legalName: 'Phase 3 Org A', slug: `p3-org-a-${Date.now()}` });
    orgB = await createOrganization({ legalName: 'Phase 3 Org B', slug: `p3-org-b-${Date.now()}` });
    ({ user: userA } = await createUserWithRole(
      { fullName: 'P3 User A', email: `p3-a-${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: orgA.id },
      'Password123'
    ));
    ({ user: userB } = await createUserWithRole(
      { fullName: 'P3 User B', email: `p3-b-${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: orgB.id },
      'Password123'
    ));
  });

  afterAll(async () => {
    for (const entry of [...createdTenantFiles].reverse()) {
      await runWithRlsContext({ mode: 'tenant', organizationId: entry.organizationId }, () =>
        prisma.stored_files.deleteMany({ where: { id: entry.id } })
      ).catch(() => undefined);
    }
    if (adminPrisma) await adminPrisma.$disconnect().catch(() => undefined);
    if (originalStorageRoot === undefined) delete process.env.CFMS_STORAGE_ROOT;
    else process.env.CFMS_STORAGE_ROOT = originalStorageRoot;
    fs.rmSync(storageRoot, { recursive: true, force: true });
  });

  it('classifies cross-tenant disk files as inconclusive_rls under tenant scope and detects missing files / logo drift without mutating data', async () => {
    const fileA = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.storeFile({
        actor: { scope: 'tenant', organizationId: orgA.id, userId: userA.id },
        entity: { entityType: 'evidence', entityId: 1001, fieldName: 'documents' },
        file: { buffer: VALID_PNG, originalFilename: 'a.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: fileA.id, organizationId: orgA.id });

    const fileB = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      fileStorageService.storeFile({
        actor: { scope: 'tenant', organizationId: orgB.id, userId: userB.id },
        entity: { entityType: 'evidence', entityId: 2001, fieldName: 'documents' },
        file: { buffer: VALID_PNG, originalFilename: 'b.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: fileB.id, organizationId: orgB.id });

    // Org A scans under tenant RLS: Org B's file MUST be inconclusive_rls, NEVER confirmed_orphan!
    const orgAScan = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      scanStorageIntegrity({
        client: prisma,
        organizationId: orgA.id,
        storageOptions: { storageRoot },
        verifyChecksums: true,
        hasGlobalVisibility: false,
      })
    );
    expect(orgAScan.dryRun).toBe(true);
    expect(orgAScan.counts.byCategory.confirmed_orphan).toBe(0);
    expect(orgAScan.issues.some((i) => i.category === 'inconclusive_rls' && i.relativePath === fileB.storageKey)).toBe(true);
    expect(orgAScan.counts.checksumsVerified).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(orgAScan)).not.toContain(storageRoot);

    // Create a logo, then force stale logo_url drift in DB and remove a test file payload
    const logo = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      organizationService.uploadOrganizationLogo(
        orgA.id,
        { buffer: VALID_PNG, originalname: 'logo.png', mimetype: 'image/png' },
        userA.id
      )
    );
    createdTenantFiles.push({ id: logo.file.id, organizationId: orgA.id });
    await prisma.organizations.update({
      where: { id: orgA.id },
      data: { logo_url: `/api/public/${orgA.slug}/organization/logo?v=000000000000` },
    });

    await fileStorageService.unlinkPhysicalFile(fileA.storageKey);

    const driftScan = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      scanStorageIntegrity({
        client: prisma,
        organizationId: orgA.id,
        storageOptions: { storageRoot },
        hasGlobalVisibility: false,
      })
    );
    expect(driftScan.issues.some((i) => i.category === 'missing_physical_file' && i.fileId === fileA.id)).toBe(true);
    expect(driftScan.issues.some((i) => i.category === 'logo_inconsistency' && i.organizationId === orgA.id)).toBe(true);

    // Restore Org A logo_url cleanliness
    await prisma.organizations.update({
      where: { id: orgA.id },
      data: { logo_url: logo.logoUrl },
    });
  });

  it('enforces retention dry-run, refuses destructive purge without global ref checker, and safely purges expired soft-deleted files under FOR UPDATE', async () => {
    const actor = { scope: 'tenant', organizationId: orgB.id, userId: userB.id };
    const expiredFile = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      fileStorageService.storeFile({
        actor,
        entity: { entityType: 'report', entityId: 3001, fieldName: 'export' },
        file: { buffer: VALID_PNG, originalFilename: 'old.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: expiredFile.id, organizationId: orgB.id });

    await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      fileStorageService.softDeleteFile({ fileId: expiredFile.id, actor, authorize: allowAll })
    );

    // Move deleted_at safely past 30 days inside isolated clone DB
    const pastDeletedAt = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
    await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      prisma.stored_files.update({
        where: { id: expiredFile.id },
        data: { deleted_at: pastDeletedAt },
      })
    );

    // 1. Destructive tenant purge without global reference checker MUST fail closed (409)
    await expect(
      runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
        runRetentionPurge({
          actor,
          client: prisma,
          dryRun: false,
          policy: { defaultRetentionDays: 30 },
          storageOptions: { storageRoot },
        })
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    // 2. Dry-run reports eligibility without deleting row or disk payload
    const dryRun = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      runRetentionPurge({
        actor,
        client: prisma,
        dryRun: true,
        policy: { defaultRetentionDays: 30 },
        storageOptions: { storageRoot },
      })
    );
    expect(dryRun.items.some((i) => i.fileId === expiredFile.id && i.action === 'would_purge')).toBe(true);
    expect(fs.existsSync(fileStorageService.resolveStoragePath(expiredFile.storageKey))).toBe(true);

    // 3. Destructive purge with explicit globalReferenceChecker (verified via isolated adminPrisma) deletes row and file
    const retryQueue = new InMemoryCleanupFailureQueue();
    const purgeResult = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      runRetentionPurge({
        actor,
        client: prisma,
        dryRun: false,
        policy: { defaultRetentionDays: 30 },
        retryQueue,
        storageOptions: { storageRoot },
        globalReferenceChecker: async ({ storageBackend, storageKey }) => {
          // Simulates the future SECURITY DEFINER aggregate counter across all scopes in this isolated test.
          const bare = path.basename(storageKey);
          const candidates = bare !== storageKey ? [storageKey, bare] : [storageKey];
          let total = 0;
          for (const orgId of [orgA.id, orgB.id]) {
            total += await runWithRlsContext({ mode: 'tenant', organizationId: orgId }, async () => {
              const sf = await prisma.stored_files.count({
                where: { storage_backend: storageBackend, storage_key: storageKey },
              });
              const ca = await prisma.complaint_attachments.count({
                where: { stored_file_name: { in: candidates } },
              });
              return sf + ca;
            });
          }
          total += await runWithRlsContext({ mode: 'platform_admin' }, () =>
            prisma.stored_files.count({
              where: { storage_backend: storageBackend, storage_key: storageKey },
            })
          );
          return total;
        },
      })
    );

    expect(purgeResult.metrics.purged).toBe(1);
    expect(purgeResult.metrics.physicalDeleted).toBe(1);
    expect(fs.existsSync(fileStorageService.resolveStoragePath(expiredFile.storageKey))).toBe(false);
    expect(
      await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
        prisma.stored_files.findUnique({ where: { id: expiredFile.id } })
      )
    ).toBeNull();
  });
});
