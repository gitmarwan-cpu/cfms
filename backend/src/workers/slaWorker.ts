import { evaluateAllOrganizationsSla } from '../services/slaService';
import { processNotificationOutboxBatch } from '../services/notificationService';

let workerIntervalTimer: NodeJS.Timeout | null = null;
let isCycleRunning = false;

export interface SlaEvaluationResult {
  organizationsEvaluated: number;
  evaluated: number;
  overdue: number;
  escalated: number;
}

export interface OutboxBatchResult {
  processed: number;
}

export interface SlaWorkerCycleResult {
  organizationsEvaluated?: number;
  evaluated?: number;
  overdue?: number;
  escalated?: number;
  sla: SlaEvaluationResult | null;
  outbox: OutboxBatchResult | null;
  errors: {
    sla?: string;
    outbox?: string;
  };
}

export const runSlaWorkerCycle = async (): Promise<SlaWorkerCycleResult | null> => {
  if (isCycleRunning) return null;
  isCycleRunning = true;

  let slaResult: SlaEvaluationResult | null = null;
  let outboxResult: OutboxBatchResult | null = null;
  const errors: { sla?: string; outbox?: string } = {};

  try {
    // Step 1: SLA Evaluation (isolated execution)
    try {
      slaResult = await evaluateAllOrganizationsSla();
    } catch (error) {
      const message = (error as Error)?.message || String(error);
      errors.sla = message;
      console.error('[SLA Evaluation] Periodic evaluation error:', message);
    }

    // Step 2: Notification Outbox Processing (isolated execution - runs even if SLA fails)
    try {
      const processed = await processNotificationOutboxBatch();
      outboxResult = { processed };
    } catch (error) {
      const message = (error as Error)?.message || String(error);
      errors.outbox = message;
      console.error('[Notification Outbox] Periodic batch processing error:', message);
    }

    return {
      ...(slaResult || {}),
      sla: slaResult,
      outbox: outboxResult,
      errors,
    };
  } finally {
    isCycleRunning = false;
  }
};

export const startSlaEvaluationWorker = (intervalMs: number = 60000): NodeJS.Timeout => {
  if (workerIntervalTimer) return workerIntervalTimer;
  workerIntervalTimer = setInterval(() => {
    void runSlaWorkerCycle();
  }, intervalMs);
  if (workerIntervalTimer.unref) workerIntervalTimer.unref();
  return workerIntervalTimer;
};

export const stopSlaEvaluationWorker = (): void => {
  if (workerIntervalTimer) {
    clearInterval(workerIntervalTimer);
    workerIntervalTimer = null;
  }
};
