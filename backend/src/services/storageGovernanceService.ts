import type { Prisma, PrismaClient } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { recordAuditEvent } from './auditService';
import {
  getGlobalStorageKeyReferenceCount,
  getStorageDriver,
  isSafeStorageKey,
  setPostCommitCleanupFailureHandler,
  type FileActorContext,
  type StorageOptions,
} from './fileStorageService';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const DEFAULT_FILE_RETENTION_DAYS = 30;
export const DEFAULT_RETENTION_MIN_DAYS = 1;
export const DEFAULT_RETENTION_MAX_DAYS = 3650;
export const DEFAULT_PURGE_BATCH_SIZE = 50;
export const MAX_PURGE_BATCH_SIZE = 500;

export const DEFAULT_CLEANUP_MAX_ATTEMPTS = 5;
export const DEFAULT_CLEANUP_BASE_BACKOFF_MS = 5_000;
export const DEFAULT_CLEANUP_MAX_BACKOFF_MS = 60 * 60 * 1000;
export const DEFAULT_CLEANUP_LEASE_MS = 60_000;
export const MAX_CLEANUP_ERROR_LENGTH = 400;

/**
 * Strips absolute host paths and truncates error text so persisted
 * `stored_file_cleanup_jobs.last_error` never leaks filesystem roots or secrets.
 */
export const sanitizeCleanupErrorMessage = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown cleanup error');
  const redacted = raw
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>')
    .replace(/(?:^|[\s'"])\/(?:var|etc|home|opt|srv|tmp|usr|app|root|mnt|data)[^\s'"]*/g, ' <path>')
    .replace(/\s+/g, ' ')
    .trim();
  return (redacted || 'Cleanup operation failed').slice(0, MAX_CLEANUP_ERROR_LENGTH);
};

export interface StorageRetentionPolicy {
  /** Default retention window for soft-deleted files (independent of tenant lifecycle retention). */
  defaultRetentionDays: number;
  minRetentionDays: number;
  maxRetentionDays: number;
  /** Optional per-entity-type retention overrides in days. */
  byEntityType?: Readonly<Record<string, number>>;
  batchSize: number;
  maxBatchSize: number;
}

export const DEFAULT_STORAGE_RETENTION_POLICY: Readonly<StorageRetentionPolicy> = Object.freeze({
  defaultRetentionDays: DEFAULT_FILE_RETENTION_DAYS,
  minRetentionDays: DEFAULT_RETENTION_MIN_DAYS,
  maxRetentionDays: DEFAULT_RETENTION_MAX_DAYS,
  batchSize: DEFAULT_PURGE_BATCH_SIZE,
  maxBatchSize: MAX_PURGE_BATCH_SIZE,
});

export interface RetentionEligibilityResult {
  eligible: boolean;
  reason:
    | 'eligible'
    | 'file_is_active'
    | 'retention_period_active'
    | 'has_variants'
    | 'has_active_references';
  effectiveRetentionDays: number;
  eligibleAt: string | null;
}

export interface CleanupRetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_CLEANUP_RETRY_POLICY: Readonly<CleanupRetryPolicy> = Object.freeze({
  maxAttempts: DEFAULT_CLEANUP_MAX_ATTEMPTS,
  baseDelayMs: DEFAULT_CLEANUP_BASE_BACKOFF_MS,
  maxDelayMs: DEFAULT_CLEANUP_MAX_BACKOFF_MS,
});

export type CleanupJobScope = 'tenant' | 'platform' | 'global';

export type CleanupJobStatus =
  | 'pending'
  | 'processing'
  | 'retrying'
  | 'completed'
  | 'dead_letter'
  | 'skipped_referenced';

export type CleanupFailureStatus =
  | 'pending'
  | 'processing'
  | 'retrying'
  | 'completed'
  | 'dead_letter'
  | 'succeeded'
  | 'exhausted'
  | 'skipped_referenced';

export interface CleanupFailureRecord {
  id: string;
  scope?: CleanupJobScope;
  operation: 'create' | 'replace' | 'delete' | 'purge' | 'retention_purge';
  fileId: number | null;
  organizationId: number | null;
  storageBackend: string;
  storageKey: string;
  attempts: number;
  maxAttempts: number;
  status: CleanupFailureStatus;
  nextAttemptAt: Date;
  leaseOwner?: string | null;
  leaseExpiresAt?: Date | null;
  lastError: string | null;
  createdByUid?: number | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt?: Date | null;
}

export interface EnqueueCleanupJobInput {
  scope?: CleanupJobScope;
  operation: CleanupFailureRecord['operation'];
  fileId: number | null;
  organizationId: number | null;
  storageBackend: string;
  storageKey: string;
  lastError: string | null;
  createdByUid?: number | null;
  maxAttempts?: number;
  now?: Date;
}

/**
 * Storage-agnostic retry queue contract.
 * Production deployments use `PostgresCleanupJobQueue` backed by
 * `public.stored_file_cleanup_jobs` (`FOR UPDATE SKIP LOCKED` + lease recovery).
 */
export interface CleanupFailureQueue {
  enqueue(item: EnqueueCleanupJobInput): Promise<CleanupFailureRecord>;
  listDue(now: Date, limit: number): Promise<CleanupFailureRecord[]>;
  update(
    id: string,
    patch: Partial<
      Pick<
        CleanupFailureRecord,
        'attempts' | 'status' | 'nextAttemptAt' | 'leaseOwner' | 'leaseExpiresAt' | 'lastError' | 'updatedAt' | 'completedAt'
      >
    >
  ): Promise<CleanupFailureRecord | null>;
}

/**
 * @deprecated Test-only in-memory fallback. Does NOT survive process restarts
 * or coordinate multiple workers. Use `PostgresCleanupJobQueue` in production.
 */
export class InMemoryCleanupFailureQueue implements CleanupFailureQueue {
  private readonly items = new Map<string, CleanupFailureRecord>();
  private seq = 1;

  async enqueue(
    input: Omit<CleanupFailureRecord, 'id' | 'attempts' | 'status' | 'nextAttemptAt' | 'createdAt' | 'updatedAt' | 'maxAttempts'> & {
      maxAttempts?: number;
      now?: Date;
    }
  ): Promise<CleanupFailureRecord> {
    const now = input.now ?? new Date();
    const dedupeKey = `${input.storageBackend}|${input.storageKey}`;
    for (const existing of this.items.values()) {
      if (
        `${existing.storageBackend}|${existing.storageKey}` === dedupeKey
        && (existing.status === 'pending' || existing.status === 'retrying')
      ) {
        return { ...existing };
      }
    }

    const record: CleanupFailureRecord = {
      id: `cleanup-${this.seq++}`,
      operation: input.operation,
      fileId: input.fileId,
      organizationId: input.organizationId,
      storageBackend: input.storageBackend,
      storageKey: input.storageKey,
      attempts: 0,
      maxAttempts: input.maxAttempts ?? DEFAULT_CLEANUP_MAX_ATTEMPTS,
      status: 'pending',
      nextAttemptAt: now,
      lastError: input.lastError,
      createdAt: now,
      updatedAt: now,
    };
    this.items.set(record.id, record);
    return { ...record };
  }

  async listDue(now: Date, limit: number): Promise<CleanupFailureRecord[]> {
    const due: CleanupFailureRecord[] = [];
    for (const item of this.items.values()) {
      if (
        (item.status === 'pending' || item.status === 'retrying')
        && item.nextAttemptAt.getTime() <= now.getTime()
      ) {
        due.push({ ...item });
      }
    }
    due.sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime() || a.id.localeCompare(b.id));
    return due.slice(0, Math.max(0, limit));
  }

  async update(
    id: string,
    patch: Partial<Pick<CleanupFailureRecord, 'attempts' | 'status' | 'nextAttemptAt' | 'lastError' | 'updatedAt'>>
  ): Promise<CleanupFailureRecord | null> {
    const existing = this.items.get(id);
    if (!existing) return null;
    const updated: CleanupFailureRecord = { ...existing, ...patch };
    this.items.set(id, updated);
    return { ...updated };
  }

  getAll(): CleanupFailureRecord[] {
    return [...this.items.values()].map((item) => ({ ...item }));
  }
}

type CleanupJobDbRow = {
  id: string;
  scope: string;
  organization_id: number | null;
  file_id: number | null;
  operation: string;
  storage_backend: string;
  storage_key: string;
  status: string;
  attempts: number;
  max_attempts: number;
  next_attempt_at: Date;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  last_error: string | null;
  created_by_uid: number | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
};

const mapCleanupJobRow = (row: CleanupJobDbRow): CleanupFailureRecord => ({
  id: row.id,
  scope: row.scope as CleanupJobScope,
  organizationId: row.organization_id,
  fileId: row.file_id,
  operation: row.operation as CleanupFailureRecord['operation'],
  storageBackend: row.storage_backend,
  storageKey: row.storage_key,
  status: row.status as CleanupFailureStatus,
  attempts: row.attempts,
  maxAttempts: row.max_attempts,
  nextAttemptAt: new Date(row.next_attempt_at),
  leaseOwner: row.lease_owner,
  leaseExpiresAt: row.lease_expires_at ? new Date(row.lease_expires_at) : null,
  lastError: row.last_error,
  createdByUid: row.created_by_uid,
  createdAt: new Date(row.created_at),
  updatedAt: new Date(row.updated_at),
  completedAt: row.completed_at ? new Date(row.completed_at) : null,
});

const resolveJobScope = (input: Pick<EnqueueCleanupJobInput, 'scope' | 'organizationId'>): CleanupJobScope => {
  if (input.scope) return input.scope;
  return input.organizationId !== null ? 'tenant' : 'platform';
};

/**
 * Durable PostgreSQL-backed cleanup job queue operating on
 * `public.stored_file_cleanup_jobs` under the caller's active RLS context.
 *
 * Guarantees:
 * - Active-key deduplication via partial unique index.
 * - Multi-worker atomic claiming via `FOR UPDATE SKIP LOCKED`.
 * - Crash recovery via expired `lease_expires_at` reclamation.
 * - Lease-fenced completion/retry updates (stale workers cannot clobber new owners).
 * - Preserves `completed`, `skipped_referenced`, and `dead_letter` records for audit.
 */
export class PostgresCleanupJobQueue implements CleanupFailureQueue {
  private readonly client: PrismaClient | Prisma.TransactionClient;

  constructor(client: PrismaClient | Prisma.TransactionClient = prisma) {
    this.client = client;
  }

  async enqueue(input: EnqueueCleanupJobInput): Promise<CleanupFailureRecord> {
    const now = input.now ?? new Date();
    const scope = resolveJobScope(input);
    const maxAttempts = Math.min(Math.max(1, input.maxAttempts ?? DEFAULT_CLEANUP_MAX_ATTEMPTS), 50);
    const sanitizedError = input.lastError !== null ? sanitizeCleanupErrorMessage(input.lastError) : null;

    if (!isSafeStorageKey(input.storageKey)) {
      throw new ApiError(422, 'مفتاح التخزين غير صالح لجدولة التنظيف');
    }

    const inserted = await this.client.$queryRaw<CleanupJobDbRow[]>`
      INSERT INTO public.stored_file_cleanup_jobs (
        scope, organization_id, file_id, operation, storage_backend, storage_key,
        status, attempts, max_attempts, next_attempt_at, last_error, created_by_uid,
        created_at, updated_at
      ) VALUES (
        ${scope}, ${input.organizationId}, ${input.fileId}, ${input.operation},
        ${input.storageBackend}, ${input.storageKey}, 'pending', 0, ${maxAttempts},
        ${now}, ${sanitizedError}, ${input.createdByUid ?? null}, ${now}, ${now}
      )
      ON CONFLICT (storage_backend, storage_key)
        WHERE status IN ('pending', 'processing', 'retrying')
      DO NOTHING
      RETURNING *
    `;

    if (inserted.length > 0) {
      return mapCleanupJobRow(inserted[0]);
    }

    // Deduplication hit: return existing active job ONLY if visible in caller's RLS scope.
    const existing = await this.client.$queryRaw<CleanupJobDbRow[]>`
      SELECT *
      FROM public.stored_file_cleanup_jobs
      WHERE storage_backend = ${input.storageBackend}
        AND storage_key = ${input.storageKey}
        AND status IN ('pending', 'processing', 'retrying')
      LIMIT 1
    `;
    if (existing.length > 0) {
      return mapCleanupJobRow(existing[0]);
    }

    // Do not leak another organization's active cleanup job details.
    throw new ApiError(409, 'مهمة تنظيف نشطة مسجلة بالفعل لهذا المفتاح خارج نطاق الرؤية الحالي', {
      code: 'CLEANUP_JOB_CONFLICT',
    });
  }

  async claimDueBatch(params: {
    workerId: string;
    leaseDurationMs?: number;
    limit?: number;
    now?: Date;
  }): Promise<CleanupFailureRecord[]> {
    const workerId = params.workerId.trim().slice(0, 128);
    if (!workerId) throw new Error('workerId is required to claim cleanup jobs');
    const now = params.now ?? new Date();
    const leaseDurationMs = Math.max(1_000, params.leaseDurationMs ?? DEFAULT_CLEANUP_LEASE_MS);
    const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
    const limit = Math.min(Math.max(1, params.limit ?? 50), MAX_PURGE_BATCH_SIZE);

    const claimed = await this.client.$queryRaw<CleanupJobDbRow[]>`
      WITH due_jobs AS (
        SELECT id
        FROM public.stored_file_cleanup_jobs
        WHERE (
          (status IN ('pending', 'retrying') AND next_attempt_at <= ${now})
          OR (status = 'processing' AND lease_expires_at <= ${now})
        )
        ORDER BY next_attempt_at ASC, created_at ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${limit}
      )
      UPDATE public.stored_file_cleanup_jobs AS j
      SET status = 'processing',
          lease_owner = ${workerId},
          lease_expires_at = ${leaseExpiresAt},
          updated_at = NOW()
      FROM due_jobs
      WHERE j.id = due_jobs.id
      RETURNING j.*
    `;
    return claimed.map(mapCleanupJobRow);
  }

  async completeClaimed(params: {
    id: string;
    workerId: string;
    attempts: number;
    status: 'completed' | 'skipped_referenced';
    now?: Date;
  }): Promise<CleanupFailureRecord | null> {
    const now = params.now ?? new Date();
    const rows = await this.client.$queryRaw<CleanupJobDbRow[]>`
      UPDATE public.stored_file_cleanup_jobs
      SET status = ${params.status},
          attempts = ${params.attempts},
          lease_owner = NULL,
          lease_expires_at = NULL,
          last_error = NULL,
          completed_at = ${now},
          updated_at = NOW()
      WHERE id = ${params.id}::uuid
        AND status = 'processing'
        AND lease_owner = ${params.workerId}
      RETURNING *
    `;
    return rows.length > 0 ? mapCleanupJobRow(rows[0]) : null;
  }

  async failClaimed(params: {
    id: string;
    workerId: string;
    attempts: number;
    maxAttempts: number;
    lastError: string;
    retryPolicy?: CleanupRetryPolicy;
    now?: Date;
  }): Promise<{ record: CleanupFailureRecord | null; status: 'retrying' | 'dead_letter' | 'lease_lost' }> {
    const now = params.now ?? new Date();
    const sanitizedError = sanitizeCleanupErrorMessage(params.lastError);
    const exhausted = params.attempts >= params.maxAttempts;
    const nextStatus = exhausted ? 'dead_letter' : 'retrying';
    const nextAttemptAt = exhausted
      ? now
      : new Date(now.getTime() + computeBackoffDelayMs(params.attempts, params.retryPolicy ?? DEFAULT_CLEANUP_RETRY_POLICY));
    const completedAt = exhausted ? now : null;

    const rows = await this.client.$queryRaw<CleanupJobDbRow[]>`
      UPDATE public.stored_file_cleanup_jobs
      SET status = ${nextStatus},
          attempts = ${params.attempts},
          next_attempt_at = ${nextAttemptAt},
          lease_owner = NULL,
          lease_expires_at = NULL,
          last_error = ${sanitizedError},
          completed_at = ${completedAt},
          updated_at = NOW()
      WHERE id = ${params.id}::uuid
        AND status = 'processing'
        AND lease_owner = ${params.workerId}
      RETURNING *
    `;
    if (rows.length === 0) return { record: null, status: 'lease_lost' };
    return { record: mapCleanupJobRow(rows[0]), status: nextStatus };
  }

  async listDue(now: Date, limit: number): Promise<CleanupFailureRecord[]> {
    const safeLimit = Math.min(Math.max(0, limit), MAX_PURGE_BATCH_SIZE);
    const rows = await this.client.$queryRaw<CleanupJobDbRow[]>`
      SELECT *
      FROM public.stored_file_cleanup_jobs
      WHERE (
        (status IN ('pending', 'retrying') AND next_attempt_at <= ${now})
        OR (status = 'processing' AND lease_expires_at <= ${now})
      )
      ORDER BY next_attempt_at ASC, created_at ASC, id ASC
      LIMIT ${safeLimit}
    `;
    return rows.map(mapCleanupJobRow);
  }

  async listDeadLetter(limit = 50): Promise<CleanupFailureRecord[]> {
    const safeLimit = Math.min(Math.max(1, limit), MAX_PURGE_BATCH_SIZE);
    const rows = await this.client.$queryRaw<CleanupJobDbRow[]>`
      SELECT *
      FROM public.stored_file_cleanup_jobs
      WHERE status = 'dead_letter'
      ORDER BY updated_at DESC, id ASC
      LIMIT ${safeLimit}
    `;
    return rows.map(mapCleanupJobRow);
  }

  async update(
    id: string,
    patch: Partial<
      Pick<
        CleanupFailureRecord,
        'attempts' | 'status' | 'nextAttemptAt' | 'leaseOwner' | 'leaseExpiresAt' | 'lastError' | 'updatedAt' | 'completedAt'
      >
    >
  ): Promise<CleanupFailureRecord | null> {
    const normalizedStatus =
      patch.status === 'succeeded'
        ? 'completed'
        : patch.status === 'exhausted'
          ? 'dead_letter'
          : patch.status;
    const sanitizedError =
      patch.lastError !== undefined
        ? patch.lastError === null
          ? null
          : sanitizeCleanupErrorMessage(patch.lastError)
        : undefined;

    const updated = await this.client.stored_file_cleanup_jobs.updateMany({
      where: { id },
      data: {
        ...(patch.attempts !== undefined ? { attempts: patch.attempts } : {}),
        ...(normalizedStatus !== undefined ? { status: normalizedStatus } : {}),
        ...(patch.nextAttemptAt !== undefined ? { next_attempt_at: patch.nextAttemptAt } : {}),
        ...(patch.leaseOwner !== undefined ? { lease_owner: patch.leaseOwner } : {}),
        ...(patch.leaseExpiresAt !== undefined ? { lease_expires_at: patch.leaseExpiresAt } : {}),
        ...(sanitizedError !== undefined ? { last_error: sanitizedError } : {}),
        ...(patch.completedAt !== undefined ? { completed_at: patch.completedAt } : {}),
      },
    });
    if (updated.count === 0) return null;
    const row = await this.client.stored_file_cleanup_jobs.findUnique({ where: { id } });
    return row ? mapCleanupJobRow(row as unknown as CleanupJobDbRow) : null;
  }
}

/**
 * Default global reference checker backed by PostgreSQL's narrow
 * `SECURITY DEFINER` function `public.cfms_count_storage_key_references`.
 */
export const createDefaultGlobalReferenceChecker = (
  client: PrismaClient | Prisma.TransactionClient = prisma
): GlobalReferenceChecker => ({ storageBackend, storageKey }) =>
  getGlobalStorageKeyReferenceCount({ storageBackend, storageKey }, client);

/**
 * Registers the durable PostgreSQL post-commit cleanup failure handler
 * unconditionally during storage initialization so failed physical cleanups
 * are persisted in `public.stored_file_cleanup_jobs` even when the periodic
 * cleanup worker is disabled.
 */
export const registerDurablePostCommitCleanupHandler = (
  client: PrismaClient | Prisma.TransactionClient = prisma
): void => {
  const durableQueue = new PostgresCleanupJobQueue(client);
  setPostCommitCleanupFailureHandler(async (details) => {
    await durableQueue.enqueue({
      scope: details.organizationId !== null ? 'tenant' : 'platform',
      operation: details.operation,
      fileId: details.fileId,
      organizationId: details.organizationId,
      storageBackend: details.storageBackend,
      storageKey: details.storageKey,
      lastError: details.error instanceof Error ? details.error.message : String(details.error),
    });
    return true;
  });
};

/**
 * Operational entry point for retention purging that always wires the
 * PostgreSQL global reference checker (`cfms_count_storage_key_references`)
 * while preserving `dryRun: true` as the safe default.
 */
export const runOperationalRetentionPurge = (
  params: Omit<RetentionPurgeParams, 'globalReferenceChecker'>
): Promise<RetentionPurgeReport> =>
  runRetentionPurge({
    ...params,
    globalReferenceChecker: createDefaultGlobalReferenceChecker(params.client ?? prisma),
  });

export interface CleanupQueueHealthSnapshot {
  pending: number;
  processing: number;
  retrying: number;
  completed: number;
  skippedReferenced: number;
  deadLetter: number;
  expiredProcessing: number;
  oldestPendingAgeSeconds: number | null;
}

/**
 * Returns aggregate-only operational health metrics for
 * `public.stored_file_cleanup_jobs` visible within the caller's active RLS
 * scope. Never exposes storage keys, host paths, error strings, or org IDs.
 */
export const getStorageCleanupQueueHealth = async (
  client: PrismaClient | Prisma.TransactionClient = prisma,
  now: Date = new Date()
): Promise<CleanupQueueHealthSnapshot> => {
  const rows = await client.$queryRaw<
    Array<{
      pending: number | bigint;
      processing: number | bigint;
      retrying: number | bigint;
      completed: number | bigint;
      skipped_referenced: number | bigint;
      dead_letter: number | bigint;
      expired_processing: number | bigint;
      oldest_pending_at: Date | null;
    }>
  >`
    SELECT
      pg_catalog.count(*) FILTER (WHERE status = 'pending') AS pending,
      pg_catalog.count(*) FILTER (WHERE status = 'processing') AS processing,
      pg_catalog.count(*) FILTER (WHERE status = 'retrying') AS retrying,
      pg_catalog.count(*) FILTER (WHERE status = 'completed') AS completed,
      pg_catalog.count(*) FILTER (WHERE status = 'skipped_referenced') AS skipped_referenced,
      pg_catalog.count(*) FILTER (WHERE status = 'dead_letter') AS dead_letter,
      pg_catalog.count(*) FILTER (WHERE status = 'processing' AND lease_expires_at <= ${now}) AS expired_processing,
      MIN(created_at) FILTER (WHERE status IN ('pending', 'retrying')) AS oldest_pending_at
    FROM public.stored_file_cleanup_jobs
  `;
  const row = rows[0];
  const oldestAt = row?.oldest_pending_at ? new Date(row.oldest_pending_at) : null;
  const oldestPendingAgeSeconds =
    oldestAt && Number.isFinite(oldestAt.getTime())
      ? Math.max(0, Math.floor((now.getTime() - oldestAt.getTime()) / 1000))
      : null;

  return {
    pending: Number(row?.pending ?? 0),
    processing: Number(row?.processing ?? 0),
    retrying: Number(row?.retrying ?? 0),
    completed: Number(row?.completed ?? 0),
    skippedReferenced: Number(row?.skipped_referenced ?? 0),
    deadLetter: Number(row?.dead_letter ?? 0),
    expiredProcessing: Number(row?.expired_processing ?? 0),
    oldestPendingAgeSeconds,
  };
};

export type GlobalReferenceChecker = (params: {
  storageBackend: string;
  storageKey: string;
}) => Promise<number>;

export interface CleanupAuditSink {
  record(event: {
    organizationId: number | null;
    actorUserId: number | null;
    action: string;
    entityType: string;
    entityId: number | null;
    metadata: Prisma.InputJsonValue;
  }): Promise<unknown>;
}

const defaultAuditSink: CleanupAuditSink = {
  record: (event) => recordAuditEvent(prisma, event),
};

// In-process concurrency guard preventing overlapping cleanup jobs in the same scope.
const activeCleanupJobLocks = new Set<string>();

export const isCleanupJobRunning = (scopeKey: string): boolean =>
  activeCleanupJobLocks.has(scopeKey);

export const withCleanupJobLock = async <T>(
  scopeKey: string,
  fn: () => Promise<T>
): Promise<T> => {
  if (activeCleanupJobLocks.has(scopeKey)) {
    throw new ApiError(409, 'توجد عملية تنظيف ملفات قيد التنفيذ بالفعل لهذا النطاق', {
      code: 'CLEANUP_JOB_ALREADY_RUNNING',
    });
  }
  activeCleanupJobLocks.add(scopeKey);
  try {
    return await fn();
  } finally {
    activeCleanupJobLocks.delete(scopeKey);
  }
};

export const validateRetentionPolicy = (
  input: Partial<StorageRetentionPolicy> = {}
): StorageRetentionPolicy => {
  const minRetentionDays = input.minRetentionDays ?? DEFAULT_RETENTION_MIN_DAYS;
  const maxRetentionDays = input.maxRetentionDays ?? DEFAULT_RETENTION_MAX_DAYS;
  const defaultRetentionDays = input.defaultRetentionDays ?? DEFAULT_FILE_RETENTION_DAYS;
  const maxBatchSize = input.maxBatchSize ?? MAX_PURGE_BATCH_SIZE;
  const batchSize = input.batchSize ?? DEFAULT_PURGE_BATCH_SIZE;

  if (!Number.isInteger(minRetentionDays) || minRetentionDays < 1) {
    throw new ApiError(422, 'الحد الأدنى لفترة الاحتفاظ غير صالح');
  }
  if (!Number.isInteger(maxRetentionDays) || maxRetentionDays < minRetentionDays) {
    throw new ApiError(422, 'الحد الأقصى لفترة الاحتفاظ غير صالح');
  }
  if (
    !Number.isInteger(defaultRetentionDays)
    || defaultRetentionDays < minRetentionDays
    || defaultRetentionDays > maxRetentionDays
  ) {
    throw new ApiError(422, `فترة الاحتفاظ الافتراضية يجب أن تكون بين ${minRetentionDays} و ${maxRetentionDays} يوماً`);
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > maxBatchSize) {
    throw new ApiError(422, `حجم الدفعة يجب أن يكون بين 1 و ${maxBatchSize}`);
  }

  const normalizedOverrides: Record<string, number> = {};
  if (input.byEntityType) {
    for (const [entityType, days] of Object.entries(input.byEntityType)) {
      if (!Number.isInteger(days) || days < minRetentionDays || days > maxRetentionDays) {
        throw new ApiError(422, `فترة الاحتفاظ لنوع الكيان '${entityType}' يجب أن تكون بين ${minRetentionDays} و ${maxRetentionDays} يوماً`);
      }
      normalizedOverrides[entityType] = days;
    }
  }

  return {
    defaultRetentionDays,
    minRetentionDays,
    maxRetentionDays,
    byEntityType: normalizedOverrides,
    batchSize,
    maxBatchSize,
  };
};

export const resolveEffectiveRetentionDays = (
  entityType: string,
  policy: StorageRetentionPolicy
): number => policy.byEntityType?.[entityType] ?? policy.defaultRetentionDays;

export const evaluateFileRetentionEligibility = (
  file: {
    entityType: string;
    deletedAt: Date | null;
    variantCount?: number;
    referenceCount?: number;
  },
  policy: StorageRetentionPolicy,
  now: Date = new Date()
): RetentionEligibilityResult => {
  const effectiveRetentionDays = resolveEffectiveRetentionDays(file.entityType, policy);
  if (!file.deletedAt) {
    return {
      eligible: false,
      reason: 'file_is_active',
      effectiveRetentionDays,
      eligibleAt: null,
    };
  }

  const eligibleAtDate = new Date(file.deletedAt.getTime() + effectiveRetentionDays * MS_PER_DAY);
  if (now.getTime() < eligibleAtDate.getTime()) {
    return {
      eligible: false,
      reason: 'retention_period_active',
      effectiveRetentionDays,
      eligibleAt: eligibleAtDate.toISOString(),
    };
  }

  if ((file.variantCount ?? 0) > 0) {
    return {
      eligible: false,
      reason: 'has_variants',
      effectiveRetentionDays,
      eligibleAt: eligibleAtDate.toISOString(),
    };
  }

  if ((file.referenceCount ?? 0) > 0) {
    return {
      eligible: false,
      reason: 'has_active_references',
      effectiveRetentionDays,
      eligibleAt: eligibleAtDate.toISOString(),
    };
  }

  return {
    eligible: true,
    reason: 'eligible',
    effectiveRetentionDays,
    eligibleAt: eligibleAtDate.toISOString(),
  };
};

export const computeBackoffDelayMs = (
  attempt: number,
  policy: CleanupRetryPolicy = DEFAULT_CLEANUP_RETRY_POLICY
): number => {
  const exponent = Math.max(0, attempt - 1);
  const delay = policy.baseDelayMs * Math.pow(2, exponent);
  return Math.min(delay, policy.maxDelayMs);
};

const emitGovernanceLog = (payload: Record<string, unknown>): void => {
  console.warn(JSON.stringify(payload));
};

export type RetentionPurgeActor =
  | FileActorContext
  | { scope: 'global_maintenance'; userId: number | null; isSystem: true; hasGlobalPermission: true };

export interface RetentionPurgeParams {
  actor: RetentionPurgeActor;
  client?: PrismaClient | Prisma.TransactionClient;
  policy?: Partial<StorageRetentionPolicy>;
  /** Defaults to `true` (safe read-only simulation). */
  dryRun?: boolean;
  /** Resume cursor: only inspect rows with `id > afterId`. */
  afterId?: number;
  /** Allows callers to cancel safely between rows. */
  signal?: AbortSignal;
  /**
   * Required for destructive cross-organization safety when `dryRun: false`:
   * provide either an approved `globalReferenceChecker` or run with a genuine
   * global-visibility maintenance client (`hasGlobalVisibility: true`).
   */
  globalReferenceChecker?: GlobalReferenceChecker;
  hasGlobalVisibility?: boolean;
  retryQueue?: CleanupFailureQueue;
  auditSink?: CleanupAuditSink;
  storageOptions?: StorageOptions;
  now?: Date;
}

export interface RetentionPurgeItemResult {
  fileId: number;
  organizationId: number | null;
  entityType: string;
  action: 'would_purge' | 'purged' | 'skipped';
  reason: string;
  physicalDeleted: boolean;
  queuedForRetry: boolean;
}

export interface RetentionPurgeReport {
  dryRun: boolean;
  scope: RetentionPurgeActor['scope'];
  organizationId: number | null;
  policy: StorageRetentionPolicy;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  interrupted: boolean;
  nextCursorId: number | null;
  metrics: {
    scanned: number;
    eligible: number;
    purged: number;
    skipped: number;
    physicalDeleted: number;
    physicalCleanupQueued: number;
    errors: number;
  };
  items: RetentionPurgeItemResult[];
}

const authorizeRetentionPurgeScope = (
  actor: RetentionPurgeActor,
  hasGlobalVisibility: boolean
): { scopeKey: string; organizationId: number | null; whereOrg: Prisma.stored_filesWhereInput } => {
  if (actor.scope === 'tenant') {
    if (hasGlobalVisibility) {
      throw new ApiError(403, 'لا تملك صلاحية تنفيذ التنظيف الشامل عبر المؤسسات');
    }
    if (!Number.isSafeInteger(actor.organizationId) || actor.organizationId <= 0) {
      throw new ApiError(403, 'سياق المؤسسة الفعالة غير صالح');
    }
    return {
      scopeKey: `retention:tenant:${actor.organizationId}`,
      organizationId: actor.organizationId,
      whereOrg: { organization_id: actor.organizationId },
    };
  }

  if (actor.scope === 'platform') {
    if (!actor.hasPlatformPermission) {
      throw new ApiError(403, 'لا تملك صلاحية إدارة تنظيف ملفات المنصة');
    }
    return {
      scopeKey: 'retention:platform',
      organizationId: null,
      whereOrg: { organization_id: null },
    };
  }

  if (actor.scope === 'global_maintenance') {
    if (!actor.isSystem || !actor.hasGlobalPermission) {
      throw new ApiError(403, 'لا تملك صلاحية تنفيذ التنظيف الشامل للنظام');
    }
    return {
      scopeKey: 'retention:global',
      organizationId: null,
      whereOrg: {},
    };
  }

  throw new ApiError(403, 'نطاق تنفيذ التنظيف غير صالح');
};

/**
 * Evaluates and (when `dryRun: false`) safely purges soft-deleted `stored_files`
 * records past their configured retention period.
 *
 * Safety invariants:
 * - Dry-run by default.
 * - Non-overlapping execution via `withCleanupJobLock`.
 * - Destructive mode refuses to run unless global reference safety is established
 *   via `globalReferenceChecker` or `hasGlobalVisibility: true`.
 * - Revalidates `deleted_at`, retention window, variants, and references under
 *   `FOR UPDATE` lock inside the DB transaction immediately before deleting.
 * - Physical deletion runs strictly AFTER DB commit; failures are routed to the
 *   retry queue and logged structurally without misreporting the committed purge.
 */
export const runRetentionPurge = async (
  params: RetentionPurgeParams
): Promise<RetentionPurgeReport> => {
  const dryRun = params.dryRun !== false;
  const hasGlobalVisibility = params.hasGlobalVisibility === true;
  const { scopeKey, organizationId, whereOrg } = authorizeRetentionPurgeScope(
    params.actor,
    hasGlobalVisibility
  );
  const policy = validateRetentionPolicy(params.policy);
  const client = params.client ?? prisma;
  const startedAtDate = params.now ?? new Date();
  const startedMs = Date.now();
  const auditSink = params.auditSink ?? defaultAuditSink;
  const effectiveGlobalReferenceChecker: GlobalReferenceChecker | undefined = params.globalReferenceChecker;

  if (!dryRun && !hasGlobalVisibility && typeof effectiveGlobalReferenceChecker !== 'function') {
    throw new ApiError(
      409,
      'لا يمكن تنفيذ الحذف النهائي دون آلية تحقق عالمية من المراجع عبر المؤسسات',
      { code: 'GLOBAL_REFERENCE_VERIFICATION_REQUIRED' }
    );
  }

  return withCleanupJobLock(scopeKey, async () => {
    const items: RetentionPurgeItemResult[] = [];
    const metrics = {
      scanned: 0,
      eligible: 0,
      purged: 0,
      skipped: 0,
      physicalDeleted: 0,
      physicalCleanupQueued: 0,
      errors: 0,
    };
    let interrupted = false;
    let nextCursorId: number | null = params.afterId ?? null;

    const candidates = await client.stored_files.findMany({
      where: {
        ...whereOrg,
        deleted_at: { not: null },
        ...(params.afterId ? { id: { gt: params.afterId } } : {}),
      },
      orderBy: [{ id: 'asc' }],
      take: policy.batchSize,
      select: {
        id: true,
        organization_id: true,
        entity_type: true,
        storage_backend: true,
        storage_key: true,
        deleted_at: true,
      },
    });

    const countOtherReferences = async (
      storageBackend: string,
      storageKey: string,
      excludeFileId: number,
      db: PrismaClient | Prisma.TransactionClient
    ): Promise<number> => {
      if (effectiveGlobalReferenceChecker) {
        // Checker returns total references across ALL orgs/tables including self.
        const globalTotal = await effectiveGlobalReferenceChecker({ storageBackend, storageKey });
        if (!Number.isSafeInteger(globalTotal) || globalTotal < 0) {
          throw new Error('Global reference checker returned invalid count');
        }
        return Math.max(0, globalTotal - 1);
      }

      // Only reached when hasGlobalVisibility === true (or dryRun === true).
      const storedCount = await db.stored_files.count({
        where: {
          storage_backend: storageBackend,
          storage_key: storageKey,
          id: { not: excludeFileId },
        },
      });
      const attachmentClient = (db as any).complaint_attachments;
      if (!attachmentClient || typeof attachmentClient.count !== 'function') {
        throw new Error('Unable to establish legacy complaint_attachments reference count');
      }
      const bareName = storageKey.includes('/') ? storageKey.slice(storageKey.lastIndexOf('/') + 1) : storageKey;
      const keyCandidates = bareName !== storageKey ? [storageKey, bareName] : [storageKey];
      const legacyCount = await attachmentClient.count({
        where: { stored_file_name: { in: keyCandidates } },
      });
      return storedCount + legacyCount;
    };

    for (const candidate of candidates) {
      if (params.signal?.aborted) {
        interrupted = true;
        break;
      }

      metrics.scanned += 1;
      nextCursorId = candidate.id;

      const variantCount = await client.stored_files.count({
        where: { parent_file_id: candidate.id },
      });
      const otherRefs =
        dryRun && !hasGlobalVisibility && !effectiveGlobalReferenceChecker
          ? 0
          : await countOtherReferences(candidate.storage_backend, candidate.storage_key, candidate.id, client);

      const eligibility = evaluateFileRetentionEligibility(
        {
          entityType: candidate.entity_type,
          deletedAt: candidate.deleted_at,
          variantCount,
          referenceCount: otherRefs,
        },
        policy,
        startedAtDate
      );

      if (!eligibility.eligible) {
        metrics.skipped += 1;
        items.push({
          fileId: candidate.id,
          organizationId: candidate.organization_id,
          entityType: candidate.entity_type,
          action: 'skipped',
          reason: eligibility.reason,
          physicalDeleted: false,
          queuedForRetry: false,
        });
        continue;
      }

      metrics.eligible += 1;

      if (dryRun) {
        items.push({
          fileId: candidate.id,
          organizationId: candidate.organization_id,
          entityType: candidate.entity_type,
          action: 'would_purge',
          reason: 'eligible',
          physicalDeleted: false,
          queuedForRetry: false,
        });
        continue;
      }

      try {
        const committed = await (client as PrismaClient).$transaction(async (tx) => {
          const lockedRows = await tx.$queryRaw<Array<{ id: number }>>`
            SELECT id FROM stored_files WHERE id = ${candidate.id} FOR UPDATE
          `;
          if (!Array.isArray(lockedRows) || lockedRows.length === 0) {
            return { purged: false as const, reason: 'already_deleted' };
          }

          const current = await tx.stored_files.findFirst({
            where: { ...whereOrg, id: candidate.id },
            select: {
              id: true,
              organization_id: true,
              entity_type: true,
              storage_backend: true,
              storage_key: true,
              deleted_at: true,
            },
          });
          if (!current) {
            return { purged: false as const, reason: 'not_visible' };
          }

          const txVariantCount = await tx.stored_files.count({
            where: { parent_file_id: current.id },
          });
          const txOtherRefs = await countOtherReferences(
            current.storage_backend,
            current.storage_key,
            current.id,
            tx
          );
          const recheck = evaluateFileRetentionEligibility(
            {
              entityType: current.entity_type,
              deletedAt: current.deleted_at,
              variantCount: txVariantCount,
              referenceCount: txOtherRefs,
            },
            policy,
            startedAtDate
          );
          if (!recheck.eligible) {
            return { purged: false as const, reason: recheck.reason };
          }

          await tx.stored_files.delete({ where: { id: current.id } });
          return { purged: true as const, row: current };
        });

        if (!committed.purged) {
          metrics.skipped += 1;
          items.push({
            fileId: candidate.id,
            organizationId: candidate.organization_id,
            entityType: candidate.entity_type,
            action: 'skipped',
            reason: committed.reason,
            physicalDeleted: false,
            queuedForRetry: false,
          });
          continue;
        }

        metrics.purged += 1;
        let physicalDeleted = false;
        let queuedForRetry = false;

        try {
          if (isSafeStorageKey(committed.row.storage_key)) {
            const postOtherRefs = await countOtherReferences(
              committed.row.storage_backend,
              committed.row.storage_key,
              committed.row.id,
              client
            );
            if (postOtherRefs === 0) {
              const driver = getStorageDriver(committed.row.storage_backend, params.storageOptions);
              physicalDeleted = await driver.remove(committed.row.storage_key);
              if (physicalDeleted) metrics.physicalDeleted += 1;
            }
          }
        } catch (cleanupErr) {
          const errorMessage = sanitizeCleanupErrorMessage(cleanupErr);
          if (params.retryQueue) {
            await params.retryQueue.enqueue({
              scope:
                params.actor.scope === 'tenant'
                  ? 'tenant'
                  : params.actor.scope === 'global_maintenance'
                    ? 'global'
                    : 'platform',
              operation: 'retention_purge',
              fileId: committed.row.id,
              organizationId: committed.row.organization_id,
              storageBackend: committed.row.storage_backend,
              storageKey: committed.row.storage_key,
              lastError: errorMessage,
              createdByUid: params.actor.userId ?? null,
              now: startedAtDate,
            });
            queuedForRetry = true;
            metrics.physicalCleanupQueued += 1;
          }
          emitGovernanceLog({
            event: 'stored_file_retention_cleanup_failed',
            operation: 'retention_purge',
            fileId: committed.row.id,
            organizationId: committed.row.organization_id,
            storageBackend: committed.row.storage_backend,
            storageKey: committed.row.storage_key,
            error: errorMessage,
            queuedForRetry,
            retryable: true,
          });
        }

        items.push({
          fileId: committed.row.id,
          organizationId: committed.row.organization_id,
          entityType: committed.row.entity_type,
          action: 'purged',
          reason: 'eligible',
          physicalDeleted,
          queuedForRetry,
        });
      } catch (err) {
        metrics.errors += 1;
        emitGovernanceLog({
          event: 'stored_file_retention_row_error',
          fileId: candidate.id,
          organizationId: candidate.organization_id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const finishedAtDate = new Date();
    if (!dryRun && (metrics.purged > 0 || metrics.physicalCleanupQueued > 0 || metrics.errors > 0)) {
      await auditSink.record({
        organizationId,
        actorUserId: params.actor.userId ?? null,
        action: 'storage.retention_purge',
        entityType: 'stored_files',
        entityId: null,
        metadata: {
          scope: params.actor.scope,
          defaultRetentionDays: policy.defaultRetentionDays,
          scanned: metrics.scanned,
          purged: metrics.purged,
          skipped: metrics.skipped,
          physicalDeleted: metrics.physicalDeleted,
          physicalCleanupQueued: metrics.physicalCleanupQueued,
          errors: metrics.errors,
          interrupted,
        },
      });
    }

    return {
      dryRun,
      scope: params.actor.scope,
      organizationId,
      policy,
      startedAt: startedAtDate.toISOString(),
      finishedAt: finishedAtDate.toISOString(),
      durationMs: Math.max(0, Date.now() - startedMs),
      interrupted,
      nextCursorId: candidates.length < policy.batchSize && !interrupted ? null : nextCursorId,
      metrics,
      items,
    };
  });
};

export interface RetryQueueRunResult {
  attempted: number;
  succeeded: number;
  retried: number;
  exhausted: number;
  skippedReferenced: number;
  leaseLost?: number;
  interrupted: boolean;
  durationMs: number;
}

/**
 * Processes due post-commit cleanup failures with bounded attempts, exponential
 * backoff, durable multi-worker lease claiming (when backed by
 * `PostgresCleanupJobQueue`), and global reference-safety checks.
 */
export const processCleanupRetryQueue = async (params: {
  queue: CleanupFailureQueue;
  workerId?: string;
  leaseDurationMs?: number;
  scopeKey?: string;
  batchSize?: number;
  retryPolicy?: CleanupRetryPolicy;
  referenceChecker: GlobalReferenceChecker;
  storageOptions?: StorageOptions;
  signal?: AbortSignal;
  now?: Date;
}): Promise<RetryQueueRunResult> => {
  const scopeKey = params.scopeKey ?? 'retry_queue:global';
  const batchSize = Math.min(Math.max(1, params.batchSize ?? 50), MAX_PURGE_BATCH_SIZE);
  const retryPolicy = params.retryPolicy ?? DEFAULT_CLEANUP_RETRY_POLICY;
  const now = params.now ?? new Date();
  const startedMs = Date.now();
  const isDurable = params.queue instanceof PostgresCleanupJobQueue;
  const workerId = params.workerId?.trim() || `worker-${process.pid}`;
  if (typeof params.referenceChecker !== 'function') {
    throw new ApiError(
      409,
      'لا يمكن معالجة مهام التنظيف دون آلية تحقق عالمية من المراجع',
      { code: 'GLOBAL_REFERENCE_VERIFICATION_REQUIRED' }
    );
  }

  const execute = async (): Promise<RetryQueueRunResult> => {
    const result: RetryQueueRunResult = {
      attempted: 0,
      succeeded: 0,
      retried: 0,
      exhausted: 0,
      skippedReferenced: 0,
      ...(isDurable ? { leaseLost: 0 } : {}),
      interrupted: false,
      durationMs: 0,
    };

    const due = isDurable
      ? await (params.queue as PostgresCleanupJobQueue).claimDueBatch({
          workerId,
          leaseDurationMs: params.leaseDurationMs,
          limit: batchSize,
          now,
        })
      : await params.queue.listDue(now, batchSize);

    for (const item of due) {
      if (params.signal?.aborted) {
        result.interrupted = true;
        break;
      }

      result.attempted += 1;
      const nextAttempt = item.attempts + 1;
      const maxAttempts = Math.min(item.maxAttempts, retryPolicy.maxAttempts);

      const completeJob = async (status: 'completed' | 'skipped_referenced'): Promise<boolean> => {
        if (isDurable) {
          const updated = await (params.queue as PostgresCleanupJobQueue).completeClaimed({
            id: item.id,
            workerId,
            attempts: nextAttempt,
            status,
            now,
          });
          if (!updated) {
            result.leaseLost = (result.leaseLost ?? 0) + 1;
            return false;
          }
          return true;
        }
        await params.queue.update(item.id, {
          attempts: nextAttempt,
          status: status === 'completed' ? 'succeeded' : 'skipped_referenced',
          lastError: null,
          updatedAt: now,
        });
        return true;
      };

      const failJob = async (errorMessage: string, forceDeadLetter = false): Promise<void> => {
        const sanitized = sanitizeCleanupErrorMessage(errorMessage);
        if (isDurable) {
          const outcome = await (params.queue as PostgresCleanupJobQueue).failClaimed({
            id: item.id,
            workerId,
            attempts: nextAttempt,
            maxAttempts: forceDeadLetter ? nextAttempt : maxAttempts,
            lastError: sanitized,
            retryPolicy,
            now,
          });
          if (outcome.status === 'lease_lost') {
            result.leaseLost = (result.leaseLost ?? 0) + 1;
            return;
          }
          if (outcome.status === 'dead_letter') {
            result.exhausted += 1;
            emitGovernanceLog({
              event: 'stored_file_cleanup_retry_exhausted',
              jobId: item.id,
              operation: item.operation,
              fileId: item.fileId,
              organizationId: item.organizationId,
              storageBackend: item.storageBackend,
              storageKey: item.storageKey,
              attempts: nextAttempt,
              error: sanitized,
              retryable: false,
            });
          } else {
            result.retried += 1;
          }
          return;
        }

        if (forceDeadLetter || nextAttempt >= maxAttempts) {
          await params.queue.update(item.id, {
            attempts: nextAttempt,
            status: 'exhausted',
            lastError: sanitized,
            updatedAt: now,
          });
          result.exhausted += 1;
          emitGovernanceLog({
            event: 'stored_file_cleanup_retry_exhausted',
            jobId: item.id,
            operation: item.operation,
            fileId: item.fileId,
            organizationId: item.organizationId,
            storageBackend: item.storageBackend,
            storageKey: item.storageKey,
            attempts: nextAttempt,
            error: sanitized,
            retryable: false,
          });
        } else {
          const delayMs = computeBackoffDelayMs(nextAttempt, retryPolicy);
          await params.queue.update(item.id, {
            attempts: nextAttempt,
            status: 'retrying',
            nextAttemptAt: new Date(now.getTime() + delayMs),
            lastError: sanitized,
            updatedAt: now,
          });
          result.retried += 1;
        }
      };

      try {
        if (!isSafeStorageKey(item.storageKey)) {
          await failJob('Unsafe storage key', true);
          continue;
        }

        const refs = await params.referenceChecker({
          storageBackend: item.storageBackend,
          storageKey: item.storageKey,
        });
        if (!Number.isSafeInteger(refs) || refs < 0) {
          throw new Error('Reference checker returned invalid count');
        }
        if (refs > 0) {
          if (await completeJob('skipped_referenced')) {
            result.skippedReferenced += 1;
          }
          continue;
        }

        const driver = getStorageDriver(item.storageBackend, params.storageOptions);
        // `remove` returns true if deleted, false if already absent (ENOENT is idempotent success).
        await driver.remove(item.storageKey);
        if (await completeJob('completed')) {
          result.succeeded += 1;
        }
      } catch (err) {
        await failJob(err instanceof Error ? err.message : String(err));
      }
    }

    result.durationMs = Math.max(0, Date.now() - startedMs);
    return result;
  };

  // Durable PostgreSQL queues coordinate across multiple workers via FOR UPDATE SKIP LOCKED
  // and leases — do not block concurrent workers with an in-process Set lock.
  if (isDurable) {
    return execute();
  }
  return withCleanupJobLock(scopeKey, execute);
};
