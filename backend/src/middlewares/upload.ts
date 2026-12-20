import multer from 'multer';
import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';
const fsPromises = fs.promises;
import ApiError from '../utils/ApiError';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  ALLOWED_IMAGE_MIME_TYPES,
  DEFAULT_MAX_ATTACHMENT_SIZE_BYTES,
  DEFAULT_MAX_LOGO_SIZE_BYTES,
  MIME_TO_EXTENSION,
  ensureStorageDirectoriesSync,
  hasValidFileSignature,
  resolveStoragePath,
} from '../utils/fileStorageCore';

const ALLOWED_MIME_TYPES: readonly string[] = ALLOWED_ATTACHMENT_MIME_TYPES;
const MAX_FILE_SIZE_BYTES = DEFAULT_MAX_ATTACHMENT_SIZE_BYTES;
const MAX_FILES = 3;

const TRACKED_UPLOAD_NAMES = Symbol('cfmsTrackedUploadNames');
const CLEANED_UPLOAD_NAMES = Symbol('cfmsCleanedUploadNames');
const CLEANED_REQUEST_UPLOADS = Symbol('cfmsCleanedRequestUploads');

type UploadRequest = {
  files?: unknown;
  [TRACKED_UPLOAD_NAMES]?: Set<string>;
  [CLEANED_REQUEST_UPLOADS]?: boolean;
};

const getOrCreateSet = (target: object, key: symbol): Set<string> => {
  const existing = (target as Record<symbol, unknown>)[key];
  if (existing instanceof Set) return existing as Set<string>;
  const created = new Set<string>();
  Object.defineProperty(target, key, { configurable: true, value: created });
  return created;
};

const cleanupStoredUploadNames = async (names: Iterable<string>, cleanedNames: Set<string>): Promise<void> => {
  const pendingNames = [...new Set(names)].filter((name) => {
    if (!name || cleanedNames.has(name)) return false;
    cleanedNames.add(name);
    return true;
  });

  await Promise.all(
    pendingNames.map((name) => {
      const storedPath = resolveStoredUploadPath(name);
      return storedPath ? fsPromises.unlink(storedPath).catch(() => undefined) : undefined;
    })
  );
};

export const cleanupUploadedFiles = async (files: unknown): Promise<void> => {
  if (!Array.isArray(files)) return;
  const cleanedNames = getOrCreateSet(files, CLEANED_UPLOAD_NAMES);
  const names = files.flatMap((file: any) => (typeof file?.filename === 'string' ? [file.filename] : []));
  await cleanupStoredUploadNames(names, cleanedNames);
};

export const cleanupRequestUploadedFiles = async (req: UploadRequest): Promise<void> => {
  if (req[CLEANED_REQUEST_UPLOADS]) return;
  req[CLEANED_REQUEST_UPLOADS] = true;

  const files = Array.isArray(req.files) ? req.files : [];
  const cleanedNames = getOrCreateSet(files, CLEANED_UPLOAD_NAMES);
  const trackedNames = req[TRACKED_UPLOAD_NAMES] || new Set<string>();
  const fileNames = files.flatMap((file: any) => (typeof file?.filename === 'string' ? [file.filename] : []));
  await cleanupStoredUploadNames([...trackedNames, ...fileNames], cleanedNames);
};

export const cleanupUploadedFilesOnError = (
  error: unknown,
  req: UploadRequest,
  res: unknown,
  next: (error?: unknown) => void
): void => {
  void cleanupRequestUploadedFiles(req).finally(() => next(error));
};

export const resolveStoredUploadPath = (storedFileName: string): string | null => {
  if (!storedFileName || storedFileName.includes('\0')) {
    return null;
  }
  return resolveStoragePath(storedFileName);
};

const storage = multer.diskStorage({
  destination: (req: any, file: any, cb: (error: Error | null, destination: string) => void) => {
    try {
      const uploadDirectory = ensureStorageDirectoriesSync();
      cb(null, uploadDirectory);
    } catch (err) {
      cb(err instanceof Error ? err : new Error(String(err)), '');
    }
  },
  filename: (req: any, file: { mimetype: string }, cb: (error: Error | null, filename: string) => void) => {
    const uniqueSuffix = crypto.randomBytes(16).toString('hex');
    const ext = MIME_TO_EXTENSION[file.mimetype] || '';
    const filename = `${Date.now()}-${uniqueSuffix}${ext}`;
    getOrCreateSet(req, TRACKED_UPLOAD_NAMES).add(filename);
    cb(null, filename);
  },
});

const fileFilter = (req: any, file: { mimetype: string }, cb: (error: Error | null, accept?: boolean) => void) => {
  if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
    return cb(new ApiError(422, 'نوع الملف غير مدعوم. الأنواع المسموحة: JPG, PNG, WEBP, PDF'));
  }
  cb(null, true);
};

export const validateUploadedFileSignatures = async (req: any, res: any, next: (error?: unknown) => void): Promise<void> => {
  const files = Array.isArray(req.files) ? req.files : [];
  try {
    const valid = await Promise.all(files.map(hasValidFileSignature));
    if (valid.every(Boolean)) {
      next();
      return;
    }
    await cleanupUploadedFiles(req.files);
    next(new ApiError(422, 'محتوى أحد الملفات لا يطابق نوعه المعلن'));
  } catch {
    await cleanupUploadedFiles(req.files);
    next(new ApiError(422, 'تعذر التحقق من محتوى الملفات المرفوعة'));
  }
};

export const organizationLogoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: DEFAULT_MAX_LOGO_SIZE_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'image/svg+xml' || !ALLOWED_IMAGE_MIME_TYPES.includes(file.mimetype as any)) {
      return cb(new ApiError(422, 'نوع شعار المؤسسة غير مدعوم. الأنواع المسموحة: JPEG, PNG, WEBP فقط'));
    }
    cb(null, true);
  },
});

const upload = multer({ storage, fileFilter, limits: { fileSize: MAX_FILE_SIZE_BYTES, files: MAX_FILES } });

export default upload;
