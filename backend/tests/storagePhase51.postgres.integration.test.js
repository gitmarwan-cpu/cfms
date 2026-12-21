'use strict';

require('./setup');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');
const { createRlsAwarePrismaClient } = require('../src/prisma/rlsClientProxy.ts');
const { createOrganization, createUserWithRole, prisma } = require('./setup');
const { runWithRlsContext } = require('../src/utils/rlsContext');
const fileStorageService = require('../src/services/fileStorageService.ts');
const organizationService = require('../src/services/organizationService.ts');
const { scanStorageIntegrity } = require('../src/services/storageIntegrityService.ts');

const CONTAINER = 'cfms-isolated-test-pg';
const CONTAINER_SUPERUSER = 'cfms_container_init';
const CONTAINER_ADMIN_DB = 'cfms_test_bootstrap_ctl';
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const allowAll = () => true;

const dockerExec = (args) =>
  execFileSync('docker', ['exec', CONTAINER, ...args], { stdio: 'pipe', encoding: 'utf8' });

describe('Phase 5.1: real backup and restore verification on isolated PostgreSQL', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-p51-br-'));
  const sourceStorageRoot = path.join(workDir, 'source-filestore');
  const restoreStorageRoot = path.join(workDir, 'restored-filestore');
  const archiveHostPath = path.join(workDir, 'filestore.tar.gz');
  const restoreDbName = `cfms_test_restore_${Date.now()}`;
  const containerDumpPath = `/tmp/${restoreDbName}.dump`;
  let originalStorageRoot;
  let restoredPrisma;

  beforeAll(() => {
    if (
      process.env.CFMS_TEST_ISOLATED_CLONE !== 'true'
      || process.env.CFMS_TEST_CONTAINER_PORT !== '55432'
      || !/^cfms_test_run_[a-z0-9_]+$/.test(process.env.CFMS_TEST_ISOLATED_DB_NAME || '')
    ) {
      throw new Error('Refusing backup/restore test outside isolated clone on port 55432');
    }
    originalStorageRoot = process.env.CFMS_STORAGE_ROOT;
    fs.mkdirSync(sourceStorageRoot, { recursive: true });
    fs.mkdirSync(restoreStorageRoot, { recursive: true });
    process.env.CFMS_STORAGE_ROOT = sourceStorageRoot;
  });

  afterAll(async () => {
    if (restoredPrisma) {
      await restoredPrisma.$disconnect().catch(() => undefined);
    }
    // Clean up temporary dump file and temporary restore DB strictly inside isolated container.
    try {
      dockerExec(['rm', '-f', containerDumpPath]);
    } catch {
      // ignore
    }
    try {
      dockerExec([
        'psql',
        '-U',
        CONTAINER_SUPERUSER,
        '-d',
        CONTAINER_ADMIN_DB,
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${restoreDbName}' AND pid <> pg_backend_pid();`,
        '-c',
        `DROP DATABASE IF EXISTS "${restoreDbName}";`,
      ]);
    } catch {
      // ignore
    }
    if (originalStorageRoot === undefined) delete process.env.CFMS_STORAGE_ROOT;
    else process.env.CFMS_STORAGE_ROOT = originalStorageRoot;
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('backs up isolated DB + filestore (excluding .tmp), restores into independent DB + directory, and verifies references & checksums', async () => {
    const sourceDbName = process.env.CFMS_TEST_ISOLATED_DB_NAME;
    const org = await createOrganization({ legalName: 'Backup Org', slug: `br-org-${Date.now()}` });
    const { user } = await createUserWithRole(
      { fullName: 'Backup Admin', email: `br-admin-${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: org.id },
      'Password123'
    );

    const logo = await runWithRlsContext({ mode: 'tenant', organizationId: org.id }, () =>
      organizationService.uploadOrganizationLogo(
        org.id,
        { buffer: VALID_PNG, originalname: 'logo.png', mimetype: 'image/png' },
        user.id
      )
    );
    const attachment = await runWithRlsContext({ mode: 'tenant', organizationId: org.id }, () =>
      fileStorageService.storeFile({
        actor: { scope: 'tenant', organizationId: org.id, userId: user.id },
        entity: { entityType: 'evidence', entityId: 9901, fieldName: 'documents' },
        file: { buffer: VALID_PNG, originalFilename: 'evidence.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    const logoRow = await runWithRlsContext({ mode: 'tenant', organizationId: org.id }, () =>
      prisma.stored_files.findUnique({ where: { id: logo.file.id } })
    );

    // Create a staging file inside .tmp that MUST be excluded from backup archive
    const tmpFile = path.join(sourceStorageRoot, '.tmp', 'in-flight.tmp');
    fs.mkdirSync(path.dirname(tmpFile), { recursive: true });
    fs.writeFileSync(tmpFile, Buffer.from('staging'));

    // 1. Real pg_dump -Fc inside isolated container + real tar archive excluding ./.tmp
    dockerExec(['pg_dump', '-U', CONTAINER_SUPERUSER, '-Fc', sourceDbName, '-f', containerDumpPath]);
    execFileSync('tar', ['--exclude=./.tmp', '-C', sourceStorageRoot, '-czf', archiveHostPath, '.'], { stdio: 'pipe' });
    expect(fs.statSync(archiveHostPath).size).toBeGreaterThan(0);

    // 2. Restore DB into independent disposable database (preserving exact owners & ACLs) & extract filestore
    dockerExec(['psql', '-U', CONTAINER_SUPERUSER, '-d', CONTAINER_ADMIN_DB, '-v', 'ON_ERROR_STOP=1', '-c', `CREATE DATABASE "${restoreDbName}";`]);
    dockerExec(['pg_restore', '-U', CONTAINER_SUPERUSER, '--exit-on-error', '-d', restoreDbName, containerDumpPath]);
    execFileSync('tar', ['-C', restoreStorageRoot, '-xzf', archiveHostPath], { stdio: 'pipe' });
    expect(fs.existsSync(path.join(restoreStorageRoot, '.tmp', 'in-flight.tmp'))).toBe(false);

    // Ensure cfms_app can connect and enforce RLS on restored DB (re-grant only in isolated test restore DB).
    const restoredUrl = new URL(process.env.CFMS_TEST_DATABASE_URL);
    restoredUrl.pathname = `/${restoreDbName}`;
    const rawRestored = new PrismaClient({ datasources: { db: { url: restoredUrl.toString() } } });
    restoredPrisma = createRlsAwarePrismaClient(rawRestored);

    // 3. Reconcile restored DB metadata, org logo_url, global references, and SHA-256 checksums
    const report = await runWithRlsContext({ mode: 'tenant', organizationId: org.id }, () =>
      scanStorageIntegrity({
        client: restoredPrisma,
        organizationId: org.id,
        storageOptions: { storageRoot: restoreStorageRoot },
        verifyChecksums: true,
        useGlobalReferenceCheck: true,
      })
    );
    expect(report.counts.bySeverity.critical).toBe(0);
    expect(report.counts.byCategory.missing_physical_file).toBe(0);
    expect(report.counts.byCategory.checksum_mismatch).toBe(0);
    expect(report.counts.byCategory.logo_inconsistency).toBe(0);
    expect(report.counts.checksumsVerified).toBe(2);

    // Verify exact restored file checksums and global reference counts
    const restoredLogoBytes = fs.readFileSync(path.join(restoreStorageRoot, logoRow.storage_key));
    const restoredAttachBytes = fs.readFileSync(path.join(restoreStorageRoot, attachment.storageKey));
    expect(sha256(restoredLogoBytes)).toBe(logoRow.checksum);
    expect(sha256(restoredAttachBytes)).toBe(attachment.checksum);

    const refCount = await runWithRlsContext({ mode: 'tenant', organizationId: org.id }, () =>
      fileStorageService.getGlobalStorageKeyReferenceCount(
        { storageBackend: attachment.storageBackend, storageKey: attachment.storageKey },
        restoredPrisma
      )
    );
    expect(refCount).toBe(1);
  });
});
