'use strict';

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: {},
}));

jest.mock('../src/services/slaService', () => ({
  __esModule: true,
  evaluateAllOrganizationsSla: jest.fn(),
}));

jest.mock('../src/services/notificationService', () => ({
  __esModule: true,
  processNotificationOutboxBatch: jest.fn(),
}));

const { evaluateAllOrganizationsSla } = require('../src/services/slaService');
const { processNotificationOutboxBatch } = require('../src/services/notificationService');
const {
  runSlaWorkerCycle,
  startSlaEvaluationWorker,
  stopSlaEvaluationWorker,
} = require('../src/workers/slaWorker');

describe('WP-R2.1: SLA Worker & Notification Outbox Failure Isolation (Unit Tests)', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    stopSlaEvaluationWorker();
    consoleErrorSpy.mockRestore();
  });

  it('1. executes both operations sequentially when both succeed', async () => {
    const mockSlaResult = {
      organizationsEvaluated: 4,
      evaluated: 12,
      overdue: 2,
      escalated: 1,
    };
    evaluateAllOrganizationsSla.mockResolvedValueOnce(mockSlaResult);
    processNotificationOutboxBatch.mockResolvedValueOnce(7);

    const result = await runSlaWorkerCycle();

    expect(evaluateAllOrganizationsSla).toHaveBeenCalledTimes(1);
    expect(processNotificationOutboxBatch).toHaveBeenCalledTimes(1);

    expect(result).toBeDefined();
    // Backward-compatible top-level SLA properties
    expect(result.organizationsEvaluated).toBe(4);
    expect(result.evaluated).toBe(12);
    expect(result.overdue).toBe(2);
    expect(result.escalated).toBe(1);

    // Structured sub-properties
    expect(result.sla).toEqual(mockSlaResult);
    expect(result.outbox).toEqual({ processed: 7 });
    expect(result.errors).toEqual({});
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('2. executes Outbox processing even when SLA evaluation fails (failure isolation)', async () => {
    evaluateAllOrganizationsSla.mockRejectedValueOnce(new Error('SLA database connection failure'));
    processNotificationOutboxBatch.mockResolvedValueOnce(5);

    const result = await runSlaWorkerCycle();

    // Verify SLA failed but Outbox still executed
    expect(evaluateAllOrganizationsSla).toHaveBeenCalledTimes(1);
    expect(processNotificationOutboxBatch).toHaveBeenCalledTimes(1);

    expect(result).toBeDefined();
    expect(result.sla).toBeNull();
    expect(result.organizationsEvaluated).toBeUndefined();
    expect(result.outbox).toEqual({ processed: 5 });
    expect(result.errors.sla).toBe('SLA database connection failure');
    expect(result.errors.outbox).toBeUndefined();

    // Distinct contextual error logging for SLA
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[SLA Evaluation] Periodic evaluation error:',
      'SLA database connection failure'
    );
  });

  it('3. preserves successful SLA evaluation result when Outbox processing fails', async () => {
    const mockSlaResult = {
      organizationsEvaluated: 2,
      evaluated: 6,
      overdue: 1,
      escalated: 0,
    };
    evaluateAllOrganizationsSla.mockResolvedValueOnce(mockSlaResult);
    processNotificationOutboxBatch.mockRejectedValueOnce(new Error('Outbox transport locked'));

    const result = await runSlaWorkerCycle();

    expect(evaluateAllOrganizationsSla).toHaveBeenCalledTimes(1);
    expect(processNotificationOutboxBatch).toHaveBeenCalledTimes(1);

    expect(result).toBeDefined();
    // SLA result is NOT lost/erased by Outbox failure
    expect(result.organizationsEvaluated).toBe(2);
    expect(result.evaluated).toBe(6);
    expect(result.sla).toEqual(mockSlaResult);

    // Outbox failure is recorded explicitly
    expect(result.outbox).toBeNull();
    expect(result.errors.outbox).toBe('Outbox transport locked');
    expect(result.errors.sla).toBeUndefined();

    // Distinct contextual error logging for Outbox
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[Notification Outbox] Periodic batch processing error:',
      'Outbox transport locked'
    );
  });

  it('4. handles independent failures in both operations without unhandled rejections', async () => {
    evaluateAllOrganizationsSla.mockRejectedValueOnce(new Error('SLA timeout'));
    processNotificationOutboxBatch.mockRejectedValueOnce(new Error('Outbox queue deadlock'));

    const result = await runSlaWorkerCycle();

    expect(evaluateAllOrganizationsSla).toHaveBeenCalledTimes(1);
    expect(processNotificationOutboxBatch).toHaveBeenCalledTimes(1);

    expect(result).toBeDefined();
    expect(result.sla).toBeNull();
    expect(result.outbox).toBeNull();
    expect(result.errors).toEqual({
      sla: 'SLA timeout',
      outbox: 'Outbox queue deadlock',
    });

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[SLA Evaluation] Periodic evaluation error:',
      'SLA timeout'
    );
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '[Notification Outbox] Periodic batch processing error:',
      'Outbox queue deadlock'
    );
  });

  it('5. guarantees lock release after failures, allowing subsequent cycles to execute', async () => {
    // Cycle 1: fails
    evaluateAllOrganizationsSla.mockRejectedValueOnce(new Error('Temporary glitch'));
    processNotificationOutboxBatch.mockRejectedValueOnce(new Error('Another glitch'));
    await runSlaWorkerCycle();

    // Cycle 2: succeeds, proving lock was released via finally
    const mockSla = { organizationsEvaluated: 1, evaluated: 2, overdue: 0, escalated: 0 };
    evaluateAllOrganizationsSla.mockResolvedValueOnce(mockSla);
    processNotificationOutboxBatch.mockResolvedValueOnce(1);

    const result2 = await runSlaWorkerCycle();
    expect(result2).toBeDefined();
    expect(result2.organizationsEvaluated).toBe(1);
    expect(result2.outbox).toEqual({ processed: 1 });
  });

  it('6. rejects concurrent cycle invocation while a cycle is already running', async () => {
    let resolveSla;
    const delayedSlaPromise = new Promise((resolve) => {
      resolveSla = resolve;
    });
    evaluateAllOrganizationsSla.mockReturnValueOnce(delayedSlaPromise);
    processNotificationOutboxBatch.mockResolvedValueOnce(0);

    // Start cycle 1 (still running)
    const cycle1Promise = runSlaWorkerCycle();

    // Attempt cycle 2 concurrently
    const cycle2Result = await runSlaWorkerCycle();
    expect(cycle2Result).toBeNull(); // Concurrency guard rejected cycle 2

    // Complete cycle 1
    resolveSla({ organizationsEvaluated: 1, evaluated: 1, overdue: 0, escalated: 0 });
    const cycle1Result = await cycle1Promise;
    expect(cycle1Result).toBeDefined();
    expect(cycle1Result.organizationsEvaluated).toBe(1);
  });

  it('7. uses distinct, contextual error logging prefixes for SLA and Outbox', async () => {
    evaluateAllOrganizationsSla.mockRejectedValueOnce(new Error('SLA-err'));
    processNotificationOutboxBatch.mockRejectedValueOnce(new Error('Outbox-err'));

    await runSlaWorkerCycle();

    const loggedMessages = consoleErrorSpy.mock.calls.map((call) => call.join(' '));
    expect(loggedMessages.some((msg) => msg.includes('[SLA Evaluation] Periodic evaluation error: SLA-err'))).toBe(true);
    expect(loggedMessages.some((msg) => msg.includes('[Notification Outbox] Periodic batch processing error: Outbox-err'))).toBe(true);
    expect(loggedMessages.some((msg) => msg.includes('[SLA Worker]'))).toBe(false); // Legacy ambiguous prefix removed
  });

  it('8. manages worker scheduling timer idempotently and stops cleanly', () => {
    const timer1 = startSlaEvaluationWorker(30000);
    const timer2 = startSlaEvaluationWorker(30000);
    expect(timer1).toBe(timer2);

    stopSlaEvaluationWorker();
    const timer3 = startSlaEvaluationWorker(30000);
    expect(timer3).not.toBe(timer1);
    stopSlaEvaluationWorker();
  });
});
