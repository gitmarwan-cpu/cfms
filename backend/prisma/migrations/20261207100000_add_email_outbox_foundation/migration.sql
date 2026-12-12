-- =============================================================================
-- CFMS Phase 3A-1: PostgreSQL Email Outbox Foundation
-- =============================================================================
-- Separate from internal `notification_outbox`.
-- Forward-only migration owned by `cfms_schema_owner`.
-- Intentional raw-SQL-only objects beyond Prisma schema model fields:
--   - STORED generated columns (`scope_org_key`)
--   - Partial indexes (`email_outbox_claim_idx`, `email_outbox_lease_idx`, `email_outbox_purge_idx`, `email_suppressions_active_uq`)
--   - Cross-column CHECK constraints & JSONB defense-in-depth forbidden-key check
--   - Lifecycle/immutability trigger `cfms_guard_email_outbox_lifecycle`
--   - `email_outbox_masked` view (`security_invoker = true`)
--   - `SECURITY DEFINER` worker functions & RLS policies
-- =============================================================================

DO $preflight$
BEGIN
  IF pg_catalog.current_setting('server_version_num')::int < 150000 THEN
    RAISE EXCEPTION 'PostgreSQL >= 15 is required for security_invoker masked views (found version %)',
      pg_catalog.current_setting('server_version');
  END IF;
END
$preflight$;

-- -----------------------------------------------------------------------------
-- 1. email_outbox table
-- -----------------------------------------------------------------------------
CREATE TABLE email_outbox (
  id                   UUID         NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  scope                VARCHAR(20)  NOT NULL,
  message_class        VARCHAR(20)  NOT NULL,
  organization_id      INTEGER      NULL,
  scope_org_key        INTEGER      GENERATED ALWAYS AS (
    CASE WHEN scope = 'platform' THEN 0 ELSE organization_id END
  ) STORED,
  category             VARCHAR(60)  NULL,
  recipient_type       VARCHAR(20)  NOT NULL DEFAULT 'user',
  recipient_user_id    INTEGER      NULL,
  recipient_email      VARCHAR(254) NULL,
  recipient_domain     VARCHAR(253) NULL,
  recipient_email_hash CHAR(64)     NOT NULL,
  hash_key_version     INTEGER      NOT NULL DEFAULT 1,
  event_type           VARCHAR(100) NOT NULL,
  entity_id            VARCHAR(64)  NULL,
  idempotency_key      VARCHAR(200) NOT NULL,
  payload_fingerprint  CHAR(64)     NOT NULL,
  template_key         VARCHAR(100) NOT NULL,
  payload_variables    JSONB        NOT NULL DEFAULT '{}'::jsonb,
  language             VARCHAR(5)   NULL,
  timezone             VARCHAR(64)  NULL,
  status               VARCHAR(30)  NOT NULL DEFAULT 'pending',
  attempts             INTEGER      NOT NULL DEFAULT 0,
  max_attempts         INTEGER      NOT NULL DEFAULT 5,
  next_attempt_at      TIMESTAMPTZ(6) NOT NULL DEFAULT pg_catalog.now(),
  expires_at           TIMESTAMPTZ(6) NOT NULL,
  lease_owner          UUID         NULL,
  worker_id            VARCHAR(128) NULL,
  lease_expires_at     TIMESTAMPTZ(6) NULL,
  last_error_code      VARCHAR(64)  NULL,
  reason_code          VARCHAR(64)  NULL,
  provider_message_id  VARCHAR(255) NULL,
  admin_alert          BOOLEAN      NOT NULL DEFAULT false,
  pii_purged_at        TIMESTAMPTZ(6) NULL,
  created_at           TIMESTAMPTZ(6) NOT NULL DEFAULT pg_catalog.now(),
  updated_at           TIMESTAMPTZ(6) NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT email_outbox_pkey PRIMARY KEY (id),
  CONSTRAINT email_outbox_org_fk FOREIGN KEY (organization_id)
    REFERENCES public.organizations(id) ON DELETE RESTRICT,
  CONSTRAINT email_outbox_recipient_user_fk FOREIGN KEY (recipient_user_id)
    REFERENCES public.users(id) ON DELETE SET NULL,
  CONSTRAINT email_outbox_scope_chk CHECK (scope IN ('platform', 'tenant')),
  CONSTRAINT email_outbox_class_chk CHECK (message_class IN ('security', 'notification')),
  CONSTRAINT email_outbox_scope_org_chk CHECK (
    (scope = 'platform' AND organization_id IS NULL)
    OR (scope = 'tenant' AND organization_id IS NOT NULL AND organization_id > 0)
  ),
  CONSTRAINT email_outbox_category_chk CHECK (
    category IS NULL OR category IN (
      'complaint_acknowledgement',
      'complaint_status_change',
      'complaint_assignment',
      'sla_alert',
      'escalation'
    )
  ),
  CONSTRAINT email_outbox_tenant_category_chk CHECK (
    NOT (scope = 'tenant' AND message_class = 'notification') OR category IS NOT NULL
  ),
  CONSTRAINT email_outbox_recipient_type_chk CHECK (recipient_type IN ('user', 'beneficiary')),
  CONSTRAINT email_outbox_hash_ver_chk CHECK (hash_key_version >= 1),
  CONSTRAINT email_outbox_idempotency_no_pii_chk CHECK (pg_catalog.strpos(idempotency_key, '@') = 0),
  CONSTRAINT email_outbox_payload_vars_chk CHECK (
    pg_catalog.jsonb_typeof(payload_variables) = 'object'
    AND NOT (
      payload_variables ?| ARRAY[
        'body', 'html', 'text', 'renderedBody', 'rendered_body',
        'resetUrl', 'reset_url', 'resetLink', 'reset_link',
        'token', 'secret', 'password', 'credentials',
        'complaintDetails', 'complaint_details', 'notes',
        'attachments', 'attachment'
      ]
    )
  ),
  CONSTRAINT email_outbox_language_chk CHECK (language IS NULL OR language IN ('ar', 'en')),
  CONSTRAINT email_outbox_status_chk CHECK (
    status IN (
      'pending',
      'processing',
      'sent',
      'failed_retryable',
      'failed_terminal',
      'suppressed',
      'cancelled'
    )
  ),
  CONSTRAINT email_outbox_attempts_chk CHECK (attempts >= 0 AND max_attempts BETWEEN 1 AND 20),
  CONSTRAINT email_outbox_lease_chk CHECK (
    (status = 'processing' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR (status <> 'processing' AND lease_owner IS NULL AND lease_expires_at IS NULL)
  )
);

CREATE UNIQUE INDEX email_outbox_idempotency_uq
  ON public.email_outbox (scope, scope_org_key, idempotency_key);

CREATE INDEX email_outbox_org_status_idx
  ON public.email_outbox (organization_id, status, created_at);

CREATE INDEX email_outbox_claim_idx
  ON public.email_outbox (next_attempt_at, created_at)
  WHERE status IN ('pending', 'failed_retryable');

CREATE INDEX email_outbox_lease_idx
  ON public.email_outbox (lease_expires_at)
  WHERE status = 'processing';

CREATE INDEX email_outbox_purge_idx
  ON public.email_outbox (created_at)
  WHERE pii_purged_at IS NULL AND status IN ('sent', 'failed_terminal', 'suppressed', 'cancelled');

-- -----------------------------------------------------------------------------
-- 2. email_suppressions & email_bounce_events tables
-- -----------------------------------------------------------------------------
CREATE TABLE email_suppressions (
  id                   UUID         NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  scope                VARCHAR(20)  NOT NULL,
  organization_id      INTEGER      NULL,
  scope_org_key        INTEGER      GENERATED ALWAYS AS (
    CASE WHEN scope = 'platform' THEN 0 ELSE organization_id END
  ) STORED,
  recipient_email_hash CHAR(64)     NOT NULL,
  hash_key_version     INTEGER      NOT NULL DEFAULT 1,
  message_class        VARCHAR(20)  NOT NULL DEFAULT 'notification',
  suppression_type     VARCHAR(30)  NOT NULL,
  reason_code          VARCHAR(64)  NOT NULL,
  admin_alert          BOOLEAN      NOT NULL DEFAULT false,
  source_outbox_id     UUID         NULL,
  active               BOOLEAN      NOT NULL DEFAULT true,
  expires_at           TIMESTAMPTZ(6) NULL,
  created_at           TIMESTAMPTZ(6) NOT NULL DEFAULT pg_catalog.now(),
  updated_at           TIMESTAMPTZ(6) NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT email_suppressions_pkey PRIMARY KEY (id),
  CONSTRAINT email_suppressions_org_fk FOREIGN KEY (organization_id)
    REFERENCES public.organizations(id) ON DELETE RESTRICT,
  CONSTRAINT email_suppressions_source_fk FOREIGN KEY (source_outbox_id)
    REFERENCES public.email_outbox(id) ON DELETE SET NULL,
  CONSTRAINT email_suppressions_scope_chk CHECK (scope IN ('platform', 'tenant')),
  CONSTRAINT email_suppressions_scope_org_chk CHECK (
    (scope = 'platform' AND organization_id IS NULL)
    OR (scope = 'tenant' AND organization_id IS NOT NULL AND organization_id > 0)
  ),
  CONSTRAINT email_suppressions_class_chk CHECK (message_class IN ('security', 'notification')),
  CONSTRAINT email_suppressions_type_chk CHECK (
    suppression_type IN ('hard_bounce', 'tenant_opt_out', 'manual')
  ),
  CONSTRAINT email_suppressions_hash_ver_chk CHECK (hash_key_version >= 1)
);

CREATE INDEX email_suppressions_hash_idx
  ON public.email_suppressions (recipient_email_hash, hash_key_version, active);

CREATE UNIQUE INDEX email_suppressions_active_uq
  ON public.email_suppressions (scope, scope_org_key, message_class, recipient_email_hash, hash_key_version)
  WHERE active = true;

CREATE TABLE email_bounce_events (
  id                   UUID         NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  source_outbox_id     UUID         NOT NULL,
  recipient_email_hash CHAR(64)     NOT NULL,
  hash_key_version     INTEGER      NOT NULL DEFAULT 1,
  smtp_code            VARCHAR(16)  NOT NULL,
  reason_code          VARCHAR(64)  NOT NULL,
  occurred_at          TIMESTAMPTZ(6) NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT email_bounce_events_pkey PRIMARY KEY (id),
  CONSTRAINT email_bounce_events_source_uq UNIQUE (source_outbox_id),
  CONSTRAINT email_bounce_events_source_fk FOREIGN KEY (source_outbox_id)
    REFERENCES public.email_outbox(id) ON DELETE CASCADE,
  CONSTRAINT email_bounce_events_hash_ver_chk CHECK (hash_key_version >= 1)
);

CREATE INDEX email_bounce_events_hash_time_idx
  ON public.email_bounce_events (recipient_email_hash, occurred_at);

-- -----------------------------------------------------------------------------
-- 3. Lifecycle & Immutability Trigger on email_outbox
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cfms_guard_email_outbox_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_purge_active BOOLEAN := (pg_catalog.current_setting('app.outbox_purge_active', true) = 'on');
BEGIN
  -- Terminal states are strictly immutable except through the bounded purge path
  IF OLD.status IN ('sent', 'failed_terminal', 'suppressed', 'cancelled') THEN
    IF v_purge_active
       AND NEW.id = OLD.id
       AND NEW.scope = OLD.scope
       AND NEW.message_class = OLD.message_class
       AND NEW.organization_id IS NOT DISTINCT FROM OLD.organization_id
       AND NEW.idempotency_key = OLD.idempotency_key
       AND NEW.payload_fingerprint = OLD.payload_fingerprint
       AND NEW.template_key = OLD.template_key
       AND NEW.recipient_email_hash = OLD.recipient_email_hash
       AND NEW.status = OLD.status
       AND NEW.attempts = OLD.attempts
       AND NEW.reason_code IS NOT DISTINCT FROM OLD.reason_code
       AND NEW.created_at = OLD.created_at
       AND NEW.recipient_email IS NULL
       AND NEW.recipient_domain IS NULL
       AND NEW.payload_variables = '{}'::jsonb
       AND NEW.pii_purged_at IS NOT NULL THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Email outbox row % in terminal status % is immutable', OLD.id, OLD.status
      USING ERRCODE = 'P0001';
  END IF;

  -- Enqueue-time envelope and payload fields are immutable during processing
  IF NEW.id <> OLD.id
     OR NEW.scope <> OLD.scope
     OR NEW.message_class <> OLD.message_class
     OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.idempotency_key <> OLD.idempotency_key
     OR NEW.payload_fingerprint <> OLD.payload_fingerprint
     OR NEW.template_key <> OLD.template_key
     OR NEW.payload_variables IS DISTINCT FROM OLD.payload_variables
     OR NEW.recipient_email_hash <> OLD.recipient_email_hash
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'Email outbox immutable envelope/payload fields cannot be modified'
      USING ERRCODE = 'P0001';
  END IF;

  -- Enforce lifecycle state machine transitions
  IF NEW.status <> OLD.status THEN
    IF OLD.status = 'pending' AND NEW.status NOT IN ('processing', 'suppressed', 'cancelled') THEN
      RAISE EXCEPTION 'Invalid email outbox transition: % -> %', OLD.status, NEW.status
        USING ERRCODE = 'P0001';
    ELSIF OLD.status = 'processing' AND NEW.status NOT IN ('sent', 'failed_retryable', 'failed_terminal', 'suppressed', 'cancelled') THEN
      RAISE EXCEPTION 'Invalid email outbox transition: % -> %', OLD.status, NEW.status
        USING ERRCODE = 'P0001';
    ELSIF OLD.status = 'failed_retryable' AND NEW.status NOT IN ('processing', 'suppressed', 'cancelled', 'failed_terminal') THEN
      RAISE EXCEPTION 'Invalid email outbox transition: % -> %', OLD.status, NEW.status
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS cfms_guard_email_outbox_lifecycle_trg ON public.email_outbox;
CREATE TRIGGER cfms_guard_email_outbox_lifecycle_trg
  BEFORE UPDATE ON public.email_outbox
  FOR EACH ROW
  EXECUTE FUNCTION public.cfms_guard_email_outbox_lifecycle();

-- -----------------------------------------------------------------------------
-- 4. Masked View (security_invoker = true, explicit tenant/platform predicate)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.email_outbox_masked
  WITH (security_invoker = true)
AS
SELECT
  id,
  scope,
  message_class,
  organization_id,
  category,
  recipient_type,
  recipient_user_id,
  recipient_email_hash,
  hash_key_version,
  CASE
    WHEN recipient_domain IS NOT NULL AND recipient_domain <> '' THEN '***@' || recipient_domain
    ELSE NULL
  END AS recipient_email_masked,
  event_type,
  entity_id,
  idempotency_key,
  payload_fingerprint,
  template_key,
  payload_variables,
  language,
  timezone,
  status,
  attempts,
  max_attempts,
  next_attempt_at,
  expires_at,
  last_error_code,
  reason_code,
  provider_message_id,
  admin_alert,
  pii_purged_at,
  created_at,
  updated_at
FROM public.email_outbox
WHERE (
  public.cfms_rls_mode() = 'platform_admin'
  OR public.cfms_rls_mode() = 'worker_email_outbox'
  OR (
    public.cfms_rls_mode() = 'tenant'
    AND scope = 'tenant'
    AND organization_id = public.cfms_current_org_id()
  )
);

-- -----------------------------------------------------------------------------
-- 5. Row-Level Security Policies (fail-closed)
-- -----------------------------------------------------------------------------
ALTER TABLE email_outbox ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS email_outbox_select ON email_outbox;
CREATE POLICY email_outbox_select ON email_outbox
  FOR SELECT
  USING (
    (public.cfms_rls_mode() = 'tenant' AND scope = 'tenant' AND organization_id = public.cfms_current_org_id())
    OR public.cfms_rls_mode() = 'platform_admin'
    OR public.cfms_rls_mode() = 'worker_email_outbox'
  );

DROP POLICY IF EXISTS email_outbox_insert ON email_outbox;
CREATE POLICY email_outbox_insert ON email_outbox
  FOR INSERT
  WITH CHECK (
    status = 'pending'
    AND attempts = 0
    AND lease_owner IS NULL
    AND worker_id IS NULL
    AND lease_expires_at IS NULL
    AND (
      (public.cfms_rls_mode() = 'tenant' AND scope = 'tenant' AND organization_id = public.cfms_current_org_id())
      OR (public.cfms_rls_mode() = 'platform_admin' AND scope = 'platform' AND organization_id IS NULL)
    )
  );

DROP POLICY IF EXISTS email_outbox_update ON email_outbox;
CREATE POLICY email_outbox_update ON email_outbox
  FOR UPDATE
  USING (public.cfms_rls_mode() = 'worker_email_outbox')
  WITH CHECK (public.cfms_rls_mode() = 'worker_email_outbox');

-- DELETE: NO policy — blocked for application & worker roles.

ALTER TABLE email_suppressions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS email_suppressions_select ON email_suppressions;
CREATE POLICY email_suppressions_select ON email_suppressions
  FOR SELECT
  USING (
    (public.cfms_rls_mode() = 'tenant' AND scope = 'tenant' AND organization_id = public.cfms_current_org_id())
    OR public.cfms_rls_mode() = 'platform_admin'
    OR public.cfms_rls_mode() = 'worker_email_outbox'
  );

DROP POLICY IF EXISTS email_suppressions_insert ON email_suppressions;
CREATE POLICY email_suppressions_insert ON email_suppressions
  FOR INSERT
  WITH CHECK (
    (public.cfms_rls_mode() = 'tenant' AND scope = 'tenant' AND organization_id = public.cfms_current_org_id() AND suppression_type = 'tenant_opt_out')
    OR public.cfms_rls_mode() = 'platform_admin'
    OR public.cfms_rls_mode() = 'worker_email_outbox'
  );

DROP POLICY IF EXISTS email_suppressions_update ON email_suppressions;
CREATE POLICY email_suppressions_update ON email_suppressions
  FOR UPDATE
  USING (
    (public.cfms_rls_mode() = 'tenant' AND scope = 'tenant' AND organization_id = public.cfms_current_org_id() AND suppression_type = 'tenant_opt_out')
    OR public.cfms_rls_mode() = 'platform_admin'
    OR public.cfms_rls_mode() = 'worker_email_outbox'
  )
  WITH CHECK (
    (public.cfms_rls_mode() = 'tenant' AND scope = 'tenant' AND organization_id = public.cfms_current_org_id() AND suppression_type = 'tenant_opt_out')
    OR public.cfms_rls_mode() = 'platform_admin'
    OR public.cfms_rls_mode() = 'worker_email_outbox'
  );

ALTER TABLE email_bounce_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS email_bounce_events_select ON email_bounce_events;
CREATE POLICY email_bounce_events_select ON email_bounce_events
  FOR SELECT
  USING (public.cfms_rls_mode() IN ('platform_admin', 'worker_email_outbox'));

DROP POLICY IF EXISTS email_bounce_events_insert ON email_bounce_events;
CREATE POLICY email_bounce_events_insert ON email_bounce_events
  FOR INSERT
  WITH CHECK (public.cfms_rls_mode() = 'worker_email_outbox');

-- Update audit_logs_insert to allow worker_email_outbox events (both platform & tenant orgs)
-- without altering existing audit isolation rules.
DROP POLICY IF EXISTS audit_logs_insert ON audit_logs;
CREATE POLICY audit_logs_insert ON audit_logs
  FOR INSERT
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'platform_admin'
    OR (cfms_rls_mode() = 'worker_outbox' AND organization_id IS NOT NULL)
    OR (cfms_rls_mode() = 'worker_email_outbox' AND action LIKE 'email_outbox.%')
    OR (cfms_rls_mode() = 'auth_user' AND (actor_user_id IS NULL OR actor_user_id = cfms_current_user_id()))
    OR (
      cfms_rls_mode() = 'auth_anonymous'
      AND organization_id IS NULL
      AND actor_user_id IS NULL
      AND action IN ('auth.login.failed', 'user.password_reset')
    )
  );

-- -----------------------------------------------------------------------------
-- 6. Hardened SECURITY DEFINER Functions (caller role + RLS mode enforced)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cfms_claim_email_outbox_batch(
  p_worker_id         TEXT,
  p_limit             INTEGER DEFAULT 10,
  p_lease_duration_ms INTEGER DEFAULT 60000,
  p_now               TIMESTAMPTZ DEFAULT pg_catalog.now()
)
RETURNS SETOF public.email_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_safe_limit INTEGER := GREATEST(1, LEAST(COALESCE(p_limit, 10), 100));
  v_safe_lease_ms INTEGER := GREATEST(1000, LEAST(COALESCE(p_lease_duration_ms, 60000), 600000));
  v_lease_expires TIMESTAMPTZ := p_now + (v_safe_lease_ms || ' milliseconds')::interval;
BEGIN
  IF session_user NOT IN ('cfms_email_worker')
     OR public.cfms_rls_mode() <> 'worker_email_outbox' THEN
    RAISE EXCEPTION 'Unauthorized caller/context for cfms_claim_email_outbox_batch (session_user=%, mode=%)',
      session_user, public.cfms_rls_mode()
      USING ERRCODE = '42501';
  END IF;

  IF p_worker_id IS NULL OR pg_catalog.btrim(p_worker_id) = '' THEN
    RAISE EXCEPTION 'worker_id is required' USING ERRCODE = '22023';
  END IF;

  -- Bounded suppression transition so suppressed rows never stay indefinitely pending
  WITH suppressed_candidates AS (
    SELECT eo.id, sup.reason_code AS sup_reason
    FROM public.email_outbox eo
    JOIN LATERAL (
      SELECT s.reason_code
      FROM public.email_suppressions s
      WHERE s.active = true
        AND (s.expires_at IS NULL OR s.expires_at > p_now)
        AND s.recipient_email_hash = eo.recipient_email_hash
        AND s.message_class = eo.message_class
        AND (
          (s.scope = 'platform' AND s.scope_org_key = 0)
          OR (eo.scope = 'tenant' AND s.scope = 'tenant' AND s.scope_org_key = eo.scope_org_key)
        )
      ORDER BY CASE WHEN s.scope = 'platform' THEN 0 ELSE 1 END
      LIMIT 1
    ) sup ON true
    WHERE eo.status IN ('pending', 'failed_retryable')
      AND eo.next_attempt_at <= p_now
      AND eo.expires_at > p_now
      AND eo.attempts < eo.max_attempts
    ORDER BY eo.next_attempt_at ASC, eo.created_at ASC
    LIMIT (v_safe_limit * 2)
    FOR UPDATE OF eo SKIP LOCKED
  )
  UPDATE public.email_outbox eo
  SET
    status = 'suppressed',
    reason_code = sc.sup_reason,
    lease_owner = NULL,
    worker_id = NULL,
    lease_expires_at = NULL,
    updated_at = p_now
  FROM suppressed_candidates sc
  WHERE eo.id = sc.id;

  -- Atomic FOR UPDATE SKIP LOCKED claim (at-least-once semantics)
  RETURN QUERY
  WITH candidates AS (
    SELECT eo.id
    FROM public.email_outbox eo
    WHERE eo.status IN ('pending', 'failed_retryable')
      AND eo.next_attempt_at <= p_now
      AND eo.expires_at > p_now
      AND eo.attempts < eo.max_attempts
      AND NOT EXISTS (
        SELECT 1
        FROM public.email_suppressions s
        WHERE s.active = true
          AND (s.expires_at IS NULL OR s.expires_at > p_now)
          AND s.recipient_email_hash = eo.recipient_email_hash
          AND s.message_class = eo.message_class
          AND (
            (s.scope = 'platform' AND s.scope_org_key = 0)
            OR (eo.scope = 'tenant' AND s.scope = 'tenant' AND s.scope_org_key = eo.scope_org_key)
          )
      )
    ORDER BY
      CASE WHEN eo.message_class = 'security' THEN 0 ELSE 1 END,
      eo.next_attempt_at ASC,
      eo.created_at ASC
    LIMIT v_safe_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.email_outbox eo
  SET
    status = 'processing',
    attempts = eo.attempts + 1,
    lease_owner = pg_catalog.gen_random_uuid(),
    worker_id = pg_catalog.btrim(p_worker_id),
    lease_expires_at = v_lease_expires,
    updated_at = p_now
  FROM candidates c
  WHERE eo.id = c.id
  RETURNING eo.*;
END;
$$;

CREATE OR REPLACE FUNCTION public.cfms_recover_expired_email_outbox_leases(
  p_now          TIMESTAMPTZ DEFAULT pg_catalog.now(),
  p_base_delay_ms INTEGER DEFAULT 30000,
  p_max_delay_ms  INTEGER DEFAULT 3600000,
  p_jitter_ratio  DOUBLE PRECISION DEFAULT 0.2,
  p_limit         INTEGER DEFAULT 50
)
RETURNS TABLE(recovered_retryable INTEGER, transitioned_terminal INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_safe_limit INTEGER := GREATEST(1, LEAST(COALESCE(p_limit, 50), 200));
  v_base_ms INTEGER := GREATEST(100, COALESCE(p_base_delay_ms, 30000));
  v_max_ms INTEGER := GREATEST(v_base_ms, COALESCE(p_max_delay_ms, 3600000));
  v_jitter DOUBLE PRECISION := GREATEST(0.0::double precision, LEAST(1.0::double precision, COALESCE(p_jitter_ratio, 0.2)));
  v_retryable INTEGER := 0;
  v_terminal INTEGER := 0;
BEGIN
  IF session_user NOT IN ('cfms_email_worker')
     OR public.cfms_rls_mode() <> 'worker_email_outbox' THEN
    RAISE EXCEPTION 'Unauthorized caller/context for cfms_recover_expired_email_outbox_leases'
      USING ERRCODE = '42501';
  END IF;

  WITH expired AS (
    SELECT
      id,
      attempts,
      max_attempts,
      LEAST(
        v_max_ms::double precision,
        (v_base_ms::double precision * pg_catalog.power(2.0::double precision, GREATEST(0, attempts - 1)))
      ) AS base_backoff
    FROM public.email_outbox
    WHERE status = 'processing'
      AND lease_expires_at <= p_now
    ORDER BY lease_expires_at ASC
    LIMIT v_safe_limit
    FOR UPDATE SKIP LOCKED
  ),
  upd AS (
    UPDATE public.email_outbox eo
    SET
      status = CASE WHEN ex.attempts >= ex.max_attempts THEN 'failed_terminal' ELSE 'failed_retryable' END,
      reason_code = CASE WHEN ex.attempts >= ex.max_attempts THEN 'LEASE_EXPIRED_MAX_ATTEMPTS' ELSE 'LEASE_EXPIRED' END,
      last_error_code = CASE WHEN ex.attempts >= ex.max_attempts THEN 'LEASE_EXPIRED_MAX_ATTEMPTS' ELSE 'LEASE_EXPIRED' END,
      next_attempt_at = CASE
        WHEN ex.attempts >= ex.max_attempts THEN eo.next_attempt_at
        ELSE p_now + (
          (
            GREATEST(
              0.0::double precision,
              LEAST(
                v_max_ms::double precision,
                ex.base_backoff + ((pg_catalog.random() * 2.0 - 1.0) * ex.base_backoff * v_jitter)
              )
            )
          ) || ' milliseconds'
        )::interval
      END,
      lease_owner = NULL,
      worker_id = NULL,
      lease_expires_at = NULL,
      updated_at = p_now
    FROM expired ex
    WHERE eo.id = ex.id
    RETURNING eo.status
  )
  SELECT
    pg_catalog.count(*) FILTER (WHERE status = 'failed_retryable')::int,
    pg_catalog.count(*) FILTER (WHERE status = 'failed_terminal')::int
  INTO v_retryable, v_terminal
  FROM upd;

  recovered_retryable := COALESCE(v_retryable, 0);
  transitioned_terminal := COALESCE(v_terminal, 0);
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public.cfms_sweep_expired_email_outbox(
  p_now   TIMESTAMPTZ DEFAULT pg_catalog.now(),
  p_limit INTEGER DEFAULT 100
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_safe_limit INTEGER := GREATEST(1, LEAST(COALESCE(p_limit, 100), 500));
  v_count INTEGER := 0;
BEGIN
  IF session_user NOT IN ('cfms_email_worker')
     OR public.cfms_rls_mode() <> 'worker_email_outbox' THEN
    RAISE EXCEPTION 'Unauthorized caller/context for cfms_sweep_expired_email_outbox'
      USING ERRCODE = '42501';
  END IF;

  WITH expired_ttl AS (
    SELECT id
    FROM public.email_outbox
    WHERE status IN ('pending', 'failed_retryable')
      AND expires_at <= p_now
    ORDER BY expires_at ASC
    LIMIT v_safe_limit
    FOR UPDATE SKIP LOCKED
  ),
  upd AS (
    UPDATE public.email_outbox eo
    SET
      status = 'cancelled',
      reason_code = 'TTL_EXPIRED',
      lease_owner = NULL,
      worker_id = NULL,
      lease_expires_at = NULL,
      updated_at = p_now
    FROM expired_ttl ex
    WHERE eo.id = ex.id
    RETURNING eo.id
  )
  SELECT pg_catalog.count(*)::int INTO v_count FROM upd;

  RETURN COALESCE(v_count, 0);
END;
$$;

CREATE OR REPLACE FUNCTION public.cfms_complete_email_outbox(
  p_id                  UUID,
  p_lease_owner         UUID,
  p_outcome             TEXT,
  p_now                 TIMESTAMPTZ DEFAULT pg_catalog.now(),
  p_reason_code         TEXT DEFAULT NULL,
  p_provider_message_id TEXT DEFAULT NULL,
  p_next_attempt_at     TIMESTAMPTZ DEFAULT NULL
)
RETURNS SETOF public.email_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_row public.email_outbox%ROWTYPE;
  v_target_status TEXT;
  v_reason TEXT := p_reason_code;
BEGIN
  IF session_user NOT IN ('cfms_email_worker')
     OR public.cfms_rls_mode() <> 'worker_email_outbox' THEN
    RAISE EXCEPTION 'Unauthorized caller/context for cfms_complete_email_outbox'
      USING ERRCODE = '42501';
  END IF;

  -- Completion requires matching status='processing' AND lease_owner=<claim token>.
  -- Intentionally does NOT require lease_expires_at > p_now so an expired-but-unreclaimed
  -- claim may still complete, while any reclaimed/recovered claim is rejected.
  SELECT *
  INTO v_row
  FROM public.email_outbox
  WHERE id = p_id
    AND status = 'processing'
    AND lease_owner = p_lease_owner
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'OUTBOX_LEASE_MISMATCH: row % is not actively leased by claim token %', p_id, p_lease_owner
      USING ERRCODE = 'P0001';
  END IF;

  IF p_outcome = 'sent' THEN
    v_target_status := 'sent';
    v_reason := NULL;
  ELSIF p_outcome = 'retry' THEN
    IF v_row.attempts >= v_row.max_attempts THEN
      v_target_status := 'failed_terminal';
      v_reason := COALESCE(NULLIF(p_reason_code, ''), 'MAX_ATTEMPTS_EXCEEDED');
    ELSE
      IF p_next_attempt_at IS NULL THEN
        RAISE EXCEPTION 'next_attempt_at is required for retryable completion' USING ERRCODE = '22023';
      END IF;
      v_target_status := 'failed_retryable';
    END IF;
  ELSIF p_outcome = 'terminal' THEN
    v_target_status := 'failed_terminal';
    v_reason := COALESCE(NULLIF(p_reason_code, ''), 'PERMANENT_DELIVERY_FAILURE');
  ELSIF p_outcome = 'suppressed' THEN
    v_target_status := 'suppressed';
    v_reason := COALESCE(NULLIF(p_reason_code, ''), 'POLICY_SUPPRESSED');
  ELSIF p_outcome = 'cancelled' THEN
    v_target_status := 'cancelled';
    v_reason := COALESCE(NULLIF(p_reason_code, ''), 'TTL_EXPIRED');
  ELSE
    RAISE EXCEPTION 'Unsupported completion outcome: %', p_outcome USING ERRCODE = '22023';
  END IF;

  UPDATE public.email_outbox eo
  SET
    status = v_target_status,
    reason_code = v_reason,
    last_error_code = CASE
      WHEN v_target_status IN ('failed_retryable', 'failed_terminal') THEN v_reason
      ELSE eo.last_error_code
    END,
    provider_message_id = CASE
      WHEN v_target_status = 'sent' THEN p_provider_message_id
      ELSE eo.provider_message_id
    END,
    next_attempt_at = CASE
      WHEN v_target_status = 'failed_retryable' THEN p_next_attempt_at
      ELSE eo.next_attempt_at
    END,
    lease_owner = NULL,
    worker_id = NULL,
    lease_expires_at = NULL,
    updated_at = p_now
  WHERE eo.id = p_id
    AND eo.status = 'processing'
    AND eo.lease_owner = p_lease_owner
  RETURNING eo.* INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'OUTBOX_LEASE_MISMATCH: completion affected 0 rows for %', p_id
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEXT v_row;
END;
$$;

CREATE OR REPLACE FUNCTION public.cfms_get_worker_email_smtp_settings()
RETURNS TABLE(settings JSONB, encrypted_secrets TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF session_user NOT IN ('cfms_email_worker')
     OR public.cfms_rls_mode() <> 'worker_email_outbox' THEN
    RAISE EXCEPTION 'Unauthorized caller/context for cfms_get_worker_email_smtp_settings'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT ps.settings, ps.encrypted_secrets
  FROM public.platform_settings ps
  WHERE ps.category = 'email'
  LIMIT 1;
END;
$$;

REVOKE ALL ON FUNCTION public.cfms_guard_email_outbox_lifecycle() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cfms_claim_email_outbox_batch(TEXT, INTEGER, INTEGER, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cfms_recover_expired_email_outbox_leases(TIMESTAMPTZ, INTEGER, INTEGER, DOUBLE PRECISION, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cfms_sweep_expired_email_outbox(TIMESTAMPTZ, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cfms_complete_email_outbox(UUID, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cfms_get_worker_email_smtp_settings() FROM PUBLIC;
