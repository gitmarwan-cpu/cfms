'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const mockStoredFilesRows = new Map();
let nextId = 1;
const mockOrganizations = new Map();
const mockAttachments = [];
let forceNextUpdateFail = false;
let forceNextCreateFail = false;
let forceNextCreateUniqueError = false;
let forceNextUpdateUniqueError = false;
let forceNextOrgUpdateFail = false;
let nextBeforeLockHook = null;
const lockQueries = [];

const allowAll = () => true;

const matchesWhere = (row, where = {}) => {
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (Array.isArray(value.in)) {
        if (!value.in.includes(row[key])) return false;
        continue;
      }
      if ('not' in value) {
        if (row[key] === value.not) return false;
        continue;
      }
    }
    if (row[key] !== value) return false;
  }
  return true;
};

const makeUniqueViolationError = () => {
  const err = new Error('Unique constraint failed on stored_files_single_active_root_uidx');
  err.code = 'P2002';
  return err;
};

const mockPrisma = {
  stored_files: {
    create: jest.fn(async ({ data }) => {
      if (forceNextCreateUniqueError) {
        forceNextCreateUniqueError = false;
        throw makeUniqueViolationError();
      }
      if (forceNextCreateFail) {
        forceNextCreateFail = false;
        throw new Error('simulated db create failure');
      }
      const now = new Date();
      const row = {
        id: nextId++,
        organization_id: data.organization_id ?? null,
        entity_type: data.entity_type,
        entity_id: data.entity_id ?? null,
        field_name: data.field_name,
        cardinality: data.cardinality ?? 'multiple',
        storage_backend: data.storage_backend ?? 'local',
        storage_key: data.storage_key,
        checksum: data.checksum,
        mime_type: data.mime_type,
        file_size: data.file_size,
        original_filename: data.original_filename,
        is_public: Boolean(data.is_public),
        parent_file_id: data.parent_file_id ?? null,
        variant_kind: data.variant_kind ?? null,
        deleted_at: data.deleted_at ?? null,
        deleted_uid: data.deleted_uid ?? null,
        create_date: now,
        write_date: now,
        create_uid: data.create_uid ?? null,
        write_uid: data.write_uid ?? null,
      };
      mockStoredFilesRows.set(row.id, row);
      return { ...row };
    }),
    findFirst: jest.fn(async ({ where, orderBy }) => {
      let rows = [...mockStoredFilesRows.values()].filter((row) => matchesWhere(row, where));
      if (orderBy) {
        rows.sort((a, b) => b.id - a.id);
      }
      return rows[0] ? { ...rows[0] } : null;
    }),
    count: jest.fn(async ({ where }) =>
      [...mockStoredFilesRows.values()].filter((row) => matchesWhere(row, where)).length
    ),
    findMany: jest.fn(async ({ where, orderBy }) => {
      let rows = [...mockStoredFilesRows.values()].filter((row) => matchesWhere(row, where));
      if (orderBy) {
        rows.sort((a, b) => b.id - a.id);
      }
      return rows.map((r) => ({ ...r }));
    }),
    update: jest.fn(async ({ where, data }) => {
      if (forceNextUpdateUniqueError) {
        forceNextUpdateUniqueError = false;
        throw makeUniqueViolationError();
      }
      if (forceNextUpdateFail) {
        forceNextUpdateFail = false;
        throw new Error('simulated db update failure');
      }
      const existing = mockStoredFilesRows.get(where.id);
      if (!existing) throw new Error('row not found');
      const updated = {
        ...existing,
        ...(data.cardinality !== undefined ? { cardinality: data.cardinality } : {}),
        ...(data.storage_backend !== undefined ? { storage_backend: data.storage_backend } : {}),
        ...(data.storage_key !== undefined ? { storage_key: data.storage_key } : {}),
        ...(data.checksum !== undefined ? { checksum: data.checksum } : {}),
        ...(data.mime_type !== undefined ? { mime_type: data.mime_type } : {}),
        ...(data.file_size !== undefined ? { file_size: data.file_size } : {}),
        ...(data.original_filename !== undefined ? { original_filename: data.original_filename } : {}),
        ...(data.is_public !== undefined ? { is_public: data.is_public } : {}),
        ...(data.deleted_at !== undefined ? { deleted_at: data.deleted_at } : {}),
        ...(data.deleted_uid !== undefined ? { deleted_uid: data.deleted_uid } : {}),
        // Preserve create_date and create_uid even if passed
        create_date: existing.create_date,
        create_uid: existing.create_uid,
        write_date: new Date(),
        write_uid:
          data.write_uid !== undefined
            ? data.write_uid
            : data.write_user?.connect?.id !== undefined
              ? data.write_user.connect.id
              : data.write_user?.disconnect
                ? null
                : existing.write_uid,
      };
      mockStoredFilesRows.set(existing.id, updated);
      return { ...updated };
    }),
    updateMany: jest.fn(async ({ where, data }) => {
      let count = 0;
      for (const [id, row] of mockStoredFilesRows.entries()) {
        if (!matchesWhere(row, where)) continue;
        mockStoredFilesRows.set(id, {
          ...row,
          ...(data.deleted_at !== undefined ? { deleted_at: data.deleted_at } : {}),
          ...(data.deleted_uid !== undefined ? { deleted_uid: data.deleted_uid } : {}),
          ...(data.write_uid !== undefined ? { write_uid: data.write_uid } : {}),
          write_date: new Date(),
        });
        count += 1;
      }
      return { count };
    }),
    delete: jest.fn(async ({ where }) => {
      const existing = mockStoredFilesRows.get(where.id);
      if (!existing) throw new Error('row not found');
      mockStoredFilesRows.delete(where.id);
      return { ...existing };
    }),
  },
  complaint_attachments: {
    count: jest.fn(async ({ where }) => {
      const candidates = where?.stored_file_name?.in || [];
      return mockAttachments.filter((a) => candidates.includes(a.stored_file_name)).length;
    }),
  },
  organizations: {
    findUnique: jest.fn(async ({ where }) => {
      const org = mockOrganizations.get(where.id);
      return org ? { ...org } : null;
    }),
    findFirst: jest.fn(async () => null),
    update: jest.fn(async ({ where, data }) => {
      if (forceNextOrgUpdateFail) {
        forceNextOrgUpdateFail = false;
        throw new Error('simulated org update failure');
      }
      const org = mockOrganizations.get(where.id);
      if (!org) throw new Error('org not found');
      const updated = { ...org, ...data };
      mockOrganizations.set(where.id, updated);
      return { ...updated };
    }),
    updateMany: jest.fn(async ({ where, data }) => {
      let count = 0;
      for (const [id, org] of mockOrganizations.entries()) {
        if (!matchesWhere(org, where)) continue;
        mockOrganizations.set(id, { ...org, ...data });
        count += 1;
      }
      return { count };
    }),
  },
  $queryRaw: jest.fn(async (strings, ...values) => {
    const sql = Array.isArray(strings) ? strings.join('?') : String(strings);
    if (/SELECT\s+id\s+FROM\s+stored_files\s+WHERE\s+id\s*=\s*\?\s+FOR\s+(?:UPDATE|SHARE)/i.test(sql)) {
      const targetId = values[0];
      lockQueries.push({ sql, targetId });
      if (typeof nextBeforeLockHook === 'function') {
        const hook = nextBeforeLockHook;
        nextBeforeLockHook = null;
        await hook(targetId);
      }
      const row = mockStoredFilesRows.get(targetId);
      return row ? [{ id: row.id }] : [];
    }
    if (/SELECT\s+id,\s*checksum,\s*is_public\s+FROM\s+stored_files\s+WHERE\s+organization_id\s*=\s*\?/i.test(sql)) {
      const [orgId, entityType, entityId, fieldName] = values;
      lockQueries.push({ sql, targetId: orgId });
      if (typeof nextBeforeLockHook === 'function') {
        const hook = nextBeforeLockHook;
        nextBeforeLockHook = null;
        await hook(orgId);
      }
      return [...mockStoredFilesRows.values()]
        .filter(
          (row) =>
            row.organization_id === orgId
            && row.entity_type === entityType
            && row.entity_id === entityId
            && row.field_name === fieldName
            && row.deleted_at === null
            && row.parent_file_id === null
        )
        .sort((a, b) => b.id - a.id)
        .map((row) => ({ id: row.id, checksum: row.checksum, is_public: Boolean(row.is_public) }));
    }
    if (/SELECT\s+public\.cfms_count_storage_key_references/i.test(sql)) {
      const [backend, storageKey] = values;
      const sf = [...mockStoredFilesRows.values()].filter(
        (row) => row.storage_backend === backend && row.storage_key === storageKey
      ).length;
      const bareName = path.basename(storageKey);
      const candidates = bareName !== storageKey ? [storageKey, bareName] : [storageKey];
      const ca = mockAttachments.filter((a) => candidates.includes(a.stored_file_name)).length;
      return [{ ref_count: sf + ca }];
    }
    throw new Error(`Unexpected $queryRaw SQL in mock: ${sql}`);
  }),
  $transaction: jest.fn(async (cb) => {
    let txWrote = false;
    let snapshot = new Map([...mockStoredFilesRows.entries()].map(([k, v]) => [k, { ...v }]));
    let orgSnapshot = new Map([...mockOrganizations.entries()].map(([k, v]) => [k, { ...v }]));
    const markWrite = () => {
      if (!txWrote) {
        snapshot = new Map([...mockStoredFilesRows.entries()].map(([k, v]) => [k, { ...v }]));
        orgSnapshot = new Map([...mockOrganizations.entries()].map(([k, v]) => [k, { ...v }]));
        txWrote = true;
      }
    };
    const tx = {
      ...mockPrisma,
      stored_files: {
        ...mockPrisma.stored_files,
        create: async (args) => {
          markWrite();
          return mockPrisma.stored_files.create(args);
        },
        update: async (args) => {
          markWrite();
          return mockPrisma.stored_files.update(args);
        },
        updateMany: async (args) => {
          markWrite();
          return mockPrisma.stored_files.updateMany(args);
        },
        delete: async (args) => {
          markWrite();
          return mockPrisma.stored_files.delete(args);
        },
      },
      organizations: {
        ...mockPrisma.organizations,
        update: async (args) => {
          markWrite();
          return mockPrisma.organizations.update(args);
        },
        updateMany: async (args) => {
          markWrite();
          return mockPrisma.organizations.updateMany(args);
        },
      },
    };
    try {
      return await cb(tx);
    } catch (err) {
      if (txWrote) {
        mockStoredFilesRows.clear();
        snapshot.forEach((v, k) => mockStoredFilesRows.set(k, v));
        mockOrganizations.clear();
        orgSnapshot.forEach((v, k) => mockOrganizations.set(k, v));
      }
      throw err;
    }
  }),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/auditService', () => ({ recordAuditEvent: jest.fn().mockResolvedValue(1) }));

const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfms-storage-unit-'));
const missingRoot = path.join(storageRoot, 'auto-created', 'nested');
const originalStorageRoot = process.env.CFMS_STORAGE_ROOT;
const originalUploadDir = process.env.CFMS_UPLOAD_DIR;
process.env.CFMS_STORAGE_ROOT = storageRoot;
delete process.env.CFMS_UPLOAD_DIR;

const fileStorageService = require('../src/services/fileStorageService.ts');
const organizationService = require('../src/services/organizationService.ts');
const { authorizePermission } = require('../src/middlewares/auth.ts');

// Minimal valid binary fixtures
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const VALID_WEBP = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ');
const VALID_PDF = Buffer.from('%PDF-1.4\n%CFMS\n');
const SVG_PAYLOAD = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

beforeEach(() => {
  mockStoredFilesRows.clear();
  mockOrganizations.clear();
  mockAttachments.length = 0;
  nextId = 1;
  forceNextUpdateFail = false;
  forceNextCreateFail = false;
  forceNextCreateUniqueError = false;
  forceNextUpdateUniqueError = false;
  forceNextOrgUpdateFail = false;
  nextBeforeLockHook = null;
  lockQueries.length = 0;
  process.env.CFMS_STORAGE_ROOT = storageRoot;
  delete process.env.CFMS_UPLOAD_DIR;
  jest.clearAllMocks();

  mockOrganizations.set(1, { id: 1, slug: 'org-one', legal_name: 'Org One', logo_url: null, create_date: new Date(), write_date: new Date(), notification_settings: {} });
  mockOrganizations.set(2, { id: 2, slug: 'org-two', legal_name: 'Org Two', logo_url: null, create_date: new Date(), write_date: new Date(), notification_settings: {} });
});

afterAll(() => {
  if (originalStorageRoot === undefined) delete process.env.CFMS_STORAGE_ROOT;
  else process.env.CFMS_STORAGE_ROOT = originalStorageRoot;
  if (originalUploadDir === undefined) delete process.env.CFMS_UPLOAD_DIR;
  else process.env.CFMS_UPLOAD_DIR = originalUploadDir;
  fs.rmSync(storageRoot, { recursive: true, force: true });
});

describe('Centralized fileStorageService configuration and directories', () => {
  it('uses custom CFMS_STORAGE_ROOT and auto-creates missing nested directories', async () => {
    process.env.CFMS_STORAGE_ROOT = missingRoot;
    expect(fs.existsSync(missingRoot)).toBe(false);

    const created = await fileStorageService.ensureStorageDirectories();
    expect(created).toBe(path.resolve(missingRoot));
    expect(fs.existsSync(missingRoot)).toBe(true);
    expect(fs.existsSync(path.join(missingRoot, '.tmp'))).toBe(true);
  });

  it('rejects CFMS_STORAGE_ROOT located inside the repository', () => {
    const repoInsidePath = path.resolve(__dirname, '..', 'uploads');
    expect(() =>
      fileStorageService.resolveStorageRoot({ storageRoot: repoInsidePath })
    ).toThrow(/outside the application repository/i);
  });

  it('rejects null bytes and filesystem root for CFMS_STORAGE_ROOT', () => {
    expect(() =>
      fileStorageService.resolveStorageRoot({ storageRoot: '/bad\0path' })
    ).toThrow(/null bytes/i);

    const fsRoot = path.parse(storageRoot).root;
    expect(() =>
      fileStorageService.resolveStorageRoot({ storageRoot: fsRoot })
    ).toThrow(/filesystem root/i);
  });

  it('fails clearly in production when CFMS_STORAGE_ROOT is missing even if CFMS_UPLOAD_DIR is set', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevStorageRoot = process.env.CFMS_STORAGE_ROOT;
    const prevUploadDir = process.env.CFMS_UPLOAD_DIR;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.CFMS_STORAGE_ROOT;
      process.env.CFMS_UPLOAD_DIR = storageRoot;
      expect(() => fileStorageService.resolveStorageRoot()).toThrow(/CFMS_STORAGE_ROOT is required in production/i);

      process.env.CFMS_STORAGE_ROOT = storageRoot;
      expect(fileStorageService.resolveStorageRoot()).toBe(path.resolve(storageRoot));
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevStorageRoot === undefined) delete process.env.CFMS_STORAGE_ROOT;
      else process.env.CFMS_STORAGE_ROOT = prevStorageRoot;
      if (prevUploadDir === undefined) delete process.env.CFMS_UPLOAD_DIR;
      else process.env.CFMS_UPLOAD_DIR = prevUploadDir;
    }
  });
});

describe('Content validation, MIME detection, and path traversal prevention', () => {
  it('validates JPEG, PNG, WebP, and PDF by actual binary signatures', () => {
    expect(fileStorageService.detectMimeTypeFromBuffer(VALID_PNG)).toBe('image/png');
    expect(fileStorageService.detectMimeTypeFromBuffer(VALID_JPEG)).toBe('image/jpeg');
    expect(fileStorageService.detectMimeTypeFromBuffer(VALID_WEBP)).toBe('image/webp');
    expect(fileStorageService.detectMimeTypeFromBuffer(VALID_PDF)).toBe('application/pdf');
  });

  it('rejects SVG payloads, mismatched MIME headers, empty files, and oversized files', () => {
    expect(() =>
      fileStorageService.validateFileInput({
        buffer: SVG_PAYLOAD,
        originalFilename: 'logo.svg',
        declaredMimeType: 'image/svg+xml',
      })
    ).toThrow(/SVG/i);

    expect(() =>
      fileStorageService.validateFileInput({
        buffer: SVG_PAYLOAD,
        originalFilename: 'disguised.png',
        declaredMimeType: 'image/png',
      })
    ).toThrow(/SVG/i);

    expect(() =>
      fileStorageService.validateFileInput({
        buffer: VALID_PDF,
        originalFilename: 'fake.png',
        declaredMimeType: 'image/png',
      })
    ).toThrow(/لا يطابق/i);

    expect(() =>
      fileStorageService.validateFileInput({
        buffer: Buffer.alloc(0),
        originalFilename: 'empty.png',
        declaredMimeType: 'image/png',
      })
    ).toThrow();

    expect(() =>
      fileStorageService.validateFileInput(
        {
          buffer: VALID_PNG,
          originalFilename: 'big.png',
          declaredMimeType: 'image/png',
        },
        { maxSizeBytes: 8 }
      )
    ).toThrow(/يتجاوز الحد الأقصى/i);
  });

  it('blocks path traversal keys, absolute paths, Windows drive letters, and null bytes', () => {
    for (const badKey of [
      '../secret.txt',
      'ab/../../secret.txt',
      '..\\secret.txt',
      '/etc/passwd',
      'C:\\Windows\\System32\\config',
      'ab/file\0.png',
      '',
    ]) {
      expect(fileStorageService.resolveStoragePath(badKey)).toBeNull();
    }
  });

  it('generates unpredictable sharded storage keys that never use user filenames', () => {
    const k1 = fileStorageService.generateStorageKey('image/png');
    const k2 = fileStorageService.generateStorageKey('image/png');
    expect(k1).toMatch(/^[0-9a-f]{2}\/[0-9a-f]{48}\.png$/);
    expect(k1).not.toBe(k2);

    const sanitized = fileStorageService.sanitizeOriginalFilename('../../evil"name\r\n.png');
    expect(sanitized).not.toContain('..');
    expect(sanitized).not.toContain('/');
    expect(sanitized).not.toContain('"');
    expect(sanitized).not.toContain('\n');
  });

  it('refuses to read symlinks escaping the storage root', async () => {
    const outsideFile = path.join(os.tmpdir(), `cfms-outside-${Date.now()}.txt`);
    fs.writeFileSync(outsideFile, 'secret');
    const bucketDir = path.join(storageRoot, 'aa');
    fs.mkdirSync(bucketDir, { recursive: true });
    const linkPath = path.join(bucketDir, 'symlink-test.png');

    try {
      fs.symlinkSync(outsideFile, linkPath);
      await expect(fileStorageService.readBinaryFromStorage('aa/symlink-test.png')).rejects.toMatchObject({ statusCode: 404 });
    } catch (err) {
      // On unprivileged Windows environments without symlink privilege, skip symlink creation assertion safely.
      if (!['EPERM', 'EACCES'].includes(err.code)) throw err;
    } finally {
      fs.rmSync(linkPath, { force: true });
      fs.rmSync(outsideFile, { force: true });
    }
  });
});

describe('File lifecycle, tenant isolation, audit integrity, and platform files', () => {
  it('writes, reads, and deletes a tenant-owned file outside PostgreSQL', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 42 };
    const created = await fileStorageService.storeFile({
      actor,
      entity: { entityType: 'organization', entityId: 1, fieldName: 'document' },
      file: { buffer: VALID_PNG, originalFilename: 'doc.png', declaredMimeType: 'image/png' },
      policy: { allowedMimeTypes: ['image/png'] },
      authorizeEntity: allowAll,
    });

    expect(created.organizationId).toBe(1);
    expect(created.createUid).toBe(42);
    expect(created.writeUid).toBe(42);
    expect(created.storageKey).toMatch(/^[0-9a-f]{2}\/[0-9a-f]{48}\.png$/);
    expect(created.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(created.fileSize).toBe(VALID_PNG.length);

    const fetched = await fileStorageService.retrieveFile(created.id, actor, undefined, {}, { authorize: allowAll });
    expect(fs.readFileSync(fetched.filePath).equals(VALID_PNG)).toBe(true);

    await fileStorageService.deleteFile({ fileId: created.id, actor, authorize: allowAll });
    expect(fs.existsSync(fetched.filePath)).toBe(false);
    await expect(fileStorageService.retrieveFile(created.id, actor, undefined, {}, { authorize: allowAll })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('denies cross-organization read, metadata update, replace, and delete even with known file ID', async () => {
    const org1Actor = { scope: 'tenant', organizationId: 1, userId: 10 };
    const org2Actor = { scope: 'tenant', organizationId: 2, userId: 20 };
    const created = await fileStorageService.storeFile({
      actor: org1Actor,
      entity: { entityType: 'organization', entityId: 1, fieldName: 'logo' },
      file: { buffer: VALID_PNG, originalFilename: 'org1.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });

    await expect(fileStorageService.retrieveFile(created.id, org2Actor, undefined, {}, { authorize: allowAll })).rejects.toMatchObject({ statusCode: 404 });
    await expect(fileStorageService.updateFileMetadata(created.id, { originalFilename: 'hijack.png' }, org2Actor, undefined, { authorize: allowAll })).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      fileStorageService.replaceFile({
        existingFileId: created.id,
        actor: org2Actor,
        file: { buffer: VALID_JPEG, originalFilename: 'evil.jpg', declaredMimeType: 'image/jpeg' },
        authorize: allowAll,
      })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(fileStorageService.deleteFile({ fileId: created.id, actor: org2Actor, authorize: allowAll })).rejects.toMatchObject({ statusCode: 404 });

    // Caller attempting to pass mismatched organizationId is rejected immediately
    await expect(
      fileStorageService.storeFile({
        actor: org1Actor,
        organizationId: 2,
        entity: { entityType: 'organization', entityId: 2, fieldName: 'logo' },
        file: { buffer: VALID_PNG, originalFilename: 'spoof.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('preserves create_uid and create_date while updating write_uid and write_date', async () => {
    const creator = { scope: 'tenant', organizationId: 1, userId: 101 };
    const editor = { scope: 'tenant', organizationId: 1, userId: 202 };
    const created = await fileStorageService.storeFile({
      actor: creator,
      entity: { entityType: 'organization', entityId: 1, fieldName: 'logo' },
      file: { buffer: VALID_PNG, originalFilename: 'v1.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });

    const metaUpdated = await fileStorageService.updateFileMetadata(created.id, { originalFilename: 'v1-renamed.png' }, editor, undefined, { authorize: allowAll });
    expect(metaUpdated.createUid).toBe(101);
    expect(metaUpdated.createDate.getTime()).toBe(created.createDate.getTime());
    expect(metaUpdated.writeUid).toBe(202);
    expect(metaUpdated.originalFilename).toBe('v1-renamed.png');

    const replaced = await fileStorageService.replaceFile({
      existingFileId: created.id,
      actor: editor,
      file: { buffer: VALID_JPEG, originalFilename: 'v2.jpg', declaredMimeType: 'image/jpeg' },
      authorize: allowAll,
    });
    expect(replaced.createUid).toBe(101);
    expect(replaced.createDate.getTime()).toBe(created.createDate.getTime());
    expect(replaced.writeUid).toBe(202);
    expect(replaced.mimeType).toBe('image/jpeg');
  });

  it('rolls back cleanly on DB failure during store and preserves old file on replace failure', async () => {
    forceNextCreateFail = true;
    const beforeFiles = fs.readdirSync(storageRoot, { recursive: true }).filter((f) => f.endsWith('.png'));
    await expect(
      fileStorageService.storeFile({
        actor: { scope: 'tenant', organizationId: 1, userId: 1 },
        entity: { entityType: 'organization', entityId: 1, fieldName: 'logo' },
        file: { buffer: VALID_PNG, originalFilename: 'fail.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    ).rejects.toThrow('simulated db create failure');
    const afterCreateFail = fs.readdirSync(storageRoot, { recursive: true }).filter((f) => f.endsWith('.png'));
    expect(afterCreateFail).toEqual(beforeFiles);

    const existing = await fileStorageService.storeFile({
      actor: { scope: 'tenant', organizationId: 1, userId: 1 },
      entity: { entityType: 'organization', entityId: 1, fieldName: 'logo' },
      file: { buffer: VALID_PNG, originalFilename: 'keep.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    const oldPath = fileStorageService.resolveStoragePath(existing.storageKey);
    expect(fs.existsSync(oldPath)).toBe(true);

    forceNextUpdateFail = true;
    await expect(
      fileStorageService.replaceFile({
        existingFileId: existing.id,
        actor: { scope: 'tenant', organizationId: 1, userId: 2 },
        file: { buffer: VALID_JPEG, originalFilename: 'new.jpg', declaredMimeType: 'image/jpeg' },
        authorize: allowAll,
      })
    ).rejects.toThrow('simulated db update failure');

    expect(fs.existsSync(oldPath)).toBe(true);
    expect(mockStoredFilesRows.get(existing.id).storage_key).toBe(existing.storageKey);
  });

  it('never deletes a physical file that is still referenced by another record', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 1 };
    const first = await fileStorageService.storeFile({
      actor,
      entity: { entityType: 'organization', entityId: 1, fieldName: 'doc_a' },
      file: { buffer: VALID_PNG, originalFilename: 'shared.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    const physicalPath = fileStorageService.resolveStoragePath(first.storageKey);

    // Simulate a second metadata row sharing the same storage_key
    mockStoredFilesRows.set(999, { ...mockStoredFilesRows.get(first.id), id: 999, field_name: 'doc_b' });

    await fileStorageService.deleteFile({ fileId: first.id, actor, authorize: allowAll });
    expect(fs.existsSync(physicalPath)).toBe(true);

    // Deleting the last reference removes the physical file
    await fileStorageService.deleteFile({ fileId: 999, actor, authorize: allowAll });
    expect(fs.existsSync(physicalPath)).toBe(false);
  });

  it('supports platform-level files only for privileged platform actors and blocks tenant users', async () => {
    const platformAdmin = { scope: 'platform', userId: 99, hasPlatformPermission: true };
    const unprivilegedPlatform = { scope: 'platform', userId: 98, hasPlatformPermission: false };
    const tenantUser = { scope: 'tenant', organizationId: 1, userId: 10 };

    const platformFile = await fileStorageService.storeFile({
      actor: platformAdmin,
      entity: { entityType: 'platform_branding', entityId: null, fieldName: 'default_logo' },
      file: { buffer: VALID_PNG, originalFilename: 'platform.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    expect(platformFile.organizationId).toBeNull();

    // Tenant users cannot access platform files
    await expect(fileStorageService.retrieveFile(platformFile.id, tenantUser, undefined, {}, { authorize: allowAll })).rejects.toMatchObject({ statusCode: 404 });
    // Tenant users cannot create platform entities
    await expect(
      fileStorageService.storeFile({
        actor: tenantUser,
        entity: { entityType: 'platform_branding', entityId: null, fieldName: 'evil' },
        file: { buffer: VALID_PNG, originalFilename: 'evil.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    ).rejects.toMatchObject({ statusCode: 403 });
    // Unprivileged platform user denied
    await expect(fileStorageService.retrieveFile(platformFile.id, unprivilegedPlatform, undefined, {}, { authorize: allowAll })).rejects.toMatchObject({ statusCode: 403 });
    // Platform role cannot store tenant entity types with NULL org
    await expect(
      fileStorageService.storeFile({
        actor: platformAdmin,
        entity: { entityType: 'organization', entityId: 1, fieldName: 'logo' },
        file: { buffer: VALID_PNG, originalFilename: 'bad.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    ).rejects.toMatchObject({ statusCode: 422 });
  });
});

describe('Organization logo integration and backward compatibility', () => {
  it('uploads, retrieves, replaces, and deletes an organization logo via centralized storage', async () => {
    const uploaded = await organizationService.uploadOrganizationLogo(
      1,
      { buffer: VALID_PNG, originalname: 'logo.png', mimetype: 'image/png' },
      77
    );
    expect(uploaded.logoUrl).toMatch(/^\/api\/public\/org-one\/organization\/logo\?v=[0-9a-f]{12}$/);
    expect(uploaded.file.mimeType).toBe('image/png');
    expect(uploaded.file.createUid).toBe(77);
    expect(uploaded.file.writeUid).toBe(77);
    expect(mockOrganizations.get(1).logo_url).toBe(uploaded.logoUrl);

    const oldRow = mockStoredFilesRows.get(uploaded.file.id);
    const oldPath = fileStorageService.resolveStoragePath(oldRow.storage_key);
    expect(fs.existsSync(oldPath)).toBe(true);

    const publicLogo = await organizationService.getOrganizationLogoFile(1);
    expect(publicLogo).not.toBeNull();
    expect(publicLogo.metadata.organizationId).toBe(1);

    // Org 2 cannot see Org 1's logo
    expect(await organizationService.getOrganizationLogoFile(2)).toBeNull();

    // Replace logo with JPEG
    const replaced = await organizationService.uploadOrganizationLogo(
      1,
      { buffer: VALID_JPEG, originalname: 'logo-v2.jpg', mimetype: 'image/jpeg' },
      88
    );
    expect(replaced.file.id).toBe(uploaded.file.id);
    expect(replaced.file.mimeType).toBe('image/jpeg');
    expect(replaced.file.createUid).toBe(77);
    expect(replaced.file.writeUid).toBe(88);
    expect(fs.existsSync(oldPath)).toBe(false);

    // Delete logo (logical delete preserves metadata row, audit fields, and physical file)
    const replacedRow = mockStoredFilesRows.get(replaced.file.id);
    const replacedPath = fileStorageService.resolveStoragePath(replacedRow.storage_key);
    expect(fs.existsSync(replacedPath)).toBe(true);

    const deleted = await organizationService.deleteOrganizationLogo(1, 99);
    expect(deleted.logoUrl).toBeNull();
    expect(mockOrganizations.get(1).logo_url).toBeNull();
    expect(await organizationService.getOrganizationLogoFile(1)).toBeNull();

    const softDeletedRow = mockStoredFilesRows.get(replaced.file.id);
    expect(softDeletedRow).toBeDefined();
    expect(softDeletedRow.deleted_at).not.toBeNull();
    expect(softDeletedRow.deleted_uid).toBe(99);
    expect(softDeletedRow.create_uid).toBe(77);
    expect(fs.existsSync(replacedPath)).toBe(true);

    // Restoring soft-deleted logo makes it readable again; purging removes row & physical file
    const actor = { scope: 'tenant', organizationId: 1, userId: 99 };
    const restored = await fileStorageService.restoreFile({
      fileId: replaced.file.id,
      actor,
      authorize: allowAll,
    });
    expect(restored.deletedAt).toBeNull();
    expect(restored.deletedUid).toBeNull();
    expect(await organizationService.getOrganizationLogoFile(1)).not.toBeNull();

    await fileStorageService.softDeleteFile({ fileId: replaced.file.id, actor, authorize: allowAll });
    await fileStorageService.purgeDeletedFile({ fileId: replaced.file.id, actor, authorize: allowAll });
    expect(mockStoredFilesRows.has(replaced.file.id)).toBe(false);
    expect(fs.existsSync(replacedPath)).toBe(false);
  });

  it('rolls back soft-delete atomically if clearing organizations.logo_url fails', async () => {
    const uploaded = await organizationService.uploadOrganizationLogo(
      1,
      { buffer: VALID_PNG, originalname: 'logo.png', mimetype: 'image/png' },
      77
    );
    forceNextOrgUpdateFail = true;

    await expect(organizationService.deleteOrganizationLogo(1, 99)).rejects.toThrow('simulated org update failure');
    expect(mockStoredFilesRows.get(uploaded.file.id).deleted_at).toBeNull();
    expect(mockOrganizations.get(1).logo_url).toBe(uploaded.logoUrl);
    expect(await organizationService.getOrganizationLogoFile(1)).not.toBeNull();
  });

  it('rejects SVG logo upload and cross-organization internal logoUrl injection', async () => {
    await expect(
      organizationService.uploadOrganizationLogo(
        1,
        { buffer: SVG_PAYLOAD, originalname: 'evil.svg', mimetype: 'image/svg+xml' },
        77
      )
    ).rejects.toMatchObject({ statusCode: 422 });

    await expect(
      organizationService.updateOrganization(
        1,
        { logoUrl: '/api/public/org-two/organization/logo?v=abc123' },
        77
      )
    ).rejects.toMatchObject({ statusCode: 422 });

    // External HTTPS logo URL remains accepted for backward compatibility
    await organizationService.updateOrganization(
      1,
      { logoUrl: 'https://cdn.example.org/legacy-logo.png' },
      77
    );
    expect(mockOrganizations.get(1).logo_url).toBe('https://cdn.example.org/legacy-logo.png');
  });

  it('enforces organization.manage permission on actual logo mutation route stacks', () => {
    const organizationRouter = require('../src/routes/organizationRoutes.ts').default;
    const findRouteStack = (method, routePath) => {
      const layer = organizationRouter.stack.find(
        (item) => item.route && item.route.path === routePath && item.route.methods[method]
      );
      return layer ? layer.route.stack.map((s) => s.handle) : null;
    };

    const postLogoHandlers = findRouteStack('post', '/logo');
    const deleteLogoHandlers = findRouteStack('delete', '/logo');
    const getLogoHandlers = findRouteStack('get', '/logo');
    expect(postLogoHandlers).not.toBeNull();
    expect(deleteLogoHandlers).not.toBeNull();
    expect(getLogoHandlers).not.toBeNull();

    const deniedRes = {};
    const viewOnlyUser = {
      id: 1,
      permissions: [{ code: 'organization.view', organizationId: 1, orgUnitId: null }],
    };
    const manageOtherOrgUser = {
      id: 1,
      permissions: [{ code: 'organization.manage', organizationId: 2, orgUnitId: null }],
    };
    const manageOrg1User = {
      id: 1,
      permissions: [{ code: 'organization.manage', organizationId: 1, orgUnitId: null }],
    };

    const postDeniedNext = jest.fn();
    postLogoHandlers[0]({ user: viewOnlyUser, organizationId: 1 }, deniedRes, postDeniedNext);
    expect(postDeniedNext).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));

    const postCrossOrgDeniedNext = jest.fn();
    postLogoHandlers[0]({ user: manageOtherOrgUser, organizationId: 1 }, deniedRes, postCrossOrgDeniedNext);
    expect(postCrossOrgDeniedNext).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));

    const deleteDeniedNext = jest.fn();
    deleteLogoHandlers[0]({ user: viewOnlyUser, organizationId: 1 }, deniedRes, deleteDeniedNext);
    expect(deleteDeniedNext).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));

    const postAllowedNext = jest.fn();
    postLogoHandlers[0]({ user: manageOrg1User, organizationId: 1 }, deniedRes, postAllowedNext);
    expect(postAllowedNext).toHaveBeenCalledWith();

    const deleteAllowedNext = jest.fn();
    deleteLogoHandlers[0]({ user: manageOrg1User, organizationId: 1 }, deniedRes, deleteAllowedNext);
    expect(deleteAllowedNext).toHaveBeenCalledWith();

    const getAllowedNext = jest.fn();
    getLogoHandlers[0]({ user: viewOnlyUser, organizationId: 1 }, deniedRes, getAllowedNext);
    expect(getAllowedNext).toHaveBeenCalledWith();

    const nextDenied = jest.fn();
    authorizePermission('organization.manage')({ user: { id: 1, permissions: [] }, organizationId: 1 }, {}, nextDenied);
    expect(nextDenied).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
  });

  it('defines safe FK deletion, cardinality uniqueness, audit trigger, and RLS policies in the Prisma migration', () => {
    const migrationSql = fs.readFileSync(
      path.resolve(__dirname, '../prisma/migrations/20261219100000_add_centralized_stored_files/migration.sql'),
      'utf8'
    );
    expect(migrationSql).toMatch(/FOREIGN KEY \("organization_id"\) REFERENCES "organizations"\("id"\)\s+ON DELETE RESTRICT/i);
    expect(migrationSql).toMatch(/FOREIGN KEY \("parent_file_id"\) REFERENCES "stored_files"\("id"\)\s+ON DELETE RESTRICT/i);
    expect(migrationSql).not.toMatch(/FOREIGN KEY \("parent_file_id"\) REFERENCES "stored_files"\("id"\)\s+ON DELETE SET NULL/i);
    expect(migrationSql).toMatch(/FOREIGN KEY \("create_uid"\) REFERENCES "users"\("id"\)\s+ON DELETE SET NULL/i);
    expect(migrationSql).toMatch(/FOREIGN KEY \("write_uid"\) REFERENCES "users"\("id"\)\s+ON DELETE SET NULL/i);
    expect(migrationSql).toMatch(/stored_files_cardinality_chk/i);
    expect(migrationSql).toMatch(/CREATE UNIQUE INDEX "stored_files_single_active_root_uidx"/i);
    expect(migrationSql).toMatch(/WHERE "deleted_at" IS NULL\s+AND "parent_file_id" IS NULL/i);
    expect(migrationSql).toMatch(/ALTER TABLE "stored_files" ENABLE ROW LEVEL SECURITY/i);
    expect(migrationSql).toMatch(/stored_files\.organization_id is immutable/i);
    expect(migrationSql).toMatch(/stored_files_scope_chk/i);
    expect(migrationSql).toMatch(/stored_files_storage_backend_chk/i);
    expect(migrationSql).toMatch(/stored_files_variant_kind_chk/i);
  });
});

describe('Platform-wide ir.attachment foundation capabilities', () => {
  it('supports multiple attachments per entity and single-file replacement via storeEntityFile', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 50 };
    const entity = { entityType: 'complaint', entityId: 900, fieldName: 'attachments' };

    const a1 = await fileStorageService.storeEntityFile({
      actor,
      entity,
      cardinality: 'multiple',
      file: { buffer: VALID_PNG, originalFilename: 'photo1.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    const a2 = await fileStorageService.storeEntityFile({
      actor,
      entity,
      cardinality: 'multiple',
      file: { buffer: VALID_PDF, originalFilename: 'evidence.pdf', declaredMimeType: 'application/pdf' },
      authorizeEntity: allowAll,
    });

    const list = await fileStorageService.listEntityFiles(entity, actor, { authorizeEntity: allowAll });
    expect(list.map((f) => f.id).sort()).toEqual([a1.id, a2.id].sort());
    expect(list.every((f) => f.isPublic === false)).toBe(true);
    expect(list.every((f) => f.cardinality === 'multiple')).toBe(true);

    // Single-file field (e.g. user avatar) replaces existing record
    const avatarEntity = { entityType: 'user', entityId: 50, fieldName: 'avatar' };
    const av1 = await fileStorageService.storeEntityFile({
      actor,
      entity: avatarEntity,
      cardinality: 'single',
      file: { buffer: VALID_PNG, originalFilename: 'avatar1.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    const av2 = await fileStorageService.storeEntityFile({
      actor,
      entity: avatarEntity,
      cardinality: 'single',
      file: { buffer: VALID_JPEG, originalFilename: 'avatar2.jpg', declaredMimeType: 'image/jpeg' },
      authorizeEntity: allowAll,
    });
    expect(av2.id).toBe(av1.id);
    expect(av2.cardinality).toBe('single');
    expect(av2.mimeType).toBe('image/jpeg');
  });

  it('supports derived thumbnail/preview variants linked to parent_file_id and blocks parent deletion while variants exist', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 50 };
    const parent = await fileStorageService.storeFile({
      actor,
      entity: { entityType: 'evidence', entityId: 12, fieldName: 'documents' },
      file: { buffer: VALID_PNG, originalFilename: 'scan.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    const thumb = await fileStorageService.storeFileVariant({
      parentFileId: parent.id,
      variantKind: 'thumbnail',
      actor,
      file: { buffer: VALID_WEBP, originalFilename: 'scan-thumb.webp', declaredMimeType: 'image/webp' },
      authorize: allowAll,
    });
    expect(thumb.parentFileId).toBe(parent.id);
    expect(thumb.variantKind).toBe('thumbnail');
    expect(thumb.organizationId).toBe(parent.organizationId);

    const variants = await fileStorageService.listFileVariants(parent.id, actor, { authorize: allowAll });
    expect(variants.map((v) => v.id)).toEqual([thumb.id]);

    // Default entity listing excludes derived variants
    const topLevel = await fileStorageService.listEntityFiles(
      { entityType: 'evidence', entityId: 12, fieldName: 'documents' },
      actor,
      { authorizeEntity: allowAll }
    );
    expect(topLevel.map((f) => f.id)).toEqual([parent.id]);

    // Permanent deletion of parent MUST fail while active or soft-deleted variants exist
    await expect(
      fileStorageService.deleteFile({ fileId: parent.id, actor, authorize: allowAll })
    ).rejects.toMatchObject({ statusCode: 409 });

    await fileStorageService.softDeleteFile({ fileId: parent.id, actor, authorize: allowAll });
    await fileStorageService.softDeleteFile({ fileId: thumb.id, actor, authorize: allowAll });

    await expect(
      fileStorageService.purgeDeletedFile({ fileId: parent.id, actor, authorize: allowAll })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(mockStoredFilesRows.get(thumb.id).parent_file_id).toBe(parent.id);

    // Once variant is purged first, parent can be purged cleanly
    await fileStorageService.purgeDeletedFile({ fileId: thumb.id, actor, authorize: allowAll });
    await fileStorageService.purgeDeletedFile({ fileId: parent.id, actor, authorize: allowAll });
    expect(mockStoredFilesRows.has(parent.id)).toBe(false);
    expect(mockStoredFilesRows.has(thumb.id)).toBe(false);
  });

  it('supports logical deletion, restore, reference tracking, and safe purge', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 50 };
    const file = await fileStorageService.storeFile({
      actor,
      entity: { entityType: 'report', entityId: 7, fieldName: 'export' },
      file: { buffer: VALID_PDF, originalFilename: 'report.pdf', declaredMimeType: 'application/pdf' },
      authorizeEntity: allowAll,
    });
    const filePath = fileStorageService.resolveStoragePath(file.storageKey);

    // Active files cannot be purged directly via purgeDeletedFile
    await expect(fileStorageService.purgeDeletedFile({ fileId: file.id, actor, authorize: allowAll })).rejects.toMatchObject({ statusCode: 409 });

    const softDeleted = await fileStorageService.softDeleteFile({ fileId: file.id, actor, authorize: allowAll });
    expect(softDeleted.deletedAt).not.toBeNull();
    expect(softDeleted.deletedUid).toBe(50);
    expect(softDeleted.createUid).toBe(50);
    expect(fs.existsSync(filePath)).toBe(true);

    // Soft-deleted file is hidden from normal retrieveFile
    await expect(fileStorageService.retrieveFile(file.id, actor, undefined, {}, { authorize: allowAll })).rejects.toMatchObject({ statusCode: 404 });

    const refs = await fileStorageService.getFileReferenceCount(file.storageKey);
    expect(refs).toEqual({
      storedFilesCount: 1,
      activeStoredFilesCount: 0,
      legacyAttachmentsCount: 0,
      totalCount: 1,
    });

    const restored = await fileStorageService.restoreFile({ fileId: file.id, actor, authorize: allowAll });
    expect(restored.deletedAt).toBeNull();
    expect(restored.deletedUid).toBeNull();

    // Soft-delete again, then purge removes DB row and physical file
    await fileStorageService.softDeleteFile({ fileId: file.id, actor, authorize: allowAll });
    await fileStorageService.purgeDeletedFile({ fileId: file.id, actor, authorize: allowAll });
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('fails closed when authorization callbacks are omitted or deny access across all operations', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 50 };
    const entity = { entityType: 'complaint', entityId: 33, fieldName: 'attachments' };
    const beforeFiles = fs.readdirSync(storageRoot, { recursive: true }).filter((f) => f.endsWith('.pdf'));

    // Omitting or denying authorizeEntity blocks creation BEFORE writing to disk
    await expect(
      fileStorageService.storeFile({
        actor,
        entity,
        file: { buffer: VALID_PDF, originalFilename: 'secret.pdf', declaredMimeType: 'application/pdf' },
      })
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      fileStorageService.storeEntityFile({
        actor,
        entity,
        file: { buffer: VALID_PDF, originalFilename: 'secret.pdf', declaredMimeType: 'application/pdf' },
      })
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      fileStorageService.storeEntityFile({
        actor,
        entity,
        file: { buffer: VALID_PDF, originalFilename: 'secret.pdf', declaredMimeType: 'application/pdf' },
        authorizeEntity: () => false,
      })
    ).rejects.toMatchObject({ statusCode: 403 });
    const afterDeniedCreate = fs.readdirSync(storageRoot, { recursive: true }).filter((f) => f.endsWith('.pdf'));
    expect(afterDeniedCreate).toEqual(beforeFiles);

    // Omitting authorizeEntity blocks listing
    await expect(fileStorageService.listEntityFiles(entity, actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(fileStorageService.listEntityFiles(entity, actor, { authorizeEntity: () => false })).rejects.toMatchObject({ statusCode: 403 });

    const created = await fileStorageService.storeFile({
      actor,
      entity,
      file: { buffer: VALID_PDF, originalFilename: 'secret.pdf', declaredMimeType: 'application/pdf' },
      authorizeEntity: allowAll,
    });

    // Omitting authorize fails closed with 403 on all existing-file operations
    await expect(fileStorageService.getFileMetadata(created.id, actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(fileStorageService.retrieveFile(created.id, actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(fileStorageService.retrieveEntityFile(entity, actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(fileStorageService.updateFileMetadata(created.id, { originalFilename: 'x.pdf' }, actor)).rejects.toMatchObject({ statusCode: 403 });
    await expect(fileStorageService.replaceFile({
      existingFileId: created.id,
      actor,
      file: { buffer: VALID_PDF, originalFilename: 'r.pdf', declaredMimeType: 'application/pdf' },
    })).rejects.toMatchObject({ statusCode: 403 });
    await expect(fileStorageService.softDeleteFile({ fileId: created.id, actor })).rejects.toMatchObject({ statusCode: 403 });
    await expect(fileStorageService.restoreFile({ fileId: created.id, actor })).rejects.toMatchObject({ statusCode: 403 });
    await expect(fileStorageService.deleteFile({ fileId: created.id, actor })).rejects.toMatchObject({ statusCode: 403 });
    await expect(fileStorageService.purgeDeletedFile({ fileId: created.id, actor })).rejects.toMatchObject({ statusCode: 403 });
    await expect(fileStorageService.storeFileVariant({
      parentFileId: created.id,
      variantKind: 'preview',
      actor,
      file: { buffer: VALID_PDF, originalFilename: 'p.pdf', declaredMimeType: 'application/pdf' },
    })).rejects.toMatchObject({ statusCode: 403 });
    await expect(fileStorageService.listFileVariants(created.id, actor)).rejects.toMatchObject({ statusCode: 403 });

    // Denying authorize returns 404
    await expect(
      fileStorageService.retrieveFile(created.id, actor, undefined, {}, {
        authorize: () => false,
      })
    ).rejects.toMatchObject({ statusCode: 404 });

    // Public organization logo helper refuses non-public organization/logo files
    await fileStorageService.storeFile({
      actor,
      entity: { entityType: 'organization', entityId: 1, fieldName: 'logo' },
      isPublic: false,
      file: { buffer: VALID_PNG, originalFilename: 'private-logo.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    expect(await fileStorageService.getPublicOrganizationLogoFile(1)).toBeNull();

    expect(() => fileStorageService.getStorageDriver('s3')).toThrow(/not configured or registered/i);
    expect(fileStorageService.FILE_ENTITY_PRESETS.organization_logo.cardinality).toBe('single');
    expect(fileStorageService.FILE_ENTITY_PRESETS.complaint_attachment.cardinality).toBe('multiple');
    expect(fileStorageService.FILE_ENTITY_PRESETS.platform_asset.scope).toBe('platform');
  });

  it('handles single-cardinality concurrent conflict cleanup and restore conflicts safely', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 50 };
    const logoEntity = { entityType: 'organization', entityId: 1, fieldName: 'logo' };

    // Explicitly passing cardinality 'multiple' for organization.logo is rejected
    await expect(
      fileStorageService.storeEntityFile({
        actor,
        entity: logoEntity,
        cardinality: 'multiple',
        file: { buffer: VALID_PNG, originalFilename: 'bad.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    ).rejects.toMatchObject({ statusCode: 422 });

    // Simulated DB unique conflict on concurrent first upload throws 409 and removes orphan physical file
    const beforePng = fs.readdirSync(storageRoot, { recursive: true }).filter((f) => f.endsWith('.png'));
    forceNextCreateUniqueError = true;
    await expect(
      fileStorageService.storeEntityFile({
        actor,
        entity: logoEntity,
        cardinality: 'single',
        isPublic: true,
        file: { buffer: VALID_PNG, originalFilename: 'race.png', declaredMimeType: 'image/png' },
        authorizeEntity: allowAll,
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    const afterRacePng = fs.readdirSync(storageRoot, { recursive: true }).filter((f) => f.endsWith('.png'));
    expect(afterRacePng).toEqual(beforePng);

    // Upload logo v1 -> soft delete -> upload logo v2 -> restore v1 fails with 409
    const v1 = await fileStorageService.storeEntityFile({
      actor,
      entity: logoEntity,
      cardinality: 'single',
      isPublic: true,
      file: { buffer: VALID_PNG, originalFilename: 'v1.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    expect(v1.cardinality).toBe('single');
    await fileStorageService.softDeleteFile({ fileId: v1.id, actor, authorize: allowAll });

    const v2 = await fileStorageService.storeEntityFile({
      actor,
      entity: logoEntity,
      cardinality: 'single',
      isPublic: true,
      file: { buffer: VALID_JPEG, originalFilename: 'v2.jpg', declaredMimeType: 'image/jpeg' },
      authorizeEntity: allowAll,
    });
    expect(v2.id).not.toBe(v1.id);

    await expect(
      fileStorageService.restoreFile({ fileId: v1.id, actor, authorize: allowAll })
    ).rejects.toMatchObject({ statusCode: 409 });

    // Also maps DB-level P2002 on restore to 409
    await fileStorageService.softDeleteFile({ fileId: v2.id, actor, authorize: allowAll });
    forceNextUpdateUniqueError = true;
    await expect(
      fileStorageService.restoreFile({ fileId: v1.id, actor, authorize: allowAll })
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('File storage concurrency races (Phase 1)', () => {
  const listStorageFiles = () =>
    fs.readdirSync(storageRoot, { recursive: true })
      .filter((entry) => typeof entry === 'string' && /\.(png|jpg|webp|pdf)$/i.test(entry))
      .map((entry) => entry.replace(/\\/g, '/'))
      .sort();

  it('prevents purgeDeletedFile from deleting a file restored concurrently before lock acquisition', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 50 };
    const created = await fileStorageService.storeFile({
      actor,
      entity: { entityType: 'evidence', entityId: 501, fieldName: 'documents' },
      file: { buffer: VALID_PNG, originalFilename: 'restorable.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    const physicalPath = fileStorageService.resolveStoragePath(created.storageKey);

    await fileStorageService.softDeleteFile({ fileId: created.id, actor, authorize: allowAll });

    // Simulate restoreFile committing right after purgeDeletedFile's pre-check and before FOR UPDATE
    nextBeforeLockHook = async (id) => {
      const row = mockStoredFilesRows.get(id);
      mockStoredFilesRows.set(id, { ...row, deleted_at: null, deleted_uid: null });
    };

    await expect(
      fileStorageService.purgeDeletedFile({ fileId: created.id, actor, authorize: allowAll })
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(lockQueries.some((q) => q.targetId === created.id)).toBe(true);
    expect(mockStoredFilesRows.has(created.id)).toBe(true);
    expect(mockStoredFilesRows.get(created.id).deleted_at).toBeNull();
    expect(fs.existsSync(physicalPath)).toBe(true);
  });

  it('prevents replaceFile from overwriting a soft-deleted row and cleans up the uncommitted new file', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 50 };
    const created = await fileStorageService.storeFile({
      actor,
      entity: { entityType: 'organization', entityId: 1, fieldName: 'logo' },
      file: { buffer: VALID_PNG, originalFilename: 'logo-v1.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    const originalPath = fileStorageService.resolveStoragePath(created.storageKey);
    const filesBeforeReplace = listStorageFiles();

    // Simulate softDeleteFile committing right after replaceFile writes the new file and before FOR UPDATE
    nextBeforeLockHook = async (id) => {
      const row = mockStoredFilesRows.get(id);
      mockStoredFilesRows.set(id, { ...row, deleted_at: new Date(), deleted_uid: 77 });
    };

    await expect(
      fileStorageService.replaceFile({
        existingFileId: created.id,
        actor,
        file: { buffer: VALID_JPEG, originalFilename: 'logo-v2.jpg', declaredMimeType: 'image/jpeg' },
        authorize: allowAll,
      })
    ).rejects.toMatchObject({ statusCode: 404 });

    // Previous restorable file and metadata remain untouched; uncommitted new file was removed
    expect(mockStoredFilesRows.get(created.id).storage_key).toBe(created.storageKey);
    expect(mockStoredFilesRows.get(created.id).deleted_at).not.toBeNull();
    expect(fs.existsSync(originalPath)).toBe(true);
    expect(listStorageFiles()).toEqual(filesBeforeReplace);
  });

  it('uses the locked actual previous storage_key and storage_backend during concurrent replaceFile', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 50 };
    const v1 = await fileStorageService.storeFile({
      actor,
      entity: { entityType: 'organization', entityId: 1, fieldName: 'logo' },
      file: { buffer: VALID_PNG, originalFilename: 'v1.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    const v1Path = fileStorageService.resolveStoragePath(v1.storageKey);

    // Register a fake secondary backend to confirm actual previous storage_backend is used for cleanup
    const removedKeysByBackend = [];
    const customBackendName = 'mock_prev_backend';
    const customDriver = {
      backendName: customBackendName,
      ensureReady: async () => storageRoot,
      write: async (buf, mime) => fileStorageService.getStorageDriver('local').write(buf, mime),
      read: async (k) => fileStorageService.getStorageDriver('local').read(k),
      resolveLocalPath: async (k) => fileStorageService.getStorageDriver('local').resolveLocalPath(k),
      exists: async (k) => fileStorageService.getStorageDriver('local').exists(k),
      remove: async (k) => {
        removedKeysByBackend.push({ backend: customBackendName, key: k });
        return fileStorageService.unlinkPhysicalFile(k);
      },
    };
    fileStorageService.registerStorageDriver(customBackendName, () => customDriver);

    // Write a simulated intermediate file (v2) committed by another replaceFile before lock acquisition
    const v2Written = await fileStorageService.writeBinaryToStorage(VALID_WEBP, 'image/webp');
    const v2Path = fileStorageService.resolveStoragePath(v2Written.storageKey);

    let seenPreviousInHook = null;
    nextBeforeLockHook = async (id) => {
      const row = mockStoredFilesRows.get(id);
      mockStoredFilesRows.set(id, {
        ...row,
        storage_backend: customBackendName,
        storage_key: v2Written.storageKey,
        checksum: v2Written.checksum,
        mime_type: 'image/webp',
        file_size: v2Written.fileSize,
      });
      await fileStorageService.unlinkPhysicalFile(v1.storageKey);
    };

    const v3 = await fileStorageService.replaceFile({
      existingFileId: v1.id,
      actor,
      file: { buffer: VALID_JPEG, originalFilename: 'v3.jpg', declaredMimeType: 'image/jpeg' },
      backendName: 'local',
      authorize: allowAll,
      onBeforeCommit: async (_tx, _updated, previous) => {
        seenPreviousInHook = previous;
      },
    });
    const v3Path = fileStorageService.resolveStoragePath(v3.storageKey);

    expect(seenPreviousInHook.storageKey).toBe(v2Written.storageKey);
    expect(seenPreviousInHook.storageBackend).toBe(customBackendName);
    expect(removedKeysByBackend).toEqual([{ backend: customBackendName, key: v2Written.storageKey }]);
    expect(fs.existsSync(v1Path)).toBe(false);
    expect(fs.existsSync(v2Path)).toBe(false);
    expect(fs.existsSync(v3Path)).toBe(true);
    expect(mockStoredFilesRows.get(v1.id).storage_key).toBe(v3.storageKey);
  });

  it('deletes the actual locked storage_key when replaceFile commits right before deleteFile acquires the lock', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 50 };
    const v1 = await fileStorageService.storeFile({
      actor,
      entity: { entityType: 'evidence', entityId: 601, fieldName: 'documents' },
      file: { buffer: VALID_PNG, originalFilename: 'v1.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    const v1Path = fileStorageService.resolveStoragePath(v1.storageKey);

    // Simulate replaceFile committing v1 -> v2 right before deleteFile locks the row
    const v2Written = await fileStorageService.writeBinaryToStorage(VALID_JPEG, 'image/jpeg');
    const v2Path = fileStorageService.resolveStoragePath(v2Written.storageKey);
    nextBeforeLockHook = async (id) => {
      const row = mockStoredFilesRows.get(id);
      mockStoredFilesRows.set(id, {
        ...row,
        storage_key: v2Written.storageKey,
        checksum: v2Written.checksum,
        mime_type: 'image/jpeg',
        file_size: v2Written.fileSize,
      });
      await fileStorageService.unlinkPhysicalFile(v1.storageKey);
    };

    const deleted = await fileStorageService.deleteFile({
      fileId: v1.id,
      actor,
      authorize: allowAll,
    });

    expect(deleted.storageKey).toBe(v2Written.storageKey);
    expect(mockStoredFilesRows.has(v1.id)).toBe(false);
    expect(fs.existsSync(v1Path)).toBe(false);
    expect(fs.existsSync(v2Path)).toBe(false);
  });

  it('cleans up the uncommitted new file when deleteFile removes the row before replaceFile acquires the lock', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 50 };
    const v1 = await fileStorageService.storeFile({
      actor,
      entity: { entityType: 'evidence', entityId: 602, fieldName: 'documents' },
      file: { buffer: VALID_PNG, originalFilename: 'v1.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    const filesBefore = listStorageFiles().filter((f) => f !== v1.storageKey);

    // Simulate deleteFile committing right before replaceFile acquires the row lock
    nextBeforeLockHook = async (id) => {
      mockStoredFilesRows.delete(id);
      await fileStorageService.unlinkPhysicalFile(v1.storageKey);
    };

    await expect(
      fileStorageService.replaceFile({
        existingFileId: v1.id,
        actor,
        file: { buffer: VALID_JPEG, originalFilename: 'orphan-check.jpg', declaredMimeType: 'image/jpeg' },
        authorize: allowAll,
      })
    ).rejects.toMatchObject({ statusCode: 404 });

    expect(mockStoredFilesRows.has(v1.id)).toBe(false);
    expect(listStorageFiles()).toEqual(filesBefore);
  });

  it('logs a structured retryable warning without failing committed deleteFile or replaceFile when post-commit cleanup throws', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 50 };
    const failingBackend = 'mock_cleanup_throw';
    fileStorageService.registerStorageDriver(failingBackend, () => ({
      backendName: failingBackend,
      ensureReady: async () => storageRoot,
      write: async (buf, mime) => {
        const res = await fileStorageService.getStorageDriver('local').write(buf, mime);
        return { ...res, backendName: failingBackend };
      },
      read: async (k) => fileStorageService.getStorageDriver('local').read(k),
      resolveLocalPath: async (k) => fileStorageService.getStorageDriver('local').resolveLocalPath(k),
      exists: async (k) => fileStorageService.getStorageDriver('local').exists(k),
      remove: async () => {
        throw new Error('simulated post-commit unlink failure');
      },
    }));

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const f1 = await fileStorageService.storeFile({
        actor,
        entity: { entityType: 'evidence', entityId: 603, fieldName: 'documents' },
        file: { buffer: VALID_PNG, originalFilename: 'v1.png', declaredMimeType: 'image/png' },
        backendName: failingBackend,
        authorizeEntity: allowAll,
      });

      const replaced = await fileStorageService.replaceFile({
        existingFileId: f1.id,
        actor,
        file: { buffer: VALID_JPEG, originalFilename: 'v2.jpg', declaredMimeType: 'image/jpeg' },
        backendName: failingBackend,
        authorize: allowAll,
      });
      expect(replaced.id).toBe(f1.id);
      expect(replaced.storageKey).not.toBe(f1.storageKey);

      const deleted = await fileStorageService.deleteFile({
        fileId: f1.id,
        actor,
        authorize: allowAll,
      });
      expect(deleted.storageKey).toBe(replaced.storageKey);
      expect(mockStoredFilesRows.has(f1.id)).toBe(false);

      const warnings = warnSpy.mock.calls.map(([msg]) => JSON.parse(msg));
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toMatchObject({
        event: 'stored_file_post_commit_cleanup_failed',
        retryable: true,
        operation: 'replace',
        fileId: f1.id,
        organizationId: 1,
        storageBackend: failingBackend,
        storageKey: f1.storageKey,
      });
      expect(warnings[1]).toMatchObject({
        event: 'stored_file_post_commit_cleanup_failed',
        retryable: true,
        operation: 'delete',
        fileId: f1.id,
        organizationId: 1,
        storageBackend: failingBackend,
        storageKey: replaced.storageKey,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('Phase 2: storage lifecycle consistency, restore integrity, cleanup errors, and reference counting', () => {
  it('deactivates managed logo and blocks public endpoint on updateOrganization(logoUrl: null | external), rejects stale internal URL, and syncs slug changes', async () => {
    const uploaded = await organizationService.uploadOrganizationLogo(
      1,
      { buffer: VALID_PNG, originalname: 'brand.png', mimetype: 'image/png' },
      77
    );
    expect(await organizationService.getOrganizationLogoFile(1)).not.toBeNull();

    // 1. Slug change rewrites logo_url using the active managed logo checksum
    const renamed = await organizationService.updateOrganization(1, { slug: 'org-one-new' }, 77);
    expect(renamed.logoUrl).toBe(`/api/public/org-one-new/organization/logo?v=${uploaded.file.checksum.slice(0, 12)}`);
    expect(await organizationService.getOrganizationLogoFile(1)).not.toBeNull();

    // 2. Stale/mismatched internal logoUrl is rejected with 422
    await expect(
      organizationService.updateOrganization(1, { logoUrl: '/api/public/org-one-new/organization/logo?v=deadbeef0000' }, 77)
    ).rejects.toMatchObject({ statusCode: 422 });

    // 3. Stale logo_url in DB prevents serving an unrelated managed logo via public helper
    mockOrganizations.set(1, { ...mockOrganizations.get(1), logo_url: '/api/public/org-one-new/organization/logo?v=000000000000' });
    expect(await organizationService.getOrganizationLogoFile(1)).toBeNull();
    mockOrganizations.set(1, { ...mockOrganizations.get(1), logo_url: renamed.logoUrl });
    expect(await organizationService.getOrganizationLogoFile(1)).not.toBeNull();

    // 4. Updating logoUrl to null soft-deletes the active managed logo and hides public endpoint
    await organizationService.updateOrganization(1, { logoUrl: null }, 88);
    expect(mockOrganizations.get(1).logo_url).toBeNull();
    expect(mockStoredFilesRows.get(uploaded.file.id).deleted_at).not.toBeNull();
    expect(mockStoredFilesRows.get(uploaded.file.id).deleted_uid).toBe(88);
    expect(await organizationService.getOrganizationLogoFile(1)).toBeNull();

    // 5. Restore logo atomically restores organizations.logo_url with current slug
    const actor = { scope: 'tenant', organizationId: 1, userId: 88 };
    const restored = await fileStorageService.restoreFile({
      fileId: uploaded.file.id,
      actor,
      authorize: allowAll,
    });
    expect(restored.deletedAt).toBeNull();
    expect(mockOrganizations.get(1).logo_url).toBe(`/api/public/org-one-new/organization/logo?v=${uploaded.file.checksum.slice(0, 12)}`);
    expect(await organizationService.getOrganizationLogoFile(1)).not.toBeNull();

    // 6. Updating logoUrl to an external URL soft-deletes active managed logo and hides public endpoint
    await organizationService.updateOrganization(1, { logoUrl: 'https://cdn.example.org/brand.png' }, 99);
    expect(mockOrganizations.get(1).logo_url).toBe('https://cdn.example.org/brand.png');
    expect(mockStoredFilesRows.get(uploaded.file.id).deleted_at).not.toBeNull();
    expect(await organizationService.getOrganizationLogoFile(1)).toBeNull();
  });

  it('rejects restoring a file whose physical payload is missing and blocks restoring a variant while its parent is soft-deleted', async () => {
    const actor = { scope: 'tenant', organizationId: 1, userId: 50 };

    // Missing physical file blocks restore with 409 and keeps row soft-deleted
    const logo = await organizationService.uploadOrganizationLogo(
      1,
      { buffer: VALID_PNG, originalname: 'gone.png', mimetype: 'image/png' },
      50
    );
    const logoRow = mockStoredFilesRows.get(logo.file.id);
    await organizationService.deleteOrganizationLogo(1, 50);
    await fileStorageService.unlinkPhysicalFile(logoRow.storage_key);

    await expect(
      fileStorageService.restoreFile({ fileId: logo.file.id, actor, authorize: allowAll })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(mockStoredFilesRows.get(logo.file.id).deleted_at).not.toBeNull();
    expect(mockOrganizations.get(1).logo_url).toBeNull();

    // Private logo restoration does not expose logo_url publicly
    const privActor = { scope: 'tenant', organizationId: 2, userId: 50 };
    const privLogo = await fileStorageService.storeFile({
      actor: privActor,
      entity: { entityType: 'organization', entityId: 2, fieldName: 'logo' },
      isPublic: false,
      file: { buffer: VALID_PNG, originalFilename: 'priv.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    await fileStorageService.softDeleteFile({ fileId: privLogo.id, actor: privActor, authorize: allowAll });
    await fileStorageService.restoreFile({ fileId: privLogo.id, actor: privActor, authorize: allowAll });
    expect(mockOrganizations.get(2).logo_url).toBeNull();

    // Variant cannot be restored while its parent is soft-deleted
    const parent = await fileStorageService.storeFile({
      actor,
      entity: { entityType: 'evidence', entityId: 777, fieldName: 'documents' },
      file: { buffer: VALID_PNG, originalFilename: 'parent.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    const variant = await fileStorageService.storeFileVariant({
      parentFileId: parent.id,
      variantKind: 'thumbnail',
      actor,
      file: { buffer: VALID_WEBP, originalFilename: 'thumb.webp', declaredMimeType: 'image/webp' },
      authorize: allowAll,
    });
    await fileStorageService.softDeleteFile({ fileId: variant.id, actor, authorize: allowAll });
    await fileStorageService.softDeleteFile({ fileId: parent.id, actor, authorize: allowAll });

    await expect(
      fileStorageService.restoreFile({ fileId: variant.id, actor, authorize: allowAll })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(mockStoredFilesRows.get(variant.id).deleted_at).not.toBeNull();

    // Restoring parent first allows variant restoration
    await fileStorageService.restoreFile({ fileId: parent.id, actor, authorize: allowAll });
    const restoredVariant = await fileStorageService.restoreFile({ fileId: variant.id, actor, authorize: allowAll });
    expect(restoredVariant.deletedAt).toBeNull();
  });

  it('treats ENOENT idempotently, throws on genuine unlink failures, logs rollback cleanup failures while preserving the original error, and fails closed on incomplete reference counts', async () => {
    // 1. ENOENT is idempotent (returns false without throwing)
    expect(await fileStorageService.unlinkPhysicalFile('aa/does-not-exist-00000000000000000000000000000000.png')).toBe(false);

    // 2. Non-regular target (directory) throws instead of silently returning false
    const dirBucket = path.join(storageRoot, 'dd');
    const dirKey = 'dd/not-a-file.png';
    fs.mkdirSync(path.join(storageRoot, dirKey), { recursive: true });
    try {
      await expect(fileStorageService.unlinkPhysicalFile(dirKey)).rejects.toThrow(/non-regular/i);
    } finally {
      fs.rmSync(dirBucket, { recursive: true, force: true });
    }

    // 3. Rollback cleanup failure during storeFile logs structured retryable warning AND preserves original DB error
    const failingRollbackBackend = 'mock_rollback_throw';
    fileStorageService.registerStorageDriver(failingRollbackBackend, () => ({
      backendName: failingRollbackBackend,
      ensureReady: async () => storageRoot,
      write: async (buf, mime) => {
        const res = await fileStorageService.getStorageDriver('local').write(buf, mime);
        return { ...res, backendName: failingRollbackBackend };
      },
      read: async (k) => fileStorageService.getStorageDriver('local').read(k),
      resolveLocalPath: async (k) => fileStorageService.getStorageDriver('local').resolveLocalPath(k),
      exists: async (k) => fileStorageService.getStorageDriver('local').exists(k),
      remove: async () => {
        throw new Error('simulated rollback unlink error');
      },
    }));

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      forceNextCreateFail = true;
      await expect(
        fileStorageService.storeFile({
          actor: { scope: 'tenant', organizationId: 1, userId: 1 },
          entity: { entityType: 'evidence', entityId: 888, fieldName: 'documents' },
          file: { buffer: VALID_PNG, originalFilename: 'rb.png', declaredMimeType: 'image/png' },
          backendName: failingRollbackBackend,
          authorizeEntity: allowAll,
        })
      ).rejects.toThrow('simulated db create failure');

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(warnSpy.mock.calls[0][0]);
      expect(parsed).toMatchObject({
        event: 'stored_file_rollback_cleanup_failed',
        operation: 'create',
        fileId: null,
        organizationId: 1,
        storageBackend: failingRollbackBackend,
        retryable: true,
      });
    } finally {
      warnSpy.mockRestore();
    }

    // 4. Reference counting fails closed if complaint_attachments delegate is missing or returns invalid count
    const f = await fileStorageService.storeFile({
      actor: { scope: 'tenant', organizationId: 1, userId: 1 },
      entity: { entityType: 'evidence', entityId: 889, fieldName: 'documents' },
      file: { buffer: VALID_PNG, originalFilename: 'keep-me.png', declaredMimeType: 'image/png' },
      authorizeEntity: allowAll,
    });
    const fPath = fileStorageService.resolveStoragePath(f.storageKey);

    const brokenClient = {
      stored_files: { count: async () => 0 },
    };
    await expect(
      fileStorageService.getFileReferenceCount(f.storageKey, brokenClient, 'local')
    ).rejects.toThrow(/legacy complaint_attachments/i);
    await expect(
      fileStorageService.deletePhysicalFileIfUnreferenced(f.storageKey, brokenClient, {}, 'local')
    ).rejects.toThrow();
    expect(fs.existsSync(fPath)).toBe(true);

    const invalidCountClient = {
      stored_files: { count: async () => Number.NaN },
      complaint_attachments: { count: async () => 0 },
      $queryRaw: async () => [{ ref_count: -1 }],
    };
    await expect(
      fileStorageService.getFileReferenceCount(f.storageKey, invalidCountClient, 'local')
    ).rejects.toThrow(/valid stored_files reference count/i);
    await expect(
      fileStorageService.deletePhysicalFileIfUnreferenced(f.storageKey, invalidCountClient, {}, 'local')
    ).rejects.toThrow(/invalid count/i);
    expect(fs.existsSync(fPath)).toBe(true);

    // 5. Backend-scoped reference count distinguishes storage_backend
    expect((await fileStorageService.getFileReferenceCount(f.storageKey, mockPrisma, 'local')).totalCount).toBe(1);
    expect((await fileStorageService.getFileReferenceCount(f.storageKey, mockPrisma, 'other_backend')).totalCount).toBe(0);
  });

  it('allows slug-only update with no logo, and rejects with 409 when a first logo upload commits concurrently', async () => {
    // 1. Normal slug-only update with no logo and no concurrent upload succeeds
    const cleanRename = await organizationService.updateOrganization(1, { slug: 'org-one-clean' }, 77);
    expect(cleanRename.slug).toBe('org-one-clean');
    expect(cleanRename.logoUrl).toBeNull();
    expect(mockOrganizations.get(1).slug).toBe('org-one-clean');
    expect(mockOrganizations.get(1).logo_url).toBeNull();

    // 2. Concurrent first logo upload commits after lockActiveOrganizationLogoRows returns []
    //    and before organizations.update inside updateOrganization({ slug })
    const defaultFindUnique = mockPrisma.organizations.findUnique.getMockImplementation();
    let uploadedDuringRace = null;
    // Call 1 is the initial read in updateOrganization; call 2 is inside tx after lockActiveOrganizationLogoRows
    mockPrisma.organizations.findUnique
      .mockImplementationOnce(defaultFindUnique)
      .mockImplementationOnce(async (args) => {
        uploadedDuringRace = await organizationService.uploadOrganizationLogo(
          1,
          { buffer: VALID_PNG, originalname: 'first-race.png', mimetype: 'image/png' },
          88
        );
        return defaultFindUnique(args);
      });

    await expect(
      organizationService.updateOrganization(1, { slug: 'org-one-raced' }, 77)
    ).rejects.toMatchObject({ statusCode: 409 });

    // Slug change rolled back; concurrently uploaded logo and its URL stay consistent
    expect(uploadedDuringRace).not.toBeNull();
    expect(mockOrganizations.get(1).slug).toBe('org-one-clean');
    expect(mockOrganizations.get(1).logo_url).toBe(
      `/api/public/org-one-clean/organization/logo?v=${uploadedDuringRace.file.checksum.slice(0, 12)}`
    );
    expect(await organizationService.getOrganizationLogoFile(1)).not.toBeNull();
  });
});
