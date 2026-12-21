import os from 'node:os';
import type { PrismaClient } from '@prisma/client';
import prisma from '../prisma/client';
import { runWithRlsContext, type RlsContext } from '../utils/rlsContext';
import {
  DEFAULT_CLEANUP_LEASE_MS,
  DEFAULT_CLEANUP_RETRY_POLICY,
  PostgresCleanupJobQueue,
  createDefaultGlobalReferenceChecker,
  processCleanupRetryQueue,
  sanitizeCleanupErrorMessage,
  type CleanupRetryPolicy,
  type RetryQueueRunResult,
} from '../services/storageGovernanceService';
import type { StorageOptions } from '../services/fileStorageService';

export const DEFAULT_STORAGE_CLEANUP_POLL_INTERVAL_MS = 60_000;
export const MIN_STORAGE_CLEANUP_POLL_INTERVAL_MS = 5_000;
export const MAX_STORAGE_CLEANUP_POLL_INTERVAL_MS = 3_600_000;

export const DEFAULT_STORAGE_CLEANUP_BATCH_SIZE = 25;
export const MIN_STORAGE_CLEANUP_BATCH_SIZE = 1;
export const MAX_STORAGE_CLEANUP_BATCH_SIZE = 100;

export const MIN_STORAGE_CLEANUP_LEASE_MS = 10_000;
export const MAX_STORAGE_CLEANUP_LEASE_MS = 1_800_000;

export interface StorageCleanupWorkerConfig {
  enabled: boolean;
  pollIntervalMs: number;
  batchSize: number;
  leaseDurationMs: number;
  workerId: string;
}

export interface StorageCleanupWorkerCycleSummary {
  workerId: string;
  scope: RlsContext['mode'];
  attempted: number;
  succeeded: number;
  retried: number;
  exhausted: number;
  skippedReferenced: number;
  leaseLost: number;
  interrupted: boolean;
  durationMs: number;
  error?: string;
}

export interface StorageCleanupWorkerOptions {
  client?: PrismaClient;
  rlsContext?: RlsContext;
  pollIntervalMs?: number;
  batchSize?: number;
  leaseDurationMs?: number;
  workerId?: string;
  retryPolicy?: CleanupRetryPolicy;
  storageOptions?: StorageOptions;
  enabled?: boolean;
}

const parseBoundedInt = (
  raw: string | number | undefined,
  fallback: number,
  min: number,
  max: number
): number => {
  if (raw === undefined || raw === '') return fallback;
  const parsed = typeof raw === 'number' ? raw : Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
};

export const resolveStorageCleanupWorkerConfig = (
  overrides: Partial<StorageCleanupWorkerOptions> = {},
  env: NodeJS.ProcessEnv = process.env
): StorageCleanupWorkerConfig => {
  const enabled =
    overrides.enabled !== undefined
      ? Boolean(overrides.enabled)
      : env.STORAGE_CLEANUP_WORKER_ENABLED?.trim().toLowerCase() === 'true';

  const pollIntervalMs = parseBoundedInt(
    overrides.pollIntervalMs ?? env.STORAGE_CLEANUP_POLL_INTERVAL_MS,
    DEFAULT_STORAGE_CLEANUP_POLL_INTERVAL_MS,
    MIN_STORAGE_CLEANUP_POLL_INTERVAL_MS,
    MAX_STORAGE_CLEANUP_POLL_INTERVAL_MS
  );
  const batchSize = parseBoundedInt(
    overrides.batchSize ?? env.STORAGE_CLEANUP_BATCH_SIZE,
    DEFAULT_STORAGE_CLEANUP_BATCH_SIZE,
    MIN_STORAGE_CLEANUP_BATCH_SIZE,
    MAX_STORAGE_CLEANUP_BATCH_SIZE
  );
  const leaseDurationMs = parseBoundedInt(
    overrides.leaseDurationMs ?? env.STORAGE_CLEANUP_LEASE_MS,
    DEFAULT_CLEANUP_LEASE_MS,
    MIN_STORAGE_CLEANUP_LEASE_MS,
    MAX_STORAGE_CLEANUP_LEASE_MS
  );
  const rawWorkerId = overrides.workerId?.trim() || `cfms-storage-${os.hostname()}-${process.pid}`;
  const workerId = rawWorkerId.slice(0, 128);

  return { enabled, pollIntervalMs, batchSize, leaseDurationMs, workerId };
};

let workerIntervalTimer: NodeJS.Timeout | null = null;
let isCycleRunning = false;
let activeAbortController: AbortController | null = null;
let activeCyclePromise: Promise<StorageCleanupWorkerCycleSummary | null> | null = null;

/**
 * Emits operational metrics only — never logs storage keys, host paths, or tenant metadata.
 */
const logWorkerCycle = (event: string, summary: Record<string, unknown>): void => {
  console.info(JSON.stringify({ event, ...summary }));
};

/**
 * Executes a single bounded, non-overlapping cleanup cycle against the durable
 * PostgreSQL queue under an explicit RLS context.
 * Defaults to `platform_admin` scope so `scope IN ('platform', 'global')` jobs
 * are processed without weakening tenant RLS isolation.
 */
export const runStorageCleanupCycle = async (
  options: StorageCleanupWorkerOptions = {}
): Promise<StorageCleanupWorkerCycleSummary | null> => {
  if (isCycleRunning) return null;
  isCycleRunning = true;
  const controller = new AbortController();
  activeAbortController = controller;

  const config = resolveStorageCleanupWorkerConfig({ ...options, enabled: true });
  const client = options.client ?? prisma;
  const rlsContext: RlsContext = options.rlsContext ?? { mode: 'platform_admin' };
  const startedAt = Date.now();

  const cycle = async (): Promise<StorageCleanupWorkerCycleSummary> => {
    try {
      const queue = new PostgresCleanupJobQueue(client);
      const result: RetryQueueRunResult = await runWithRlsContext(rlsContext, () =>
        processCleanupRetryQueue({
          queue,
          workerId: config.workerId,
          leaseDurationMs: config.leaseDurationMs,
          batchSize: config.batchSize,
          retryPolicy: options.retryPolicy ?? DEFAULT_CLEANUP_RETRY_POLICY,
          referenceChecker: createDefaultGlobalReferenceChecker(client),
          storageOptions: options.storageOptions,
          signal: controller.signal,
        })
      );

      const summary: StorageCleanupWorkerCycleSummary = {
        workerId: config.workerId,
        scope: rlsContext.mode,
        attempted: result.attempted,
        succeeded: result.succeeded,
        retried: result.retried,
        exhausted: result.exhausted,
        skippedReferenced: result.skippedReferenced,
        leaseLost: result.leaseLost ?? 0,
        interrupted: result.interrupted,
        durationMs: result.durationMs,
      };
      if (result.attempted > 0 || result.exhausted > 0 || result.interrupted) {
        logWorkerCycle('storage_cleanup_worker_cycle', { ...summary });
      }
      return summary;
    } catch (err) {
      const safeMessage = sanitizeCleanupErrorMessage(err);
      const summary: StorageCleanupWorkerCycleSummary = {
        workerId: config.workerId,
        scope: rlsContext.mode,
        attempted: 0,
        succeeded: 0,
        retried: 0,
        exhausted: 0,
        skippedReferenced: 0,
        leaseLost: 0,
        interrupted: controller.signal.aborted,
        durationMs: Math.max(0, Date.now() - startedAt),
        error: safeMessage,
      };
      console.error(JSON.stringify({ event: 'storage_cleanup_worker_error', ...summary }));
      return summary;
    } finally {
      isCycleRunning = false;
      activeAbortController = null;
      activeCyclePromise = null;
    }
  };

  activeCyclePromise = cycle();
  return activeCyclePromise;
};

export const isStorageCleanupWorkerRunning = (): boolean => workerIntervalTimer !== null;

/**
 * Starts the periodic durable storage cleanup worker idempotently.
 * Refuses to auto-start in `NODE_ENV=test` or when disabled unless explicitly
 * overridden via `options.enabled = true` by a test harness.
 */
export const startStorageCleanupWorker = (
  options: StorageCleanupWorkerOptions = {}
): NodeJS.Timeout | null => {
  if (workerIntervalTimer) return workerIntervalTimer;

  const config = resolveStorageCleanupWorkerConfig(options);
  if (!config.enabled) return null;
  if (process.env.NODE_ENV === 'test' && options.enabled !== true) return null;

  workerIntervalTimer = setInterval(() => {
    void runStorageCleanupCycle({ ...options, enabled: true });
  }, config.pollIntervalMs);
  if (workerIntervalTimer.unref) workerIntervalTimer.unref();

  logWorkerCycle('storage_cleanup_worker_started', {
    workerId: config.workerId,
    pollIntervalMs: config.pollIntervalMs,
    batchSize: config.batchSize,
    leaseDurationMs: config.leaseDurationMs,
    scope: (options.rlsContext ?? { mode: 'platform_admin' }).mode,
  });

  return workerIntervalTimer;
};

/**
 * Stops the periodic timer and signals any in-flight cycle to abort cleanly
 * between jobs, waiting up to `timeoutMs` for orderly completion.
 */
export const stopStorageCleanupWorker = async (timeoutMs = 10_000): Promise<void> => {
  if (workerIntervalTimer) {
    clearInterval(workerIntervalTimer);
    workerIntervalTimer = null;
  }
  if (activeAbortController) {
    activeAbortController.abort();
  }
  const inFlight = activeCyclePromise;
  if (!inFlight) return;

  let timeoutHandle: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      inFlight,
      new Promise<void>((resolve) => {
        timeoutHandle = setTimeout(resolve, Math.max(0, timeoutMs));
        if (timeoutHandle.unref) timeoutHandle.unref();
      }),
    ]);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
};
