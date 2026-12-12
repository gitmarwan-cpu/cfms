import crypto from 'node:crypto';
import ApiError from '../utils/ApiError';
import type { RenderedEmailTemplate } from '../utils/emailTemplates';
import {
  assertActiveTenantMembershipForRecipient,
  checkAndConsumeEmailRateLimit,
  evaluateEmailPolicy,
  type TenantEmailPolicy,
} from './emailPolicyService';
import { sendEmail } from './emailService';
import { getActiveSmtpCredentials } from './platformSettingsService';
import { renderOutboxTemplate } from './emailOutboxService';
import {
  classifyOutboxError,
  computeRetryBackoffMs,
  DEFAULT_RETRY_POLICY,
  SYSTEM_CLOCK,
  type EmailOutboxPayload,
  type EmailOutboxRecord,
  type EmailOutboxRepository,
  type OutboxClock,
  type RetryPolicyConfig,
} from './emailOutboxTypes';

export interface OutboxSendTimeContext {
  tenantPolicy?: Partial<TenantEmailPolicy> | null;
  beneficiaryConsent?: boolean;
  allowedReplyToDomains?: readonly string[];
}

export interface EmailOutboxWorkerOptions {
  repository: EmailOutboxRepository;
  concurrency?: number;
  batchSize?: number;
  leaseDurationMs?: number;
  pollIntervalMs?: number;
  retryPolicy?: RetryPolicyConfig;
  clock?: OutboxClock;
  randomFn?: () => number;
  workerId?: string;
  resolvePolicyContext?: (record: EmailOutboxRecord) => Promise<OutboxSendTimeContext>;
  templateRenderer?: (payload: EmailOutboxPayload) => RenderedEmailTemplate;
}

export interface ProcessOnceSummary {
  recoveredLeases: number;
  claimed: number;
  sent: number;
  retried: number;
  terminal: number;
  suppressed: number;
  cancelled: number;
}

export interface EmailOutboxWorker {
  readonly workerId: string;
  isRunning(): boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  processOnce(): Promise<ProcessOnceSummary>;
}

const logOutboxEvent = (
  level: 'info' | 'warn' | 'error',
  message: string,
  meta: {
    id: string;
    scope: string;
    messageClass: string;
    organizationId: number | null;
    attempts: number;
    status: string;
    reasonCode?: string | null;
  }
): void => {
  // Never log bodies, subjects, credentials, tokens, or full recipient addresses.
  const line = `[EmailOutboxWorker] ${message} id=${meta.id} scope=${meta.scope} class=${meta.messageClass} org=${meta.organizationId ?? 'platform'} attempts=${meta.attempts} status=${meta.status}${meta.reasonCode ? ` reason=${meta.reasonCode}` : ''}`;
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
};

/**
 * Creates an explicit-start Email Outbox Worker.
 *
 * - Disabled by default; never starts on module import.
 * - Refuses to start in `production` with the test-only in-memory repository.
 * - In `production`, missing SMTP provider credentials fail explicitly.
 * - In `development`/`test`, delegates to `sendEmail` which uses local/mock transport only.
 * - Integrates with the in-memory per-instance rate limiter (NOT distributed protection).
 */
export const createEmailOutboxWorker = (
  options: EmailOutboxWorkerOptions
): EmailOutboxWorker => {
  const repository = options.repository;
  const concurrency = Math.max(1, Math.min(10, options.concurrency ?? 2));
  const batchSize = Math.max(1, options.batchSize ?? 10);
  const leaseDurationMs = Math.max(1_000, options.leaseDurationMs ?? 60_000);
  const pollIntervalMs = Math.max(100, options.pollIntervalMs ?? 5_000);
  const retryPolicy = options.retryPolicy ?? DEFAULT_RETRY_POLICY;
  const clock = options.clock ?? SYSTEM_CLOCK;
  const randomFn = options.randomFn ?? Math.random;
  const workerId = options.workerId ?? `outbox-worker-${crypto.randomUUID().slice(0, 8)}`;
  const templateRenderer = options.templateRenderer ?? renderOutboxTemplate;

  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const inFlight = new Set<Promise<void>>();

  const assertRuntimeGuards = async (): Promise<void> => {
    const isProduction = process.env.NODE_ENV === 'production';
    if (isProduction && repository.isInMemoryTestOnly !== false) {
      throw new Error(
        'Refusing to start EmailOutboxWorker in production with test-only InMemoryEmailOutboxRepository'
      );
    }
    if (isProduction) {
      const credentials = await getActiveSmtpCredentials();
      if (!credentials) {
        throw new ApiError(503, 'إعدادات خادم البريد غير مهيأة في بيئة الإنتاج');
      }
    }
  };

  const processSingleRecord = async (
    record: EmailOutboxRecord,
    summary: ProcessOnceSummary
  ): Promise<void> => {
    const now = clock.now();

    // 1. Per-message TTL expiry check: expired messages are never sent.
    if (record.expiresAt.getTime() <= now.getTime()) {
      await repository.markCancelled({
        id: record.id,
        leaseOwner: workerId,
        now,
        reasonCode: 'TTL_EXPIRED',
      });
      summary.cancelled += 1;
      logOutboxEvent('info', 'Message cancelled due to TTL expiry', {
        id: record.id,
        scope: record.scope,
        messageClass: record.messageClass,
        organizationId: record.organizationId,
        attempts: record.attempts,
        status: 'cancelled',
        reasonCode: 'TTL_EXPIRED',
      });
      return;
    }

    // 2. Fail-closed tenant isolation check in per-message scope context.
    if (record.scope === 'tenant') {
      if (!record.organizationId || record.organizationId <= 0) {
        await repository.markSuppressed({
          id: record.id,
          leaseOwner: workerId,
          now,
          reasonCode: 'MISSING_ORGANIZATION_CONTEXT',
        });
        summary.suppressed += 1;
        return;
      }

      if (record.recipientType !== 'beneficiary') {
        try {
          await assertActiveTenantMembershipForRecipient({
            organizationId: record.organizationId,
            recipientEmail: record.recipientEmail,
            recipientUserId: record.recipientUserId,
          });
        } catch {
          await repository.markSuppressed({
            id: record.id,
            leaseOwner: workerId,
            now,
            reasonCode: 'TENANT_MEMBERSHIP_INVALID',
          });
          summary.suppressed += 1;
          logOutboxEvent('warn', 'Message suppressed due to invalid/ended tenant membership', {
            id: record.id,
            scope: record.scope,
            messageClass: record.messageClass,
            organizationId: record.organizationId,
            attempts: record.attempts,
            status: 'suppressed',
            reasonCode: 'TENANT_MEMBERSHIP_INVALID',
          });
          return;
        }
      }
    }

    // 3. Re-evaluate policy at send time (not only at enqueue).
    let dynamicContext: OutboxSendTimeContext = {};
    if (options.resolvePolicyContext) {
      try {
        dynamicContext = await options.resolvePolicyContext(record);
      } catch {
        // Fail closed when authoritative policy context cannot be loaded.
        await repository.markSuppressed({
          id: record.id,
          leaseOwner: workerId,
          now,
          reasonCode: 'POLICY_CONTEXT_UNAVAILABLE',
        });
        summary.suppressed += 1;
        return;
      }
    }

    const effectiveTenantPolicy = dynamicContext.tenantPolicy ?? record.tenantPolicy;
    const effectiveConsent =
      dynamicContext.beneficiaryConsent !== undefined
        ? dynamicContext.beneficiaryConsent
        : record.beneficiaryConsent;
    const effectiveAllowList =
      dynamicContext.allowedReplyToDomains ?? record.allowedReplyToDomains;

    let policy;
    try {
      policy = evaluateEmailPolicy({
        scope: record.scope,
        messageClass: record.messageClass,
        organizationId: record.organizationId,
        category: record.category,
        recipientType: record.recipientType,
        beneficiaryConsent: effectiveConsent,
        tenantPolicy: effectiveTenantPolicy,
        allowedReplyToDomains: effectiveAllowList,
      });
    } catch {
      await repository.markSuppressed({
        id: record.id,
        leaseOwner: workerId,
        now: clock.now(),
        reasonCode: 'POLICY_EVALUATION_FAILED',
      });
      summary.suppressed += 1;
      return;
    }

    if (!policy.allowed) {
      const reasonCode = policy.reason ?? policy.status.toUpperCase();
      await repository.markSuppressed({
        id: record.id,
        leaseOwner: workerId,
        now,
        reasonCode,
      });
      summary.suppressed += 1;
      logOutboxEvent('info', 'Message suppressed by send-time policy', {
        id: record.id,
        scope: record.scope,
        messageClass: record.messageClass,
        organizationId: record.organizationId,
        attempts: record.attempts,
        status: 'suppressed',
        reasonCode,
      });
      return;
    }

    // 4. Per-instance in-memory rate limit check (not distributed across instances).
    const rateLimit = checkAndConsumeEmailRateLimit({
      scope: record.scope,
      messageClass: record.messageClass,
      organizationId: record.organizationId,
      recipientEmail: record.recipientEmail,
      nowMs: now.getTime(),
    });
    if (!rateLimit.allowed) {
      if (record.attempts >= record.maxAttempts) {
        await repository.markTerminalFailure({
          id: record.id,
          leaseOwner: workerId,
          now,
          reasonCode: 'MAX_ATTEMPTS_EXCEEDED',
        });
        summary.terminal += 1;
      } else {
        const delayMs = computeRetryBackoffMs(record.attempts, retryPolicy, randomFn);
        await repository.markRetryableFailure({
          id: record.id,
          leaseOwner: workerId,
          now,
          nextAttemptAt: new Date(now.getTime() + delayMs),
          reasonCode: 'EMAIL_RATE_LIMIT_EXCEEDED',
        });
        summary.retried += 1;
      }
      return;
    }

    // 4b. Dual-version HMAC suppression check + lazy migration before send
    if (typeof repository.lookupAndMigrateSuppression === 'function') {
      const supCheck = await repository.lookupAndMigrateSuppression({
        scope: record.scope,
        organizationId: record.organizationId,
        messageClass: record.messageClass,
        recipientEmail: record.recipientEmail,
        now,
      });
      if (supCheck.suppressed) {
        const supReason = supCheck.reasonCode ?? 'DELIVERY_SUPPRESSED';
        await repository.markSuppressed({
          id: record.id,
          leaseOwner: workerId,
          now,
          reasonCode: supReason,
        });
        summary.suppressed += 1;
        logOutboxEvent('info', 'Message suppressed by active suppression list', {
          id: record.id,
          scope: record.scope,
          messageClass: record.messageClass,
          organizationId: record.organizationId,
          attempts: record.attempts,
          status: 'suppressed',
          reasonCode: supReason,
        });
        return;
      }
    }

    // 5. Re-check TTL immediately before every send attempt, then render and dispatch.
    const preSendNow = clock.now();
    if (record.expiresAt.getTime() <= preSendNow.getTime()) {
      await repository.markCancelled({
        id: record.id,
        leaseOwner: workerId,
        now: preSendNow,
        reasonCode: 'TTL_EXPIRED',
      });
      summary.cancelled += 1;
      logOutboxEvent('info', 'Message cancelled immediately before send due to TTL expiry', {
        id: record.id,
        scope: record.scope,
        messageClass: record.messageClass,
        organizationId: record.organizationId,
        attempts: record.attempts,
        status: 'cancelled',
        reasonCode: 'TTL_EXPIRED',
      });
      return;
    }

    try {
      const rendered = templateRenderer(record.payload);
      const sendResult = await sendEmail(
        {
          to: record.recipientEmail,
          subject: rendered.subject,
          text: rendered.text,
          html: rendered.html,
          scope: record.scope,
          messageClass: record.messageClass,
          organizationId: record.organizationId,
          recipientUserId: record.recipientUserId,
          recipientType: record.recipientType,
          beneficiaryConsent: effectiveConsent,
          category: record.category,
          tenantPolicy: effectiveTenantPolicy,
          allowedReplyToDomains: effectiveAllowList,
          eventType: record.eventType,
          entityId: record.entityId,
          passIdempotencyHeader: true,
        },
        {
          logContext: `Outbox id=${record.id}`,
        }
      );

      if (sendResult.accepted) {
        await repository.markSent({
          id: record.id,
          leaseOwner: workerId,
          now,
          messageId: sendResult.messageId,
        });
        summary.sent += 1;
        logOutboxEvent('info', 'Message dispatched', {
          id: record.id,
          scope: record.scope,
          messageClass: record.messageClass,
          organizationId: record.organizationId,
          attempts: record.attempts,
          status: 'sent',
        });
        return;
      }

      const suppressedReason = sendResult.reason ?? sendResult.status.toUpperCase();
      await repository.markSuppressed({
        id: record.id,
        leaseOwner: workerId,
        now,
        reasonCode: suppressedReason,
      });
      summary.suppressed += 1;
    } catch (error: unknown) {
      const classified = classifyOutboxError(error);
      if (classified.classification === 'permanent' || record.attempts >= record.maxAttempts) {
        const finalReason =
          classified.classification === 'permanent'
            ? classified.reasonCode
            : 'MAX_ATTEMPTS_EXCEEDED';
        await repository.markTerminalFailure({
          id: record.id,
          leaseOwner: workerId,
          now,
          reasonCode: finalReason,
        });
        summary.terminal += 1;
        logOutboxEvent('error', 'Message failed permanently', {
          id: record.id,
          scope: record.scope,
          messageClass: record.messageClass,
          organizationId: record.organizationId,
          attempts: record.attempts,
          status: 'failed_terminal',
          reasonCode: finalReason,
        });

        if (
          classified.classification === 'permanent' &&
          classified.isConfirmedHardBounce &&
          classified.smtpEnhancedCode &&
          typeof repository.recordConfirmedHardBounce === 'function'
        ) {
          const bounceOutcome = await repository.recordConfirmedHardBounce({
            outboxId: record.id,
            recipientEmail: record.recipientEmail,
            smtpCode: classified.smtpEnhancedCode,
            reasonCode: finalReason,
            now,
          });
          if (bounceOutcome.adminAlertTriggered) {
            logOutboxEvent('warn', 'Security bounce threshold reached (admin alert)', {
              id: record.id,
              scope: record.scope,
              messageClass: record.messageClass,
              organizationId: record.organizationId,
              attempts: record.attempts,
              status: 'failed_terminal',
              reasonCode: 'SECURITY_HARD_BOUNCE_THRESHOLD',
            });
          }
        }
      } else {
        const delayMs = computeRetryBackoffMs(record.attempts, retryPolicy, randomFn);
        await repository.markRetryableFailure({
          id: record.id,
          leaseOwner: workerId,
          now,
          nextAttemptAt: new Date(now.getTime() + delayMs),
          reasonCode: classified.reasonCode,
        });
        summary.retried += 1;
        logOutboxEvent('warn', 'Message scheduled for retry', {
          id: record.id,
          scope: record.scope,
          messageClass: record.messageClass,
          organizationId: record.organizationId,
          attempts: record.attempts,
          status: 'failed_retryable',
          reasonCode: classified.reasonCode,
        });
      }
    }
  };

  const processOnce = async (): Promise<ProcessOnceSummary> => {
    await assertRuntimeGuards();
    const now = clock.now();
    const recoveredLeases = await repository.recoverExpiredLeases({ now });
    const claimed = await repository.claimNextBatch({
      now,
      limit: batchSize,
      leaseDurationMs,
      workerId,
    });

    const summary: ProcessOnceSummary = {
      recoveredLeases,
      claimed: claimed.length,
      sent: 0,
      retried: 0,
      terminal: 0,
      suppressed: 0,
      cancelled: 0,
    };

    if (claimed.length === 0) {
      return summary;
    }

    let cursor = 0;
    const runners = Array.from({ length: Math.min(concurrency, claimed.length) }, async () => {
      while (cursor < claimed.length) {
        const index = cursor;
        cursor += 1;
        const record = claimed[index];
        const task = processSingleRecord(record, summary);
        inFlight.add(task);
        try {
          await task;
        } finally {
          inFlight.delete(task);
        }
      }
    });

    await Promise.all(runners);
    return summary;
  };

  const scheduleNextPoll = (): void => {
    if (!running) return;
    timer = setTimeout(async () => {
      try {
        await processOnce();
      } catch (err: unknown) {
        console.error(
          `[EmailOutboxWorker] Poll cycle error: ${err instanceof Error ? err.message : 'UNKNOWN'}`
        );
      } finally {
        scheduleNextPoll();
      }
    }, pollIntervalMs);
    if (typeof (timer as any).unref === 'function') {
      (timer as any).unref();
    }
  };

  return {
    workerId,
    isRunning: () => running,
    start: async () => {
      await assertRuntimeGuards();
      if (running) return;
      running = true;
      scheduleNextPoll();
    },
    stop: async () => {
      running = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
    },
    processOnce,
  };
};
