'use strict';

require('./setup');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createOrganization,
  createUserWithRole,
  prisma,
} = require('./setup');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { PrismaClient } = require('@prisma/client');
const app = require('../src/app').default;
const { createSession } = require('../src/services/sessionService.ts');
const { runWithRlsContext } = require('../src/utils/rlsContext');
const fileStorageService = require('../src/services/fileStorageService.ts');
const organizationService = require('../src/services/organizationService.ts');

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const allowAll = () => true;

describe('Centralized file storage PostgreSQL RLS, audit trigger, and FK integrity', () => {
  let storageRoot;
  let originalStorageRoot;
  let orgA;
  let orgB;
  let userA;
  let userB;
  let adminPrisma;
  const createdTenantFiles = [];
  const createdPlatformFiles = [];

  beforeAll(async () => {
    originalStorageRoot = process.env.CFMS_STORAGE_ROOT;
    storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-storage-pg-'));
    process.env.CFMS_STORAGE_ROOT = storageRoot;
    adminPrisma = new PrismaClient({
      datasources: { db: { url: process.env.CFMS_TEST_ADMIN_DATABASE_URL } },
    });

    orgA = await createOrganization({ legalName: 'Storage Org A', slug: `storage-a-${Date.now()}` });
    orgB = await createOrganization({ legalName: 'Storage Org B', slug: `storage-b-${Date.now()}` });
    ({ user: userA } = await createUserWithRole(
      { fullName: 'Storage User A', email: `storage-a-${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: orgA.id },
      'Password123'
    ));
    ({ user: userB } = await createUserWithRole(
      { fullName: 'Storage User B', email: `storage-b-${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: orgB.id },
      'Password123'
    ));
  });

  afterAll(async () => {
    // Clean up created stored_files rows cleanly under matching RLS context so clone teardown stays tidy.
    for (const entry of [...createdTenantFiles].reverse()) {
      await runWithRlsContext({ mode: 'tenant', organizationId: entry.organizationId }, () =>
        prisma.stored_files.deleteMany({ where: { id: entry.id } })
      ).catch(() => undefined);
    }
    for (const id of createdPlatformFiles) {
      await runWithRlsContext({ mode: 'platform_admin' }, () =>
        prisma.stored_files.deleteMany({ where: { id } })
      ).catch(() => undefined);
    }
    if (adminPrisma) {
      await adminPrisma.$disconnect().catch(() => undefined);
    }
    if (originalStorageRoot === undefined) delete process.env.CFMS_STORAGE_ROOT;
    else process.env.CFMS_STORAGE_ROOT = originalStorageRoot;
    fs.rmSync(storageRoot, { recursive: true, force: true });
  });

  it('verifies runtime role cfms_app is NOBYPASSRLS and lacks forbidden privileges on stored_files', async () => {
    const [roleInfo] = await prisma.$queryRaw`
      SELECT
        current_user AS role_name,
        r.rolsuper AS is_superuser,
        r.rolbypassrls AS bypasses_rls,
        has_table_privilege(current_user, 'public.stored_files', 'SELECT') AS can_select,
        has_table_privilege(current_user, 'public.stored_files', 'INSERT') AS can_insert,
        has_table_privilege(current_user, 'public.stored_files', 'UPDATE') AS can_update,
        has_table_privilege(current_user, 'public.stored_files', 'DELETE') AS can_delete,
        has_table_privilege(current_user, 'public.stored_files', 'TRUNCATE') AS can_truncate,
        has_table_privilege(current_user, 'public.stored_files', 'REFERENCES') AS can_references,
        has_table_privilege(current_user, 'public.stored_files', 'TRIGGER') AS can_trigger
      FROM pg_roles r
      WHERE r.rolname = current_user
    `;
    expect(roleInfo.role_name).toBe('cfms_app');
    expect(roleInfo.is_superuser).toBe(false);
    expect(roleInfo.bypasses_rls).toBe(false);
    expect(roleInfo.can_select).toBe(true);
    expect(roleInfo.can_insert).toBe(true);
    expect(roleInfo.can_update).toBe(true);
    expect(roleInfo.can_delete).toBe(true);
    expect(roleInfo.can_truncate).toBe(false);
    expect(roleInfo.can_references).toBe(false);
    expect(roleInfo.can_trigger).toBe(false);
  });

  it('enforces RLS isolation across tenants, fails closed when unset, and separates platform-level files', async () => {
    const fileA = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.storeFile({
        actor: { scope: 'tenant', organizationId: orgA.id, userId: userA.id },
        entity: { entityType: 'organization', entityId: orgA.id, fieldName: 'logo' },
        file: { buffer: VALID_PNG, originalFilename: 'a.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: fileA.id, organizationId: orgA.id });

    const platformFile = await runWithRlsContext({ mode: 'platform_admin' }, () =>
      fileStorageService.storeFile({
        actor: { scope: 'platform', userId: userA.id, hasPlatformPermission: true },
        entity: { entityType: 'platform_branding', entityId: null, fieldName: 'logo' },
        file: { buffer: VALID_PNG, originalFilename: 'p.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdPlatformFiles.push(platformFile.id);

    // 1. Unset RLS context fails closed (0 rows visible, INSERT rejected)
    const unsetVisible = await prisma.stored_files.findMany({
      where: { id: { in: [fileA.id, platformFile.id] } },
    });
    expect(unsetVisible).toHaveLength(0);
    await expect(
      prisma.stored_files.create({
        data: {
          organization_id: orgA.id,
          entity_type: 'organization',
          entity_id: orgA.id,
          field_name: 'unset_denied',
          storage_key: 'aa/unsetdenied000000000000000000000000000000000000.png',
          checksum: '0'.repeat(64),
          mime_type: 'image/png',
          file_size: 10,
          original_filename: 'denied.png',
        },
      })
    ).rejects.toThrow();

    // 2. Tenant B sees 0 rows, cannot update/delete Org A or platform rows, and cannot insert Org A or platform rows
    await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, async () => {
      const visible = await prisma.stored_files.findMany({
        where: { id: { in: [fileA.id, platformFile.id] } },
      });
      expect(visible).toHaveLength(0);

      const updateCount = await prisma.stored_files.updateMany({
        where: { id: { in: [fileA.id, platformFile.id] } },
        data: { original_filename: 'tampered.png' },
      });
      expect(updateCount.count).toBe(0);

      const deleteCount = await prisma.stored_files.deleteMany({
        where: { id: { in: [fileA.id, platformFile.id] } },
      });
      expect(deleteCount.count).toBe(0);

      await expect(
        prisma.stored_files.create({
          data: {
            organization_id: orgA.id,
            entity_type: 'organization',
            entity_id: orgA.id,
            field_name: 'cross_org_insert',
            storage_key: 'bb/crossorg00000000000000000000000000000000000000.png',
            checksum: '1'.repeat(64),
            mime_type: 'image/png',
            file_size: 10,
            original_filename: 'cross.png',
          },
        })
      ).rejects.toThrow();

      await expect(
        prisma.stored_files.create({
          data: {
            organization_id: null,
            entity_type: 'platform_branding',
            entity_id: null,
            field_name: 'tenant_platform_insert',
            storage_key: 'cc/platdeny00000000000000000000000000000000000000.png',
            checksum: '2'.repeat(64),
            mime_type: 'image/png',
            file_size: 10,
            original_filename: 'plat.png',
          },
        })
      ).rejects.toThrow();
    });

    // 3. platform_admin sees ONLY organization_id IS NULL rows and cannot insert org-owned rows
    await runWithRlsContext({ mode: 'platform_admin' }, async () => {
      const visible = await prisma.stored_files.findMany({
        where: { id: { in: [fileA.id, platformFile.id] } },
      });
      expect(visible.map((r) => r.id)).toEqual([platformFile.id]);

      await expect(
        prisma.stored_files.create({
          data: {
            organization_id: orgA.id,
            entity_type: 'organization',
            entity_id: orgA.id,
            field_name: 'plat_org_insert',
            storage_key: 'dd/platorg000000000000000000000000000000000000000.png',
            checksum: '3'.repeat(64),
            mime_type: 'image/png',
            file_size: 10,
            original_filename: 'platorg.png',
          },
        })
      ).rejects.toThrow();
    });
  });

  it('enforces CHECK constraints (scope & safe storage_key) and preserves audit fields via trigger', async () => {
    // Reject organization_id = NULL for tenant entity_type
    await runWithRlsContext({ mode: 'platform_admin' }, async () => {
      await expect(
        prisma.stored_files.create({
          data: {
            organization_id: null,
            entity_type: 'organization',
            entity_id: orgA.id,
            field_name: 'logo',
            storage_key: 'ee/badscope00000000000000000000000000000000000000.png',
            checksum: '4'.repeat(64),
            mime_type: 'image/png',
            file_size: 10,
            original_filename: 'bad.png',
          },
        })
      ).rejects.toThrow();
    });

    // Reject path traversal storage_key at DB layer
    await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, async () => {
      for (const badKey of ['../escape.png', '/abs/path.png', 'aa\\win.png', 'C:/drive.png']) {
        await expect(
          prisma.stored_files.create({
            data: {
              organization_id: orgA.id,
              entity_type: 'organization',
              entity_id: orgA.id,
              field_name: 'bad_key',
              storage_key: badKey,
              checksum: '5'.repeat(64),
              mime_type: 'image/png',
              file_size: 10,
              original_filename: 'bad.png',
            },
          })
        ).rejects.toThrow();
      }

      // Reject invalid cardinality values via stored_files_cardinality_chk
      await expect(
        prisma.stored_files.create({
          data: {
            organization_id: orgA.id,
            entity_type: 'organization',
            entity_id: orgA.id,
            field_name: 'bad_cardinality',
            cardinality: 'invalid',
            storage_key: 'ff/badcard00000000000000000000000000000000000000.png',
            checksum: '6'.repeat(64),
            mime_type: 'image/png',
            file_size: 10,
            original_filename: 'bad.png',
          },
        })
      ).rejects.toThrow(/stored_files_cardinality_chk/);
    });

    const created = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.storeFile({
        actor: { scope: 'tenant', organizationId: orgA.id, userId: userA.id },
        entity: { entityType: 'organization', entityId: orgA.id, fieldName: 'audit_test' },
        file: { buffer: VALID_PNG, originalFilename: 'audit.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: created.id, organizationId: orgA.id });

    // Trigger preserves create_date & create_uid and advances write_date on UPDATE
    const tampered = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      prisma.stored_files.update({
        where: { id: created.id },
        data: {
          create_date: new Date('2000-01-01T00:00:00Z'),
          create_uid: userB.id,
          write_uid: userB.id,
          original_filename: 'audit-updated.png',
        },
      })
    );
    expect(tampered.create_date.getTime()).toBe(created.createDate.getTime());
    expect(tampered.create_uid).toBe(userA.id);
    expect(tampered.write_uid).toBe(userB.id);
    expect(tampered.write_date.getTime()).toBeGreaterThanOrEqual(created.writeDate.getTime());

    // Trigger blocks changing organization_id (even under RLS)
    await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, async () => {
      await expect(
        prisma.stored_files.update({
          where: { id: created.id },
          data: { organization_id: orgB.id },
        })
      ).rejects.toThrow();
    });
  });

  it('enforces safe FK deletion (RESTRICT org, SET NULL user) and reference-counted physical deletion', async () => {
    const tempOrg = await createOrganization({ legalName: 'Delete Blocked Org', slug: `del-block-${Date.now()}` });
    const tempUser = await prisma.users.create({
      data: {
        full_name: 'Temp Storage Actor',
        email: `temp-storage-${Date.now()}@cfms.local`,
        password_hash: 'hashed-password-placeholder',
        is_active: true,
        is_super_admin: false,
        create_date: new Date(),
        write_date: new Date(),
      },
    });

    const primary = await runWithRlsContext({ mode: 'tenant', organizationId: tempOrg.id }, () =>
      fileStorageService.storeFile({
        actor: { scope: 'tenant', organizationId: tempOrg.id, userId: tempUser.id },
        entity: { entityType: 'organization', entityId: tempOrg.id, fieldName: 'doc_a' },
        file: { buffer: VALID_PNG, originalFilename: 'shared.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: primary.id, organizationId: tempOrg.id });

    // Create a second metadata row referencing the same physical storage_key
    const secondary = await runWithRlsContext({ mode: 'tenant', organizationId: tempOrg.id }, () =>
      prisma.stored_files.create({
        data: {
          organization_id: tempOrg.id,
          entity_type: 'organization',
          entity_id: tempOrg.id,
          field_name: 'doc_b',
          storage_backend: primary.storageBackend,
          storage_key: primary.storageKey,
          checksum: primary.checksum,
          mime_type: primary.mimeType,
          file_size: primary.fileSize,
          original_filename: 'shared-ref.png',
          create_uid: tempUser.id,
          write_uid: tempUser.id,
        },
      })
    );
    createdTenantFiles.push({ id: secondary.id, organizationId: tempOrg.id });

    const physicalPath = fileStorageService.resolveStoragePath(primary.storageKey);
    expect(fs.existsSync(physicalPath)).toBe(true);

    // 1. Deleting an organization that owns stored files MUST fail (ON DELETE RESTRICT, not 42501)
    await expect(
      adminPrisma.organizations.delete({ where: { id: tempOrg.id } })
    ).rejects.toThrow(/Foreign key constraint violated|stored_files_organization_id_fkey|23503|23001/i);

    // 2. Deleting a user sets create_uid/write_uid to NULL while preserving row, create_date, and physical file
    await adminPrisma.users.delete({ where: { id: tempUser.id } });
    const afterUserDelete = await runWithRlsContext({ mode: 'tenant', organizationId: tempOrg.id }, () =>
      prisma.stored_files.findUnique({ where: { id: primary.id } })
    );
    expect(afterUserDelete).not.toBeNull();
    expect(afterUserDelete.create_uid).toBeNull();
    expect(afterUserDelete.write_uid).toBeNull();
    expect(afterUserDelete.create_date.getTime()).toBe(primary.createDate.getTime());
    expect(fs.existsSync(physicalPath)).toBe(true);

    // 3. Deleting one reference keeps physical file alive; deleting last reference removes it
    await runWithRlsContext({ mode: 'tenant', organizationId: tempOrg.id }, () =>
      fileStorageService.deleteFile({
        fileId: primary.id,
        actor: { scope: 'tenant', organizationId: tempOrg.id, userId: null, isSystem: true },
        authorize: allowAll,
      })
    );
    expect(fs.existsSync(physicalPath)).toBe(true);

    await runWithRlsContext({ mode: 'tenant', organizationId: tempOrg.id }, () =>
      fileStorageService.deleteFile({
        fileId: secondary.id,
        actor: { scope: 'tenant', organizationId: tempOrg.id, userId: null, isSystem: true },
        authorize: allowAll,
      })
    );
    expect(fs.existsSync(physicalPath)).toBe(false);
  });

  it('executes full replace, soft-delete, restore, and purge lifecycle under PostgreSQL RLS', async () => {
    const actor = { scope: 'tenant', organizationId: orgA.id, userId: userA.id };
    const created = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.storeFile({
        actor,
        entity: { entityType: 'organization', entityId: orgA.id, fieldName: 'lifecycle' },
        file: { buffer: VALID_PNG, originalFilename: 'v1.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: created.id, organizationId: orgA.id });
    const oldPath = fileStorageService.resolveStoragePath(created.storageKey);

    const replaced = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.replaceFile({
        existingFileId: created.id,
        actor: { ...actor, userId: userB.id },
        file: { buffer: VALID_JPEG, originalFilename: 'v2.jpg', declaredMimeType: 'image/jpeg' },
        authorize: allowAll,
      })
    );
    const newPath = fileStorageService.resolveStoragePath(replaced.storageKey);
    expect(replaced.createUid).toBe(userA.id);
    expect(replaced.writeUid).toBe(userB.id);
    expect(fs.existsSync(oldPath)).toBe(false);
    expect(fs.existsSync(newPath)).toBe(true);

    await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.softDeleteFile({ fileId: created.id, actor, authorize: allowAll })
    );
    expect(fs.existsSync(newPath)).toBe(true);

    const restored = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.restoreFile({ fileId: created.id, actor, authorize: allowAll })
    );
    expect(restored.deletedAt).toBeNull();

    await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.softDeleteFile({ fileId: created.id, actor, authorize: allowAll })
    );
    await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
      fileStorageService.purgeDeletedFile({ fileId: created.id, actor, authorize: allowAll })
    );
    expect(fs.existsSync(newPath)).toBe(false);
  });

  it('enforces single-cardinality uniqueness on concurrent uploads, restore conflicts, and parent/variant RESTRICT FK', async () => {
    const concOrg = await createOrganization({ legalName: 'Concurrency Org', slug: `conc-org-${Date.now()}` });
    const actor = { scope: 'tenant', organizationId: concOrg.id, userId: userA.id };
    const logoEntity = { entityType: 'organization', entityId: concOrg.id, fieldName: 'logo' };

    // 1. Direct concurrent first inserts via storeFile deterministically exercise stored_files_single_active_root_uidx
    const raceResults = await Promise.allSettled([
      runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
        fileStorageService.storeFile({
          actor,
          entity: logoEntity,
          cardinality: 'single',
          isPublic: true,
          file: { buffer: VALID_PNG, originalFilename: 'race1.png', declaredMimeType: 'image/png' },
          authorizeEntity: allowAll,
        })
      ),
      runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
        fileStorageService.storeFile({
          actor,
          entity: logoEntity,
          cardinality: 'single',
          isPublic: true,
          file: { buffer: VALID_JPEG, originalFilename: 'race2.jpg', declaredMimeType: 'image/jpeg' },
          authorizeEntity: allowAll,
        })
      ),
    ]);

    const raceFulfilled = raceResults.filter((r) => r.status === 'fulfilled');
    const raceRejected = raceResults.filter((r) => r.status === 'rejected');
    expect(raceFulfilled).toHaveLength(1);
    expect(raceRejected).toHaveLength(1);
    expect(raceRejected[0].reason).toMatchObject({ statusCode: 409 });

    const winner = raceFulfilled[0].value;
    createdTenantFiles.push({ id: winner.id, organizationId: concOrg.id });

    // Confirm exactly 1 active root row exists in PostgreSQL
    const activeLogoRows = await runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
      prisma.stored_files.findMany({
        where: {
          organization_id: concOrg.id,
          entity_type: 'organization',
          entity_id: concOrg.id,
          field_name: 'logo',
          deleted_at: null,
          parent_file_id: null,
        },
      })
    );
    expect(activeLogoRows.map((r) => r.id)).toEqual([winner.id]);

    // 2. Concurrent storeEntityFile calls on a second org always converge to strictly 1 active root row
    const entityRaceOrg = await createOrganization({ legalName: 'Entity Race Org', slug: `entity-race-${Date.now()}` });
    const entityRaceActor = { scope: 'tenant', organizationId: entityRaceOrg.id, userId: userA.id };
    const entityRaceLogo = { entityType: 'organization', entityId: entityRaceOrg.id, fieldName: 'logo' };
    const entityResults = await Promise.allSettled([
      runWithRlsContext({ mode: 'tenant', organizationId: entityRaceOrg.id }, () =>
        fileStorageService.storeEntityFile({
          actor: entityRaceActor,
          entity: entityRaceLogo,
          cardinality: 'single',
          isPublic: true,
          file: { buffer: VALID_PNG, originalFilename: 'er1.png', declaredMimeType: 'image/png' },
          authorizeEntity: allowAll,
        })
      ),
      runWithRlsContext({ mode: 'tenant', organizationId: entityRaceOrg.id }, () =>
        fileStorageService.storeEntityFile({
          actor: entityRaceActor,
          entity: entityRaceLogo,
          cardinality: 'single',
          isPublic: true,
          file: { buffer: VALID_JPEG, originalFilename: 'er2.jpg', declaredMimeType: 'image/jpeg' },
          authorizeEntity: allowAll,
        })
      ),
    ]);
    const entityFulfilled = entityResults.filter((r) => r.status === 'fulfilled');
    const entityRejected = entityResults.filter((r) => r.status === 'rejected');
    expect(entityFulfilled.length).toBeGreaterThanOrEqual(1);
    for (const r of entityRejected) {
      expect(r.reason).toMatchObject({ statusCode: 409 });
    }
    const entityActiveRows = await runWithRlsContext({ mode: 'tenant', organizationId: entityRaceOrg.id }, () =>
      prisma.stored_files.findMany({
        where: {
          organization_id: entityRaceOrg.id,
          entity_type: 'organization',
          entity_id: entityRaceOrg.id,
          field_name: 'logo',
          deleted_at: null,
          parent_file_id: null,
        },
      })
    );
    expect(entityActiveRows).toHaveLength(1);
    createdTenantFiles.push({ id: entityActiveRows[0].id, organizationId: entityRaceOrg.id });

    // Soft-delete winner, upload replacement, then restoring winner must fail with 409
    await runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
      fileStorageService.softDeleteFile({ fileId: winner.id, actor, authorize: allowAll })
    );
    const replacement = await runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
      fileStorageService.storeEntityFile({
        actor,
        entity: logoEntity,
        cardinality: 'single',
        isPublic: true,
        file: { buffer: VALID_PNG, originalFilename: 'replacement.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: replacement.id, organizationId: concOrg.id });

    await expect(
      runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
        fileStorageService.restoreFile({ fileId: winner.id, actor, authorize: allowAll })
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    // Multi-attachment field permits multiple active root files
    const multiEntity = { entityType: 'complaint', entityId: 101, fieldName: 'attachments' };
    const m1 = await runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
      fileStorageService.storeEntityFile({
        actor,
        entity: multiEntity,
        cardinality: 'multiple',
        file: { buffer: VALID_PNG, originalFilename: 'm1.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    const m2 = await runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
      fileStorageService.storeEntityFile({
        actor,
        entity: multiEntity,
        cardinality: 'multiple',
        file: { buffer: VALID_JPEG, originalFilename: 'm2.jpg', declaredMimeType: 'image/jpeg' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: m1.id, organizationId: concOrg.id }, { id: m2.id, organizationId: concOrg.id });

    // Derived variant blocks permanent deletion of parent at both service and DB FK layers
    const variant = await runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
      fileStorageService.storeFileVariant({
        parentFileId: m1.id,
        variantKind: 'thumbnail',
        actor,
        file: { buffer: VALID_PNG, originalFilename: 'm1-thumb.png', declaredMimeType: 'image/png' },
        authorize: allowAll,
      })
    );
    createdTenantFiles.push({ id: variant.id, organizationId: concOrg.id });

    await expect(
      runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
        fileStorageService.deleteFile({ fileId: m1.id, actor, authorize: allowAll })
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    await expect(
      runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
        prisma.stored_files.delete({ where: { id: m1.id } })
      )
    ).rejects.toThrow(/Foreign key constraint violated|stored_files_parent_file_id_fkey|23503|23001/i);

    // Variant remains intact and linked to parent
    const persistedVariant = await runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
      prisma.stored_files.findUnique({ where: { id: variant.id } })
    );
    expect(persistedVariant.parent_file_id).toBe(m1.id);
  });

  it('performs organization logo logical deletion and restoration consistently in PostgreSQL', async () => {
    const logoOrg = await createOrganization({ legalName: 'Logo Lifecycle Org', slug: `logo-life-${Date.now()}` });
    const uploaded = await runWithRlsContext({ mode: 'tenant', organizationId: logoOrg.id }, () =>
      organizationService.uploadOrganizationLogo(
        logoOrg.id,
        { buffer: VALID_PNG, originalname: 'logo.png', mimetype: 'image/png' },
        userA.id
      )
    );
    createdTenantFiles.push({ id: uploaded.file.id, organizationId: logoOrg.id });

    const orgAfterUpload = await prisma.organizations.findUnique({ where: { id: logoOrg.id } });
    expect(orgAfterUpload.logo_url).toBe(uploaded.logoUrl);

    const physicalPath = fileStorageService.resolveStoragePath(
      (await runWithRlsContext({ mode: 'tenant', organizationId: logoOrg.id }, () =>
        prisma.stored_files.findUnique({ where: { id: uploaded.file.id } })
      )).storage_key
    );
    expect(fs.existsSync(physicalPath)).toBe(true);

    // Delete logo logically: clears organizations.logo_url and sets deleted_at/deleted_uid in one tx
    const delResult = await runWithRlsContext({ mode: 'tenant', organizationId: logoOrg.id }, () =>
      organizationService.deleteOrganizationLogo(logoOrg.id, userB.id)
    );
    expect(delResult.logoUrl).toBeNull();

    const orgAfterDelete = await prisma.organizations.findUnique({ where: { id: logoOrg.id } });
    expect(orgAfterDelete.logo_url).toBeNull();

    const softDeletedRow = await runWithRlsContext({ mode: 'tenant', organizationId: logoOrg.id }, () =>
      prisma.stored_files.findUnique({ where: { id: uploaded.file.id } })
    );
    expect(softDeletedRow).not.toBeNull();
    expect(softDeletedRow.deleted_at).not.toBeNull();
    expect(softDeletedRow.deleted_uid).toBe(userB.id);
    expect(softDeletedRow.create_uid).toBe(userA.id);
    expect(fs.existsSync(physicalPath)).toBe(true);

    const publicAfterDelete = await runWithRlsContext({ mode: 'tenant', organizationId: logoOrg.id }, () =>
      organizationService.getOrganizationLogoFile(logoOrg.id)
    );
    expect(publicAfterDelete).toBeNull();

    // Restore logo via centralized service when no conflicting active logo exists
    const restored = await runWithRlsContext({ mode: 'tenant', organizationId: logoOrg.id }, () =>
      fileStorageService.restoreFile({
        fileId: uploaded.file.id,
        actor: { scope: 'tenant', organizationId: logoOrg.id, userId: userA.id },
        authorize: allowAll,
      })
    );
    expect(restored.deletedAt).toBeNull();
    expect(restored.deletedUid).toBeNull();

    const publicAfterRestore = await runWithRlsContext({ mode: 'tenant', organizationId: logoOrg.id }, () =>
      organizationService.getOrganizationLogoFile(logoOrg.id)
    );
    expect(publicAfterRestore).not.toBeNull();
    expect(publicAfterRestore.metadata.id).toBe(uploaded.file.id);
  });

  it('re-establishes tenant RLS context after Multer on POST /api/organization/logo and rejects missing/mismatched/cross-org contexts under cfms_app', async () => {
    const httpOrg = await createOrganization({ legalName: 'HTTP Logo Org', slug: `http-logo-${Date.now()}` });
    const otherOrg = await createOrganization({ legalName: 'HTTP Other Org', slug: `http-other-${Date.now()}` });
    const { user: orgAdmin } = await createUserWithRole(
      { fullName: 'HTTP Logo Admin', email: `http-logo-admin-${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: httpOrg.id },
      'Password123'
    );

    const session = await createSession(orgAdmin.id);
    const token = jwt.sign(
      { sub: orgAdmin.id, jti: session.id },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );

    // 1. Valid HTTP multipart upload succeeds end-to-end under cfms_app (Multer + rebindVerifiedTenantRlsContext + stored_files RLS + organizations.logo_url + audit_logs)
    const uploadRes = await request(app)
      .post('/api/organization/logo')
      .set('Authorization', `Bearer ${token}`)
      .attach('logo', VALID_PNG, { filename: 'brand.png', contentType: 'image/png' });

    expect(uploadRes.status).toBe(200);
    expect(uploadRes.body.success).toBe(true);
    expect(uploadRes.body.data.logoUrl).toMatch(new RegExp(`^/api/public/${httpOrg.slug}/organization/logo\\?v=[0-9a-f]{12}$`));
    const uploadedFileId = uploadRes.body.data.file.id;
    createdTenantFiles.push({ id: uploadedFileId, organizationId: httpOrg.id });

    const persistedOrg = await prisma.organizations.findUnique({ where: { id: httpOrg.id } });
    expect(persistedOrg.logo_url).toBe(uploadRes.body.data.logoUrl);

    // 2. Cross-organization header spoofing is rejected with 403
    const crossOrgRes = await request(app)
      .post('/api/organization/logo')
      .set('Authorization', `Bearer ${token}`)
      .set('x-organization-id', String(otherOrg.id))
      .attach('logo', VALID_JPEG, { filename: 'spoof.jpg', contentType: 'image/jpeg' });
    expect(crossOrgRes.status).toBe(403);
    const persistedOtherOrg = await prisma.organizations.findUnique({ where: { id: otherOrg.id } });
    expect(persistedOtherOrg.logo_url).toBeNull();

    // 3. Direct upload with MISSING RLS context fails closed at PostgreSQL RLS (42501) and leaves logo_url unchanged
    await expect(
      organizationService.uploadOrganizationLogo(
        otherOrg.id,
        { buffer: VALID_PNG, originalname: 'no-ctx.png', mimetype: 'image/png' },
        orgAdmin.id
      )
    ).rejects.toThrow(/42501|row-level security policy/i);
    expect((await prisma.organizations.findUnique({ where: { id: otherOrg.id } })).logo_url).toBeNull();

    // 4. Direct upload with MISMATCHED tenant RLS context is rejected with 403 and leaves logo_url unchanged
    await expect(
      runWithRlsContext({ mode: 'tenant', organizationId: httpOrg.id }, () =>
        organizationService.uploadOrganizationLogo(
          otherOrg.id,
          { buffer: VALID_PNG, originalname: 'mismatch.png', mimetype: 'image/png' },
          orgAdmin.id
        )
      )
    ).rejects.toMatchObject({ statusCode: 403 });
    expect((await prisma.organizations.findUnique({ where: { id: otherOrg.id } })).logo_url).toBeNull();

    // 5. HTTP DELETE /api/organization/logo performs logical delete & clears logo_url; restore recovers it
    const deleteRes = await request(app)
      .delete('/api/organization/logo')
      .set('Authorization', `Bearer ${token}`);
    expect(deleteRes.status).toBe(200);
    expect((await prisma.organizations.findUnique({ where: { id: httpOrg.id } })).logo_url).toBeNull();

    const softDeleted = await runWithRlsContext({ mode: 'tenant', organizationId: httpOrg.id }, () =>
      prisma.stored_files.findUnique({ where: { id: uploadedFileId } })
    );
    expect(softDeleted).not.toBeNull();
    expect(softDeleted.deleted_at).not.toBeNull();
    expect(softDeleted.deleted_uid).toBe(orgAdmin.id);

    const restored = await runWithRlsContext({ mode: 'tenant', organizationId: httpOrg.id }, () =>
      fileStorageService.restoreFile({
        fileId: uploadedFileId,
        actor: { scope: 'tenant', organizationId: httpOrg.id, userId: orgAdmin.id },
        authorize: allowAll,
      })
    );
    expect(restored.deletedAt).toBeNull();
    const publicLogo = await runWithRlsContext({ mode: 'tenant', organizationId: httpOrg.id }, () =>
      organizationService.getOrganizationLogoFile(httpOrg.id)
    );
    expect(publicLogo).not.toBeNull();
    expect(publicLogo.metadata.id).toBe(uploadedFileId);
  });

  it('serializes purgeDeletedFile/restoreFile, concurrent replaceFile, deleteFile/replaceFile, and replaceFile/softDeleteFile under PostgreSQL FOR UPDATE', async () => {
    const raceOrg = await createOrganization({ legalName: 'Lock Race Org', slug: `lock-race-${Date.now()}` });
    const actor = { scope: 'tenant', organizationId: raceOrg.id, userId: userA.id };

    const listDiskKeysFor = (keys) => keys.filter((k) => fs.existsSync(fileStorageService.resolveStoragePath(k)));

    // 1. Concurrent purgeDeletedFile vs restoreFile on a soft-deleted file:
    //    Either purge wins (row gone, file gone, restore gets 404)
    //    OR restore wins (row active, file EXISTS, purge gets 409 — active file NEVER deleted).
    for (let i = 0; i < 6; i += 1) {
      const f = await runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
        fileStorageService.storeFile({
          actor,
          entity: { entityType: 'evidence', entityId: 7000 + i, fieldName: 'documents' },
          file: { buffer: VALID_PNG, originalFilename: `pr-${i}.png`, declaredMimeType: 'image/png' },
          authorizeEntity: allowAll,
        })
      );
      createdTenantFiles.push({ id: f.id, organizationId: raceOrg.id });

      await runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
        fileStorageService.softDeleteFile({ fileId: f.id, actor, authorize: allowAll })
      );

      const [purgeRes, restoreRes] = await Promise.allSettled([
        runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
          fileStorageService.purgeDeletedFile({ fileId: f.id, actor, authorize: allowAll })
        ),
        runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
          fileStorageService.restoreFile({ fileId: f.id, actor, authorize: allowAll })
        ),
      ]);

      const row = await runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
        prisma.stored_files.findUnique({ where: { id: f.id } })
      );
      const existsOnDisk = fs.existsSync(fileStorageService.resolveStoragePath(f.storageKey));

      if (row) {
        // Restore won -> file MUST be active, intact on disk, and purge MUST have failed with 409
        expect(row.deleted_at).toBeNull();
        expect(existsOnDisk).toBe(true);
        expect(restoreRes.status).toBe('fulfilled');
        expect(purgeRes.status).toBe('rejected');
        expect(purgeRes.reason).toMatchObject({ statusCode: 409 });
      } else {
        // Purge won -> row & disk file removed, and restore MUST have failed with 404
        expect(existsOnDisk).toBe(false);
        expect(purgeRes.status).toBe('fulfilled');
        expect(restoreRes.status).toBe('rejected');
        expect(restoreRes.reason).toMatchObject({ statusCode: 404 });
      }
    }

    // 2. Concurrent replaceFile vs replaceFile: zero orphaned files left on disk
    const repFile = await runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
      fileStorageService.storeFile({
        actor,
        entity: { entityType: 'organization', entityId: raceOrg.id, fieldName: 'branding' },
        file: { buffer: VALID_PNG, originalFilename: 'rep-v0.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: repFile.id, organizationId: raceOrg.id });

    const observedKeys = new Set([repFile.storageKey]);
    const replaceResults = await Promise.all([
      runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
        fileStorageService.replaceFile({
          existingFileId: repFile.id,
          actor,
          file: { buffer: VALID_JPEG, originalFilename: 'rep-a.jpg', declaredMimeType: 'image/jpeg' },
          authorize: allowAll,
        })
      ),
      runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
        fileStorageService.replaceFile({
          existingFileId: repFile.id,
          actor,
          file: { buffer: VALID_PNG, originalFilename: 'rep-b.png', declaredMimeType: 'image/png' },
          authorize: allowAll,
        })
      ),
    ]);
    replaceResults.forEach((r) => observedKeys.add(r.storageKey));

    const finalRepRow = await runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
      prisma.stored_files.findUnique({ where: { id: repFile.id } })
    );
    expect(finalRepRow).not.toBeNull();
    expect(listDiskKeysFor([...observedKeys])).toEqual([finalRepRow.storage_key]);

    // 3. Concurrent deleteFile vs replaceFile: row is deleted and ZERO observed files remain on disk
    for (let i = 0; i < 4; i += 1) {
      const drFile = await runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
        fileStorageService.storeFile({
          actor,
          entity: { entityType: 'evidence', entityId: 8000 + i, fieldName: 'documents' },
          file: { buffer: VALID_PNG, originalFilename: `dr-${i}.png`, declaredMimeType: 'image/png' },
          authorizeEntity: allowAll,
        })
      );
      createdTenantFiles.push({ id: drFile.id, organizationId: raceOrg.id });

      const drKeys = new Set([drFile.storageKey]);
      const [delRes, repRes] = await Promise.allSettled([
        runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
          fileStorageService.deleteFile({ fileId: drFile.id, actor, authorize: allowAll })
        ),
        runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
          fileStorageService.replaceFile({
            existingFileId: drFile.id,
            actor,
            file: { buffer: VALID_JPEG, originalFilename: `dr-new-${i}.jpg`, declaredMimeType: 'image/jpeg' },
            authorize: allowAll,
          })
        ),
      ]);

      expect(delRes.status).toBe('fulfilled');
      drKeys.add(delRes.value.storageKey);
      if (repRes.status === 'fulfilled') {
        drKeys.add(repRes.value.storageKey);
      } else {
        expect(repRes.reason).toMatchObject({ statusCode: 404 });
      }

      const afterDrRow = await runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
        prisma.stored_files.findUnique({ where: { id: drFile.id } })
      );
      expect(afterDrRow).toBeNull();
      expect(listDiskKeysFor([...drKeys])).toEqual([]);
    }

    // 4. Concurrent replaceFile vs softDeleteFile: if softDeleteFile wins, replaceFile rejects (404)
    //    and the soft-deleted restorable file remains intact on disk.
    for (let i = 0; i < 4; i += 1) {
      const sdFile = await runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
        fileStorageService.storeFile({
          actor,
          entity: { entityType: 'evidence', entityId: 9000 + i, fieldName: 'documents' },
          file: { buffer: VALID_PNG, originalFilename: `sd-${i}.png`, declaredMimeType: 'image/png' },
          authorizeEntity: allowAll,
        })
      );
      createdTenantFiles.push({ id: sdFile.id, organizationId: raceOrg.id });

      const [sdRes, sdRepRes] = await Promise.allSettled([
        runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
          fileStorageService.softDeleteFile({ fileId: sdFile.id, actor, authorize: allowAll })
        ),
        runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
          fileStorageService.replaceFile({
            existingFileId: sdFile.id,
            actor,
            file: { buffer: VALID_JPEG, originalFilename: `sd-new-${i}.jpg`, declaredMimeType: 'image/jpeg' },
            authorize: allowAll,
          })
        ),
      ]);

      expect(sdRes.status).toBe('fulfilled');
      const afterSdRow = await runWithRlsContext({ mode: 'tenant', organizationId: raceOrg.id }, () =>
        prisma.stored_files.findUnique({ where: { id: sdFile.id } })
      );
      expect(afterSdRow).not.toBeNull();
      expect(afterSdRow.deleted_at).not.toBeNull();
      expect(fs.existsSync(fileStorageService.resolveStoragePath(afterSdRow.storage_key))).toBe(true);

      if (sdRepRes.status === 'fulfilled') {
        expect(afterSdRow.storage_key).toBe(sdRepRes.value.storageKey);
        expect(fs.existsSync(fileStorageService.resolveStoragePath(sdFile.storageKey))).toBe(false);
      } else {
        expect(sdRepRes.reason).toMatchObject({ statusCode: 404 });
        expect(afterSdRow.storage_key).toBe(sdFile.storageKey);
      }
    }
  });

  it('enforces Phase 2 logo lifecycle consistency, restore integrity, and RLS-scoped reference checks in PostgreSQL', async () => {
    const p2Org = await createOrganization({ legalName: 'Phase 2 Org', slug: `phase2-org-${Date.now()}` });
    const actor = { scope: 'tenant', organizationId: p2Org.id, userId: userA.id };

    // 1. Upload logo -> slug update -> stale internal URL rejected -> null clears managed logo -> restore resyncs logo_url -> external URL deactivates managed logo
    const uploaded = await runWithRlsContext({ mode: 'tenant', organizationId: p2Org.id }, () =>
      organizationService.uploadOrganizationLogo(
        p2Org.id,
        { buffer: VALID_PNG, originalname: 'p2.png', mimetype: 'image/png' },
        userA.id
      )
    );
    createdTenantFiles.push({ id: uploaded.file.id, organizationId: p2Org.id });

    const newSlug = `phase2-renamed-${Date.now()}`;
    const renamed = await runWithRlsContext({ mode: 'tenant', organizationId: p2Org.id }, () =>
      organizationService.updateOrganization(p2Org.id, { slug: newSlug }, userA.id)
    );
    expect(renamed.logoUrl).toBe(`/api/public/${newSlug}/organization/logo?v=${uploaded.file.checksum.slice(0, 12)}`);
    const servedAfterSlug = await runWithRlsContext({ mode: 'tenant', organizationId: p2Org.id }, () =>
      organizationService.getOrganizationLogoFile(p2Org.id)
    );
    expect(servedAfterSlug).not.toBeNull();
    expect(servedAfterSlug.metadata.id).toBe(uploaded.file.id);

    await expect(
      runWithRlsContext({ mode: 'tenant', organizationId: p2Org.id }, () =>
        organizationService.updateOrganization(p2Org.id, { logoUrl: `/api/public/${newSlug}/organization/logo?v=bad000000000` }, userA.id)
      )
    ).rejects.toMatchObject({ statusCode: 422 });

    await runWithRlsContext({ mode: 'tenant', organizationId: p2Org.id }, () =>
      organizationService.updateOrganization(p2Org.id, { logoUrl: null }, userB.id)
    );
    expect((await prisma.organizations.findUnique({ where: { id: p2Org.id } })).logo_url).toBeNull();
    expect((await runWithRlsContext({ mode: 'tenant', organizationId: p2Org.id }, () =>
      prisma.stored_files.findUnique({ where: { id: uploaded.file.id } })
    )).deleted_at).not.toBeNull();
    expect(await runWithRlsContext({ mode: 'tenant', organizationId: p2Org.id }, () =>
      organizationService.getOrganizationLogoFile(p2Org.id)
    )).toBeNull();

    // Restore resyncs logo_url atomically with current slug
    await runWithRlsContext({ mode: 'tenant', organizationId: p2Org.id }, () =>
      fileStorageService.restoreFile({ fileId: uploaded.file.id, actor, authorize: allowAll })
    );
    expect((await prisma.organizations.findUnique({ where: { id: p2Org.id } })).logo_url).toBe(
      `/api/public/${newSlug}/organization/logo?v=${uploaded.file.checksum.slice(0, 12)}`
    );

    // External URL deactivates managed logo and blocks public managed endpoint
    await runWithRlsContext({ mode: 'tenant', organizationId: p2Org.id }, () =>
      organizationService.updateOrganization(p2Org.id, { logoUrl: 'https://cdn.example.org/p2.png' }, userB.id)
    );
    expect((await prisma.organizations.findUnique({ where: { id: p2Org.id } })).logo_url).toBe('https://cdn.example.org/p2.png');
    expect((await runWithRlsContext({ mode: 'tenant', organizationId: p2Org.id }, () =>
      prisma.stored_files.findUnique({ where: { id: uploaded.file.id } })
    )).deleted_at).not.toBeNull();
    expect(await runWithRlsContext({ mode: 'tenant', organizationId: p2Org.id }, () =>
      organizationService.getOrganizationLogoFile(p2Org.id)
    )).toBeNull();

    // 2. Concurrent upload vs delete and upload vs updateOrganization(logoUrl: null) always leave DB consistent
    const concOrg = await createOrganization({ legalName: 'Phase 2 Conc', slug: `p2-conc-${Date.now()}` });
    for (let i = 0; i < 4; i += 1) {
      await Promise.allSettled([
        runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
          organizationService.uploadOrganizationLogo(
            concOrg.id,
            { buffer: i % 2 === 0 ? VALID_PNG : VALID_JPEG, originalname: `c-${i}.png`, mimetype: i % 2 === 0 ? 'image/png' : 'image/jpeg' },
            userA.id
          )
        ),
        runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
          i % 2 === 0
            ? organizationService.deleteOrganizationLogo(concOrg.id, userB.id)
            : organizationService.updateOrganization(concOrg.id, { logoUrl: null }, userB.id)
        ),
      ]);

      const orgState = await prisma.organizations.findUnique({ where: { id: concOrg.id } });
      const activeLogos = await runWithRlsContext({ mode: 'tenant', organizationId: concOrg.id }, () =>
        prisma.stored_files.findMany({
          where: {
            organization_id: concOrg.id,
            entity_type: 'organization',
            entity_id: concOrg.id,
            field_name: 'logo',
            deleted_at: null,
            parent_file_id: null,
          },
        })
      );
      expect(activeLogos.length).toBeLessThanOrEqual(1);
      if (activeLogos.length === 1) {
        createdTenantFiles.push({ id: activeLogos[0].id, organizationId: concOrg.id });
        expect(orgState.logo_url).toBe(`/api/public/${concOrg.slug}/organization/logo?v=${activeLogos[0].checksum.slice(0, 12)}`);
      } else {
        expect(orgState.logo_url).toBeNull();
      }
    }

    // 3. Restore rejects missing physical file and rejects variant restore while parent is soft-deleted
    const restoreOrg = await createOrganization({ legalName: 'Phase 2 Restore', slug: `p2-rest-${Date.now()}` });
    const restActor = { scope: 'tenant', organizationId: restoreOrg.id, userId: userA.id };
    const parentFile = await runWithRlsContext({ mode: 'tenant', organizationId: restoreOrg.id }, () =>
      fileStorageService.storeFile({
        actor: restActor,
        entity: { entityType: 'evidence', entityId: 9101, fieldName: 'documents' },
        file: { buffer: VALID_PNG, originalFilename: 'p.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    );
    createdTenantFiles.push({ id: parentFile.id, organizationId: restoreOrg.id });
    const variantFile = await runWithRlsContext({ mode: 'tenant', organizationId: restoreOrg.id }, () =>
      fileStorageService.storeFileVariant({
        parentFileId: parentFile.id,
        variantKind: 'thumbnail',
        actor: restActor,
        file: { buffer: VALID_PNG, originalFilename: 'v.png', declaredMimeType: 'image/png' },
        authorize: allowAll,
      })
    );
    createdTenantFiles.push({ id: variantFile.id, organizationId: restoreOrg.id });

    await runWithRlsContext({ mode: 'tenant', organizationId: restoreOrg.id }, () =>
      fileStorageService.softDeleteFile({ fileId: variantFile.id, actor: restActor, authorize: allowAll })
    );
    await runWithRlsContext({ mode: 'tenant', organizationId: restoreOrg.id }, () =>
      fileStorageService.softDeleteFile({ fileId: parentFile.id, actor: restActor, authorize: allowAll })
    );

    await expect(
      runWithRlsContext({ mode: 'tenant', organizationId: restoreOrg.id }, () =>
        fileStorageService.restoreFile({ fileId: variantFile.id, actor: restActor, authorize: allowAll })
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    // Delete parent physical file -> restore MUST fail with 409 and keep row soft-deleted
    await fileStorageService.unlinkPhysicalFile(parentFile.storageKey);
    await expect(
      runWithRlsContext({ mode: 'tenant', organizationId: restoreOrg.id }, () =>
        fileStorageService.restoreFile({ fileId: parentFile.id, actor: restActor, authorize: allowAll })
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect((await runWithRlsContext({ mode: 'tenant', organizationId: restoreOrg.id }, () =>
      prisma.stored_files.findUnique({ where: { id: parentFile.id } })
    )).deleted_at).not.toBeNull();

    // 4. Documented RLS limitation check: tenant B sees 0 refs for tenant A's storage_key
    const refsAsOwner = await runWithRlsContext({ mode: 'tenant', organizationId: restoreOrg.id }, () =>
      fileStorageService.getFileReferenceCount(parentFile.storageKey, prisma, parentFile.storageBackend)
    );
    const refsAsOtherTenant = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
      fileStorageService.getFileReferenceCount(parentFile.storageKey, prisma, parentFile.storageBackend)
    );
    expect(refsAsOwner.storedFilesCount).toBe(1);
    expect(refsAsOtherTenant.storedFilesCount).toBe(0);
  });
});
