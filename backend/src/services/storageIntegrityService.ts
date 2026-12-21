import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Prisma, PrismaClient } from '@prisma/client';
import prisma from '../prisma/client';
import { getRlsContext } from '../utils/rlsContext';
import {
  FILE_ENTITY_PRESETS,
  LOCAL_STORAGE_BACKEND,
  assertRegularFileWithinRoot,
  getGlobalStorageKeyReferenceCount,
  isPathInsideDirectory,
  isPlatformEntityType,
  isSafeStorageKey,
  resolveStoragePath,
  resolveStorageRoot,
  type StorageOptions,
} from './fileStorageService';

const fsPromises = fs.promises;

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const BACKEND_NAME_PATTERN = /^[a-z0-9_-]{1,32}$/;
const SHARD_BUCKET_PATTERN = /^[0-9a-f]{2}$/;
const INTERNAL_LOGO_PATH_PATTERN = /^\/api\/public\/([a-z0-9]+(?:-[a-z0-9]+)*)\/organization\/logo(?:\?v=([a-zA-Z0-9_-]+))?$/;
const TEMP_DIR_NAME = '.tmp';

export type StorageVisibilityScope = 'tenant' | 'platform' | 'global';

export type StorageIntegrityIssueCategory =
  | 'confirmed_orphan'
  | 'inconclusive_rls'
  | 'missing_physical_file'
  | 'soft_deleted_missing_payload'
  | 'soft_deleted_payload_present'
  | 'checksum_mismatch'
  | 'invalid_storage_metadata'
  | 'unexpected_path'
  | 'temp_file_stale'
  | 'logo_inconsistency';

export type StorageIntegritySeverity = 'critical' | 'warning' | 'info';

export interface StorageIntegrityIssue {
  issueId: string;
  category: StorageIntegrityIssueCategory;
  severity: StorageIntegritySeverity;
  storageBackend: string;
  /** Relative normalized key/path inside storage root only (never an absolute host path). */
  relativePath: string | null;
  fileId: number | null;
  organizationId: number | null;
  message: string;
  details?: Record<string, string | number | boolean | null>;
}

export interface StorageIntegrityScanCounts {
  storedFilesScanned: number;
  activeFilesScanned: number;
  softDeletedFilesScanned: number;
  legacyAttachmentsScanned: number;
  organizationsScanned: number;
  physicalFilesScanned: number;
  tempFilesScanned: number;
  checksumsVerified: number;
  skippedOtherBackend: number;
  byCategory: Record<StorageIntegrityIssueCategory, number>;
  bySeverity: Record<StorageIntegritySeverity, number>;
}

export interface StorageIntegrityScanReport {
  dryRun: true;
  scannedAt: string;
  visibilityScope: StorageVisibilityScope;
  hasGlobalVisibility: boolean;
  organizationId: number | null;
  storageBackend: string;
  verifyChecksums: boolean;
  staleTempMinutes: number;
  counts: StorageIntegrityScanCounts;
  issues: StorageIntegrityIssue[];
}

export interface StorageIntegrityScanOptions {
  /**
   * Prisma client to scan with. Under runtime role `cfms_app`, RLS restricts
   * visibility to the active context. Pass an owner/maintenance client ONLY in
   * explicit offline maintenance tooling with `hasGlobalVisibility: true`.
   */
  client?: PrismaClient | Prisma.TransactionClient;
  storageOptions?: StorageOptions;
  /** Backend to inspect on the local filesystem root. Defaults to `local`. */
  storageBackend?: string;
  /** Explicitly limits scan to a single organization when inspecting organizations/logos. */
  organizationId?: number | null;
  /**
   * Must ONLY be set to `true` when the supplied client can actually observe
   * ALL organizations' `stored_files` and `complaint_attachments` rows.
   * When `false` (default), unmatched disk files are classified as
   * `inconclusive_rls` rather than `confirmed_orphan`.
   */
  hasGlobalVisibility?: boolean;
  /**
   * When `true` and `hasGlobalVisibility` is `false`, verifies unmatched disk
   * files via the narrow aggregate-only PostgreSQL function
   * `public.cfms_count_storage_key_references` before classifying orphans.
   * Any verification error fails closed to `inconclusive_rls`.
   */
  useGlobalReferenceCheck?: boolean;
  /** When `true`, computes SHA-256 for existing local payloads and reports mismatches. */
  verifyChecksums?: boolean;
  /** When `true`, includes informational entries for soft-deleted rows whose payloads remain on disk. */
  includeSoftDeletedPresent?: boolean;
  /** Threshold for reporting stale files inside `.tmp/`. Defaults to 60 minutes. */
  staleTempMinutes?: number;
  /** Reference timestamp for deterministic tests. */
  now?: Date;
  /** Safety cap on directory entries visited during filesystem walk. */
  maxDiskEntries?: number;
}

type StoredFileScanRow = {
  id: number;
  organization_id: number | null;
  entity_type: string;
  entity_id: number | null;
  field_name: string;
  storage_backend: string;
  storage_key: string;
  checksum: string;
  file_size: number;
  is_public: boolean;
  parent_file_id: number | null;
  deleted_at: Date | null;
};

type OrganizationLogoScanRow = {
  id: number;
  slug: string;
  logo_url: string | null;
};

const createEmptyCategoryCounts = (): Record<StorageIntegrityIssueCategory, number> => ({
  confirmed_orphan: 0,
  inconclusive_rls: 0,
  missing_physical_file: 0,
  soft_deleted_missing_payload: 0,
  soft_deleted_payload_present: 0,
  checksum_mismatch: 0,
  invalid_storage_metadata: 0,
  unexpected_path: 0,
  temp_file_stale: 0,
  logo_inconsistency: 0,
});

const buildStableIssueId = (
  category: StorageIntegrityIssueCategory,
  storageBackend: string,
  subject: string
): string =>
  crypto
    .createHash('sha256')
    .update(`${category}|${storageBackend}|${subject}`)
    .digest('hex')
    .slice(0, 16);

const normalizeRelativePosix = (rootDir: string, fullPath: string): string => {
  const rel = path.relative(rootDir, fullPath);
  return rel.split(path.sep).join('/');
};

const parseInternalLogoUrl = (logoUrl: string | null): { slug: string; version: string | null } | null => {
  if (typeof logoUrl !== 'string') return null;
  const match = logoUrl.match(INTERNAL_LOGO_PATH_PATTERN);
  if (!match) return null;
  return { slug: match[1], version: match[2] ?? null };
};

const resolveVisibilityScope = (
  options: StorageIntegrityScanOptions
): { visibilityScope: StorageVisibilityScope; hasGlobalVisibility: boolean } => {
  if (options.hasGlobalVisibility === true) {
    return { visibilityScope: 'global', hasGlobalVisibility: true };
  }
  const activeRls = getRlsContext();
  if (activeRls?.mode === 'platform_admin') {
    return { visibilityScope: 'platform', hasGlobalVisibility: false };
  }
  return { visibilityScope: 'tenant', hasGlobalVisibility: false };
};

const computeFileSha256 = async (filePath: string): Promise<string> => {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
};

const isInvalidMetadataRow = (row: StoredFileScanRow): string[] => {
  const problems: string[] = [];
  if (!BACKEND_NAME_PATTERN.test(row.storage_backend)) {
    problems.push('invalid_storage_backend');
  }
  if (!isSafeStorageKey(row.storage_key)) {
    problems.push('unsafe_storage_key');
  }
  if (!SHA256_HEX_PATTERN.test(row.checksum)) {
    problems.push('invalid_checksum');
  }
  if (!Number.isSafeInteger(row.file_size) || row.file_size <= 0) {
    problems.push('invalid_file_size');
  }
  if (row.organization_id === null && !isPlatformEntityType(row.entity_type)) {
    problems.push('null_org_for_tenant_entity');
  }
  if (!row.entity_type.trim() || !row.field_name.trim()) {
    problems.push('empty_entity_metadata');
  }
  return problems;
};

/**
 * Performs a strictly read-only integrity scan reconciling `stored_files`,
 * legacy `complaint_attachments`, `organizations.logo_url`, and physical files
 * under `CFMS_STORAGE_ROOT` without mutating database or filesystem state.
 */
export const scanStorageIntegrity = async (
  options: StorageIntegrityScanOptions = {}
): Promise<StorageIntegrityScanReport> => {
  const client = options.client ?? prisma;
  const now = options.now ?? new Date();
  const storageBackend = (options.storageBackend?.trim().toLowerCase() || LOCAL_STORAGE_BACKEND);
  const verifyChecksums = Boolean(options.verifyChecksums);
  const includeSoftDeletedPresent = Boolean(options.includeSoftDeletedPresent);
  const staleTempMinutes = options.staleTempMinutes ?? 60;
  const maxDiskEntries = options.maxDiskEntries ?? 50_000;
  const { visibilityScope, hasGlobalVisibility } = resolveVisibilityScope(options);

  if (!BACKEND_NAME_PATTERN.test(storageBackend)) {
    throw new Error(`Invalid storage backend name: ${storageBackend}`);
  }
  if (!Number.isFinite(staleTempMinutes) || staleTempMinutes < 0) {
    throw new Error('staleTempMinutes must be a non-negative number');
  }

  const root = resolveStorageRoot(options.storageOptions);
  const issues: StorageIntegrityIssue[] = [];
  const counts: StorageIntegrityScanCounts = {
    storedFilesScanned: 0,
    activeFilesScanned: 0,
    softDeletedFilesScanned: 0,
    legacyAttachmentsScanned: 0,
    organizationsScanned: 0,
    physicalFilesScanned: 0,
    tempFilesScanned: 0,
    checksumsVerified: 0,
    skippedOtherBackend: 0,
    byCategory: createEmptyCategoryCounts(),
    bySeverity: { critical: 0, warning: 0, info: 0 },
  };

  const pushIssue = (
    category: StorageIntegrityIssueCategory,
    severity: StorageIntegritySeverity,
    subject: string,
    payload: Omit<StorageIntegrityIssue, 'issueId' | 'category' | 'severity' | 'storageBackend'>
  ): void => {
    const issue: StorageIntegrityIssue = {
      issueId: buildStableIssueId(category, storageBackend, subject),
      category,
      severity,
      storageBackend,
      ...payload,
    };
    issues.push(issue);
    counts.byCategory[category] += 1;
    counts.bySeverity[severity] += 1;
  };

  // 1. Load metadata rows visible under the active client / RLS scope.
  const storedFilesWhere: Prisma.stored_filesWhereInput =
    options.organizationId !== undefined ? { organization_id: options.organizationId } : {};

  const rows: StoredFileScanRow[] = await client.stored_files.findMany({
    where: storedFilesWhere,
    orderBy: [{ id: 'asc' }],
    select: {
      id: true,
      organization_id: true,
      entity_type: true,
      entity_id: true,
      field_name: true,
      storage_backend: true,
      storage_key: true,
      checksum: true,
      file_size: true,
      is_public: true,
      parent_file_id: true,
      deleted_at: true,
    },
  });

  const knownStorageKeys = new Set<string>();
  const activePublicLogosByOrg = new Map<number, StoredFileScanRow[]>();
  const localRootExists = fs.existsSync(root);

  let realRoot: string | null = null;
  if (localRootExists) {
    realRoot = await fsPromises.realpath(root);
  }

  for (const row of rows) {
    counts.storedFilesScanned += 1;
    const isDeleted = row.deleted_at !== null;
    if (isDeleted) counts.softDeletedFilesScanned += 1;
    else counts.activeFilesScanned += 1;

    const metaProblems = isInvalidMetadataRow(row);
    if (metaProblems.length > 0) {
      pushIssue('invalid_storage_metadata', 'critical', `file:${row.id}:${metaProblems.join(',')}`, {
        relativePath: isSafeStorageKey(row.storage_key) ? row.storage_key : null,
        fileId: row.id,
        organizationId: row.organization_id,
        message: 'Stored file row contains invalid or unsafe metadata',
        details: { problems: metaProblems.join(',') },
      });
    }

    if (
      !isDeleted
      && row.entity_type === FILE_ENTITY_PRESETS.organization_logo.entityType
      && row.field_name === FILE_ENTITY_PRESETS.organization_logo.fieldName
      && row.parent_file_id === null
      && row.is_public
      && row.organization_id !== null
      && row.entity_id === row.organization_id
    ) {
      const existingList = activePublicLogosByOrg.get(row.organization_id) ?? [];
      existingList.push(row);
      activePublicLogosByOrg.set(row.organization_id, existingList);
    }

    if (row.storage_backend !== storageBackend) {
      counts.skippedOtherBackend += 1;
      continue;
    }

    if (!isSafeStorageKey(row.storage_key)) {
      continue;
    }

    knownStorageKeys.add(row.storage_key);

    const targetPath = resolveStoragePath(row.storage_key, { ...options.storageOptions, storageRoot: root });
    if (!targetPath) {
      pushIssue('unexpected_path', 'critical', `file:${row.id}:escape`, {
        relativePath: null,
        fileId: row.id,
        organizationId: row.organization_id,
        message: 'Stored file key resolves outside the configured storage root',
      });
      continue;
    }

    const size = localRootExists ? await assertRegularFileWithinRoot(targetPath, root) : null;
    if (size === null) {
      // Distinguish symlink/non-regular target from plain missing file.
      let isUnexpectedEntry = false;
      if (localRootExists) {
        try {
          const st = await fsPromises.lstat(targetPath);
          isUnexpectedEntry = st.isSymbolicLink() || !st.isFile();
        } catch {
          isUnexpectedEntry = false;
        }
      }

      if (isUnexpectedEntry) {
        pushIssue('unexpected_path', 'critical', `file:${row.id}:nonregular`, {
          relativePath: row.storage_key,
          fileId: row.id,
          organizationId: row.organization_id,
          message: 'Stored file path points to a symlink or non-regular filesystem entry',
        });
      } else if (isDeleted) {
        pushIssue('soft_deleted_missing_payload', 'warning', `file:${row.id}:${row.storage_key}`, {
          relativePath: row.storage_key,
          fileId: row.id,
          organizationId: row.organization_id,
          message: 'Soft-deleted file record has no physical payload on disk',
        });
      } else {
        pushIssue('missing_physical_file', 'critical', `file:${row.id}:${row.storage_key}`, {
          relativePath: row.storage_key,
          fileId: row.id,
          organizationId: row.organization_id,
          message: 'Active file record references a missing physical file',
        });
      }
      continue;
    }

    if (isDeleted && includeSoftDeletedPresent) {
      pushIssue('soft_deleted_payload_present', 'info', `file:${row.id}:${row.storage_key}`, {
        relativePath: row.storage_key,
        fileId: row.id,
        organizationId: row.organization_id,
        message: 'Soft-deleted file record still retains its physical payload on disk',
        details: { fileSize: size },
      });
    }

    if (size !== row.file_size) {
      pushIssue('checksum_mismatch', 'critical', `file:${row.id}:size`, {
        relativePath: row.storage_key,
        fileId: row.id,
        organizationId: row.organization_id,
        message: 'Physical file size does not match stored metadata file_size',
        details: { expectedSize: row.file_size, actualSize: size },
      });
      continue;
    }

    if (verifyChecksums && SHA256_HEX_PATTERN.test(row.checksum)) {
      counts.checksumsVerified += 1;
      const actualChecksum = await computeFileSha256(targetPath);
      if (actualChecksum !== row.checksum) {
        pushIssue('checksum_mismatch', 'critical', `file:${row.id}:sha256`, {
          relativePath: row.storage_key,
          fileId: row.id,
          organizationId: row.organization_id,
          message: 'Physical file SHA-256 checksum does not match stored metadata checksum',
          details: { expectedPrefix: row.checksum.slice(0, 12), actualPrefix: actualChecksum.slice(0, 12) },
        });
      }
    }
  }

  // 2. Include legacy `complaint_attachments` references so they are never treated as orphans.
  const knownLegacyNames = new Set<string>();
  const attachmentClient = (client as any).complaint_attachments;
  if (attachmentClient && typeof attachmentClient.findMany === 'function') {
    const legacyRows: Array<{ stored_file_name: string }> = await attachmentClient.findMany({
      select: { stored_file_name: true },
    });
    for (const legacy of legacyRows) {
      counts.legacyAttachmentsScanned += 1;
      if (typeof legacy.stored_file_name === 'string' && legacy.stored_file_name) {
        knownLegacyNames.add(legacy.stored_file_name);
        knownLegacyNames.add(path.basename(legacy.stored_file_name));
      }
    }
  }

  // 3. Reconcile organization logo references (`organizations.logo_url` vs active root public `stored_files`).
  const orgWhere: Prisma.organizationsWhereInput =
    options.organizationId !== undefined && options.organizationId !== null
      ? { id: options.organizationId }
      : { parent_id: null };

  if (options.organizationId !== null) {
    const orgClient = (client as any).organizations;
    if (orgClient && typeof orgClient.findMany === 'function') {
      const organizations: OrganizationLogoScanRow[] = await orgClient.findMany({
        where: orgWhere,
        orderBy: [{ id: 'asc' }],
        select: { id: true, slug: true, logo_url: true },
      });

      for (const org of organizations) {
        counts.organizationsScanned += 1;
        const activeLogos = activePublicLogosByOrg.get(org.id) ?? [];
        const parsedLogoUrl = parseInternalLogoUrl(org.logo_url);

        if (activeLogos.length > 1) {
          pushIssue('logo_inconsistency', 'critical', `org:${org.id}:duplicate_active`, {
            relativePath: null,
            fileId: activeLogos[0].id,
            organizationId: org.id,
            message: 'Organization has multiple active public root logo records',
            details: { activeLogoCount: activeLogos.length },
          });
        }

        const primaryLogo = activeLogos[0] ?? null;

        if (parsedLogoUrl) {
          if (parsedLogoUrl.slug !== org.slug) {
            pushIssue('logo_inconsistency', 'warning', `org:${org.id}:slug_mismatch`, {
              relativePath: primaryLogo?.storage_key ?? null,
              fileId: primaryLogo?.id ?? null,
              organizationId: org.id,
              message: 'Organization internal logo_url slug does not match current organization slug',
              details: { urlSlug: parsedLogoUrl.slug, orgSlug: org.slug },
            });
          }

          if (!primaryLogo) {
            pushIssue('logo_inconsistency', 'critical', `org:${org.id}:url_without_record`, {
              relativePath: null,
              fileId: null,
              organizationId: org.id,
              message: 'Organization logo_url references an internal logo but no active public logo record is visible',
              details: { visibilityScope },
            });
          } else if (
            parsedLogoUrl.version !== null
            && parsedLogoUrl.version !== primaryLogo.checksum.slice(0, 12)
          ) {
            pushIssue('logo_inconsistency', 'warning', `org:${org.id}:checksum_mismatch`, {
              relativePath: primaryLogo.storage_key,
              fileId: primaryLogo.id,
              organizationId: org.id,
              message: 'Organization internal logo_url version token does not match active logo checksum',
              details: {
                urlVersion: parsedLogoUrl.version,
                expectedVersion: primaryLogo.checksum.slice(0, 12),
              },
            });
          }
        } else if (primaryLogo) {
          pushIssue('logo_inconsistency', 'warning', `org:${org.id}:active_record_unreferenced`, {
            relativePath: primaryLogo.storage_key,
            fileId: primaryLogo.id,
            organizationId: org.id,
            message: 'Active public managed logo record exists while organizations.logo_url does not reference it',
            details: { hasExternalOrNullLogoUrl: org.logo_url === null ? 'null' : 'external' },
          });
        }
      }
    }
  }

  // 4. Walk local filesystem root safely (never follow symlinks or leave realRoot).
  if (localRootExists && realRoot) {
    const staleTempCutoffMs = now.getTime() - staleTempMinutes * 60 * 1000;
    let visitedEntries = 0;

    const walkDirectory = async (dirPath: string, depth: number): Promise<void> => {
      if (visitedEntries >= maxDiskEntries) return;
      let dirents: fs.Dirent[];
      try {
        dirents = await fsPromises.readdir(dirPath, { withFileTypes: true });
      } catch {
        pushIssue('unexpected_path', 'warning', `dir:${normalizeRelativePosix(root, dirPath)}:unreadable`, {
          relativePath: normalizeRelativePosix(root, dirPath) || '.',
          fileId: null,
          organizationId: null,
          message: 'Unable to read directory inside storage root',
        });
        return;
      }

      dirents.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of dirents) {
        if (visitedEntries >= maxDiskEntries) break;
        visitedEntries += 1;

        const fullPath = path.join(dirPath, entry.name);
        const relPosix = normalizeRelativePosix(root, fullPath);
        const isInsideTemp = relPosix === TEMP_DIR_NAME || relPosix.startsWith(`${TEMP_DIR_NAME}/`);

        let lstat: fs.Stats;
        try {
          lstat = await fsPromises.lstat(fullPath);
        } catch {
          continue;
        }

        if (lstat.isSymbolicLink()) {
          pushIssue('unexpected_path', 'critical', `symlink:${relPosix}`, {
            relativePath: relPosix,
            fileId: null,
            organizationId: null,
            message: 'Symbolic link detected inside storage root; skipped without following',
          });
          continue;
        }

        if (lstat.isDirectory()) {
          if (depth === 0 && entry.name === TEMP_DIR_NAME) {
            await walkDirectory(fullPath, depth + 1);
            continue;
          }
          if (depth === 0 && SHARD_BUCKET_PATTERN.test(entry.name)) {
            await walkDirectory(fullPath, depth + 1);
            continue;
          }
          pushIssue('unexpected_path', 'warning', `dir:${relPosix}`, {
            relativePath: relPosix,
            fileId: null,
            organizationId: null,
            message: 'Unexpected subdirectory inside storage root',
          });
          continue;
        }

        if (!lstat.isFile()) {
          pushIssue('unexpected_path', 'warning', `special:${relPosix}`, {
            relativePath: relPosix,
            fileId: null,
            organizationId: null,
            message: 'Non-regular filesystem entry found inside storage root',
          });
          continue;
        }

        const realTarget = await fsPromises.realpath(fullPath).catch(() => null);
        if (!realTarget || !isPathInsideDirectory(realTarget, realRoot)) {
          pushIssue('unexpected_path', 'critical', `escape:${relPosix}`, {
            relativePath: relPosix,
            fileId: null,
            organizationId: null,
            message: 'Physical file resolves outside the configured storage root',
          });
          continue;
        }

        if (isInsideTemp) {
          counts.tempFilesScanned += 1;
          if (lstat.mtimeMs <= staleTempCutoffMs) {
            pushIssue('temp_file_stale', 'warning', `tmp:${relPosix}`, {
              relativePath: relPosix,
              fileId: null,
              organizationId: null,
              message: 'Stale staging file found in .tmp directory',
              details: {
                fileSize: lstat.size,
                ageMinutes: Math.round((now.getTime() - lstat.mtimeMs) / 60000),
              },
            });
          }
          continue;
        }

        counts.physicalFilesScanned += 1;
        const bareName = path.basename(relPosix);
        const matchesStored = knownStorageKeys.has(relPosix);
        const matchesLegacy = knownLegacyNames.has(relPosix) || knownLegacyNames.has(bareName);

        if (matchesStored || matchesLegacy) {
          continue;
        }

        if (hasGlobalVisibility) {
          pushIssue('confirmed_orphan', 'warning', `orphan:${relPosix}`, {
            relativePath: relPosix,
            fileId: null,
            organizationId: null,
            message: 'Physical file has no matching record in stored_files or complaint_attachments',
            details: { fileSize: lstat.size },
          });
        } else if (options.useGlobalReferenceCheck) {
          try {
            const globalCount = await getGlobalStorageKeyReferenceCount(
              { storageBackend, storageKey: relPosix },
              client
            );
            if (globalCount === 0) {
              pushIssue('confirmed_orphan', 'warning', `orphan:${relPosix}`, {
                relativePath: relPosix,
                fileId: null,
                organizationId: null,
                message: 'Physical file has zero global references in stored_files or complaint_attachments',
                details: { fileSize: lstat.size, verifiedViaGlobalCount: true },
              });
            }
            // globalCount > 0 means referenced outside this RLS scope; do not leak which scope owns it.
          } catch {
            pushIssue('inconclusive_rls', 'info', `inconclusive:${relPosix}`, {
              relativePath: relPosix,
              fileId: null,
              organizationId: null,
              message: 'Unmatched physical file cannot be classified as orphan because global reference verification failed',
              details: { fileSize: lstat.size, visibilityScope },
            });
          }
        } else {
          pushIssue('inconclusive_rls', 'info', `inconclusive:${relPosix}`, {
            relativePath: relPosix,
            fileId: null,
            organizationId: null,
            message: 'Unmatched physical file cannot be classified as orphan without global visibility across RLS scopes',
            details: { fileSize: lstat.size, visibilityScope },
          });
        }
      }
    };

    await walkDirectory(root, 0);
  }

  return {
    dryRun: true,
    scannedAt: now.toISOString(),
    visibilityScope,
    hasGlobalVisibility,
    organizationId: options.organizationId ?? null,
    storageBackend,
    verifyChecksums,
    staleTempMinutes,
    counts,
    issues,
  };
};
