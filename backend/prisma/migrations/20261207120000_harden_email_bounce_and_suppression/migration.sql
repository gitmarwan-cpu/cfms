-- =============================================================================
-- CFMS Phase 3A-2 (Increment A): Suppression & Bounce Hardening
-- =============================================================================
-- Forward-only migration; preserves applied 20261207100000_add_email_outbox_foundation.
-- =============================================================================

-- 1. Hard-enforce tenant opt-out immunity for security-class emails & scope separation
ALTER TABLE public.email_suppressions
  DROP CONSTRAINT IF EXISTS email_suppressions_tenant_security_chk,
  ADD CONSTRAINT email_suppressions_tenant_security_chk CHECK (
    NOT (suppression_type = 'tenant_opt_out' AND message_class = 'security')
  ),
  DROP CONSTRAINT IF EXISTS email_suppressions_hard_bounce_platform_chk,
  ADD CONSTRAINT email_suppressions_hard_bounce_platform_chk CHECK (
    NOT (suppression_type = 'hard_bounce' AND scope <> 'platform')
  );

-- Harden tenant RLS policies on email_suppressions so tenant opt-outs can only target notification class
DROP POLICY IF EXISTS email_suppressions_insert ON email_suppressions;
CREATE POLICY email_suppressions_insert ON email_suppressions
  FOR INSERT
  WITH CHECK (
    (
      public.cfms_rls_mode() = 'tenant'
      AND scope = 'tenant'
      AND organization_id = public.cfms_current_org_id()
      AND suppression_type = 'tenant_opt_out'
      AND message_class = 'notification'
    )
    OR public.cfms_rls_mode() = 'platform_admin'
    OR public.cfms_rls_mode() = 'worker_email_outbox'
  );

DROP POLICY IF EXISTS email_suppressions_update ON email_suppressions;
CREATE POLICY email_suppressions_update ON email_suppressions
  FOR UPDATE
  USING (
    (
      public.cfms_rls_mode() = 'tenant'
      AND scope = 'tenant'
      AND organization_id = public.cfms_current_org_id()
      AND suppression_type = 'tenant_opt_out'
      AND message_class = 'notification'
    )
    OR public.cfms_rls_mode() = 'platform_admin'
    OR public.cfms_rls_mode() = 'worker_email_outbox'
  )
  WITH CHECK (
    (
      public.cfms_rls_mode() = 'tenant'
      AND scope = 'tenant'
      AND organization_id = public.cfms_current_org_id()
      AND suppression_type = 'tenant_opt_out'
      AND message_class = 'notification'
    )
    OR public.cfms_rls_mode() = 'platform_admin'
    OR public.cfms_rls_mode() = 'worker_email_outbox'
  );

-- 2. Extend lifecycle trigger so security-threshold admin_alert=true may be stamped
--    only via app.outbox_admin_alert_active = 'on' inside cfms_record_email_bounce.
CREATE OR REPLACE FUNCTION public.cfms_guard_email_outbox_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_purge_active BOOLEAN := (pg_catalog.current_setting('app.outbox_purge_active', true) = 'on');
  v_alert_active BOOLEAN := (pg_catalog.current_setting('app.outbox_admin_alert_active', true) = 'on');
BEGIN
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

    IF v_alert_active
       AND NEW.id = OLD.id
       AND NEW.scope = OLD.scope
       AND NEW.message_class = OLD.message_class
       AND NEW.organization_id IS NOT DISTINCT FROM OLD.organization_id
       AND NEW.idempotency_key = OLD.idempotency_key
       AND NEW.payload_fingerprint = OLD.payload_fingerprint
       AND NEW.template_key = OLD.template_key
       AND NEW.recipient_email IS NOT DISTINCT FROM OLD.recipient_email
       AND NEW.recipient_domain IS NOT DISTINCT FROM OLD.recipient_domain
       AND NEW.recipient_email_hash = OLD.recipient_email_hash
       AND NEW.payload_variables IS NOT DISTINCT FROM OLD.payload_variables
       AND NEW.status = OLD.status
       AND NEW.attempts = OLD.attempts
       AND NEW.reason_code IS NOT DISTINCT FROM OLD.reason_code
       AND NEW.pii_purged_at IS NOT DISTINCT FROM OLD.pii_purged_at
       AND NEW.created_at = OLD.created_at
       AND NEW.admin_alert = true THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Email outbox row % in terminal status % is immutable', OLD.id, OLD.status
      USING ERRCODE = 'P0001';
  END IF;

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

-- 3. Update claim batch to propagate admin_alert & mask cross-tenant bounce reasons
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

  -- Bounded suppression transition; tenant rows suppressed due to platform bounces
  -- receive generic DELIVERY_SUPPRESSED to prevent cross-tenant bounce inference.
  WITH suppressed_candidates AS (
    SELECT
      eo.id,
      CASE
        WHEN eo.scope = 'tenant' AND sup.scope = 'platform' AND sup.suppression_type = 'hard_bounce'
          THEN 'DELIVERY_SUPPRESSED'
        ELSE sup.reason_code
      END AS sup_reason,
      sup.admin_alert AS sup_admin_alert
    FROM public.email_outbox eo
    JOIN LATERAL (
      SELECT s.scope, s.suppression_type, s.reason_code, s.admin_alert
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
    admin_alert = (eo.admin_alert OR sc.sup_admin_alert),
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

-- 4. Confirmed 5.1.x Hard Bounce Recording & Threshold Enforcement Function
CREATE OR REPLACE FUNCTION public.cfms_record_email_bounce(
  p_outbox_id   UUID,
  p_smtp_code   TEXT,
  p_reason_code TEXT,
  p_now         TIMESTAMPTZ DEFAULT pg_catalog.now()
)
RETURNS TABLE(
  recorded              BOOLEAN,
  duplicate             BOOLEAN,
  notification_suppressed BOOLEAN,
  security_suppressed   BOOLEAN,
  admin_alert_triggered BOOLEAN,
  bounce_count_30d      INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_outbox public.email_outbox%ROWTYPE;
  v_inserted_bounce_id UUID;
  v_inserted_notif_id UUID;
  v_inserted_sec_id UUID;
  v_reason TEXT := COALESCE(NULLIF(pg_catalog.btrim(p_reason_code), ''), 'HARD_BOUNCE');
  v_count_30d INTEGER := 0;
BEGIN
  IF session_user NOT IN ('cfms_email_worker')
     OR public.cfms_rls_mode() <> 'worker_email_outbox' THEN
    RAISE EXCEPTION 'Unauthorized caller/context for cfms_record_email_bounce (session_user=%, mode=%)',
      session_user, public.cfms_rls_mode()
      USING ERRCODE = '42501';
  END IF;

  IF p_smtp_code IS NULL OR p_smtp_code !~ '^5\.1\.\d{1,3}$' THEN
    RAISE EXCEPTION 'Only confirmed 5.1.x recipient bounce codes are accepted (got %)', COALESCE(p_smtp_code, 'NULL')
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_outbox
  FROM public.email_outbox
  WHERE id = p_outbox_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'OUTBOX_RECORD_NOT_FOUND: %', p_outbox_id
      USING ERRCODE = 'P0001';
  END IF;

  -- Dedupe strictly per source_outbox_id
  INSERT INTO public.email_bounce_events (
    source_outbox_id, recipient_email_hash, hash_key_version,
    smtp_code, reason_code, occurred_at
  ) VALUES (
    v_outbox.id, v_outbox.recipient_email_hash, v_outbox.hash_key_version,
    p_smtp_code, v_reason, p_now
  )
  ON CONFLICT (source_outbox_id) DO NOTHING
  RETURNING id INTO v_inserted_bounce_id;

  SELECT pg_catalog.count(*)::int
  INTO v_count_30d
  FROM public.email_bounce_events e
  WHERE e.recipient_email_hash = v_outbox.recipient_email_hash
    AND e.occurred_at >= (p_now - interval '30 days')
    AND e.occurred_at <= p_now;

  IF v_inserted_bounce_id IS NULL THEN
    recorded := false;
    duplicate := true;
    notification_suppressed := false;
    security_suppressed := false;
    admin_alert_triggered := false;
    bounce_count_30d := COALESCE(v_count_30d, 0);
    RETURN NEXT;
    RETURN;
  END IF;

  -- 1st confirmed 5.1.x hard bounce -> platform-level notification suppression
  INSERT INTO public.email_suppressions (
    scope, organization_id, recipient_email_hash, hash_key_version,
    message_class, suppression_type, reason_code, admin_alert,
    source_outbox_id, active, created_at, updated_at
  ) VALUES (
    'platform', NULL, v_outbox.recipient_email_hash, v_outbox.hash_key_version,
    'notification', 'hard_bounce', v_reason, false,
    v_outbox.id, true, p_now, p_now
  )
  ON CONFLICT (scope, scope_org_key, message_class, recipient_email_hash, hash_key_version)
  WHERE active = true DO NOTHING
  RETURNING id INTO v_inserted_notif_id;

  notification_suppressed := (v_inserted_notif_id IS NOT NULL);
  security_suppressed := false;
  admin_alert_triggered := false;

  -- 2nd confirmed hard bounce from distinct outbox rows within 30 days -> security suppression + alert + audit
  IF v_count_30d >= 2 THEN
    INSERT INTO public.email_suppressions (
      scope, organization_id, recipient_email_hash, hash_key_version,
      message_class, suppression_type, reason_code, admin_alert,
      source_outbox_id, active, created_at, updated_at
    ) VALUES (
      'platform', NULL, v_outbox.recipient_email_hash, v_outbox.hash_key_version,
      'security', 'hard_bounce', 'SECURITY_HARD_BOUNCE_THRESHOLD', true,
      v_outbox.id, true, p_now, p_now
    )
    ON CONFLICT (scope, scope_org_key, message_class, recipient_email_hash, hash_key_version)
    WHERE active = true DO NOTHING
    RETURNING id INTO v_inserted_sec_id;

    PERFORM pg_catalog.set_config('app.outbox_admin_alert_active', 'on', true);
    UPDATE public.email_outbox
    SET admin_alert = true, updated_at = p_now
    WHERE id = v_outbox.id;
    PERFORM pg_catalog.set_config('app.outbox_admin_alert_active', '', true);

    IF v_inserted_sec_id IS NOT NULL THEN
      security_suppressed := true;
      admin_alert_triggered := true;

      INSERT INTO public.audit_logs (
        organization_id, action, entity_type, metadata, created_at
      ) VALUES (
        v_outbox.organization_id,
        'email_outbox.security_bounce_threshold_reached',
        'email_outbox',
        pg_catalog.jsonb_build_object(
          'outboxId', v_outbox.id,
          'scope', v_outbox.scope,
          'messageClass', v_outbox.message_class,
          'bounceCount30d', v_count_30d,
          'recipientEmailHash', v_outbox.recipient_email_hash,
          'hashKeyVersion', v_outbox.hash_key_version
        ),
        p_now
      );
    END IF;
  END IF;

  recorded := true;
  duplicate := false;
  bounce_count_30d := COALESCE(v_count_30d, 0);
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.cfms_record_email_bounce(UUID, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
