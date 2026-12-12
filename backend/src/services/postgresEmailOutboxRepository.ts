import type { PrismaClient } from '@prisma/client';
import ApiError from '../utils/ApiError';
import {
  computeRecipientEmailHashesForLookup,
  computeRecipientEmailHmac,
  extractRecipientDomain,
  resolveEmailHashKeyConfig,
} from '../utils/emailRecipientHash';
import { getRlsContext, isInsideRlsTransaction } from '../utils/rlsContext';
import type { TransactionClient } from '../prisma/rlsTransaction';
import type {
  EmailOffboardingMode,
  EmailOutboxRecord,
  EmailOutboxRepository,
  EmailOutboxStatus,
  EnqueueEmailOutboxInput,
  EnqueueEmailOutboxResult,
  LogicalSuppressionStats,
  OrganizationOffboardingEmailResult,
  OutboxPiiPurgeResult,
  RecordBounceResult,
  SuppressionLookupResult,
} from './emailOutboxTypes';
import {
  DEFAULT_OUTBOX_PII_RETENTION_DAYS,
  DEFAULT_OUTBOX_PURGE_BATCH_SIZE,
  DEFAULT_RETRY_POLICY,
} from './emailOutboxTypes';

type RawOutboxRow = Record<string, any>;

const toDate = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));
const toNullableDate = (v: unknown): Date | null => (v === null || v === undefined ? null : toDate(v));

const mapRowToRecord = (row: RawOutboxRow): EmailOutboxRecord => {
  const rawVars =
    row.payload_variables && typeof row.payload_variables === 'object' && !Array.isArray(row.payload_variables)
      ? (row.payload_variables as Record<string, string | number | boolean | null>)
      : {};

  return {
    id: String(row.id),
    scope: row.scope,
    messageClass: row.message_class,
    organizationId: row.organization_id !== null && row.organization_id !== undefined ? Number(row.organization_id) : null,
    category: row.category ?? undefined,
    recipientEmail: row.recipient_email ?? '',
    recipientUserId:
      row.recipient_user_id !== null && row.recipient_user_id !== undefined
        ? Number(row.recipient_user_id)
        : null,
    recipientType: row.recipient_type ?? 'user',
    eventType: String(row.event_type),
    entityId: row.entity_id ?? null,
    idempotencyKey: String(row.idempotency_key),
    payloadFingerprint: String(row.payload_fingerprint),
    payload: {
      templateKey: String(row.template_key),
      variables: rawVars,
      ...(row.language ? { language: row.language } : {}),
      ...(row.timezone ? { timezone: row.timezone } : {}),
    },
    status: row.status as EmailOutboxStatus,
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 5),
    nextAttemptAt: toDate(row.next_attempt_at),
    expiresAt: toDate(row.expires_at),
    leaseOwner: row.lease_owner ? String(row.lease_owner) : null,
    leaseExpiresAt: toNullableDate(row.lease_expires_at),
    lastErrorCode: row.last_error_code ?? null,
    reasonCode: row.reason_code ?? null,
    providerMessageId: row.provider_message_id ?? null,
    adminAlert: Boolean(row.admin_alert),
    piiPurgedAt: toNullableDate(row.pii_purged_at),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
};

const isActiveTxClient = (client: unknown): client is TransactionClient => {
  if (!client || typeof client !== 'object') return false;
  if (typeof (client as any).$transaction === 'function') return false;
  return typeof (client as any).$queryRaw === 'function';
};

/**
 * PostgreSQL-backed `EmailOutboxRepository` (Phase 3A-1).
 *
 * Security & Concurrency Contracts:
 * - `isInMemoryTestOnly = false`: eligible for PostgreSQL runtime & isolated DB tests.
 * - `enqueue` strictly refuses execution outside an active `rlsTransaction` (`isInsideRlsTransaction()`)
 *   and requires a bound `TransactionClient` (never opens a separate transaction or falls back silently).
 * - Worker methods invoke hardened `SECURITY DEFINER` PostgreSQL functions under
 *   `worker_email_outbox` mode and verify affected rows / lease ownership atomically.
 * - At-least-once delivery semantics: never claim exactly-once delivery.
 */
export class PostgresEmailOutboxRepository implements EmailOutboxRepository {
  public readonly isInMemoryTestOnly = false;

  private readonly client: PrismaClient | TransactionClient;

  constructor(client: PrismaClient | TransactionClient) {
    if (!client) {
      throw new ApiError(500, 'يجب تمرير عميل قاعدة البيانات إلى مستودع صندوق البريد');
    }
    this.client = client;
  }

  private assertActiveEnqueueTransaction(): TransactionClient {
    const context = getRlsContext();
    if (!isInsideRlsTransaction() || !context) {
      throw new ApiError(
        500,
        'يتطلب إدراج رسائل البريد وجود معاملة RLS نشطة',
        { code: 'OUTBOX_REQUIRES_ACTIVE_RLS_TRANSACTION' }
      );
    }
    if (!isActiveTxClient(this.client)) {
      throw new ApiError(
        500,
        'يجب ربط مستودع الإدراج بمعاملة TransactionClient نشطة بدلاً من العميل الجذري',
        { code: 'OUTBOX_REQUIRES_TX_CLIENT' }
      );
    }
    return this.client;
  }

  private assertWorkerContext(): void {
    const context = getRlsContext();
    if (!isInsideRlsTransaction() || context?.mode !== 'worker_email_outbox') {
      throw new ApiError(
        403,
        'عمليات عامل صندوق البريد تتطلب سياق worker_email_outbox داخل معاملة RLS',
        { code: 'OUTBOX_WORKER_CONTEXT_REQUIRED' }
      );
    }
  }

  async enqueue(
    input: EnqueueEmailOutboxInput,
    now: Date
  ): Promise<EnqueueEmailOutboxResult> {
    const tx = this.assertActiveEnqueueTransaction();
    const keyCfg = resolveEmailHashKeyConfig();
    const recipientHash = computeRecipientEmailHmac(input.recipientEmail, keyCfg.currentPepper);
    const recipientDomain = extractRecipientDomain(input.recipientEmail);
    const scopeOrgKey = input.scope === 'platform' ? 0 : Number(input.organizationId);
    const payloadJson = JSON.stringify(input.payload.variables ?? {});
    const entityIdStr =
      input.entityId !== undefined && input.entityId !== null ? String(input.entityId) : null;

    // Insert with column-level conflict guard on (scope, scope_org_key, idempotency_key).
    // Note: RETURNING explicitly omits `recipient_email` so cfms_app (which lacks SELECT on
    // recipient_email) can inspect the created non-PII outbox record safely.
    const insertedRows = await (tx as any).$queryRaw<RawOutboxRow[]>`
      INSERT INTO public.email_outbox (
        scope, message_class, organization_id, category,
        recipient_type, recipient_user_id, recipient_email, recipient_domain,
        recipient_email_hash, hash_key_version,
        event_type, entity_id, idempotency_key, payload_fingerprint,
        template_key, payload_variables, language, timezone,
        status, attempts, max_attempts, next_attempt_at, expires_at,
        created_at, updated_at
      ) VALUES (
        ${input.scope},
        ${input.messageClass},
        ${input.scope === 'tenant' ? input.organizationId : null},
        ${input.category ?? null},
        ${input.recipientType ?? 'user'},
        ${input.recipientUserId ?? null},
        ${input.recipientEmail},
        ${recipientDomain},
        ${recipientHash},
        ${keyCfg.currentVersion},
        ${input.eventType},
        ${entityIdStr},
        ${input.idempotencyKey},
        ${input.payloadFingerprint},
        ${input.payload.templateKey},
        ${payloadJson}::jsonb,
        ${input.payload.language ?? null},
        ${input.payload.timezone ?? null},
        'pending',
        0,
        ${input.maxAttempts},
        ${now},
        ${input.expiresAt},
        ${now},
        ${now}
      )
      ON CONFLICT (scope, scope_org_key, idempotency_key) DO NOTHING
      RETURNING
        id, scope, message_class, organization_id, category,
        recipient_type, recipient_user_id, recipient_domain,
        recipient_email_hash, hash_key_version,
        event_type, entity_id, idempotency_key, payload_fingerprint,
        template_key, payload_variables, language, timezone,
        status, attempts, max_attempts, next_attempt_at, expires_at,
        lease_owner, worker_id, lease_expires_at,
        last_error_code, reason_code, provider_message_id, admin_alert, pii_purged_at,
        created_at, updated_at
    `;

    if (insertedRows.length > 0) {
      const record = mapRowToRecord(insertedRows[0]);
      record.recipientEmail = input.recipientEmail;
      return { created: true, duplicate: false, record };
    }

    const existingRows = await (tx as any).$queryRaw<RawOutboxRow[]>`
      SELECT
        id, scope, message_class, organization_id, category,
        recipient_type, recipient_user_id, recipient_domain,
        recipient_email_hash, hash_key_version,
        event_type, entity_id, idempotency_key, payload_fingerprint,
        template_key, payload_variables, language, timezone,
        status, attempts, max_attempts, next_attempt_at, expires_at,
        lease_owner, worker_id, lease_expires_at,
        last_error_code, reason_code, provider_message_id, admin_alert, pii_purged_at,
        created_at, updated_at
      FROM public.email_outbox
      WHERE scope = ${input.scope}
        AND scope_org_key = ${scopeOrgKey}
        AND idempotency_key = ${input.idempotencyKey}
      LIMIT 1
    `;

    if (existingRows.length === 0) {
      throw new ApiError(409, 'تعذر التحقق من سجل التكرار المتعارض بسبب عزل الصلاحيات', {
        code: 'OUTBOX_IDEMPOTENCY_CONFLICT',
      });
    }

    const existing = mapRowToRecord(existingRows[0]);
    if (existing.payloadFingerprint !== input.payloadFingerprint) {
      throw new ApiError(
        409,
        'تعارض في مفتاح التكرار: تم استخدام نفس المفتاح مع حمولة مختلفة',
        { code: 'OUTBOX_IDEMPOTENCY_CONFLICT' }
      );
    }

    return { created: false, duplicate: true, record: existing };
  }

  /**
   * Reads masked representation (no raw `recipient_email`) safe for `cfms_app` or worker.
   */
  async getById(id: string): Promise<EmailOutboxRecord | null> {
    const rows = await (this.client as any).$queryRaw<RawOutboxRow[]>`
      SELECT * FROM public.email_outbox_masked
      WHERE id = ${id}::uuid
      LIMIT 1
    `;
    return rows.length > 0 ? mapRowToRecord(rows[0]) : null;
  }

  async recoverExpiredLeases(input: { now: Date }): Promise<number> {
    this.assertWorkerContext();
    const rows = await (this.client as any).$queryRaw<Array<{
      recovered_retryable: number;
      transitioned_terminal: number;
    }>>`
      SELECT recovered_retryable, transitioned_terminal
      FROM public.cfms_recover_expired_email_outbox_leases(
        ${input.now}::timestamptz,
        ${DEFAULT_RETRY_POLICY.baseDelayMs}::integer,
        ${DEFAULT_RETRY_POLICY.maxDelayMs}::integer,
        ${DEFAULT_RETRY_POLICY.jitterRatio}::double precision,
        50::integer
      )
    `;
    const row = rows[0];
    return Number(row?.recovered_retryable ?? 0) + Number(row?.transitioned_terminal ?? 0);
  }

  async sweepExpiredMessages(input: { now: Date; limit?: number }): Promise<number> {
    this.assertWorkerContext();
    const rows = await (this.client as any).$queryRaw<Array<{ count: number }>>`
      SELECT public.cfms_sweep_expired_email_outbox(
        ${input.now}::timestamptz,
        ${input.limit ?? 100}::integer
      ) AS count
    `;
    return Number(rows[0]?.count ?? 0);
  }

  async claimNextBatch(input: {
    now: Date;
    limit: number;
    leaseDurationMs: number;
    workerId: string;
  }): Promise<EmailOutboxRecord[]> {
    this.assertWorkerContext();
    const rows = await (this.client as any).$queryRaw<RawOutboxRow[]>`
      SELECT * FROM public.cfms_claim_email_outbox_batch(
        ${input.workerId}::text,
        ${input.limit}::integer,
        ${input.leaseDurationMs}::integer,
        ${input.now}::timestamptz
      )
    `;
    return rows.map(mapRowToRecord);
  }

  private async completeWithLease(input: {
    id: string;
    leaseOwner: string;
    outcome: 'sent' | 'retry' | 'terminal' | 'suppressed' | 'cancelled';
    now: Date;
    reasonCode?: string | null;
    messageId?: string | null;
    nextAttemptAt?: Date | null;
  }): Promise<EmailOutboxRecord> {
    this.assertWorkerContext();
    try {
      const rows = await (this.client as any).$queryRaw<RawOutboxRow[]>`
        SELECT * FROM public.cfms_complete_email_outbox(
          ${input.id}::uuid,
          ${input.leaseOwner}::uuid,
          ${input.outcome}::text,
          ${input.now}::timestamptz,
          ${input.reasonCode ?? null}::text,
          ${input.messageId ?? null}::text,
          ${input.nextAttemptAt ?? null}::timestamptz
        )
      `;
      if (rows.length === 0) {
        throw new ApiError(409, 'تم فقدان ملكية المعالجة (Lease) لهذا السجل', {
          code: 'OUTBOX_LEASE_MISMATCH',
        });
      }
      return mapRowToRecord(rows[0]);
    } catch (error: any) {
      const msg = String(error?.message || '');
      if (msg.includes('OUTBOX_LEASE_MISMATCH')) {
        throw new ApiError(409, 'تم فقدان ملكية المعالجة (Lease) لهذا السجل', {
          code: 'OUTBOX_LEASE_MISMATCH',
        });
      }
      throw error;
    }
  }

  async markSent(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    messageId?: string;
  }): Promise<EmailOutboxRecord> {
    return this.completeWithLease({
      id: input.id,
      leaseOwner: input.leaseOwner,
      outcome: 'sent',
      now: input.now,
      messageId: input.messageId ?? null,
    });
  }

  async markRetryableFailure(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    nextAttemptAt: Date;
    reasonCode: string;
  }): Promise<EmailOutboxRecord> {
    return this.completeWithLease({
      id: input.id,
      leaseOwner: input.leaseOwner,
      outcome: 'retry',
      now: input.now,
      nextAttemptAt: input.nextAttemptAt,
      reasonCode: input.reasonCode,
    });
  }

  async markTerminalFailure(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    reasonCode: string;
  }): Promise<EmailOutboxRecord> {
    return this.completeWithLease({
      id: input.id,
      leaseOwner: input.leaseOwner,
      outcome: 'terminal',
      now: input.now,
      reasonCode: input.reasonCode,
    });
  }

  async markSuppressed(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    reasonCode: string;
  }): Promise<EmailOutboxRecord> {
    return this.completeWithLease({
      id: input.id,
      leaseOwner: input.leaseOwner,
      outcome: 'suppressed',
      now: input.now,
      reasonCode: input.reasonCode,
    });
  }

  async markCancelled(input: {
    id: string;
    leaseOwner: string;
    now: Date;
    reasonCode: string;
  }): Promise<EmailOutboxRecord> {
    return this.completeWithLease({
      id: input.id,
      leaseOwner: input.leaseOwner,
      outcome: 'cancelled',
      now: input.now,
      reasonCode: input.reasonCode,
    });
  }

  async transitionStatus(): Promise<EmailOutboxRecord> {
    throw new ApiError(
      405,
      'الانتقال المباشر للحالة غير مدعوم في مستودع PostgreSQL؛ استخدم دوال المعالجة المقيدة بمهلة المعالجة',
      { code: 'OUTBOX_DIRECT_TRANSITION_UNSUPPORTED' }
    );
  }

  async recordConfirmedHardBounce(input: {
    outboxId: string;
    recipientEmail?: string;
    smtpCode: string;
    reasonCode: string;
    now: Date;
  }): Promise<RecordBounceResult> {
    this.assertWorkerContext();
    let altHash: string | null = null;
    let altVer: number | null = null;
    if (input.recipientEmail) {
      const hashes = computeRecipientEmailHashesForLookup(input.recipientEmail);
      if (hashes.previous) {
        altHash = hashes.previous.hash;
        altVer = hashes.previous.version;
      }
    }
    const rows = await (this.client as any).$queryRaw<Array<{
      recorded: boolean;
      duplicate: boolean;
      notification_suppressed: boolean;
      security_suppressed: boolean;
      admin_alert_triggered: boolean;
      bounce_count_30d: number;
    }>>`
      SELECT
        recorded,
        duplicate,
        notification_suppressed,
        security_suppressed,
        admin_alert_triggered,
        bounce_count_30d
      FROM public.cfms_record_email_bounce(
        ${input.outboxId}::uuid,
        ${input.smtpCode}::text,
        ${input.reasonCode}::text,
        ${input.now}::timestamptz,
        ${altHash}::char(64),
        ${altVer}::integer
      )
    `;
    const row = rows[0];
    return {
      recorded: Boolean(row?.recorded),
      duplicate: Boolean(row?.duplicate),
      notificationSuppressed: Boolean(row?.notification_suppressed),
      securitySuppressed: Boolean(row?.security_suppressed),
      adminAlertTriggered: Boolean(row?.admin_alert_triggered),
      bounceCount30d: Number(row?.bounce_count_30d ?? 0),
    };
  }

  /**
   * Dual-version HMAC lookup supporting current and previous key versions during
   * rotation. When matched on a previous key version, PostgreSQL atomically lazy-upserts
   * a current-version suppression row without creating duplicates.
   */
  async lookupAndMigrateSuppression(input: {
    scope: 'platform' | 'tenant';
    organizationId: number | null;
    messageClass: 'security' | 'notification';
    recipientEmail: string;
    now: Date;
  }): Promise<SuppressionLookupResult> {
    this.assertWorkerContext();
    const hashes = computeRecipientEmailHashesForLookup(input.recipientEmail);
    const rows = await (this.client as any).$queryRaw<Array<{
      suppressed: boolean;
      reason_code: string | null;
      admin_alert: boolean;
      matched_version: number | null;
      migrated_to_current: boolean;
    }>>`
      SELECT
        suppressed,
        reason_code,
        admin_alert,
        matched_version,
        migrated_to_current
      FROM public.cfms_check_and_migrate_email_suppression(
        ${input.scope}::text,
        ${input.organizationId}::integer,
        ${input.messageClass}::text,
        ${hashes.current.hash}::char(64),
        ${hashes.current.version}::integer,
        ${hashes.previous?.hash ?? null}::char(64),
        ${hashes.previous?.version ?? null}::integer,
        ${input.now}::timestamptz
      )
    `;
    const row = rows[0];
    return {
      suppressed: Boolean(row?.suppressed),
      reasonCode: row?.reason_code ?? null,
      adminAlert: Boolean(row?.admin_alert),
      matchedVersion: row?.matched_version !== null && row?.matched_version !== undefined
        ? Number(row.matched_version)
        : null,
      migratedToCurrent: Boolean(row?.migrated_to_current),
    };
  }

  /**
   * Inserts or re-activates a tenant-scoped notification opt-out inside an active
   * tenant RLS transaction. Tenant opt-outs can never target security-class messages.
   */
  async upsertTenantOptOutSuppression(input: {
    organizationId: number;
    recipientEmail: string;
    reasonCode?: string;
    now?: Date;
  }): Promise<void> {
    const tx = this.assertActiveEnqueueTransaction();
    const context = getRlsContext();
    if (context?.mode !== 'tenant' || context.organizationId !== input.organizationId) {
      throw new ApiError(403, 'سياق المؤسسة غير مطابق لإضافة قائمة الحجب الخاصة بالمؤسسة', {
        code: 'TENANT_SUPPRESSION_CONTEXT_MISMATCH',
      });
    }
    const keyCfg = resolveEmailHashKeyConfig();
    const recipientHash = computeRecipientEmailHmac(input.recipientEmail, keyCfg.currentPepper);
    const now = input.now ?? new Date();
    const reason = input.reasonCode ?? 'TENANT_RECIPIENT_OPT_OUT';

    await (tx as any).$executeRaw`
      INSERT INTO public.email_suppressions (
        scope, organization_id, recipient_email_hash, hash_key_version,
        message_class, suppression_type, reason_code, admin_alert,
        active, created_at, updated_at
      ) VALUES (
        'tenant',
        ${input.organizationId}::integer,
        ${recipientHash}::char(64),
        ${keyCfg.currentVersion}::integer,
        'notification',
        'tenant_opt_out',
        ${reason}::varchar(64),
        false,
        true,
        ${now}::timestamptz,
        ${now}::timestamptz
      )
      ON CONFLICT (scope, scope_org_key, message_class, recipient_email_hash, hash_key_version)
      WHERE active = true DO NOTHING
    `;
  }

  /**
   * Bounded, SKIP LOCKED batch purge of PII on terminal `email_outbox` rows
   * past retention. Preserves audit evidence, idempotency keys, payload
   * fingerprints, HMAC hashes, and suppression/bounce links.
   */
  async purgePiiBatch(input: {
    now: Date;
    retentionDays?: number;
    batchSize?: number;
  }): Promise<OutboxPiiPurgeResult> {
    this.assertWorkerContext();
    const retentionDays = input.retentionDays ?? DEFAULT_OUTBOX_PII_RETENTION_DAYS;
    const batchSize = input.batchSize ?? DEFAULT_OUTBOX_PURGE_BATCH_SIZE;
    const rows = await (this.client as any).$queryRaw<Array<{
      purged_count: number;
      oldest_purged_created_at: Date | null;
      newest_purged_created_at: Date | null;
      cutoff_at: Date;
    }>>`
      SELECT
        purged_count,
        oldest_purged_created_at,
        newest_purged_created_at,
        cutoff_at
      FROM public.cfms_purge_email_outbox_pii_batch(
        ${retentionDays}::integer,
        ${batchSize}::integer,
        ${input.now}::timestamptz
      )
    `;
    const row = rows[0];
    return {
      purgedCount: Number(row?.purged_count ?? 0),
      oldestPurgedCreatedAt: toNullableDate(row?.oldest_purged_created_at),
      newestPurgedCreatedAt: toNullableDate(row?.newest_purged_created_at),
      cutoffAt: row?.cutoff_at ? toDate(row.cutoff_at) : input.now,
    };
  }

  /**
   * Bounded batch deactivation of expired email suppressions.
   */
  async deactivateExpiredSuppressionsBatch(input: {
    now: Date;
    batchSize?: number;
  }): Promise<number> {
    this.assertWorkerContext();
    const batchSize = input.batchSize ?? DEFAULT_OUTBOX_PURGE_BATCH_SIZE;
    const rows = await (this.client as any).$queryRaw<Array<{ deactivated_count: number }>>`
      SELECT public.cfms_deactivate_expired_email_suppressions_batch(
        ${batchSize}::integer,
        ${input.now}::timestamptz
      ) AS deactivated_count
    `;
    return Number(rows[0]?.deactivated_count ?? 0);
  }

  /**
   * Counts active suppressions deduplicated by logical recipient across
   * transitional HMAC key versions (`COALESCE(logical_suppression_id, id)`).
   * Executes under the caller's active RLS context so tenant callers only see
   * their own tenant suppressions.
   */
  async getLogicalSuppressionStats(input: {
    scope?: 'platform' | 'tenant';
    organizationId?: number | null;
    now?: Date;
  } = {}): Promise<LogicalSuppressionStats> {
    const context = getRlsContext();
    if (!isInsideRlsTransaction() || !context) {
      throw new ApiError(500, 'يتطلب إحصاء قوائم الحجب وجود معاملة RLS نشطة');
    }
    const now = input.now ?? new Date();
    const scopeFilter = input.scope ?? null;
    const orgFilter = input.organizationId ?? null;

    const rows = await (this.client as any).$queryRaw<Array<{
      logical_recipient_count: number;
      active_row_count: number;
    }>>`
      SELECT
        pg_catalog.count(DISTINCT COALESCE(s.logical_suppression_id, s.id))::int AS logical_recipient_count,
        pg_catalog.count(*)::int AS active_row_count
      FROM public.email_suppressions s
      WHERE s.active = true
        AND (s.expires_at IS NULL OR s.expires_at > ${now}::timestamptz)
        AND (${scopeFilter}::text IS NULL OR s.scope = ${scopeFilter}::text)
        AND (${orgFilter}::integer IS NULL OR s.organization_id = ${orgFilter}::integer)
    `;
    const row = rows[0];
    return {
      logicalRecipientCount: Number(row?.logical_recipient_count ?? 0),
      activeRowCount: Number(row?.active_row_count ?? 0),
    };
  }

  /**
   * Safely offboards an organization's email-outbox data lifecycle inside an
   * active `platform_admin` RLS transaction.
   */
  async offboardOrganizationEmailData(input: {
    organizationId: number;
    mode: EmailOffboardingMode;
    actorUserId: number | null;
    now: Date;
  }): Promise<OrganizationOffboardingEmailResult> {
    const tx = this.assertActiveEnqueueTransaction();
    const context = getRlsContext();
    if (context?.mode !== 'platform_admin') {
      throw new ApiError(403, 'إنهاء بيانات البريد للمؤسسة يتطلب سياق platform_admin', {
        code: 'ORG_OFFBOARDING_PLATFORM_ADMIN_REQUIRED',
      });
    }
    const rows = await (tx as any).$queryRaw<Array<{
      cancelled_pending_count: number;
      active_processing_count: number;
      deactivated_suppressions_count: number;
      purged_terminal_pii_count: number;
    }>>`
      SELECT
        cancelled_pending_count,
        active_processing_count,
        deactivated_suppressions_count,
        purged_terminal_pii_count
      FROM public.cfms_offboard_organization_email_data(
        ${input.organizationId}::integer,
        ${input.mode}::text,
        ${input.actorUserId}::integer,
        ${input.now}::timestamptz
      )
    `;
    const row = rows[0];
    return {
      cancelledPendingCount: Number(row?.cancelled_pending_count ?? 0),
      activeProcessingCount: Number(row?.active_processing_count ?? 0),
      deactivatedSuppressionsCount: Number(row?.deactivated_suppressions_count ?? 0),
      purgedTerminalPiiCount: Number(row?.purged_terminal_pii_count ?? 0),
    };
  }
}
