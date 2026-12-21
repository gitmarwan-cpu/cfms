import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ApiError from './ApiError';

const fsPromises = fs.promises;

/**
 * Approved platform-level entity types permitted to store metadata with
 * `organization_id = NULL`. Must stay aligned with the database CHECK constraint
 * `stored_files_scope_chk` in `prisma/migrations/20261219100000_add_centralized_stored_files`.
 */
export const PLATFORM_FILE_ENTITY_TYPES = Object.freeze(
  new Set<string>(['platform', 'platform_setting', 'platform_branding'])
);

export const ALLOWED_IMAGE_MIME_TYPES = Object.freeze([
  'image/jpeg',
  'image/png',
  'image/webp',
] as const);

export const ALLOWED_ATTACHMENT_MIME_TYPES = Object.freeze([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
] as const);

export const DEFAULT_MAX_LOGO_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB
export const DEFAULT_MAX_ATTACHMENT_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
export const DEFAULT_MAX_EVIDENCE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
export const DEFAULT_MAX_REPORT_SIZE_BYTES = 20 * 1024 * 1024; // 20 MB

export type FileCardinality = 'single' | 'multiple';
export type FileVariantKind = 'original' | 'thumbnail' | 'preview';

export interface FileEntityPreset {
  readonly entityType: string;
  readonly fieldName: string;
  readonly cardinality: FileCardinality;
  readonly allowedMimeTypes: readonly string[];
  readonly maxSizeBytes: number;
  readonly scope: 'tenant' | 'platform';
  readonly isPublicDefault: boolean;
}

/**
 * Reusable attachment policy presets for incremental adoption across CFMS modules.
 * Not every module is migrated in this phase; callers adopt these via `fileStorageService`.
 */
export const FILE_ENTITY_PRESETS = Object.freeze({
  organization_logo: Object.freeze<FileEntityPreset>({
    entityType: 'organization',
    fieldName: 'logo',
    cardinality: 'single',
    allowedMimeTypes: ALLOWED_IMAGE_MIME_TYPES,
    maxSizeBytes: DEFAULT_MAX_LOGO_SIZE_BYTES,
    scope: 'tenant',
    isPublicDefault: true,
  }),
  organization_branding: Object.freeze<FileEntityPreset>({
    entityType: 'organization',
    fieldName: 'branding',
    cardinality: 'multiple',
    allowedMimeTypes: ALLOWED_IMAGE_MIME_TYPES,
    maxSizeBytes: DEFAULT_MAX_LOGO_SIZE_BYTES,
    scope: 'tenant',
    isPublicDefault: true,
  }),
  user_avatar: Object.freeze<FileEntityPreset>({
    entityType: 'user',
    fieldName: 'avatar',
    cardinality: 'single',
    allowedMimeTypes: ALLOWED_IMAGE_MIME_TYPES,
    maxSizeBytes: DEFAULT_MAX_LOGO_SIZE_BYTES,
    scope: 'tenant',
    isPublicDefault: false,
  }),
  complaint_attachment: Object.freeze<FileEntityPreset>({
    entityType: 'complaint',
    fieldName: 'attachments',
    cardinality: 'multiple',
    allowedMimeTypes: ALLOWED_ATTACHMENT_MIME_TYPES,
    maxSizeBytes: DEFAULT_MAX_ATTACHMENT_SIZE_BYTES,
    scope: 'tenant',
    isPublicDefault: false,
  }),
  evidence_document: Object.freeze<FileEntityPreset>({
    entityType: 'evidence',
    fieldName: 'documents',
    cardinality: 'multiple',
    allowedMimeTypes: ALLOWED_ATTACHMENT_MIME_TYPES,
    maxSizeBytes: DEFAULT_MAX_EVIDENCE_SIZE_BYTES,
    scope: 'tenant',
    isPublicDefault: false,
  }),
  generated_report: Object.freeze<FileEntityPreset>({
    entityType: 'report',
    fieldName: 'export',
    cardinality: 'multiple',
    allowedMimeTypes: Object.freeze(['application/pdf'] as const),
    maxSizeBytes: DEFAULT_MAX_REPORT_SIZE_BYTES,
    scope: 'tenant',
    isPublicDefault: false,
  }),
  platform_asset: Object.freeze<FileEntityPreset>({
    entityType: 'platform_branding',
    fieldName: 'asset',
    cardinality: 'multiple',
    allowedMimeTypes: ALLOWED_ATTACHMENT_MIME_TYPES,
    maxSizeBytes: DEFAULT_MAX_ATTACHMENT_SIZE_BYTES,
    scope: 'platform',
    isPublicDefault: false,
  }),
});

export interface StorageDriverWriteResult {
  storageKey: string;
  checksum: string;
  fileSize: number;
  location: string;
  backendName: string;
}

/**
 * Portable binary storage driver contract supporting local filesystem storage
 * (development, external Linux hosting, Docker persistent volumes) and future
 * S3-compatible object storage without changing callers or DB metadata schema.
 */
export interface StorageDriver {
  readonly backendName: string;
  ensureReady(): Promise<string>;
  write(buffer: Buffer, mimeType: string): Promise<StorageDriverWriteResult>;
  read(storageKey: string): Promise<{ buffer: Buffer; size: number; filePath?: string }>;
  resolveLocalPath(storageKey: string): Promise<{ filePath: string; size: number } | null>;
  exists(storageKey: string): Promise<boolean>;
  remove(storageKey: string): Promise<boolean>;
}

export const MIME_TO_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
});

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SAFE_STORAGE_KEY_PATTERN = /^(?:[0-9a-f]{2}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;
const TEMP_DIR_NAME = '.tmp';
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const LEGACY_UPLOAD_DIR = path.join(process.cwd(), 'uploads');
const NOT_FOUND_MESSAGE = 'الملف غير موجود';
const STORAGE_UNAVAILABLE_MESSAGE = 'تعذر الوصول إلى نظام تخزين الملفات';

export interface FileValidationPolicy {
  allowedMimeTypes?: readonly string[];
  maxSizeBytes?: number;
}

export interface FileUploadInput {
  buffer: Buffer;
  originalFilename: string;
  declaredMimeType?: string | null;
}

export interface StorageOptions {
  storageRoot?: string;
  repoRoot?: string;
}

const normalizeForBoundaryCheck = (targetPath: string): string => {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

export const isPathInsideDirectory = (candidatePath: string, parentDirectory: string): boolean => {
  const normalizedCandidate = normalizeForBoundaryCheck(candidatePath);
  const normalizedParent = normalizeForBoundaryCheck(parentDirectory);
  const relative = path.relative(normalizedParent, normalizedCandidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

export const isPlatformEntityType = (entityType: string): boolean =>
  PLATFORM_FILE_ENTITY_TYPES.has(entityType);

const getDefaultExternalStorageRoot = (): string => {
  if (process.platform === 'win32') {
    const base =
      process.env.LOCALAPPDATA?.trim()
      || process.env.ProgramData?.trim()
      || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'CFMS', 'filestore');
  }
  return path.join(os.homedir(), '.local', 'share', 'cfms', 'filestore');
};

/**
 * Resolves the authoritative filestore root outside the repository.
 * In production (`NODE_ENV=production`), `CFMS_STORAGE_ROOT` MUST be explicitly
 * configured; silent fallbacks to `CFMS_UPLOAD_DIR` or default paths are rejected.
 * Outside production, precedence is: `options.storageRoot` -> `CFMS_STORAGE_ROOT`
 * -> deprecated `CFMS_UPLOAD_DIR` -> OS-specific external default.
 */
export const resolveStorageRoot = (options: StorageOptions = {}): string => {
  const explicitRoot = options.storageRoot?.trim() || process.env.CFMS_STORAGE_ROOT?.trim();
  if (!explicitRoot && process.env.NODE_ENV === 'production') {
    throw new Error('CFMS_STORAGE_ROOT is required in production');
  }

  const rawRoot =
    explicitRoot
    || process.env.CFMS_UPLOAD_DIR?.trim()
    || getDefaultExternalStorageRoot();

  if (rawRoot.includes('\0')) {
    throw new Error('CFMS_STORAGE_ROOT must not contain null bytes');
  }

  const resolvedRoot = path.resolve(rawRoot);
  const parsedRoot = path.parse(resolvedRoot).root;
  if (resolvedRoot === parsedRoot) {
    throw new Error('CFMS_STORAGE_ROOT must not point to the filesystem root');
  }

  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : REPO_ROOT;
  if (isPathInsideDirectory(resolvedRoot, repoRoot)) {
    throw new Error('CFMS_STORAGE_ROOT must be located outside the application repository');
  }

  return resolvedRoot;
};

export const ensureStorageDirectoriesSync = (options: StorageOptions = {}): string => {
  const root = resolveStorageRoot(options);
  const tempDir = path.join(root, TEMP_DIR_NAME);
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o750 });
    fs.mkdirSync(tempDir, { recursive: true, mode: 0o750 });
    fs.accessSync(root, fs.constants.R_OK | fs.constants.W_OK);
    fs.accessSync(tempDir, fs.constants.R_OK | fs.constants.W_OK);
    return root;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`${STORAGE_UNAVAILABLE_MESSAGE}: ${reason}`);
  }
};

export const ensureStorageDirectories = async (options: StorageOptions = {}): Promise<string> => {
  const root = resolveStorageRoot(options);
  const tempDir = path.join(root, TEMP_DIR_NAME);
  try {
    await fsPromises.mkdir(root, { recursive: true, mode: 0o750 });
    await fsPromises.mkdir(tempDir, { recursive: true, mode: 0o750 });
    await fsPromises.access(root, fs.constants.R_OK | fs.constants.W_OK);
    await fsPromises.access(tempDir, fs.constants.R_OK | fs.constants.W_OK);
    return root;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`${STORAGE_UNAVAILABLE_MESSAGE}: ${reason}`);
  }
};

export const validateStorageConfiguration = async (options: StorageOptions = {}): Promise<string> => {
  if (process.env.NODE_ENV === 'production' && !process.env.CFMS_STORAGE_ROOT?.trim()) {
    throw new Error('CFMS_STORAGE_ROOT is required in production');
  }
  return ensureStorageDirectories(options);
};

export const isSafeStorageKey = (storageKey: string): boolean => {
  if (!storageKey || typeof storageKey !== 'string') return false;
  if (storageKey.includes('\0') || storageKey.includes('\\') || storageKey.includes(':')) return false;
  if (storageKey.startsWith('/') || storageKey.includes('..')) return false;
  return SAFE_STORAGE_KEY_PATTERN.test(storageKey);
};

export const resolveStoragePath = (storageKey: string, options: StorageOptions = {}): string | null => {
  if (!isSafeStorageKey(storageKey)) return null;

  const root = resolveStorageRoot(options);
  const resolvedPath = path.resolve(root, storageKey);
  const relative = path.relative(root, resolvedPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return null;
  }
  return resolvedPath;
};

export const assertRegularFileWithinRoot = async (filePath: string, rootDir: string): Promise<number | null> => {
  try {
    const lstat = await fsPromises.lstat(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return null;

    const [realRoot, realTarget] = await Promise.all([
      fsPromises.realpath(rootDir),
      fsPromises.realpath(filePath),
    ]);
    if (!isPathInsideDirectory(realTarget, realRoot) || realTarget === realRoot) {
      return null;
    }
    return lstat.size;
  } catch {
    return null;
  }
};

/**
 * Resolves a physical path for a legacy `complaint_attachments` record.
 * Checks the centralized filestore first, then falls back read-only to the legacy
 * `uploads/` directory so pre-migration attachments continue to download safely.
 */
export const resolveReadableAttachmentPath = async (
  storedFileName: string,
  options: StorageOptions = {}
): Promise<string | null> => {
  if (!isSafeStorageKey(storedFileName)) return null;

  const primaryRoot = resolveStorageRoot(options);
  const primaryPath = resolveStoragePath(storedFileName, options);
  if (primaryPath) {
    const size = await assertRegularFileWithinRoot(primaryPath, primaryRoot);
    if (size !== null) return primaryPath;
  }

  // Read-only backward compatibility for pre-migration files in repo uploads/
  if (path.basename(storedFileName) === storedFileName && !isPathInsideDirectory(LEGACY_UPLOAD_DIR, primaryRoot)) {
    const legacyPath = path.resolve(LEGACY_UPLOAD_DIR, storedFileName);
    const relative = path.relative(LEGACY_UPLOAD_DIR, legacyPath);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      const size = await assertRegularFileWithinRoot(legacyPath, LEGACY_UPLOAD_DIR);
      if (size !== null) return legacyPath;
    }
  }

  return null;
};

export const generateStorageKey = (mimeType: string, sharded = true): string => {
  const ext = MIME_TO_EXTENSION[mimeType] || '';
  const token = crypto.randomBytes(24).toString('hex');
  if (!sharded) return `${token}${ext}`;
  const bucket = token.slice(0, 2);
  return `${bucket}/${token}${ext}`;
};

export const isSvgContent = (buffer: Buffer): boolean => {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('utf8').trimStart().toLowerCase();
  if (!sample) return false;
  if (sample.startsWith('<svg') || sample.startsWith('<!doctype svg')) return true;
  if (sample.startsWith('<?xml') && sample.includes('<svg')) return true;
  return false;
};

/**
 * Detects file MIME type from actual binary magic bytes (never trusts extensions
 * or client-provided Content-Type headers). Explicitly returns `null` for SVG.
 */
export const detectMimeTypeFromBuffer = (buffer: Buffer): string | null => {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
  if (isSvgContent(buffer)) return null;

  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    if (buffer.length >= 16 && buffer.subarray(12, 16).toString('ascii') !== 'IHDR') {
      return null;
    }
    return 'image/png';
  }
  if (
    buffer.length >= 12
    && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  return null;
};

export const hasValidFileSignature = async (file: { path: string; mimetype: string }): Promise<boolean> => {
  let fd: Awaited<ReturnType<typeof fsPromises.open>> | null = null;
  try {
    fd = await fsPromises.open(file.path, 'r');
    const sample = Buffer.alloc(4096);
    const { bytesRead } = await fd.read(sample, 0, sample.length, 0);
    const detected = detectMimeTypeFromBuffer(sample.subarray(0, bytesRead));
    return detected !== null && detected === file.mimetype;
  } finally {
    await fd?.close().catch(() => undefined);
  }
};

export const sanitizeOriginalFilename = (rawFilename: string | null | undefined): string => {
  if (!rawFilename || typeof rawFilename !== 'string') return 'file';
  const normalized = rawFilename
    .replace(/\0/g, '')
    .replace(/^.*[\\/]/, '')
    .replace(/[\x00-\x1f\x7f"';<>|`]/g, '_')
    .trim();
  const base = path.basename(normalized).trim();
  if (!base || base === '.' || base === '..') return 'file';
  return base.slice(0, 255);
};

export const computeSha256 = (buffer: Buffer): string =>
  crypto.createHash('sha256').update(buffer).digest('hex');

export const validateFileInput = (
  input: FileUploadInput,
  policy: FileValidationPolicy = {}
): {
  buffer: Buffer;
  mimeType: string;
  fileSize: number;
  checksum: string;
  originalFilename: string;
} => {
  const allowedMimeTypes = policy.allowedMimeTypes ?? ALLOWED_ATTACHMENT_MIME_TYPES;
  const maxSizeBytes = policy.maxSizeBytes ?? DEFAULT_MAX_ATTACHMENT_SIZE_BYTES;

  if (!Buffer.isBuffer(input.buffer) || input.buffer.length === 0) {
    throw new ApiError(422, 'الملف فارغ أو غير صالح');
  }
  if (input.buffer.length > maxSizeBytes) {
    const maxMb = Math.round((maxSizeBytes / (1024 * 1024)) * 10) / 10;
    throw new ApiError(413, `حجم الملف يتجاوز الحد الأقصى المسموح (${maxMb} ميجابايت)`);
  }

  const declared = typeof input.declaredMimeType === 'string'
    ? input.declaredMimeType.trim().toLowerCase()
    : '';

  if (declared === 'image/svg+xml' || isSvgContent(input.buffer)) {
    throw new ApiError(422, 'ملفات SVG غير مسموح بها لأسباب أمنية');
  }

  const detectedMimeType = detectMimeTypeFromBuffer(input.buffer);
  if (!detectedMimeType) {
    throw new ApiError(422, 'نوع محتوى الملف غير مدعوم أو غير صالح');
  }

  if (declared && declared !== 'application/octet-stream' && declared !== detectedMimeType) {
    throw new ApiError(422, 'محتوى الملف لا يطابق نوعه المعلن');
  }

  if (!allowedMimeTypes.includes(detectedMimeType)) {
    throw new ApiError(422, 'نوع الملف غير مسموح به لهذا الغرض');
  }

  return {
    buffer: input.buffer,
    mimeType: detectedMimeType,
    fileSize: input.buffer.length,
    checksum: computeSha256(input.buffer),
    originalFilename: sanitizeOriginalFilename(input.originalFilename),
  };
};

export const writeBinaryToStorage = async (
  buffer: Buffer,
  mimeType: string,
  options: StorageOptions = {}
): Promise<{ storageKey: string; filePath: string; checksum: string; fileSize: number }> => {
  const root = await ensureStorageDirectories(options);
  const storageKey = generateStorageKey(mimeType, true);
  const targetPath = resolveStoragePath(storageKey, { ...options, storageRoot: root });
  if (!targetPath) {
    throw new Error('Failed to generate safe storage path');
  }

  const tempPath = path.join(root, TEMP_DIR_NAME, `${crypto.randomBytes(16).toString('hex')}.tmp`);
  try {
    await fsPromises.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o750 });
    await fsPromises.writeFile(tempPath, buffer, { mode: 0o640, flag: 'wx' });
    const stat = await fsPromises.stat(tempPath);
    if (stat.size !== buffer.length) {
      throw new Error('Written file size mismatch');
    }
    await fsPromises.rename(tempPath, targetPath);
    return {
      storageKey,
      filePath: targetPath,
      checksum: computeSha256(buffer),
      fileSize: buffer.length,
    };
  } catch (err) {
    await fsPromises.unlink(tempPath).catch(() => undefined);
    throw err;
  }
};

export const readBinaryFromStorage = async (
  storageKey: string,
  options: StorageOptions = {}
): Promise<{ filePath: string; buffer: Buffer; size: number }> => {
  const root = resolveStorageRoot(options);
  const targetPath = resolveStoragePath(storageKey, { ...options, storageRoot: root });
  if (!targetPath) throw new ApiError(404, NOT_FOUND_MESSAGE);

  const size = await assertRegularFileWithinRoot(targetPath, root);
  if (size === null) throw new ApiError(404, NOT_FOUND_MESSAGE);

  const buffer = await fsPromises.readFile(targetPath);
  return { filePath: targetPath, buffer, size };
};

const isErrnoCode = (err: unknown, codes: ReadonlyArray<string>): boolean => {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && codes.includes(code);
};

/**
 * Safely unlinks a regular file inside the resolved storage root.
 * - Returns `true` if the file existed and was deleted.
 * - Returns `false` if the file was already absent (`ENOENT` / `ENOTDIR`) or the key is invalid.
 * - Throws on non-regular files (symlinks, directories), boundary escapes, and genuine I/O or permission errors.
 */
export const unlinkPhysicalFile = async (
  storageKey: string,
  options: StorageOptions = {}
): Promise<boolean> => {
  const root = resolveStorageRoot(options);
  const targetPath = resolveStoragePath(storageKey, { ...options, storageRoot: root });
  if (!targetPath) return false;

  let lstat: fs.Stats;
  try {
    lstat = await fsPromises.lstat(targetPath);
  } catch (err) {
    if (isErrnoCode(err, ['ENOENT', 'ENOTDIR'])) {
      return false;
    }
    throw err;
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error('Refusing to unlink non-regular file inside storage root');
  }

  const [realRoot, realTarget] = await Promise.all([
    fsPromises.realpath(root),
    fsPromises.realpath(targetPath),
  ]);
  if (!isPathInsideDirectory(realTarget, realRoot) || realTarget === realRoot) {
    throw new Error('Refusing to unlink file outside storage root');
  }

  try {
    await fsPromises.unlink(targetPath);
    return true;
  } catch (err) {
    if (isErrnoCode(err, ['ENOENT', 'ENOTDIR'])) {
      return false;
    }
    throw err;
  }
};

export const LOCAL_STORAGE_BACKEND = 'local';

export class LocalFilesystemStorageDriver implements StorageDriver {
  readonly backendName = LOCAL_STORAGE_BACKEND;
  private readonly options: StorageOptions;

  constructor(options: StorageOptions = {}) {
    this.options = options;
  }

  async ensureReady(): Promise<string> {
    return ensureStorageDirectories(this.options);
  }

  async write(buffer: Buffer, mimeType: string): Promise<StorageDriverWriteResult> {
    const written = await writeBinaryToStorage(buffer, mimeType, this.options);
    return {
      storageKey: written.storageKey,
      checksum: written.checksum,
      fileSize: written.fileSize,
      location: written.filePath,
      backendName: this.backendName,
    };
  }

  async read(storageKey: string): Promise<{ buffer: Buffer; size: number; filePath?: string }> {
    return readBinaryFromStorage(storageKey, this.options);
  }

  async resolveLocalPath(storageKey: string): Promise<{ filePath: string; size: number } | null> {
    const root = resolveStorageRoot(this.options);
    const targetPath = resolveStoragePath(storageKey, { ...this.options, storageRoot: root });
    if (!targetPath) return null;

    const size = await assertRegularFileWithinRoot(targetPath, root);
    if (size === null) return null;
    return { filePath: targetPath, size };
  }

  async exists(storageKey: string): Promise<boolean> {
    return (await this.resolveLocalPath(storageKey)) !== null;
  }

  async remove(storageKey: string): Promise<boolean> {
    return unlinkPhysicalFile(storageKey, this.options);
  }
}

type StorageDriverFactory = (options?: StorageOptions) => StorageDriver;

const storageDriverFactories = new Map<string, StorageDriverFactory>([
  [LOCAL_STORAGE_BACKEND, (options) => new LocalFilesystemStorageDriver(options)],
]);

export const registerStorageDriver = (backendName: string, factory: StorageDriverFactory): void => {
  const normalized = backendName.trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,32}$/.test(normalized)) {
    throw new Error(`Invalid storage backend name: ${backendName}`);
  }
  storageDriverFactories.set(normalized, factory);
};

export const resolveActiveStorageBackendName = (): string => {
  const configured = process.env.CFMS_STORAGE_BACKEND?.trim().toLowerCase();
  return configured || LOCAL_STORAGE_BACKEND;
};

/**
 * Resolves the configured `StorageDriver`. Fails closed if an unregistered
 * backend (such as unconfigured `s3`) is requested.
 */
export const getStorageDriver = (backendName?: string, options: StorageOptions = {}): StorageDriver => {
  const targetBackend = (backendName?.trim().toLowerCase() || resolveActiveStorageBackendName());
  const factory = storageDriverFactories.get(targetBackend);
  if (!factory) {
    throw new Error(`Storage backend '${targetBackend}' is not configured or registered`);
  }
  return factory(options);
};
