'use strict';

require('./setup');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createOrganization, createUserWithRole, prisma } = require('./setup');
const { runWithRlsContext } = require('../src/utils/rlsContext');
const fileStorageService = require('../src/services/fileStorageService.ts');
const { scanStorageIntegrity } = require('../src/services/storageIntegrityService.ts');
const {
  PostgresCleanupJobQueue,
  createDefaultGlobalReferenceChecker,
  processCleanupRetryQueue,
  runRetentionPurge,
} = require('../src/services/storageGovernanceService.ts');

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);
const allowAll = () => true;

describe('Phase 4: global reference verification & durable cleanup jobs on isolated PostgreSQL', () => {
  let storageRoot;
  let originalStorageRoot;
  let orgA;
  let orgB;
  let userA;
  let userB;
  const createdTenantFiles = [];

  beforeAll(async () => {
    originalStorageRoot = process.env.CFMS_STORAGE_ROOT;
    storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-phase4-pg-'));
    process.env.CFMS_STORAGE_ROOT = storageRoot;

    orgA = await createOrganization({ legalName: 'Phase 4 Org A', slug: `p4-org-a-${Date.now()}` });
    orgB = await createOrganization({ legalName: 'Phase 4 Org B', slug: `p4-org-b-${Date.now()}` });
    ({ user: userA } = await createUserWithRole(
      { fullName: 'P4 User A', email: `p4-a-${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: orgA.id },
      'Password123'
    ));
    ({ user: userB } = await createUserWithRole(
      { fullName: 'P4 User B', email: `p4-b-${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: orgB.id },
      'Password123'
    ));
  });

  afterAll(async () => {
    for (const entry of [...createdTenantFiles].reverse()) {
      await runWithRlsContext({ mode: 'tenant', organizationId: entry.organizationId }, () =>
        prisma.stored_files.deleteMany({ where: { id: entry.id } })
      ).catch(() => undefined);
    }
    if (originalStorageRoot === undefined) delete process.env.CFMS_STORAGE_ROOT;
    else process.env.CFMS_STORAGE_ROOT = originalStorageRoot;
    fs.rmSync(storageRoot, { recursive: true, force: true });
  });

  it('verifies security attributes, least-privilege grants, and cross-tenant aggregate-only count via SECURITY DEFINER without leaking rows', async () => {
    // 1. Verify function owner, SECURITY DEFINER, fixed search_path, PUBLIC revoked, cfms_app granted
    const [fnMeta] = await prisma.$queryRaw`
      SELECT
        pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
        p.prosecdef AS is_secdef,
        p.proconfig AS config,
        has_function_privilege('cfms_app', p.oid, 'EXECUTE') AS app_can_exec,
        has_function_privilege('public', p.oid, 'EXECUTE') AS public_can_exec
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname = 'cfms_count_storage_key_references'
    `;
    expect(fnMeta.owner_name).toBe('cfms_schema_owner');
    expect(fnMeta.is_secdef).toBe(true);
    expect(fnMeta.config).toEqual(expect.arrayContaining([expect.stringMatching(/search_path=pg_catalog,\s*public,\s*pg_temp/i)]));
    expect(fnMeta.app_can_exec).toBe(true);
    expect(fnMeta.public_can_exec).toBe(false);

    // 2. Verify cfms_app cannot DELETE from stored_file_cleanup_jobs
    const [tblPriv] = await prisma.$queryRaw`
      SELECT
        has_table_privilege('cfms_app', 'public.stored_file_cleanup_jobs', 'SELECT') AS can_select,
        has_table_privilege('cfms_app', 'public.stored_file_cleanup_jobs', 'INSERT') AS can_insert,
        has_table_privilege('cfms_app', 'public.stored_file_cleanup_jobs', 'UPDATE') AS can_update,
        has_table_privilege('cfms_app', 'public.stored_file_cleanup_jobs', 'DELETE') AS can_delete
    `;
    expect(tblPriv).toEqual({ can_select: true, can_insert: true, can_update: true, can_delete: false });

    // 3. Create file in Org A, then verify Org B cannot SELECT it directly under RLS
    //    YET cfms_count_storage_key_references returns aggregate count = 1 (integer only)
    const fileA = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.storeFile({
        actor: { scope: 'tenant', organizationId: orgA.id, userId: userA.id },
        entity: { entityType: 'evidence', entityId: 4101, fieldName: 'documents' },
        file: { buffer: VALID_PNG, originalFilename: 'secret-a.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: fileA.id, organizationId: orgA.id });

    await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, async () => {
      // Direct read blocked by RLS
      const directRows = await prisma.stored_files.findMany({ where: { storage_key: fileA.storageKey } });
      expect(directRows).toHaveLength(0);

      // Global reference function returns aggregate count = 1 only
      const globalCount = await fileStorageService.getGlobalStorageKeyReferenceCount(
        { storageBackend: fileA.storageBackend, storageKey: fileA.storageKey },
        prisma
      );
      expect(globalCount).toBe(1);
    });

    // 4. Add a duplicate reference in Org B -> global count becomes 2
    const fileBRef = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      prisma.stored_files.create({
        data: {
          organization_id: orgB.id,
          entity_type: 'evidence',
          entity_id: 4202,
          field_name: 'documents',
          storage_backend: fileA.storageBackend,
          storage_key: fileA.storageKey,
          checksum: fileA.checksum,
          mime_type: fileA.mimeType,
          file_size: fileA.fileSize,
          original_filename: 'ref-b.png',
          create_uid: userB.id,
          write_uid: userB.id,
        },
      })
    );
    createdTenantFiles.push({ id: fileBRef.id, organizationId: orgB.id });

    const countWithTwoOrgs = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      fileStorageService.getGlobalStorageKeyReferenceCount(
        { storageBackend: fileA.storageBackend, storageKey: fileA.storageKey },
        prisma
      )
    );
    expect(countWithTwoOrgs).toBe(2);

    // 5. Missing RLS context fails closed (42501)
    await expect(
      fileStorageService.getGlobalStorageKeyReferenceCount(
        { storageBackend: fileA.storageBackend, storageKey: fileA.storageKey },
        prisma
      )
    ).rejects.toThrow(/42501|RLS context/i);

    // 6. Integrity scanner with useGlobalReferenceCheck does NOT mark Org A's file as orphan when scanned from Org B
    const scanB = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      scanStorageIntegrity({
        client: prisma,
        organizationId: orgB.id,
        storageOptions: { storageRoot },
        hasGlobalVisibility: false,
        useGlobalReferenceCheck: true,
      })
    );
    expect(scanB.counts.byCategory.confirmed_orphan).toBe(0);

    // Place a genuine unreferenced file on disk -> confirmed_orphan via global count = 0
    const realOrphanKey = 'fe/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.png';
    const realOrphanPath = path.join(storageRoot, realOrphanKey);
    fs.mkdirSync(path.dirname(realOrphanPath), { recursive: true });
    fs.writeFileSync(realOrphanPath, VALID_PNG);
    const scanWithOrphan = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      scanStorageIntegrity({
        client: prisma,
        organizationId: orgB.id,
        storageOptions: { storageRoot },
        hasGlobalVisibility: false,
        useGlobalReferenceCheck: true,
      })
    );
    expect(scanWithOrphan.issues.some((i) => i.category === 'confirmed_orphan' && i.relativePath === realOrphanKey)).toBe(true);
    fs.rmSync(realOrphanPath, { force: true });
  });

  it('prevents cross-tenant job leakage, claims concurrently with SKIP LOCKED, recovers expired leases, retries with backoff to dead_letter, and preserves referenced files', async () => {
    const queue = new PostgresCleanupJobQueue(prisma);
    const refChecker = createDefaultGlobalReferenceChecker(prisma);
    const now = new Date();

    // Create a file in Org A that stays actively referenced
    const activeFileA = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.storeFile({
        actor: { scope: 'tenant', organizationId: orgA.id, userId: userA.id },
        entity: { entityType: 'evidence', entityId: 4301, fieldName: 'documents' },
        file: { buffer: VALID_PNG, originalFilename: 'keep-active.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: activeFileA.id, organizationId: orgA.id });
    const activePath = fileStorageService.resolveStoragePath(activeFileA.storageKey);

    // 1. Enqueue 3 jobs in Org A:
    //    - jobRef: points to activeFileA (MUST be skipped_referenced, file preserved)
    //    - jobOk: points to unreferenced physical file (MUST be deleted & completed)
    //    - jobGone: points to absent file (MUST complete idempotently via ENOENT)
    const unrefKey = 'aa/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa01.png';
    const unrefPath = path.join(storageRoot, unrefKey);
    fs.mkdirSync(path.dirname(unrefPath), { recursive: true });
    fs.writeFileSync(unrefPath, VALID_PNG);
    const goneKey = 'bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb02.png';

    const [jobRef, jobOk, jobGone] = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      Promise.all([
        queue.enqueue({
          scope: 'tenant',
          organizationId: orgA.id,
          fileId: activeFileA.id,
          operation: 'delete',
          storageBackend: 'local',
          storageKey: activeFileA.storageKey,
          lastError: 'simulated transient error',
          createdByUid: userA.id,
          now,
        }),
        queue.enqueue({
          scope: 'tenant',
          organizationId: orgA.id,
          fileId: null,
          operation: 'retention_purge',
          storageBackend: 'local',
          storageKey: unrefKey,
          lastError: 'simulated transient error',
          createdByUid: userA.id,
          now,
        }),
        queue.enqueue({
          scope: 'tenant',
          organizationId: orgA.id,
          fileId: null,
          operation: 'delete',
          storageBackend: 'local',
          storageKey: goneKey,
          lastError: 'simulated transient error',
          createdByUid: userA.id,
          now,
        }),
      ])
    );

    // Deduplication: re-enqueueing same active key returns the exact same job ID
    const deduped = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      queue.enqueue({
        scope: 'tenant',
        organizationId: orgA.id,
        fileId: null,
        operation: 'retention_purge',
        storageBackend: 'local',
        storageKey: unrefKey,
        lastError: 'duplicate',
        now,
      })
    );
    expect(deduped.id).toBe(jobOk.id);

    // RLS isolation: Org B cannot see Org A's cleanup jobs
    const orgBVisibleJobs = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      prisma.stored_file_cleanup_jobs.findMany({ where: { id: { in: [jobRef.id, jobOk.id, jobGone.id] } } })
    );
    expect(orgBVisibleJobs).toHaveLength(0);

    // 2. Concurrent multi-worker claim via FOR UPDATE SKIP LOCKED: zero overlap
    const [claim1, claim2] = await Promise.all([
      runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        queue.claimDueBatch({ workerId: 'worker-1', leaseDurationMs: 60_000, limit: 2, now })
      ),
      runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        queue.claimDueBatch({ workerId: 'worker-2', leaseDurationMs: 60_000, limit: 2, now })
      ),
    ]);
    const ids1 = new Set(claim1.map((j) => j.id));
    const ids2 = new Set(claim2.map((j) => j.id));
    for (const id of ids1) expect(ids2.has(id)).toBe(false);
    expect(ids1.size + ids2.size).toBe(3);

    // 3. Simulate worker crash: expire leases into the past, then run processCleanupRetryQueue to reclaim & finish
    const expiredLease = new Date(Date.now() - 10_000);
    await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      prisma.stored_file_cleanup_jobs.updateMany({
        where: { id: { in: [jobRef.id, jobOk.id, jobGone.id] } },
        data: { lease_expires_at: expiredLease },
      })
    );

    const runResult = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      processCleanupRetryQueue({
        queue,
        workerId: 'worker-recovery',
        referenceChecker: refChecker,
        storageOptions: { storageRoot },
        now: new Date(),
      })
    );
    expect(runResult.attempted).toBe(3);
    expect(runResult.skippedReferenced).toBe(1);
    expect(runResult.succeeded).toBe(2); // unrefKey deleted + goneKey idempotent ENOENT
    expect(fs.existsSync(activePath)).toBe(true);
    expect(fs.existsSync(unrefPath)).toBe(false);

    // 4. Stale crashed worker cannot overwrite completed job
    const staleWrite = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      queue.completeClaimed({ id: jobOk.id, workerId: 'worker-1', attempts: 99, status: 'completed' })
    );
    expect(staleWrite).toBeNull();

    // 5. Bounded retries -> dead_letter for unregistered/failing backend
    const dlKey = 'cc/cccccccccccccccccccccccccccccccccccccccccccccc03.png';
    const dlJob = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      queue.enqueue({
        scope: 'tenant',
        organizationId: orgA.id,
        fileId: null,
        operation: 'purge',
        storageBackend: 'unregistered_p4_backend',
        storageKey: dlKey,
        lastError: 'initial failure',
        maxAttempts: 2,
        createdByUid: userA.id,
        now,
      })
    );

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const retry1 = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        processCleanupRetryQueue({
          queue,
          workerId: 'worker-dl',
          retryPolicy: { maxAttempts: 2, baseDelayMs: 1_000, maxDelayMs: 5_000 },
          referenceChecker: refChecker,
          storageOptions: { storageRoot },
          now: new Date(),
        })
      );
      expect(retry1.retried).toBe(1);

      // Move next_attempt_at to past and run attempt 2 -> dead_letter
      await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        prisma.stored_file_cleanup_jobs.updateMany({
          where: { id: dlJob.id },
          data: { next_attempt_at: new Date(Date.now() - 5_000) },
        })
      );

      const retry2 = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        processCleanupRetryQueue({
          queue,
          workerId: 'worker-dl',
          retryPolicy: { maxAttempts: 2, baseDelayMs: 1_000, maxDelayMs: 5_000 },
          referenceChecker: refChecker,
          storageOptions: { storageRoot },
          now: new Date(),
        })
      );
      expect(retry2.exhausted).toBe(1);

      const deadLetters = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        queue.listDeadLetter(10)
      );
      expect(deadLetters.some((j) => j.id === dlJob.id && j.status === 'dead_letter' && j.attempts === 2)).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }

    // 6. Retention purge uses global SECURITY DEFINER counter automatically when deleting expired row
    //    and protects a row whose storage_key is still referenced by another org.
    const sharedFileA = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.storeFile({
        actor: { scope: 'tenant', organizationId: orgA.id, userId: userA.id },
        entity: { entityType: 'report', entityId: 4401, fieldName: 'export' },
        file: { buffer: VALID_PNG, originalFilename: 'shared.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: sharedFileA.id, organizationId: orgA.id });
    const sharedPath = fileStorageService.resolveStoragePath(sharedFileA.storageKey);

    const sharedRefB = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      prisma.stored_files.create({
        data: {
          organization_id: orgB.id,
          entity_type: 'report',
          entity_id: 4402,
          field_name: 'export',
          storage_backend: sharedFileA.storageBackend,
          storage_key: sharedFileA.storageKey,
          checksum: sharedFileA.checksum,
          mime_type: sharedFileA.mimeType,
          file_size: sharedFileA.fileSize,
          original_filename: 'shared-b.png',
          create_uid: userB.id,
          write_uid: userB.id,
        },
      })
    );
    createdTenantFiles.push({ id: sharedRefB.id, organizationId: orgB.id });

    await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, async () => {
      await fileStorageService.softDeleteFile({
        fileId: sharedFileA.id,
        actor: { scope: 'tenant', organizationId: orgA.id, userId: userA.id },
        authorize: allowAll,
      });
      await prisma.stored_files.update({
        where: { id: sharedFileA.id },
        data: { deleted_at: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000) },
      });
    });

    const retentionResult = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      runRetentionPurge({
        actor: { scope: 'tenant', organizationId: orgA.id, userId: userA.id },
        client: prisma,
        dryRun: false,
        policy: { defaultRetentionDays: 30 },
        globalReferenceChecker: refChecker,
        retryQueue: queue,
        storageOptions: { storageRoot },
      })
    );
    expect(retentionResult.items.some((i) => i.fileId === sharedFileA.id && i.reason === 'has_active_references')).toBe(true);
    expect(fs.existsSync(sharedPath)).toBe(true);
  });
});
