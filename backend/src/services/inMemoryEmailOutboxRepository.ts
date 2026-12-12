import crypto from 'node:crypto';
import ApiError from '../utils/ApiError';
import {
  computeRecipientEmailHashesForLookup,
  normalizeRecipientAddress,
  resolveEmailHashKeyConfig,
} from '../utils/emailRecipientHash';
import {
  assertValidOutboxTransition,
  DEFAULT_OUTBOX_PII_RETENTION_DAYS,
  DEFAULT_OUTBOX_PURGE_BATCH_SIZE,
  type EmailOffboardingMode,
  type EmailOutboxRecord,
  type EmailOutboxRepository,
  type EmailOutboxStatus,
  type EnqueueEmailOutboxInput,
  type EnqueueEmailOutboxResult,
  type LogicalSuppressionStats,
  type OrganizationOffboardingEmailResult,
  type OutboxPiiPurgeResult,
  type RecordBounceResult,
  type SuppressionLookupResult,
} from './emailOutboxTypes';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const CONFIRMED_51X_PATTERN = /^5\.1\.\d{1,3}$/;
const FALLBACK_INMEM_TEST_PEPPER = 'inmemory-test-only-pepper-min-16';

const resolveInMemoryLookupHashes = (email: string) => {
  if (process.env.EMAIL_HASH_PEPPER?.trim()) {
    return computeRecipientEmailHashesForLookup(email, resolveEmailHashKeyConfig());
  }
  return computeRecipientEmailHashesForLookup(email, {
    currentVersion: 1,
    currentPepper: FALLBACK_INMEM_TEST_PEPPER,
  });
};

interface InMemorySuppression {
  id: string;
  logicalSuppressionId: string | null;
  scope: 'platform' | 'tenant';
  organizationId: number | null;
  messageClass: 'security' | 'notification';
  suppressionType: 'hard_bounce' | 'tenant_opt_out' | 'manual';
  recipientEmailHash: string;
  hashKeyVersion: number;
  reasonCode: string;
  adminAlert: boolean;
  active: boolean;
  expiresAt: Date | null;
}

interface InMemoryBounceEvent {
  sourceOutboxId: string;
  recipientEmailHash: string;
  hashKeyVersion: number;
  smtpCode: string;
  reasonCode: string;
  occurredAt: Date;
}

const cloneRecord = (record: EmailOutboxRecord): EmailOutboxRecord => ({
  ...record,
  payload: {
    ...record.payload,
    variables: { ...record.payload.variables },
  },
  nextAttemptAt: new Date(record.nextAttemptAt.getTime()),
  expiresAt: new Date(record.expiresAt.getTime()),
  leaseExpiresAt: record.leaseExpiresAt ? new Date(record.leaseExpiresAt.getTime()) : null,
  piiPurgedAt: record.piiPurgedAt ? new Date(record.piiPurgedAt.getTime()) : null,
  createdAt: new Date(record.createdAt.getTime()),
  updatedAt: new Date(record.updatedAt.getTime()),
});

const buildIdempotencyScopeKey = (
  scope: string,
  organizationId: number | null,
  idempotencyKey: string
): string => `${scope}:${scope === 'tenant' ? (organizationId ?? 0) : 'platform'}:${idempotencyKey}`;

/**
 * Test-only in-memory adapter for `EmailOutboxRepository`.
 *
 * WARNING:
 * - For automated tests ONLY. Production boot MUST refuse this adapter.
 * - Cannot prove cross-process atomicity, durable persistence, or cross-process
 *   deduplication. Those guarantees require a PostgreSQL repository adapter.
 */
export class InMemoryEmailOutboxRepository implements EmailOutboxRepository {
  public readonly isInMemoryTestOnly = true;

  private readonly records = new Map<string, EmailOutboxRecord>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly bounceEvents = new Map<string, InMemoryBounceEvent>();
  private readonly suppressions = new Map<string, InMemorySuppression>();

  async enqueue(
    input: EnqueueEmailOutboxInput,
    now: Date
  ): Promise<EnqueueEmailOutboxResult> {
    const scopeKey = buildIdempotencyScopeKey(
      input.scope,
      input.organizationId,
      input.idempotencyKey
    );

    const existingId = this.idempotencyIndex.get(scopeKey);
    if (existingId) {
      const existing = this.records.get(existingId);
      if (existing) {
        if (existing.payloadFingerprint !== input.payloadFingerprint) {
          throw new ApiError(
            409,
            'تعارض في مفتاح التكرار: تم استخدام نفس المفتاح مع حمولة مختلفة',
            { code: 'OUTBOX_IDEMPOTENCY_CONFLICT' }
          );
        }
        return {
          created: false,
          duplicate: true,
          record: cloneRecord(existing),
        };
      }
    }

    const id = crypto.randomUUID();
    const record: EmailOutboxRecord = {
      id,
      scope: input.scope,
      messageClass: input.messageClass,
      organizationId: input.scope === 'tenant' ? input.organizationId : null,
      category: input.category,
      recipientEmail: input.recipientEmail,
      recipientUserId: input.recipientUserId ?? null,
      recipientType: input.recipientType ?? 'user',
      beneficiaryConsent: input.beneficiaryConsent,
      tenantPolicy: input.tenantPolicy,
      allowedReplyToDomains: input.allowedReplyToDomains,
      eventType: input.eventType,
      entityId: input.entityId ?? null,
      idempotencyKey: input.idempotencyKey,
      payloadFingerprint: input.payloadFingerprint,
      payload: {
        ...input.payload,
        variables: { ...input.payload.variables },
      },
      status: 'pending',
      attempts: 0,
      maxAttempts: input.maxAttempts,
      nextAttemptAt: new Date(now.getTime()),
      expiresAt: new Date(input.expiresAt.getTime()),
      leaseOwner: null,
      leaseExpiresAt: null,
      lastErrorCode: null,
      reasonCode: null,
      providerMessageId: null,
      adminAlert: false,
      createdAt: new Date(now.getTime()),
      updatedAt: new Date(now.getTime()),
    };

    this.records.set(id, record);
    this.idempotencyIndex.set(scopeKey, id);

    return {
      created: true,
      duplicate: false,
      record: cloneRecord(record),
    };
  }

  async getById(id: string): Promise<EmailOutboxRecord | null> {
    const found = this.records.get(id);
    return found ? cloneRecord(found) : null;
  }

  async recoverExpiredLeases(input: { now: Date }): Promise<number> {
    let recovered = 0;
    for (const record of this.records.values()) {
      if (
        record.status === 'processing' &&
        record.leaseExpiresAt &&
        record.leaseExpiresAt.getTime() <= input.now.getTime()
      ) {
        assertValidOutboxTransition('processing', 'pending');
        record.status = 'pending';
        record.leaseOwner = null;
        record.leaseExpiresAt = null;
        record.updatedAt = new Date(input.now.getTime());
        recovered += 1;
      }
    }
    return recovered;
  }

  private findAndMaybeMigrateSuppression(
    scope: 'platform' | 'tenant',
    organizationId: number | null,
    messageClass: 'security' | 'notification',
    recipientEmail: string,
    now: Date
  ): { suppression: InMemorySuppression; matchedVersion: number; migratedToCurrent: boolean } | null {
    const hashes = resolveInMemoryLookupHashes(recipientEmail);
    const candidates: Array<{ scope: 'platform' | 'tenant'; orgKey: number; ver: number; hash: string }> = [
      { scope: 'platform', orgKey: 0, ver: hashes.current.version, hash: hashes.current.hash },
      ...(scope === 'tenant' && organizationId
        ? [{ scope: 'tenant' as const, orgKey: organizationId, ver: hashes.current.version, hash: hashes.current.hash }]
        : []),
      ...(hashes.previous
        ? [
            { scope: 'platform' as const, orgKey: 0, ver: hashes.previous.version, hash: hashes.previous.hash },
            ...(scope === 'tenant' && organizationId
              ? [{ scope: 'tenant' as const, orgKey: organizationId, ver: hashes.previous.version, hash: hashes.previous.hash }]
              : []),
          ]
        : []),
    ];

    for (const c of candidates) {
      const key = `${c.scope}:${c.orgKey}:${messageClass}:${c.ver}:${c.hash}`;
      const match = this.suppressions.get(key);
      if (match && match.active && (!match.expiresAt || match.expiresAt.getTime() > now.getTime())) {
        let migratedToCurrent = false;
        if (match.hashKeyVersion !== hashes.current.version) {
          const currKey = `${match.scope}:${match.scope === 'tenant' ? (match.organizationId ?? 0) : 0}:${match.messageClass}:${hashes.current.version}:${hashes.current.hash}`;
          if (!this.suppressions.has(currKey)) {
            this.suppressions.set(currKey, {
              ...match,
              id: crypto.randomUUID(),
              logicalSuppressionId: match.logicalSuppressionId ?? match.id,
              recipientEmailHash: hashes.current.hash,
              hashKeyVersion: hashes.current.version,
            });
            migratedToCurrent = true;
          }
        }
        return { suppression: match, matchedVersion: c.ver, migratedToCurrent };
      }
    }
    return null;
  }

  async lookupAndMigrateSuppression(input: {
    scope: 'platform' | 'tenant';
    organizationId: number | null;
    messageClass: 'security' | 'notification';
    recipientEmail: string;
    now: Date;
  }): Promise<SuppressionLookupResult> {
    const found = this.findAndMaybeMigrateSuppression(
      input.scope,
      input.organizationId,
      input.messageClass,
      input.recipientEmail,
      input.now
    );
    if (!found) {
      return {
        suppressed: false,
        reasonCode: null,
        adminAlert: false,
        matchedVersion: null,
        migratedToCurrent: false,
      };
    }
    const reasonCode =
      input.scope === 'tenant' &&
      found.suppression.scope === 'platform' &&
      found.suppression.suppressionType === 'hard_bounce'
        ? 'DELIVERY_SUPPRESSED'
        : found.suppression.reasonCode;
    return {
      suppressed: true,
      reasonCode,
      adminAlert: found.suppression.adminAlert,
      matchedVersion: found.matchedVersion,
      migratedToCurrent: found.migratedToCurrent,
    };
  }

  async claimNextBatch(input: {
    now: Date;
    limit: number;
    leaseDurationMs: number;
    workerId: string;
  }): Promise<EmailOutboxRecord[]> {
    const safeLimit = Math.max(1, input.limit);
    const claimed: EmailOutboxRecord[] = [];
    const leaseExpiresAt = new Date(input.now.getTime() + input.leaseDurationMs);

    for (const record of this.records.values()) {
      const isEligibleStatus =
        record.status === 'pending' || record.status === 'failed_retryable';
      if (!isEligibleStatus) continue;
      if (record.nextAttemptAt.getTime() > input.now.getTime()) continue;

      const supMatch = this.findAndMaybeMigrateSuppression(
        record.scope,
        record.organizationId,
        record.messageClass,
        record.recipientEmail,
        input.now
      );
      if (supMatch) {
        assertValidOutboxTransition(record.status, 'suppressed');
        record.status = 'suppressed';
        record.reasonCode =
          record.scope === 'tenant' &&
          supMatch.suppression.scope === 'platform' &&
          supMatch.suppression.suppressionType === 'hard_bounce'
            ? 'DELIVERY_SUPPRESSED'
            : supMatch.suppression.reasonCode;
        if (supMatch.suppression.adminAlert) {
          record.adminAlert = true;
        }
        record.leaseOwner = null;
        record.leaseExpiresAt = null;
        record.updatedAt = new Date(input.now.getTime());
        continue;
      }

      if (claimed.length >= safeLimit) continue;
      assertValidOutboxTransition(record.status, 'processing');
      record.status = 'processing';
      record.attempts += 1;
      record.leaseOwner = input.workerId;
      record.leaseExpiresAt = new Date(leaseExpiresAt.getTime());
      record.updatedAt = new Date(input.now.getTime());
      claimed.push(cloneRecord(record));
    }

    return claimed;
  }

  private getLeasedRecordOrThrow(
    id: string,
    leaseOwner: string,
    now: Date
  ): EmailOutboxRecord {
    const record = this.records.get(id);
    if (!record) {
      throw new ApiError(404, 'سجل صندوق البريد غير موجود', {
        code: 'OUTBOX_RECORD_NOT_FOUND',
      });
    }
    if (record.status !== 'processing' || record.leaseOwner !== leaseOwner) {
      throw new ApiError(409, 'تم فقدان ملكية المعالجة (Lease) لهذا السجل', {
        code: 'OUTBOX_LEASE_MISMATCH',
      });
    }
    if (record.leaseExpiresAt && record.leaseExpiresAt.getTime() <= now.getTime()) {
      throw new ApiError(409, 'انتهت صلاحية مهلة المعالجة (Lease) لهذا السجل', {
        code: 'OUTBOX_LEASE_EXPIRED',
      });
    }
    return record;
  }

  async markSent(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    messageId?: string;
  }): Promise<EmailOutboxRecord> {
    const record = this.getLeasedRecordOrThrow(input.id, input.leaseOwner, input.now);
    assertValidOutboxTransition(record.status, 'sent');
    record.status = 'sent';
    record.leaseOwner = null;
    record.leaseExpiresAt = null;
    record.providerMessageId = input.messageId ?? null;
    record.reasonCode = null;
    record.updatedAt = new Date(input.now.getTime());
    return cloneRecord(record);
  }

  async markRetryableFailure(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    nextAttemptAt: Date;
    reasonCode: string;
  }): Promise<EmailOutboxRecord> {
    const record = this.getLeasedRecordOrThrow(input.id, input.leaseOwner, input.now);
    assertValidOutboxTransition(record.status, 'failed_retryable');
    record.status = 'failed_retryable';
    record.leaseOwner = null;
    record.leaseExpiresAt = null;
    record.nextAttemptAt = new Date(input.nextAttemptAt.getTime());
    record.lastErrorCode = input.reasonCode;
    record.reasonCode = input.reasonCode;
    record.updatedAt = new Date(input.now.getTime());
    return cloneRecord(record);
  }

  async markTerminalFailure(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    reasonCode: string;
  }): Promise<EmailOutboxRecord> {
    const record = this.getLeasedRecordOrThrow(input.id, input.leaseOwner, input.now);
    assertValidOutboxTransition(record.status, 'failed_terminal');
    record.status = 'failed_terminal';
    record.leaseOwner = null;
    record.leaseExpiresAt = null;
    record.lastErrorCode = input.reasonCode;
    record.reasonCode = input.reasonCode;
    record.updatedAt = new Date(input.now.getTime());
    return cloneRecord(record);
  }

  async markSuppressed(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    reasonCode: string;
  }): Promise<EmailOutboxRecord> {
    const record = this.getLeasedRecordOrThrow(input.id, input.leaseOwner, input.now);
    assertValidOutboxTransition(record.status, 'suppressed');
    record.status = 'suppressed';
    record.leaseOwner = null;
    record.leaseExpiresAt = null;
    record.reasonCode = input.reasonCode;
    record.updatedAt = new Date(input.now.getTime());
    return cloneRecord(record);
  }

  async markCancelled(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    reasonCode: string;
  }): Promise<EmailOutboxRecord> {
    const record = this.getLeasedRecordOrThrow(input.id, input.leaseOwner, input.now);
    assertValidOutboxTransition(record.status, 'cancelled');
    record.status = 'cancelled';
    record.leaseOwner = null;
    record.leaseExpiresAt = null;
    record.reasonCode = input.reasonCode;
    record.updatedAt = new Date(input.now.getTime());
    return cloneRecord(record);
  }

  async transitionStatus(input: {
    id: string;
    to: EmailOutboxStatus;
    now: Date;
    reasonCode?: string;
  }): Promise<EmailOutboxRecord> {
    const record = this.records.get(input.id);
    if (!record) {
      throw new ApiError(404, 'سجل صندوق البريد غير موجود', {
        code: 'OUTBOX_RECORD_NOT_FOUND',
      });
    }
    assertValidOutboxTransition(record.status, input.to);
    record.status = input.to;
    if (input.reasonCode !== undefined) {
      record.reasonCode = input.reasonCode;
    }
    if (input.to !== 'processing') {
      record.leaseOwner = null;
      record.leaseExpiresAt = null;
    }
    record.updatedAt = new Date(input.now.getTime());
    return cloneRecord(record);
  }

  addTenantOptOutSuppression(input: {
    organizationId: number;
    recipientEmail: string;
    reasonCode?: string;
    now?: Date;
  }): void {
    const hashes = resolveInMemoryLookupHashes(input.recipientEmail);
    const key = `tenant:${input.organizationId}:notification:${hashes.current.version}:${hashes.current.hash}`;
    this.suppressions.set(key, {
      id: crypto.randomUUID(),
      logicalSuppressionId: null,
      scope: 'tenant',
      organizationId: input.organizationId,
      messageClass: 'notification',
      suppressionType: 'tenant_opt_out',
      recipientEmailHash: hashes.current.hash,
      hashKeyVersion: hashes.current.version,
      reasonCode: input.reasonCode ?? 'TENANT_RECIPIENT_OPT_OUT',
      adminAlert: false,
      active: true,
      expiresAt: null,
    });
  }

  async recordConfirmedHardBounce(input: {
    outboxId: string;
    recipientEmail?: string;
    smtpCode: string;
    reasonCode: string;
    now: Date;
  }): Promise<RecordBounceResult> {
    if (!CONFIRMED_51X_PATTERN.test(input.smtpCode)) {
      throw new ApiError(422, 'رمز الارتداد غير مؤهل لتثبيت حظر البريد (يتطلب 5.1.x)', {
        code: 'INVALID_CONFIRMED_BOUNCE_CODE',
      });
    }
    const record = this.records.get(input.outboxId);
    if (!record) {
      throw new ApiError(404, 'سجل صندوق البريد غير موجود', {
        code: 'OUTBOX_RECORD_NOT_FOUND',
      });
    }

    const hashes = resolveInMemoryLookupHashes(input.recipientEmail ?? record.recipientEmail);
    const countRecent = (): number => {
      const cutoff = input.now.getTime() - THIRTY_DAYS_MS;
      let count = 0;
      for (const evt of this.bounceEvents.values()) {
        const matchesVersion =
          (evt.recipientEmailHash === hashes.current.hash && evt.hashKeyVersion === hashes.current.version) ||
          (hashes.previous &&
            evt.recipientEmailHash === hashes.previous.hash &&
            evt.hashKeyVersion === hashes.previous.version);
        if (
          matchesVersion &&
          evt.occurredAt.getTime() >= cutoff &&
          evt.occurredAt.getTime() <= input.now.getTime()
        ) {
          count += 1;
        }
      }
      return count;
    };

    if (this.bounceEvents.has(input.outboxId)) {
      return {
        recorded: false,
        duplicate: true,
        notificationSuppressed: false,
        securitySuppressed: false,
        adminAlertTriggered: false,
        bounceCount30d: countRecent(),
      };
    }

    this.bounceEvents.set(input.outboxId, {
      sourceOutboxId: input.outboxId,
      recipientEmailHash: hashes.current.hash,
      hashKeyVersion: hashes.current.version,
      smtpCode: input.smtpCode,
      reasonCode: input.reasonCode,
      occurredAt: new Date(input.now.getTime()),
    });

    // First confirmed 5.1.x bounce suppresses notification-class messages at platform level (current version)
    const notifKey = `platform:0:notification:${hashes.current.version}:${hashes.current.hash}`;
    let notificationSuppressed = false;
    if (!this.suppressions.has(notifKey)) {
      this.suppressions.set(notifKey, {
        id: crypto.randomUUID(),
        logicalSuppressionId: null,
        scope: 'platform',
        organizationId: null,
        messageClass: 'notification',
        suppressionType: 'hard_bounce',
        recipientEmailHash: hashes.current.hash,
        hashKeyVersion: hashes.current.version,
        reasonCode: input.reasonCode,
        adminAlert: false,
        active: true,
        expiresAt: null,
      });
      notificationSuppressed = true;
    }

    const bounceCount30d = countRecent();
    let securitySuppressed = false;
    let adminAlertTriggered = false;

    if (bounceCount30d >= 2) {
      const secKey = `platform:0:security:${hashes.current.version}:${hashes.current.hash}`;
      if (!this.suppressions.has(secKey)) {
        this.suppressions.set(secKey, {
          id: crypto.randomUUID(),
          logicalSuppressionId: null,
          scope: 'platform',
          organizationId: null,
          messageClass: 'security',
          suppressionType: 'hard_bounce',
          recipientEmailHash: hashes.current.hash,
          hashKeyVersion: hashes.current.version,
          reasonCode: 'SECURITY_HARD_BOUNCE_THRESHOLD',
          adminAlert: true,
          active: true,
          expiresAt: null,
        });
        securitySuppressed = true;
        adminAlertTriggered = true;
      }
      record.adminAlert = true;
    }

    return {
      recorded: true,
      duplicate: false,
      notificationSuppressed,
      securitySuppressed,
      adminAlertTriggered,
      bounceCount30d,
    };
  }

  getActiveSuppressionCount(): number {
    let count = 0;
    for (const sup of this.suppressions.values()) {
      if (sup.active) count += 1;
    }
    return count;
  }

  async purgePiiBatch(input: {
    now: Date;
    retentionDays?: number;
    batchSize?: number;
  }): Promise<OutboxPiiPurgeResult> {
    const retentionDays = input.retentionDays ?? DEFAULT_OUTBOX_PII_RETENTION_DAYS;
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) {
      throw new ApiError(422, 'مدة الاحتفاظ غير صالحة', { code: 'INVALID_PII_RETENTION_DAYS' });
    }
    const batchSize = Math.max(1, Math.min(input.batchSize ?? DEFAULT_OUTBOX_PURGE_BATCH_SIZE, 500));
    const cutoffAt = new Date(input.now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
    const terminalStatuses = new Set<EmailOutboxStatus>([
      'sent',
      'failed_terminal',
      'suppressed',
      'cancelled',
    ]);

    const candidates = Array.from(this.records.values())
      .filter(
        (r) =>
          !r.piiPurgedAt &&
          terminalStatuses.has(r.status) &&
          r.createdAt.getTime() <= cutoffAt.getTime()
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, batchSize);

    let oldestPurgedCreatedAt: Date | null = null;
    let newestPurgedCreatedAt: Date | null = null;

    for (const rec of candidates) {
      rec.recipientEmail = '';
      rec.payload = {
        templateKey: rec.payload.templateKey,
        variables: {},
        ...(rec.payload.language ? { language: rec.payload.language } : {}),
        ...(rec.payload.timezone ? { timezone: rec.payload.timezone } : {}),
      };
      rec.piiPurgedAt = new Date(input.now.getTime());
      rec.updatedAt = new Date(input.now.getTime());
      if (!oldestPurgedCreatedAt || rec.createdAt < oldestPurgedCreatedAt) {
        oldestPurgedCreatedAt = new Date(rec.createdAt.getTime());
      }
      if (!newestPurgedCreatedAt || rec.createdAt > newestPurgedCreatedAt) {
        newestPurgedCreatedAt = new Date(rec.createdAt.getTime());
      }
    }

    return {
      purgedCount: candidates.length,
      oldestPurgedCreatedAt,
      newestPurgedCreatedAt,
      cutoffAt,
    };
  }

  async deactivateExpiredSuppressionsBatch(input: {
    now: Date;
    batchSize?: number;
  }): Promise<number> {
    const batchSize = Math.max(1, Math.min(input.batchSize ?? DEFAULT_OUTBOX_PURGE_BATCH_SIZE, 500));
    let count = 0;
    for (const sup of this.suppressions.values()) {
      if (count >= batchSize) break;
      if (sup.active && sup.expiresAt && sup.expiresAt.getTime() <= input.now.getTime()) {
        sup.active = false;
        count += 1;
      }
    }
    return count;
  }

  async getLogicalSuppressionStats(input: {
    scope?: 'platform' | 'tenant';
    organizationId?: number | null;
    now?: Date;
  } = {}): Promise<LogicalSuppressionStats> {
    const now = input.now ?? new Date();
    const logicalIds = new Set<string>();
    let activeRowCount = 0;

    for (const sup of this.suppressions.values()) {
      if (!sup.active) continue;
      if (sup.expiresAt && sup.expiresAt.getTime() <= now.getTime()) continue;
      if (input.scope && sup.scope !== input.scope) continue;
      if (input.organizationId !== undefined && input.organizationId !== null && sup.organizationId !== input.organizationId) {
        continue;
      }
      activeRowCount += 1;
      logicalIds.add(sup.logicalSuppressionId ?? sup.id);
    }

    return {
      logicalRecipientCount: logicalIds.size,
      activeRowCount,
    };
  }

  async offboardOrganizationEmailData(input: {
    organizationId: number;
    mode: EmailOffboardingMode;
    actorUserId: number | null;
    now: Date;
  }): Promise<OrganizationOffboardingEmailResult> {
    let cancelledPendingCount = 0;
    let activeProcessingCount = 0;
    let deactivatedSuppressionsCount = 0;
    let purgedTerminalPiiCount = 0;

    for (const rec of this.records.values()) {
      if (rec.scope !== 'tenant' || rec.organizationId !== input.organizationId) continue;

      if (rec.status === 'pending' || rec.status === 'failed_retryable') {
        assertValidOutboxTransition(rec.status, 'cancelled');
        rec.status = 'cancelled';
        rec.reasonCode = 'ORGANIZATION_OFFBOARDED';
        rec.leaseOwner = null;
        rec.leaseExpiresAt = null;
        rec.updatedAt = new Date(input.now.getTime());
        cancelledPendingCount += 1;
      } else if (rec.status === 'processing') {
        activeProcessingCount += 1;
      }

      if (
        input.mode === 'cancel_and_purge_pii' &&
        !rec.piiPurgedAt &&
        (rec.status === 'sent' ||
          rec.status === 'failed_terminal' ||
          rec.status === 'suppressed' ||
          rec.status === 'cancelled')
      ) {
        rec.recipientEmail = '';
        rec.payload = {
          templateKey: rec.payload.templateKey,
          variables: {},
          ...(rec.payload.language ? { language: rec.payload.language } : {}),
          ...(rec.payload.timezone ? { timezone: rec.payload.timezone } : {}),
        };
        rec.piiPurgedAt = new Date(input.now.getTime());
        rec.updatedAt = new Date(input.now.getTime());
        purgedTerminalPiiCount += 1;
      }
    }

    if (input.mode === 'cancel_and_purge_pii') {
      for (const sup of this.suppressions.values()) {
        if (sup.scope === 'tenant' && sup.organizationId === input.organizationId && sup.active) {
          sup.active = false;
          deactivatedSuppressionsCount += 1;
        }
      }
    }

    return {
      cancelledPendingCount,
      activeProcessingCount,
      deactivatedSuppressionsCount,
      purgedTerminalPiiCount,
    };
  }
}
