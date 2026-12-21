import path from 'node:path';
import type { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { getRlsContext } from '../utils/rlsContext';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  ALLOWED_IMAGE_MIME_TYPES,
  DEFAULT_MAX_ATTACHMENT_SIZE_BYTES,
  DEFAULT_MAX_EVIDENCE_SIZE_BYTES,
  DEFAULT_MAX_LOGO_SIZE_BYTES,
  DEFAULT_MAX_REPORT_SIZE_BYTES,
  FILE_ENTITY_PRESETS,
  LOCAL_STORAGE_BACKEND,
  MIME_TO_EXTENSION,
  PLATFORM_FILE_ENTITY_TYPES,
  assertRegularFileWithinRoot,
  computeSha256,
  detectMimeTypeFromBuffer,
  ensureStorageDirectories,
  ensureStorageDirectoriesSync,
  generateStorageKey,
  getStorageDriver,
  hasValidFileSignature,
  isPathInsideDirectory,
  isPlatformEntityType,
  isSafeStorageKey,
  isSvgContent,
  readBinaryFromStorage,
  registerStorageDriver,
  resolveActiveStorageBackendName,
  resolveReadableAttachmentPath,
  resolveStoragePath,
  resolveStorageRoot,
  sanitizeOriginalFilename,
  unlinkPhysicalFile,
  validateFileInput,
  validateStorageConfiguration,
  writeBinaryToStorage,
  type FileCardinality,
  type FileEntityPreset,
  type FileUploadInput,
  type FileValidationPolicy,
  type FileVariantKind,
  type StorageDriver,
  type StorageDriverWriteResult,
  type StorageOptions,
} from '../utils/fileStorageCore';

export {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  ALLOWED_IMAGE_MIME_TYPES,
  DEFAULT_MAX_ATTACHMENT_SIZE_BYTES,
  DEFAULT_MAX_EVIDENCE_SIZE_BYTES,
  DEFAULT_MAX_LOGO_SIZE_BYTES,
  DEFAULT_MAX_REPORT_SIZE_BYTES,
  FILE_ENTITY_PRESETS,
  LOCAL_STORAGE_BACKEND,
  MIME_TO_EXTENSION,
  PLATFORM_FILE_ENTITY_TYPES,
  assertRegularFileWithinRoot,
  computeSha256,
  detectMimeTypeFromBuffer,
  ensureStorageDirectories,
  ensureStorageDirectoriesSync,
  generateStorageKey,
  getStorageDriver,
  hasValidFileSignature,
  isPathInsideDirectory,
  isPlatformEntityType,
  isSafeStorageKey,
  isSvgContent,
  readBinaryFromStorage,
  registerStorageDriver,
  resolveActiveStorageBackendName,
  resolveReadableAttachmentPath,
  resolveStoragePath,
  resolveStorageRoot,
  sanitizeOriginalFilename,
  unlinkPhysicalFile,
  validateFileInput,
  validateStorageConfiguration,
  writeBinaryToStorage,
  type FileCardinality,
  type FileEntityPreset,
  type FileUploadInput,
  type FileValidationPolicy,
  type FileVariantKind,
  type StorageDriver,
  type StorageDriverWriteResult,
  type StorageOptions,
};

const SAFE_ENTITY_TOKEN_PATTERN = /^[a-z][a-z0-9_.-]{0,99}$/;
const VALID_VARIANT_KINDS = new Set<FileVariantKind>(['original', 'thumbnail', 'preview']);
const NOT_FOUND_MESSAGE = 'الملف غير موجود';
const FORBIDDEN_MESSAGE = 'لا تملك صلاحية الوصول إلى هذا الملف';

type DbClient = typeof prisma | Prisma.TransactionClient;

export type FileActorContext =
  | {
      scope: 'tenant';
      organizationId: number;
      userId: number | null;
      isSystem?: boolean;
    }
  | {
      scope: 'platform';
      userId: number | null;
      isSystem?: boolean;
      hasPlatformPermission: boolean;
    };

export interface FileEntityRef {
  entityType: string;
  entityId: number | null;
  fieldName: string;
}

export type FileEntityAuthorizationAction =
  | 'create'
  | 'replace'
  | 'list'
  | 'read'
  | 'update'
  | 'soft_delete'
  | 'restore'
  | 'delete'
  | 'purge'
  | 'create_variant'
  | 'list_variants';

export interface FileEntityAuthorizationContext {
  organizationId: number | null;
  entityType: string;
  entityId: number | null;
  fieldName: string;
  isPublic: boolean;
  action: FileEntityAuthorizationAction;
}

export type FileEntityAuthorizer = (
  entity: FileEntityAuthorizationContext,
  actor: FileActorContext
) => boolean | Promise<boolean>;

export type FileResourceAuthorizer = (
  metadata: StoredFileMetadata,
  actor: FileActorContext
) => boolean | Promise<boolean>;

export interface StoredFileMetadata {
  id: number;
  organizationId: number | null;
  entityType: string;
  entityId: number | null;
  fieldName: string;
  cardinality: FileCardinality;
  storageBackend: string;
  storageKey: string;
  checksum: string;
  mimeType: string;
  fileSize: number;
  originalFilename: string;
  isPublic: boolean;
  parentFileId: number | null;
  variantKind: FileVariantKind | null;
  deletedAt: Date | null;
  deletedUid: number | null;
  createDate: Date;
  writeDate: Date;
  createUid: number | null;
  writeUid: number | null;
}

export interface FileReferenceCount {
  storedFilesCount: number;
  activeStoredFilesCount: number;
  legacyAttachmentsCount: number;
  totalCount: number;
}

const STORED_FILE_SELECT = {
  id: true,
  organization_id: true,
  entity_type: true,
  entity_id: true,
  field_name: true,
  cardinality: true,
  storage_backend: true,
  storage_key: true,
  checksum: true,
  mime_type: true,
  file_size: true,
  original_filename: true,
  is_public: true,
  parent_file_id: true,
  variant_kind: true,
  deleted_at: true,
  deleted_uid: true,
  create_date: true,
  write_date: true,
  create_uid: true,
  write_uid: true,
} as const;

type StoredFileRow = Prisma.stored_filesGetPayload<{ select: typeof STORED_FILE_SELECT }>;

const mapStoredFile = (row: StoredFileRow): StoredFileMetadata => ({
  id: row.id,
  organizationId: row.organization_id,
  entityType: row.entity_type,
  entityId: row.entity_id,
  fieldName: row.field_name,
  cardinality: (row.cardinality === 'single' ? 'single' : 'multiple'),
  storageBackend: row.storage_backend,
  storageKey: row.storage_key,
  checksum: row.checksum,
  mimeType: row.mime_type,
  fileSize: row.file_size,
  originalFilename: row.original_filename,
  isPublic: Boolean(row.is_public),
  parentFileId: row.parent_file_id ?? null,
  variantKind: (row.variant_kind as FileVariantKind | null) ?? null,
  deletedAt: row.deleted_at ?? null,
  deletedUid: row.deleted_uid ?? null,
  createDate: row.create_date,
  writeDate: row.write_date,
  createUid: row.create_uid,
  writeUid: row.write_uid,
});

const toPositiveInteger = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
};

const assertMatchingRlsContext = (
  actor: FileActorContext,
  organizationId: number | null
): void => {
  const activeContext = getRlsContext();
  if (!activeContext) return;
  if (actor.scope === 'tenant') {
    if (activeContext.mode !== 'tenant' || activeContext.organizationId !== organizationId) {
      throw new ApiError(403, FORBIDDEN_MESSAGE);
    }
    return;
  }
  if (actor.scope === 'platform' && activeContext.mode !== 'platform_admin') {
    throw new ApiError(403, FORBIDDEN_MESSAGE);
  }
};

const validateActorAndResolveScope = (
  actor: FileActorContext,
  entity: FileEntityRef,
  requestedOrganizationId?: number | null
): { organizationId: number | null; actorUserId: number | null } => {
  if (!SAFE_ENTITY_TOKEN_PATTERN.test(entity.entityType)) {
    throw new ApiError(422, 'نوع الكيان المرتبط بالملف غير صالح');
  }
  if (!SAFE_ENTITY_TOKEN_PATTERN.test(entity.fieldName)) {
    throw new ApiError(422, 'اسم الحقل المرتبط بالملف غير صالح');
  }
  if (entity.entityId !== null && toPositiveInteger(entity.entityId) === null) {
    throw new ApiError(422, 'معرّف الكيان المرتبط بالملف غير صالح');
  }

  let actorUserId: number | null = null;
  if (actor.userId !== null && actor.userId !== undefined) {
    const parsedUserId = toPositiveInteger(actor.userId);
    if (!parsedUserId) {
      throw new ApiError(401, 'معرّف المستخدم المنفّذ غير صالح');
    }
    actorUserId = parsedUserId;
  }

  if (actor.scope === 'tenant') {
    const tenantOrgId = toPositiveInteger(actor.organizationId);
    if (!tenantOrgId) {
      throw new ApiError(403, 'سياق المؤسسة الفعالة غير صالح');
    }
    if (isPlatformEntityType(entity.entityType)) {
      throw new ApiError(403, FORBIDDEN_MESSAGE);
    }
    if (requestedOrganizationId !== undefined && requestedOrganizationId !== tenantOrgId) {
      throw new ApiError(403, FORBIDDEN_MESSAGE);
    }
    assertMatchingRlsContext(actor, tenantOrgId);
    return { organizationId: tenantOrgId, actorUserId };
  }

  if (actor.scope === 'platform') {
    if (!actor.hasPlatformPermission) {
      throw new ApiError(403, FORBIDDEN_MESSAGE);
    }
    if (requestedOrganizationId !== undefined && requestedOrganizationId !== null) {
      throw new ApiError(403, 'ملفات المنصة لا تقبل ربطها بمؤسسة دون سياق المؤسسة');
    }
    if (!isPlatformEntityType(entity.entityType)) {
      throw new ApiError(422, 'هذا النوع من الكيانات لا يدعم الملفات على مستوى المنصة');
    }
    assertMatchingRlsContext(actor, null);
    return { organizationId: null, actorUserId };
  }

  throw new ApiError(403, FORBIDDEN_MESSAGE);
};

const buildTenantOrPlatformWhere = (
  fileId: number,
  actor: FileActorContext,
  expectedEntity?: Partial<FileEntityRef>,
  options: { includeDeleted?: boolean } = {}
): Prisma.stored_filesWhereInput => {
  const parsedFileId = toPositiveInteger(fileId);
  if (!parsedFileId) throw new ApiError(404, NOT_FOUND_MESSAGE);

  const where: Prisma.stored_filesWhereInput = { id: parsedFileId };
  if (!options.includeDeleted) {
    where.deleted_at = null;
  }

  if (actor.scope === 'tenant') {
    const tenantOrgId = toPositiveInteger(actor.organizationId);
    if (!tenantOrgId) throw new ApiError(403, FORBIDDEN_MESSAGE);
    assertMatchingRlsContext(actor, tenantOrgId);
    where.organization_id = tenantOrgId;
  } else if (actor.scope === 'platform') {
    if (!actor.hasPlatformPermission) throw new ApiError(403, FORBIDDEN_MESSAGE);
    assertMatchingRlsContext(actor, null);
    where.organization_id = null;
  } else {
    throw new ApiError(403, FORBIDDEN_MESSAGE);
  }

  if (expectedEntity?.entityType !== undefined) {
    where.entity_type = expectedEntity.entityType;
  }
  if (expectedEntity?.entityId !== undefined) {
    where.entity_id = expectedEntity.entityId;
  }
  if (expectedEntity?.fieldName !== undefined) {
    where.field_name = expectedEntity.fieldName;
  }

  return where;
};

const isOrganizationLogoEntity = (entity: Pick<FileEntityRef, 'entityType' | 'fieldName'>): boolean =>
  entity.entityType === FILE_ENTITY_PRESETS.organization_logo.entityType
  && entity.fieldName === FILE_ENTITY_PRESETS.organization_logo.fieldName;

const isPublicOrganizationLogoMetadata = (
  metadata: StoredFileMetadata,
  expectedOrganizationId?: number
): boolean =>
  isOrganizationLogoEntity(metadata)
  && metadata.isPublic === true
  && metadata.organizationId !== null
  && metadata.entityId === metadata.organizationId
  && metadata.parentFileId === null
  && metadata.deletedAt === null
  && (expectedOrganizationId === undefined || metadata.organizationId === expectedOrganizationId);

const resolveEffectiveCardinality = (
  entity: Pick<FileEntityRef, 'entityType' | 'fieldName'>,
  requested?: FileCardinality
): FileCardinality => {
  if (isOrganizationLogoEntity(entity)) {
    if (requested === 'multiple') {
      throw new ApiError(422, 'شعار المؤسسة يدعم ملفاً نشطاً واحداً فقط');
    }
    return 'single';
  }
  return requested ?? 'multiple';
};

const isUniqueConstraintError = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: unknown; meta?: { code?: unknown }; cause?: { code?: unknown } };
  return candidate.code === 'P2002'
    || candidate.code === '23505'
    || candidate.meta?.code === '23505'
    || candidate.cause?.code === '23505';
};

const isForeignKeyConstraintError = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: unknown; meta?: { code?: unknown }; cause?: { code?: unknown } };
  return candidate.code === 'P2003'
    || candidate.code === '23503'
    || candidate.meta?.code === '23503'
    || candidate.cause?.code === '23503';
};

const SINGLE_CARDINALITY_CONFLICT_MESSAGE = 'يوجد ملف نشط بالفعل لهذا الحقل ولا يمكن إنشاء ملف مكرر';
const RESTORE_CONFLICT_MESSAGE = 'لا يمكن استعادة الملف لوجود ملف نشط آخر مرتبط بنفس الحقل';
const PARENT_HAS_VARIANTS_MESSAGE = 'لا يمكن الحذف النهائي للملف قبل حذف جميع النسخ المشتقة المرتبطة به';

const ACTIVE_FILE_PURGE_CONFLICT_MESSAGE = 'لا يمكن الحذف النهائي لملف نشط؛ يجب حذفه منطقياً أولاً';
const RESTORE_MISSING_PAYLOAD_MESSAGE = 'لا يمكن استعادة الملف لأن محتواه الفعلي غير موجود';
const RESTORE_STORAGE_UNAVAILABLE_MESSAGE = 'تعذر التحقق من وجود محتوى الملف في نظام التخزين';
const RESTORE_PARENT_UNAVAILABLE_MESSAGE = 'لا يمكن استعادة النسخة المشتقة لأن الملف الأصلي محذوف أو غير متاح';
const INTERNAL_ORG_LOGO_PATH_PATTERN = /^\/api\/public\/([a-z0-9]+(?:-[a-z0-9]+)*)\/organization\/logo(?:\?v=([a-zA-Z0-9_-]+))?$/;

const buildManagedLogoUrl = (slug: string, checksum: string): string =>
  `/api/public/${slug}/organization/logo?v=${checksum.slice(0, 12)}`;

const lockStoredFileRow = async (
  tx: Prisma.TransactionClient,
  fileId: number
): Promise<boolean> => {
  const rows = await tx.$queryRaw<Array<{ id: number }>>`
    SELECT id FROM stored_files WHERE id = ${fileId} FOR UPDATE
  `;
  return Array.isArray(rows) && rows.length > 0;
};

const lockParentStoredFileShared = async (
  tx: Prisma.TransactionClient,
  parentFileId: number
): Promise<boolean> => {
  const rows = await tx.$queryRaw<Array<{ id: number }>>`
    SELECT id FROM stored_files WHERE id = ${parentFileId} FOR SHARE
  `;
  return Array.isArray(rows) && rows.length > 0;
};

const readLockedStoredFile = async (
  tx: Prisma.TransactionClient,
  fileId: number,
  actor: FileActorContext,
  expectedEntity?: Partial<FileEntityRef>,
  options: { includeDeleted?: boolean } = {}
): Promise<StoredFileMetadata | null> => {
  const locked = await lockStoredFileRow(tx, fileId);
  if (!locked) return null;

  const where = buildTenantOrPlatformWhere(fileId, actor, expectedEntity, options);
  const row = await tx.stored_files.findFirst({ where, select: STORED_FILE_SELECT });
  return row ? mapStoredFile(row) : null;
};

export type PostCommitCleanupFailureHandler = (details: {
  operation: 'replace' | 'delete' | 'purge';
  fileId: number;
  organizationId: number | null;
  storageBackend: string;
  storageKey: string;
  error: unknown;
}) => Promise<boolean>;

let postCommitCleanupFailureHandler: PostCommitCleanupFailureHandler | null = null;

/**
 * Registers an optional handler (e.g. backed by `PostgresCleanupJobQueue`) to
 * durably enqueue failed post-commit physical cleanups without introducing a
 * circular dependency between `fileStorageService` and `storageGovernanceService`.
 */
export const setPostCommitCleanupFailureHandler = (
  handler: PostCommitCleanupFailureHandler | null
): void => {
  postCommitCleanupFailureHandler = handler;
};

const logStorageCleanupFailure = (details: {
  event: 'stored_file_post_commit_cleanup_failed' | 'stored_file_rollback_cleanup_failed';
  operation: 'create' | 'replace' | 'delete' | 'purge';
  fileId: number | null;
  organizationId: number | null;
  storageBackend: string;
  storageKey: string;
  error: unknown;
  queuedForRetry?: boolean;
}): void => {
  console.warn(
    JSON.stringify({
      event: details.event,
      operation: details.operation,
      fileId: details.fileId,
      organizationId: details.organizationId,
      storageBackend: details.storageBackend,
      storageKey: details.storageKey,
      error: details.error instanceof Error ? details.error.message : String(details.error),
      ...(details.queuedForRetry !== undefined ? { queuedForRetry: details.queuedForRetry } : {}),
      retryable: true,
    })
  );
};

const cleanupPhysicalFileAfterCommit = async (context: {
  operation: 'replace' | 'delete' | 'purge';
  fileId: number;
  organizationId: number | null;
  storageKey: string;
  storageBackend: string;
  storageOptions?: StorageOptions;
}): Promise<boolean> => {
  try {
    return await deletePhysicalFileIfUnreferenced(
      context.storageKey,
      prisma,
      context.storageOptions,
      context.storageBackend
    );
  } catch (err) {
    let queuedForRetry = false;
    if (postCommitCleanupFailureHandler) {
      try {
        queuedForRetry = await postCommitCleanupFailureHandler({
          operation: context.operation,
          fileId: context.fileId,
          organizationId: context.organizationId,
          storageBackend: context.storageBackend,
          storageKey: context.storageKey,
          error: err,
        });
      } catch {
        queuedForRetry = false;
      }
    }
    logStorageCleanupFailure({
      event: 'stored_file_post_commit_cleanup_failed',
      operation: context.operation,
      fileId: context.fileId,
      organizationId: context.organizationId,
      storageBackend: context.storageBackend,
      storageKey: context.storageKey,
      error: err,
      queuedForRetry,
    });
    return false;
  }
};

/**
 * Clears `organizations.logo_url` inside the caller's transaction ONLY when it
 * currently holds a managed internal logo path (never wipes explicit external URLs).
 */
const clearManagedOrganizationLogoUrlIfInternal = async (
  tx: Prisma.TransactionClient,
  organizationId: number,
  actorUserId: number | null
): Promise<void> => {
  const org = await tx.organizations.findUnique({
    where: { id: organizationId },
    select: { id: true, slug: true, logo_url: true },
  });
  if (!org || typeof org.logo_url !== 'string') return;
  if (!INTERNAL_ORG_LOGO_PATH_PATTERN.test(org.logo_url)) return;

  await tx.organizations.update({
    where: { id: organizationId },
    data: {
      logo_url: null,
      write_date: new Date(),
      write_uid: actorUserId,
    },
  });
};

const enforceEntityAuthorizer = async (
  context: FileEntityAuthorizationContext,
  actor: FileActorContext,
  authorizeEntity?: FileEntityAuthorizer
): Promise<void> => {
  if (typeof authorizeEntity !== 'function') {
    throw new ApiError(403, FORBIDDEN_MESSAGE);
  }
  const allowed = await authorizeEntity(context, actor);
  if (!allowed) {
    throw new ApiError(403, FORBIDDEN_MESSAGE);
  }
};

const enforceResourceAuthorizer = async (
  metadata: StoredFileMetadata,
  actor: FileActorContext,
  authorize?: FileResourceAuthorizer
): Promise<void> => {
  if (typeof authorize !== 'function') {
    throw new ApiError(403, FORBIDDEN_MESSAGE);
  }
  const allowed = await authorize(metadata, actor);
  if (!allowed) {
    throw new ApiError(404, NOT_FOUND_MESSAGE);
  }
};

const isValidNonNegativeCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Counts references to `storageKey` (optionally scoped to `backendName`) visible
 * to the supplied Prisma client / RLS context across both active and soft-deleted
 * `stored_files` rows and legacy `complaint_attachments`.
 *
 * Security / RLS note: Because runtime role `cfms_app` is `NOBYPASSRLS`, calling
 * this inside a tenant or platform_admin RLS context only sees rows visible to
 * that context (it is NOT a global cross-tenant count). Cross-tenant collisions
 * are avoided by 192-bit random storage keys. A true global aggregate count
 * requires a separate approved `SECURITY DEFINER` database migration.
 */
export const getFileReferenceCount = async (
  storageKey: string,
  client: DbClient = prisma,
  backendName?: string
): Promise<FileReferenceCount> => {
  const normalizedBackend = backendName?.trim().toLowerCase() || undefined;
  const storedFilesWhere: Prisma.stored_filesWhereInput = {
    storage_key: storageKey,
    ...(normalizedBackend ? { storage_backend: normalizedBackend } : {}),
  };

  const storedFilesCount = await client.stored_files.count({ where: storedFilesWhere });
  const activeStoredFilesCount = await client.stored_files.count({
    where: { ...storedFilesWhere, deleted_at: null },
  });

  if (!isValidNonNegativeCount(storedFilesCount) || !isValidNonNegativeCount(activeStoredFilesCount)) {
    throw new Error('Unable to establish valid stored_files reference count');
  }

  const attachmentClient = (client as any).complaint_attachments;
  if (!attachmentClient || typeof attachmentClient.count !== 'function') {
    throw new Error('Unable to establish legacy complaint_attachments reference count');
  }

  const bareName = path.basename(storageKey);
  const candidates = bareName !== storageKey ? [storageKey, bareName] : [storageKey];
  const legacyAttachmentsCount = await attachmentClient.count({
    where: { stored_file_name: { in: candidates } },
  });
  if (!isValidNonNegativeCount(legacyAttachmentsCount)) {
    throw new Error('Unable to establish valid legacy complaint_attachments reference count');
  }

  return {
    storedFilesCount,
    activeStoredFilesCount,
    legacyAttachmentsCount,
    totalCount: storedFilesCount + legacyAttachmentsCount,
  };
};

export const isStorageKeyReferenced = async (
  storageKey: string,
  client: DbClient = prisma,
  backendName?: string
): Promise<boolean> => {
  const counts = await getFileReferenceCount(storageKey, client, backendName);
  return counts.totalCount > 0;
};

/**
 * Invokes the narrow SECURITY DEFINER PostgreSQL function
 * `public.cfms_count_storage_key_references(p_storage_backend, p_storage_key)`
 * to obtain a global aggregate reference count across all organizations and
 * legacy `complaint_attachments` without exposing cross-tenant rows or metadata.
 *
 * Fails closed by throwing whenever the function is unavailable, unauthorized,
 * or returns a non-integer / negative value.
 */
export const getGlobalStorageKeyReferenceCount = async (
  params: { storageBackend: string; storageKey: string },
  client: DbClient = prisma
): Promise<number> => {
  const backend = params.storageBackend?.trim().toLowerCase() ?? '';
  const storageKey = params.storageKey?.trim() ?? '';
  if (!/^[a-z0-9_-]{1,32}$/.test(backend)) {
    throw new Error(`Invalid storage backend identifier: ${backend}`);
  }
  if (!isSafeStorageKey(storageKey)) {
    throw new Error('Invalid or unsafe storage key for global reference check');
  }

  const rows = await client.$queryRaw<Array<{ ref_count: number | bigint | string }>>`
    SELECT public.cfms_count_storage_key_references(${backend}::text, ${storageKey}::text) AS ref_count
  `;
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error('Global reference verification returned unexpected result shape');
  }
  const raw = rows[0].ref_count;
  const parsed = typeof raw === 'bigint' ? Number(raw) : typeof raw === 'string' ? Number(raw) : raw;
  if (!isValidNonNegativeCount(parsed)) {
    throw new Error('Global reference verification returned invalid count');
  }
  return parsed;
};

/**
 * Deletes a physical file ONLY after verifying zero global references via
 * `public.cfms_count_storage_key_references` (cross-tenant + legacy attachments).
 * Fails closed: throws if the key/backend is invalid, RLS context is missing, or
 * global verification fails — never deletes when reference safety is uncertain.
 */
export const deletePhysicalFileIfUnreferenced = async (
  storageKey: string,
  client: DbClient = prisma,
  options: StorageOptions = {},
  backendName?: string
): Promise<boolean> => {
  if (!isSafeStorageKey(storageKey)) return false;
  const resolvedBackend = backendName?.trim().toLowerCase() || resolveActiveStorageBackendName();
  const globalRefCount = await getGlobalStorageKeyReferenceCount(
    { storageBackend: resolvedBackend, storageKey },
    client
  );
  if (globalRefCount > 0) return false;
  const driver = getStorageDriver(resolvedBackend, options);
  return driver.remove(storageKey);
};

const storeFileInternal = async (params: {
  actor: FileActorContext;
  entity: FileEntityRef;
  file: FileUploadInput;
  cardinality: FileCardinality;
  organizationId: number | null;
  actorUserId: number | null;
  policy?: FileValidationPolicy;
  isPublic?: boolean;
  parentFileId?: number | null;
  variantKind?: FileVariantKind | null;
  backendName?: string;
  storageOptions?: StorageOptions;
  onBeforeCommit?: (tx: Prisma.TransactionClient, created: StoredFileMetadata) => Promise<void>;
}): Promise<StoredFileMetadata> => {
  const validated = validateFileInput(params.file, params.policy);
  const driver = getStorageDriver(params.backendName, params.storageOptions);
  const written = await driver.write(validated.buffer, validated.mimeType);

  try {
    const created = await prisma.$transaction(async (tx) => {
      const now = new Date();
      const row = await tx.stored_files.create({
        data: {
          organization_id: params.organizationId,
          entity_type: params.entity.entityType,
          entity_id: params.entity.entityId,
          field_name: params.entity.fieldName,
          cardinality: params.cardinality,
          storage_backend: written.backendName,
          storage_key: written.storageKey,
          checksum: written.checksum,
          mime_type: validated.mimeType,
          file_size: written.fileSize,
          original_filename: validated.originalFilename,
          is_public: Boolean(params.isPublic),
          parent_file_id: params.parentFileId ?? null,
          variant_kind: params.variantKind ?? null,
          create_date: now,
          write_date: now,
          create_uid: params.actorUserId,
          write_uid: params.actorUserId,
        },
        select: STORED_FILE_SELECT,
      });
      const mapped = mapStoredFile(row);
      if (params.onBeforeCommit) {
        await params.onBeforeCommit(tx, mapped);
      }
      return mapped;
    });
    return created;
  } catch (err) {
    await driver.remove(written.storageKey).catch((cleanupErr) => {
      logStorageCleanupFailure({
        event: 'stored_file_rollback_cleanup_failed',
        operation: 'create',
        fileId: null,
        organizationId: params.organizationId,
        storageBackend: written.backendName,
        storageKey: written.storageKey,
        error: cleanupErr,
      });
    });
    if (isUniqueConstraintError(err) && params.cardinality === 'single') {
      throw new ApiError(409, SINGLE_CARDINALITY_CONFLICT_MESSAGE);
    }
    throw err;
  }
};

export const storeFile = async (params: {
  actor: FileActorContext;
  entity: FileEntityRef;
  file: FileUploadInput;
  cardinality?: FileCardinality;
  organizationId?: number | null;
  policy?: FileValidationPolicy;
  isPublic?: boolean;
  parentFileId?: number | null;
  variantKind?: FileVariantKind | null;
  backendName?: string;
  storageOptions?: StorageOptions;
  authorizeEntity?: FileEntityAuthorizer;
  onBeforeCommit?: (tx: Prisma.TransactionClient, created: StoredFileMetadata) => Promise<void>;
}): Promise<StoredFileMetadata> => {
  const { organizationId, actorUserId } = validateActorAndResolveScope(
    params.actor,
    params.entity,
    params.organizationId
  );

  if (params.variantKind !== undefined && params.variantKind !== null && !VALID_VARIANT_KINDS.has(params.variantKind)) {
    throw new ApiError(422, 'نوع النسخة المشتقة للملف غير صالح');
  }

  const cardinality = params.parentFileId
    ? 'multiple'
    : resolveEffectiveCardinality(params.entity, params.cardinality);

  await enforceEntityAuthorizer(
    {
      organizationId,
      entityType: params.entity.entityType,
      entityId: params.entity.entityId,
      fieldName: params.entity.fieldName,
      isPublic: Boolean(params.isPublic),
      action: params.parentFileId ? 'create_variant' : 'create',
    },
    params.actor,
    params.authorizeEntity
  );

  return storeFileInternal({
    actor: params.actor,
    entity: params.entity,
    file: params.file,
    cardinality,
    organizationId,
    actorUserId,
    policy: params.policy,
    isPublic: params.isPublic,
    parentFileId: params.parentFileId,
    variantKind: params.variantKind,
    backendName: params.backendName,
    storageOptions: params.storageOptions,
    onBeforeCommit: params.onBeforeCommit,
  });
};

/**
 * High-level reusable entry point supporting both single-file fields (e.g.
 * organization logo, user avatar) and multi-attachment fields (e.g. complaint
 * attachments, evidence documents, generated reports).
 */
export const storeEntityFile = async (params: {
  actor: FileActorContext;
  entity: FileEntityRef;
  file: FileUploadInput;
  cardinality?: FileCardinality;
  organizationId?: number | null;
  policy?: FileValidationPolicy;
  isPublic?: boolean;
  backendName?: string;
  storageOptions?: StorageOptions;
  authorizeEntity?: FileEntityAuthorizer;
  authorize?: FileResourceAuthorizer;
  onBeforeCommit?: (tx: Prisma.TransactionClient, saved: StoredFileMetadata, previous: StoredFileMetadata | null) => Promise<void>;
}): Promise<StoredFileMetadata> => {
  const { organizationId, actorUserId } = validateActorAndResolveScope(
    params.actor,
    params.entity,
    params.organizationId
  );
  const cardinality = resolveEffectiveCardinality(params.entity, params.cardinality);

  await enforceEntityAuthorizer(
    {
      organizationId,
      entityType: params.entity.entityType,
      entityId: params.entity.entityId,
      fieldName: params.entity.fieldName,
      isPublic: Boolean(params.isPublic),
      action: 'create',
    },
    params.actor,
    params.authorizeEntity
  );

  if (cardinality === 'single') {
    const existing = await prisma.stored_files.findFirst({
      where: {
        organization_id: organizationId,
        entity_type: params.entity.entityType,
        entity_id: params.entity.entityId,
        field_name: params.entity.fieldName,
        deleted_at: null,
        parent_file_id: null,
      },
      orderBy: [{ write_date: 'desc' }, { id: 'desc' }],
      select: STORED_FILE_SELECT,
    });
    if (existing) {
      const replaceAuthorizer: FileResourceAuthorizer = params.authorize
        ? params.authorize
        : (metadata, actor) =>
            params.authorizeEntity!(
              {
                organizationId: metadata.organizationId,
                entityType: metadata.entityType,
                entityId: metadata.entityId,
                fieldName: metadata.fieldName,
                isPublic: metadata.isPublic,
                action: 'replace',
              },
              actor
            );

      return replaceFile({
        existingFileId: existing.id,
        actor: params.actor,
        file: params.file,
        expectedEntity: params.entity,
        policy: params.policy,
        isPublic: params.isPublic,
        backendName: params.backendName,
        storageOptions: params.storageOptions,
        authorize: replaceAuthorizer,
        onBeforeCommit: params.onBeforeCommit,
      });
    }
  }

  return storeFileInternal({
    actor: params.actor,
    entity: params.entity,
    file: params.file,
    cardinality,
    organizationId,
    actorUserId,
    policy: params.policy,
    isPublic: params.isPublic,
    backendName: params.backendName,
    storageOptions: params.storageOptions,
    onBeforeCommit: params.onBeforeCommit
      ? async (tx, created) => params.onBeforeCommit!(tx, created, null)
      : undefined,
  });
};

export const getFileMetadata = async (
  fileId: number,
  actor: FileActorContext,
  expectedEntity?: Partial<FileEntityRef>,
  options: { includeDeleted?: boolean; authorize?: FileResourceAuthorizer } = {}
): Promise<StoredFileMetadata> => {
  const where = buildTenantOrPlatformWhere(fileId, actor, expectedEntity, options);
  if (typeof options.authorize !== 'function') {
    throw new ApiError(403, FORBIDDEN_MESSAGE);
  }
  const row = await prisma.stored_files.findFirst({ where, select: STORED_FILE_SELECT });
  if (!row) throw new ApiError(404, NOT_FOUND_MESSAGE);
  const metadata = mapStoredFile(row);
  await enforceResourceAuthorizer(metadata, actor, options.authorize);
  return metadata;
};

export const retrieveFile = async (
  fileId: number,
  actor: FileActorContext,
  expectedEntity?: Partial<FileEntityRef>,
  storageOptions: StorageOptions = {},
  options: { includeDeleted?: boolean; authorize?: FileResourceAuthorizer } = {}
): Promise<{ metadata: StoredFileMetadata; filePath: string; size: number }> => {
  const metadata = await getFileMetadata(fileId, actor, expectedEntity, options);
  const driver = getStorageDriver(metadata.storageBackend, storageOptions);
  const local = await driver.resolveLocalPath(metadata.storageKey);
  if (!local) throw new ApiError(404, NOT_FOUND_MESSAGE);

  return { metadata, filePath: local.filePath, size: local.size };
};

export const listEntityFiles = async (
  entity: FileEntityRef,
  actor: FileActorContext,
  options: {
    includeDeleted?: boolean;
    includeVariants?: boolean;
    authorizeEntity?: FileEntityAuthorizer;
    authorize?: FileResourceAuthorizer;
  } = {}
): Promise<StoredFileMetadata[]> => {
  const { organizationId } = validateActorAndResolveScope(actor, entity);
  await enforceEntityAuthorizer(
    {
      organizationId,
      entityType: entity.entityType,
      entityId: entity.entityId,
      fieldName: entity.fieldName,
      isPublic: false,
      action: 'list',
    },
    actor,
    options.authorizeEntity
  );

  const where: Prisma.stored_filesWhereInput = {
    organization_id: organizationId,
    entity_type: entity.entityType,
    entity_id: entity.entityId,
    field_name: entity.fieldName,
  };
  if (!options.includeDeleted) {
    where.deleted_at = null;
  }
  if (!options.includeVariants) {
    where.parent_file_id = null;
  }

  const rows = await prisma.stored_files.findMany({
    where,
    orderBy: [{ create_date: 'desc' }, { id: 'desc' }],
    select: STORED_FILE_SELECT,
  });
  const mapped = rows.map(mapStoredFile);
  if (!options.authorize) return mapped;

  const authorized: StoredFileMetadata[] = [];
  for (const item of mapped) {
    if (await options.authorize(item, actor)) {
      authorized.push(item);
    }
  }
  return authorized;
};

export const retrieveEntityFile = async (
  entity: FileEntityRef,
  actor: FileActorContext,
  storageOptions: StorageOptions = {},
  options: { authorize?: FileResourceAuthorizer; requirePublic?: boolean } = {}
): Promise<{ metadata: StoredFileMetadata; filePath: string; size: number } | null> => {
  const { organizationId } = validateActorAndResolveScope(actor, entity);
  if (typeof options.authorize !== 'function') {
    throw new ApiError(403, FORBIDDEN_MESSAGE);
  }
  const where: Prisma.stored_filesWhereInput = {
    organization_id: organizationId,
    entity_type: entity.entityType,
    entity_id: entity.entityId,
    field_name: entity.fieldName,
    deleted_at: null,
    parent_file_id: null,
    ...(options.requirePublic ? { is_public: true } : {}),
  };
  const row = await prisma.stored_files.findFirst({
    where,
    orderBy: [{ write_date: 'desc' }, { id: 'desc' }],
    select: STORED_FILE_SELECT,
  });
  if (!row) return null;

  const metadata = mapStoredFile(row);
  if (!(await options.authorize(metadata, actor))) {
    return null;
  }

  const driver = getStorageDriver(metadata.storageBackend, storageOptions);
  const local = await driver.resolveLocalPath(metadata.storageKey);
  if (!local) return null;

  return { metadata, filePath: local.filePath, size: local.size };
};

/**
 * Narrow public helper strictly limited to fetching an organization's branding logo.
 * Never exposes private attachments or other entity types.
 */
export const getPublicOrganizationLogoFile = async (
  organizationId: number,
  storageOptions: StorageOptions = {}
): Promise<{ metadata: StoredFileMetadata; filePath: string; size: number } | null> => {
  const parsedOrgId = toPositiveInteger(organizationId);
  if (!parsedOrgId) return null;

  return retrieveEntityFile(
    { entityType: 'organization', entityId: parsedOrgId, fieldName: 'logo' },
    { scope: 'tenant', organizationId: parsedOrgId, userId: null, isSystem: true },
    storageOptions,
    {
      requirePublic: true,
      authorize: (metadata) => isPublicOrganizationLogoMetadata(metadata, parsedOrgId),
    }
  );
};

/**
 * Stores a derived variant (e.g. `thumbnail` or `preview`) linked to an existing
 * parent attachment inside the exact same organization and entity scope.
 */
export const storeFileVariant = async (params: {
  parentFileId: number;
  variantKind: Exclude<FileVariantKind, 'original'>;
  actor: FileActorContext;
  file: FileUploadInput;
  policy?: FileValidationPolicy;
  backendName?: string;
  storageOptions?: StorageOptions;
  authorize?: FileResourceAuthorizer;
  authorizeEntity?: FileEntityAuthorizer;
}): Promise<StoredFileMetadata> => {
  if (params.variantKind !== 'thumbnail' && params.variantKind !== 'preview') {
    throw new ApiError(422, 'نوع النسخة المشتقة يجب أن يكون thumbnail أو preview');
  }
  const parent = await getFileMetadata(params.parentFileId, params.actor, undefined, {
    authorize: params.authorize,
  });
  if (params.authorizeEntity) {
    await enforceEntityAuthorizer(
      {
        organizationId: parent.organizationId,
        entityType: parent.entityType,
        entityId: parent.entityId,
        fieldName: parent.fieldName,
        isPublic: parent.isPublic,
        action: 'create_variant',
      },
      params.actor,
      params.authorizeEntity
    );
  }

  const actorUserId = params.actor.userId === null || params.actor.userId === undefined
    ? null
    : toPositiveInteger(params.actor.userId);
  if (params.actor.userId !== null && params.actor.userId !== undefined && !actorUserId) {
    throw new ApiError(401, 'معرّف المستخدم المنفّذ غير صالح');
  }

  return storeFileInternal({
    actor: params.actor,
    entity: {
      entityType: parent.entityType,
      entityId: parent.entityId,
      fieldName: parent.fieldName,
    },
    file: params.file,
    cardinality: 'multiple',
    organizationId: parent.organizationId,
    actorUserId,
    policy: params.policy,
    isPublic: parent.isPublic,
    parentFileId: parent.id,
    variantKind: params.variantKind,
    backendName: params.backendName ?? parent.storageBackend,
    storageOptions: params.storageOptions,
  });
};

export const listFileVariants = async (
  parentFileId: number,
  actor: FileActorContext,
  options: { includeDeleted?: boolean; authorize?: FileResourceAuthorizer } = {}
): Promise<StoredFileMetadata[]> => {
  const parent = await getFileMetadata(parentFileId, actor, undefined, options);
  const where: Prisma.stored_filesWhereInput = {
    organization_id: parent.organizationId,
    parent_file_id: parent.id,
  };
  if (!options.includeDeleted) {
    where.deleted_at = null;
  }
  const rows = await prisma.stored_files.findMany({
    where,
    orderBy: [{ create_date: 'asc' }, { id: 'asc' }],
    select: STORED_FILE_SELECT,
  });
  const mapped = rows.map(mapStoredFile);
  const authorized: StoredFileMetadata[] = [];
  for (const item of mapped) {
    if (await options.authorize!(item, actor)) {
      authorized.push(item);
    }
  }
  return authorized;
};

/**
 * Safely updates mutable non-audit metadata fields (`originalFilename`) while
 * strictly preserving `create_uid` and `create_date`.
 */
export const updateFileMetadata = async (
  fileId: number,
  updates: { originalFilename?: string; isPublic?: boolean },
  actor: FileActorContext,
  expectedEntity?: Partial<FileEntityRef>,
  options: { authorize?: FileResourceAuthorizer } = {}
): Promise<StoredFileMetadata> => {
  const existing = await getFileMetadata(fileId, actor, expectedEntity, options);
  const actorUserId = actor.userId === null || actor.userId === undefined
    ? null
    : toPositiveInteger(actor.userId);
  if (actor.userId !== null && actor.userId !== undefined && !actorUserId) {
    throw new ApiError(401, 'معرّف المستخدم المنفّذ غير صالح');
  }

  const data: Prisma.stored_filesUpdateInput = {
    write_date: new Date(),
    write_user: actorUserId ? { connect: { id: actorUserId } } : { disconnect: true },
  };
  if (updates.originalFilename !== undefined) {
    data.original_filename = sanitizeOriginalFilename(updates.originalFilename);
  }
  if (updates.isPublic !== undefined) {
    data.is_public = Boolean(updates.isPublic);
  }

  const updated = await prisma.stored_files.update({
    where: { id: existing.id },
    data,
    select: STORED_FILE_SELECT,
  });
  return mapStoredFile(updated);
};

/**
 * Replaces an existing file safely:
 * 1. Verifies ownership & tenant scope (and optional resource authorizer).
 * 2. Validates the new file and writes it to storage FIRST.
 * 3. Updates DB metadata (preserving `create_uid` / `create_date`) and runs `onBeforeCommit`.
 * 4. On DB failure, removes ONLY the new file; the old file stays intact.
 * 5. After commit, deletes the old physical file ONLY if no other record references it.
 */
export const replaceFile = async (params: {
  existingFileId: number;
  actor: FileActorContext;
  file: FileUploadInput;
  expectedEntity?: Partial<FileEntityRef>;
  policy?: FileValidationPolicy;
  isPublic?: boolean;
  backendName?: string;
  storageOptions?: StorageOptions;
  authorize?: FileResourceAuthorizer;
  onBeforeCommit?: (tx: Prisma.TransactionClient, updated: StoredFileMetadata, previous: StoredFileMetadata) => Promise<void>;
}): Promise<StoredFileMetadata> => {
  const previous = await getFileMetadata(params.existingFileId, params.actor, params.expectedEntity, {
    authorize: params.authorize,
  });
  const actorUserId = params.actor.userId === null || params.actor.userId === undefined
    ? null
    : toPositiveInteger(params.actor.userId);
  if (params.actor.userId !== null && params.actor.userId !== undefined && !actorUserId) {
    throw new ApiError(401, 'معرّف المستخدم المنفّذ غير صالح');
  }

  const validated = validateFileInput(params.file, params.policy);
  const newDriver = getStorageDriver(params.backendName ?? previous.storageBackend, params.storageOptions);
  const written = await newDriver.write(validated.buffer, validated.mimeType);

  let committed: { updated: StoredFileMetadata; previous: StoredFileMetadata };
  try {
    committed = await prisma.$transaction(async (tx) => {
      const currentPrevious = await readLockedStoredFile(
        tx,
        previous.id,
        params.actor,
        params.expectedEntity,
        { includeDeleted: false }
      );
      if (!currentPrevious) {
        throw new ApiError(404, NOT_FOUND_MESSAGE);
      }

      const row = await tx.stored_files.update({
        where: { id: currentPrevious.id },
        data: {
          storage_backend: written.backendName,
          storage_key: written.storageKey,
          checksum: written.checksum,
          mime_type: validated.mimeType,
          file_size: written.fileSize,
          original_filename: validated.originalFilename,
          ...(params.isPublic !== undefined ? { is_public: Boolean(params.isPublic) } : {}),
          write_date: new Date(),
          write_uid: actorUserId,
        },
        select: STORED_FILE_SELECT,
      });
      const mapped = mapStoredFile(row);
      if (params.onBeforeCommit) {
        await params.onBeforeCommit(tx, mapped, currentPrevious);
      }
      return { updated: mapped, previous: currentPrevious };
    });
  } catch (err) {
    await newDriver.remove(written.storageKey).catch((cleanupErr) => {
      logStorageCleanupFailure({
        event: 'stored_file_rollback_cleanup_failed',
        operation: 'replace',
        fileId: previous.id,
        organizationId: previous.organizationId,
        storageBackend: written.backendName,
        storageKey: written.storageKey,
        error: cleanupErr,
      });
    });
    throw err;
  }

  if (
    committed.previous.storageKey !== committed.updated.storageKey
    || committed.previous.storageBackend !== committed.updated.storageBackend
  ) {
    await cleanupPhysicalFileAfterCommit({
      operation: 'replace',
      fileId: committed.updated.id,
      organizationId: committed.updated.organizationId,
      storageKey: committed.previous.storageKey,
      storageBackend: committed.previous.storageBackend,
      storageOptions: params.storageOptions,
    });
  }

  return committed.updated;
};

/**
 * Logically deletes a file (`deleted_at`, `deleted_uid`) while preserving the
 * metadata record and physical payload for auditability and safe recovery.
 */
export const softDeleteFile = async (params: {
  fileId: number;
  actor: FileActorContext;
  expectedEntity?: Partial<FileEntityRef>;
  authorize?: FileResourceAuthorizer;
  onBeforeCommit?: (tx: Prisma.TransactionClient, deleted: StoredFileMetadata) => Promise<void>;
}): Promise<StoredFileMetadata> => {
  const existing = await getFileMetadata(params.fileId, params.actor, params.expectedEntity, {
    authorize: params.authorize,
  });
  const actorUserId = params.actor.userId === null || params.actor.userId === undefined
    ? null
    : toPositiveInteger(params.actor.userId);
  if (params.actor.userId !== null && params.actor.userId !== undefined && !actorUserId) {
    throw new ApiError(401, 'معرّف المستخدم المنفّذ غير صالح');
  }

  return prisma.$transaction(async (tx) => {
    const current = await readLockedStoredFile(
      tx,
      existing.id,
      params.actor,
      params.expectedEntity,
      { includeDeleted: false }
    );
    if (!current) {
      throw new ApiError(404, NOT_FOUND_MESSAGE);
    }

    const now = new Date();
    const row = await tx.stored_files.update({
      where: { id: current.id },
      data: {
        deleted_at: now,
        deleted_uid: actorUserId,
        write_date: now,
        write_uid: actorUserId,
      },
      select: STORED_FILE_SELECT,
    });
    const mapped = mapStoredFile(row);
    if (params.onBeforeCommit) {
      await params.onBeforeCommit(tx, mapped);
    } else if (
      isOrganizationLogoEntity(mapped)
      && mapped.parentFileId === null
      && mapped.organizationId !== null
    ) {
      await clearManagedOrganizationLogoUrlIfInternal(tx, mapped.organizationId, actorUserId);
    }
    return mapped;
  });
};

export const restoreFile = async (params: {
  fileId: number;
  actor: FileActorContext;
  expectedEntity?: Partial<FileEntityRef>;
  storageOptions?: StorageOptions;
  authorize?: FileResourceAuthorizer;
  onBeforeCommit?: (tx: Prisma.TransactionClient, restored: StoredFileMetadata) => Promise<void>;
}): Promise<StoredFileMetadata> => {
  const existing = await getFileMetadata(params.fileId, params.actor, params.expectedEntity, {
    includeDeleted: true,
    authorize: params.authorize,
  });
  if (!existing.deletedAt) return existing;

  const actorUserId = params.actor.userId === null || params.actor.userId === undefined
    ? null
    : toPositiveInteger(params.actor.userId);
  if (params.actor.userId !== null && params.actor.userId !== undefined && !actorUserId) {
    throw new ApiError(401, 'معرّف المستخدم المنفّذ غير صالح');
  }

  try {
    return await prisma.$transaction(async (tx) => {
      // Lock order: parent (FOR SHARE) -> child (FOR UPDATE) -> organizations (if logo).
      if (existing.parentFileId !== null) {
        const parentLocked = await lockParentStoredFileShared(tx, existing.parentFileId);
        if (!parentLocked) {
          throw new ApiError(409, RESTORE_PARENT_UNAVAILABLE_MESSAGE);
        }
        const activeParent = await tx.stored_files.findFirst({
          where: {
            id: existing.parentFileId,
            organization_id: existing.organizationId,
            deleted_at: null,
          },
          select: { id: true },
        });
        if (!activeParent) {
          throw new ApiError(409, RESTORE_PARENT_UNAVAILABLE_MESSAGE);
        }
      }

      const current = await readLockedStoredFile(
        tx,
        existing.id,
        params.actor,
        params.expectedEntity,
        { includeDeleted: true }
      );
      if (!current) {
        throw new ApiError(404, NOT_FOUND_MESSAGE);
      }
      if (!current.deletedAt) return current;

      // Guard against the rare case where parentFileId changed before lock acquisition.
      if (current.parentFileId !== existing.parentFileId && current.parentFileId !== null) {
        const activeParent = await tx.stored_files.findFirst({
          where: {
            id: current.parentFileId,
            organization_id: current.organizationId,
            deleted_at: null,
          },
          select: { id: true },
        });
        if (!activeParent) {
          throw new ApiError(409, RESTORE_PARENT_UNAVAILABLE_MESSAGE);
        }
      }

      let payloadExists: boolean;
      try {
        const driver = getStorageDriver(current.storageBackend, params.storageOptions);
        payloadExists = await driver.exists(current.storageKey);
      } catch {
        throw new ApiError(503, RESTORE_STORAGE_UNAVAILABLE_MESSAGE);
      }
      if (!payloadExists) {
        throw new ApiError(409, RESTORE_MISSING_PAYLOAD_MESSAGE);
      }

      if ((current.cardinality === 'single' || isOrganizationLogoEntity(current)) && current.parentFileId === null) {
        const conflictingActive = await tx.stored_files.findFirst({
          where: {
            organization_id: current.organizationId,
            entity_type: current.entityType,
            entity_id: current.entityId,
            field_name: current.fieldName,
            deleted_at: null,
            parent_file_id: null,
            id: { not: current.id },
          },
          select: { id: true },
        });
        if (conflictingActive) {
          throw new ApiError(409, RESTORE_CONFLICT_MESSAGE);
        }
      }

      const row = await tx.stored_files.update({
        where: { id: current.id },
        data: {
          deleted_at: null,
          deleted_uid: null,
          write_date: new Date(),
          write_uid: actorUserId,
        },
        select: STORED_FILE_SELECT,
      });
      const mapped = mapStoredFile(row);

      if (params.onBeforeCommit) {
        await params.onBeforeCommit(tx, mapped);
      } else if (
        isOrganizationLogoEntity(mapped)
        && mapped.parentFileId === null
        && mapped.organizationId !== null
        && mapped.entityId === mapped.organizationId
      ) {
        if (mapped.isPublic) {
          const org = await tx.organizations.findUnique({
            where: { id: mapped.organizationId },
            select: { slug: true },
          });
          if (org) {
            await tx.organizations.update({
              where: { id: mapped.organizationId },
              data: {
                logo_url: buildManagedLogoUrl(org.slug, mapped.checksum),
                write_date: new Date(),
                write_uid: actorUserId,
              },
            });
          }
        } else {
          await clearManagedOrganizationLogoUrlIfInternal(tx, mapped.organizationId, actorUserId);
        }
      }

      return mapped;
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new ApiError(409, RESTORE_CONFLICT_MESSAGE);
    }
    throw err;
  }
};

const deleteFileInternal = async (
  params: {
    fileId: number;
    actor: FileActorContext;
    expectedEntity?: Partial<FileEntityRef>;
    includeDeleted?: boolean;
    storageOptions?: StorageOptions;
    authorize?: FileResourceAuthorizer;
    onBeforeCommit?: (tx: Prisma.TransactionClient, deleted: StoredFileMetadata) => Promise<void>;
  },
  options: { requireSoftDeleted?: boolean } = {}
): Promise<StoredFileMetadata> => {
  const existing = await getFileMetadata(params.fileId, params.actor, params.expectedEntity, {
    includeDeleted: params.includeDeleted,
    authorize: params.authorize,
  });
  if (options.requireSoftDeleted && !existing.deletedAt) {
    throw new ApiError(409, ACTIVE_FILE_PURGE_CONFLICT_MESSAGE);
  }

  let deleted: StoredFileMetadata;
  try {
    deleted = await prisma.$transaction(async (tx) => {
      const current = await readLockedStoredFile(
        tx,
        existing.id,
        params.actor,
        params.expectedEntity,
        { includeDeleted: params.includeDeleted }
      );
      if (!current) {
        throw new ApiError(404, NOT_FOUND_MESSAGE);
      }
      if (options.requireSoftDeleted && !current.deletedAt) {
        throw new ApiError(409, ACTIVE_FILE_PURGE_CONFLICT_MESSAGE);
      }

      const variantCount = await tx.stored_files.count({
        where: { parent_file_id: current.id },
      });
      if (variantCount > 0) {
        throw new ApiError(409, PARENT_HAS_VARIANTS_MESSAGE);
      }
      if (params.onBeforeCommit) {
        await params.onBeforeCommit(tx, current);
      }
      await tx.stored_files.delete({ where: { id: current.id } });
      return current;
    });
  } catch (err) {
    if (isForeignKeyConstraintError(err)) {
      throw new ApiError(409, PARENT_HAS_VARIANTS_MESSAGE);
    }
    throw err;
  }

  await cleanupPhysicalFileAfterCommit({
    operation: options.requireSoftDeleted ? 'purge' : 'delete',
    fileId: deleted.id,
    organizationId: deleted.organizationId,
    storageKey: deleted.storageKey,
    storageBackend: deleted.storageBackend,
    storageOptions: params.storageOptions,
  });
  return deleted;
};

/**
 * Deletes a file metadata row inside a transaction and unlinks the physical file
 * after commit ONLY if no remaining record references its `storage_key`.
 * Refuses to delete a parent file while derived variants still reference it so
 * variants can never be orphaned or promoted into independent root files.
 */
export const deleteFile = async (params: {
  fileId: number;
  actor: FileActorContext;
  expectedEntity?: Partial<FileEntityRef>;
  includeDeleted?: boolean;
  storageOptions?: StorageOptions;
  authorize?: FileResourceAuthorizer;
  onBeforeCommit?: (tx: Prisma.TransactionClient, deleted: StoredFileMetadata) => Promise<void>;
}): Promise<StoredFileMetadata> => deleteFileInternal(params, { requireSoftDeleted: false });

/**
 * Permanently purges a logically deleted file (and refuses to purge active files).
 * Re-validates `deleted_at IS NOT NULL` under row lock inside the transaction.
 * Physical cleanup still checks reference counts first.
 */
export const purgeDeletedFile = async (params: {
  fileId: number;
  actor: FileActorContext;
  expectedEntity?: Partial<FileEntityRef>;
  storageOptions?: StorageOptions;
  authorize?: FileResourceAuthorizer;
}): Promise<StoredFileMetadata> =>
  deleteFileInternal(
    {
      ...params,
      includeDeleted: true,
    },
    { requireSoftDeleted: true }
  );
