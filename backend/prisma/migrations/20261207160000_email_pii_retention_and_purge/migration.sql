-- =============================================================================
-- CFMS Phase 3A-2 (Increment C: Bounded PII Retention & Batch Purge)
-- =============================================================================
-- Forward-only migration; preserves all prior migrations intact.
-- Implements:
--   1. `email_suppressions.logical_suppression_id` to link transitional
--      suppression rows across HMAC key versions without double-counting
--      logical recipients.
--   2. Updated `cfms_check_and_migrate_email_suppression` and
--      `cfms_record_email_bounce` to preserve `logical_suppression_id` across
--      HMAC key rotations.
--   3. `cfms_purge_email_outbox_pii_batch`: bounded, SKIP LOCKED batch purge
--      of terminal `email_outbox` PII (`recipient_email`, `recipient_domain`,
--      `payload_variables`) while preserving audit evidence, idempotency keys,
--      payload fingerprints, HMAC hashes, and suppression/bounce links.
--   4. `cfms_deactivate_expired_email_suppressions_batch`: bounded cleanup of
--      expired suppressions (`expires_at <= p_now`), never touching permanent
--      hard-bounce suppressions (`expires_at IS NULL`).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Logical suppression linkage across HMAC key versions
-- -----------------------------------------------------------------------------
ALTER TABLE public.email_suppressions
  ADD COLUMN IF NOT EXISTS logical_suppression_id UUID NULL;

CREATE INDEX IF NOT EXISTS email_suppressions_logical_active_idx
  ON public.email_suppressions (COALESCE(logical_suppression_id, id))
  WHERE active = true;

-- -----------------------------------------------------------------------------
-- 2. Preserve logical_suppression_id on lazy HMAC migration
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cfms_check_and_migrate_email_suppression(
  p_scope         TEXT,
  p_org_id        INTEGER,
  p_message_class TEXT,
  p_curr_hash     CHAR(64),
  p_curr_version  INTEGER,
  p_prev_hash     CHAR(64) DEFAULT NULL,
  p_prev_version  INTEGER DEFAULT NULL,
  p_now           TIMESTAMPTZ DEFAULT pg_catalog.now()
)
RETURNS TABLE(
  suppressed          BOOLEAN,
  reason_code         TEXT,
  admin_alert         BOOLEAN,
  matched_version     INTEGER,
  migrated_to_current BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_match public.email_suppressions%ROWTYPE;
  v_migrated BOOLEAN := false;
  v_inserted_id UUID;
BEGIN
  IF session_user NOT IN ('cfms_email_worker')
     OR public.cfms_rls_mode() <> 'worker_email_outbox' THEN
    RAISE EXCEPTION 'Unauthorized caller/context for cfms_check_and_migrate_email_suppression (session_user=%, mode=%)',
      session_user, public.cfms_rls_mode()
      USING ERRCODE = '42501';
  END IF;

  SELECT s.*
  INTO v_match
  FROM public.email_suppressions s
  WHERE s.active = true
    AND (s.expires_at IS NULL OR s.expires_at > p_now)
    AND s.message_class = p_message_class
    AND (
      (s.scope = 'platform' AND s.scope_org_key = 0)
      OR (p_scope = 'tenant' AND p_org_id IS NOT NULL AND s.scope = 'tenant' AND s.scope_org_key = p_org_id)
    )
    AND (
      (s.recipient_email_hash = p_curr_hash AND s.hash_key_version = p_curr_version)
      OR (
        p_prev_hash IS NOT NULL
        AND p_prev_version IS NOT NULL
        AND s.recipient_email_hash = p_prev_hash
        AND s.hash_key_version = p_prev_version
      )
    )
  ORDER BY
    CASE WHEN s.hash_key_version = p_curr_version THEN 0 ELSE 1 END,
    CASE WHEN s.scope = 'platform' THEN 0 ELSE 1 END
  LIMIT 1;

  IF NOT FOUND THEN
    suppressed := false;
    reason_code := NULL;
    admin_alert := false;
    matched_version := NULL;
    migrated_to_current := false;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_match.hash_key_version <> p_curr_version THEN
    INSERT INTO public.email_suppressions (
      scope, organization_id, recipient_email_hash, hash_key_version,
      message_class, suppression_type, reason_code, admin_alert,
      source_outbox_id, active, logical_suppression_id, expires_at,
      created_at, updated_at
    ) VALUES (
      v_match.scope,
      v_match.organization_id,
      p_curr_hash,
      p_curr_version,
      v_match.message_class,
      v_match.suppression_type,
      v_match.reason_code,
      v_match.admin_alert,
      v_match.source_outbox_id,
      true,
      COALESCE(v_match.logical_suppression_id, v_match.id),
      v_match.expires_at,
      p_now,
      p_now
    )
    ON CONFLICT (scope, scope_org_key, message_class, recipient_email_hash, hash_key_version)
    WHERE active = true DO NOTHING
    RETURNING id INTO v_inserted_id;

    v_migrated := (v_inserted_id IS NOT NULL);
  END IF;

  suppressed := true;
  reason_code := CASE
    WHEN p_scope = 'tenant' AND v_match.scope = 'platform' AND v_match.suppression_type = 'hard_bounce'
      THEN 'DELIVERY_SUPPRESSED'
    ELSE v_match.reason_code
  END;
  admin_alert := v_match.admin_alert;
  matched_version := v_match.hash_key_version;
  migrated_to_current := v_migrated;
  RETURN NEXT;
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. Preserve logical_suppression_id when recording bounces across versions
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cfms_record_email_bounce(
  p_outbox_id          UUID,
  p_smtp_code          TEXT,
  p_reason_code        TEXT,
  p_now                TIMESTAMPTZ DEFAULT pg_catalog.now(),
  p_alt_recipient_hash CHAR(64) DEFAULT NULL,
  p_alt_hash_version   INTEGER DEFAULT NULL
)
RETURNS TABLE(
  recorded                BOOLEAN,
  duplicate               BOOLEAN,
  notification_suppressed BOOLEAN,
  security_suppressed     BOOLEAN,
  admin_alert_triggered   BOOLEAN,
  bounce_count_30d        INTEGER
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
  v_existing_notif_logical_id UUID;
  v_existing_sec_logical_id UUID;
  v_reason TEXT := COALESCE(NULLIF(pg_catalog.btrim(p_reason_code), ''), 'HARD_BOUNCE');
  v_count_30d INTEGER := 0;
  v_lock_first TEXT;
  v_lock_second TEXT;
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

  IF p_alt_recipient_hash IS NOT NULL AND p_alt_recipient_hash <> v_outbox.recipient_email_hash THEN
    IF v_outbox.recipient_email_hash < p_alt_recipient_hash THEN
      v_lock_first := v_outbox.recipient_email_hash;
      v_lock_second := p_alt_recipient_hash;
    ELSE
      v_lock_first := p_alt_recipient_hash;
      v_lock_second := v_outbox.recipient_email_hash;
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('email_bounce:' || v_lock_first, 0));
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('email_bounce:' || v_lock_second, 0));
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('email_bounce:' || v_outbox.recipient_email_hash, 0)
    );
  END IF;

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
  WHERE (
      (e.recipient_email_hash = v_outbox.recipient_email_hash AND e.hash_key_version = v_outbox.hash_key_version)
      OR (
        p_alt_recipient_hash IS NOT NULL
        AND p_alt_hash_version IS NOT NULL
        AND e.recipient_email_hash = p_alt_recipient_hash
        AND e.hash_key_version = p_alt_hash_version
      )
    )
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

  IF p_alt_recipient_hash IS NOT NULL AND p_alt_hash_version IS NOT NULL THEN
    SELECT COALESCE(s.logical_suppression_id, s.id)
    INTO v_existing_notif_logical_id
    FROM public.email_suppressions s
    WHERE s.active = true
      AND s.scope = 'platform'
      AND s.scope_org_key = 0
      AND s.message_class = 'notification'
      AND s.recipient_email_hash = p_alt_recipient_hash
      AND s.hash_key_version = p_alt_hash_version
    LIMIT 1;

    SELECT COALESCE(s.logical_suppression_id, s.id)
    INTO v_existing_sec_logical_id
    FROM public.email_suppressions s
    WHERE s.active = true
      AND s.scope = 'platform'
      AND s.scope_org_key = 0
      AND s.message_class = 'security'
      AND s.recipient_email_hash = p_alt_recipient_hash
      AND s.hash_key_version = p_alt_hash_version
    LIMIT 1;
  END IF;

  INSERT INTO public.email_suppressions (
    scope, organization_id, recipient_email_hash, hash_key_version,
    message_class, suppression_type, reason_code, admin_alert,
    source_outbox_id, active, logical_suppression_id, created_at, updated_at
  ) VALUES (
    'platform', NULL, v_outbox.recipient_email_hash, v_outbox.hash_key_version,
    'notification', 'hard_bounce', v_reason, false,
    v_outbox.id, true, v_existing_notif_logical_id, p_now, p_now
  )
  ON CONFLICT (scope, scope_org_key, message_class, recipient_email_hash, hash_key_version)
  WHERE active = true DO NOTHING
  RETURNING id INTO v_inserted_notif_id;

  notification_suppressed := (v_inserted_notif_id IS NOT NULL);
  security_suppressed := false;
  admin_alert_triggered := false;

  IF v_count_30d >= 2 THEN
    INSERT INTO public.email_suppressions (
      scope, organization_id, recipient_email_hash, hash_key_version,
      message_class, suppression_type, reason_code, admin_alert,
      source_outbox_id, active, logical_suppression_id, created_at, updated_at
    ) VALUES (
      'platform', NULL, v_outbox.recipient_email_hash, v_outbox.hash_key_version,
      'security', 'hard_bounce', 'SECURITY_HARD_BOUNCE_THRESHOLD', true,
      v_outbox.id, true, v_existing_sec_logical_id, p_now, p_now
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

-- -----------------------------------------------------------------------------
-- 4. Bounded batch PII purge for terminal email_outbox rows
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cfms_purge_email_outbox_pii_batch(
  p_retention_days INTEGER DEFAULT 30,
  p_batch_limit    INTEGER DEFAULT 100,
  p_now            TIMESTAMPTZ DEFAULT pg_catalog.now()
)
RETURNS TABLE(
  purged_count             INTEGER,
  oldest_purged_created_at TIMESTAMPTZ,
  newest_purged_created_at TIMESTAMPTZ,
  cutoff_at                TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_safe_limit INTEGER := GREATEST(1, LEAST(COALESCE(p_batch_limit, 100), 500));
  v_cutoff TIMESTAMPTZ;
  v_count INTEGER := 0;
  v_oldest TIMESTAMPTZ := NULL;
  v_newest TIMESTAMPTZ := NULL;
BEGIN
  IF session_user NOT IN ('cfms_email_worker')
     OR public.cfms_rls_mode() <> 'worker_email_outbox' THEN
    RAISE EXCEPTION 'Unauthorized caller/context for cfms_purge_email_outbox_pii_batch (session_user=%, mode=%)',
      session_user, public.cfms_rls_mode()
      USING ERRCODE = '42501';
  END IF;

  IF p_retention_days IS NULL OR p_retention_days < 1 OR p_retention_days > 365 THEN
    RAISE EXCEPTION 'Bounded retentionDays must be between 1 and 365 (got %)', COALESCE(p_retention_days::text, 'NULL')
      USING ERRCODE = '22023';
  END IF;

  v_cutoff := p_now - (p_retention_days || ' days')::interval;

  PERFORM pg_catalog.set_config('app.outbox_purge_active', 'on', true);

  WITH candidates AS (
    SELECT eo.id, eo.created_at
    FROM public.email_outbox eo
    WHERE eo.pii_purged_at IS NULL
      AND eo.status IN ('sent', 'failed_terminal', 'suppressed', 'cancelled')
      AND eo.created_at <= v_cutoff
    ORDER BY eo.created_at ASC, eo.id ASC
    LIMIT v_safe_limit
    FOR UPDATE OF eo SKIP LOCKED
  ),
  purged AS (
    UPDATE public.email_outbox eo
    SET
      recipient_email = NULL,
      recipient_domain = NULL,
      payload_variables = '{}'::jsonb,
      pii_purged_at = p_now,
      updated_at = p_now
    FROM candidates c
    WHERE eo.id = c.id
    RETURNING eo.created_at
  )
  SELECT
    pg_catalog.count(*)::int,
    pg_catalog.min(p.created_at),
    pg_catalog.max(p.created_at)
  INTO v_count, v_oldest, v_newest
  FROM purged p;

  PERFORM pg_catalog.set_config('app.outbox_purge_active', '', true);

  IF COALESCE(v_count, 0) > 0 THEN
    INSERT INTO public.audit_logs (
      organization_id, action, entity_type, metadata, created_at
    ) VALUES (
      NULL,
      'email_outbox.pii_purged',
      'email_outbox',
      pg_catalog.jsonb_build_object(
        'purgedCount', v_count,
        'retentionDays', p_retention_days,
        'batchLimit', v_safe_limit,
        'cutoffAt', v_cutoff,
        'oldestCreatedAt', v_oldest,
        'newestCreatedAt', v_newest
      ),
      p_now
    );
  END IF;

  purged_count := COALESCE(v_count, 0);
  oldest_purged_created_at := v_oldest;
  newest_purged_created_at := v_newest;
  cutoff_at := v_cutoff;
  RETURN NEXT;
END;
$$;

-- -----------------------------------------------------------------------------
-- 5. Bounded batch deactivation of expired email suppressions
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cfms_deactivate_expired_email_suppressions_batch(
  p_batch_limit INTEGER DEFAULT 100,
  p_now         TIMESTAMPTZ DEFAULT pg_catalog.now()
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_safe_limit INTEGER := GREATEST(1, LEAST(COALESCE(p_batch_limit, 100), 500));
  v_count INTEGER := 0;
BEGIN
  IF session_user NOT IN ('cfms_email_worker')
     OR public.cfms_rls_mode() <> 'worker_email_outbox' THEN
    RAISE EXCEPTION 'Unauthorized caller/context for cfms_deactivate_expired_email_suppressions_batch (session_user=%, mode=%)',
      session_user, public.cfms_rls_mode()
      USING ERRCODE = '42501';
  END IF;

  WITH candidates AS (
    SELECT s.id
    FROM public.email_suppressions s
    WHERE s.active = true
      AND s.expires_at IS NOT NULL
      AND s.expires_at <= p_now
    ORDER BY s.expires_at ASC, s.id ASC
    LIMIT v_safe_limit
    FOR UPDATE OF s SKIP LOCKED
  ),
  deactivated AS (
    UPDATE public.email_suppressions s
    SET active = false, updated_at = p_now
    FROM candidates c
    WHERE s.id = c.id
    RETURNING s.id
  )
  SELECT pg_catalog.count(*)::int INTO v_count FROM deactivated;

  RETURN COALESCE(v_count, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.cfms_check_and_migrate_email_suppression(TEXT, INTEGER, TEXT, CHAR(64), INTEGER, CHAR(64), INTEGER, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cfms_record_email_bounce(UUID, TEXT, TEXT, TIMESTAMPTZ, CHAR(64), INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cfms_purge_email_outbox_pii_batch(INTEGER, INTEGER, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cfms_deactivate_expired_email_suppressions_batch(INTEGER, TIMESTAMPTZ) FROM PUBLIC;
