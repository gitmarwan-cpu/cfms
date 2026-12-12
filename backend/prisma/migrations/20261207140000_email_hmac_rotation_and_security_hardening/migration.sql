-- =============================================================================
-- CFMS Phase 3A-2 (Increment A Security Fixes + Increment B HMAC Rotation)
-- =============================================================================
-- Forward-only migration; preserves all prior migrations intact.
-- Addresses:
--   1. Check A: Per-recipient transaction-scoped advisory locking in
--      `cfms_record_email_bounce` so concurrent confirmed hard bounces from
--      distinct outbox messages cannot race past the 2-in-30-days threshold.
--   2. Check B: Replaces untrusted GUC-only authorization in
--      `cfms_guard_email_outbox_lifecycle` with PostgreSQL execution-identity
--      verification (`current_user IN ('cfms_schema_owner', 'postgres')`),
--      ensuring `cfms_app` and `cfms_email_worker` cannot forge `admin_alert`
--      or purge terminal rows by setting custom GUCs directly.
--   3. Increment B: Dual-version HMAC lookup + atomic lazy migration/upsert
--      without storing any pepper material in PostgreSQL.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Harden lifecycle trigger authorization (Check B)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cfms_guard_email_outbox_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_owner_context BOOLEAN := (current_user IN ('cfms_schema_owner', 'postgres'));
  v_purge_active  BOOLEAN := (pg_catalog.current_setting('app.outbox_purge_active', true) = 'on');
  v_alert_active  BOOLEAN := (pg_catalog.current_setting('app.outbox_admin_alert_active', true) = 'on');
BEGIN
  -- Terminal states are immutable except through owner-authorized purge or bounce-threshold paths.
  -- Custom GUCs alone NEVER authorize terminal mutations; `current_user` must be `cfms_schema_owner`
  -- (via a SECURITY DEFINER function owned by `cfms_schema_owner` or DBA maintenance).
  IF OLD.status IN ('sent', 'failed_terminal', 'suppressed', 'cancelled') THEN
    IF v_owner_context
       AND v_purge_active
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

    IF v_owner_context
       AND v_alert_active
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

  -- Direct non-owner updates cannot tamper with admin_alert even before terminal state
  IF NOT v_owner_context AND NEW.admin_alert IS DISTINCT FROM OLD.admin_alert THEN
    RAISE EXCEPTION 'Unauthorized direct modification of email_outbox.admin_alert'
      USING ERRCODE = '42501';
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

-- -----------------------------------------------------------------------------
-- 2. Check A + Mixed-Version Bounce Recording (per-recipient advisory lock)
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

  -- Check A fix: serialize bounce counting & threshold suppression per recipient identity
  -- using deterministic ordering if a previous rotation hash is also provided.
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

  -- 1st confirmed 5.1.x hard bounce -> platform-level notification suppression (current version)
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

-- -----------------------------------------------------------------------------
-- 3. Increment B: Dual-Version Suppression Lookup & Atomic Lazy Migration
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

  -- Check current version first, then previous version if configured during rotation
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

  -- Lazy migration: when matched on old version, atomically upsert current version
  -- preserving original scope, class, suppression_type, expires_at, and admin_alert.
  IF v_match.hash_key_version <> p_curr_version THEN
    INSERT INTO public.email_suppressions (
      scope, organization_id, recipient_email_hash, hash_key_version,
      message_class, suppression_type, reason_code, admin_alert,
      source_outbox_id, active, expires_at, created_at, updated_at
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

REVOKE ALL ON FUNCTION public.cfms_record_email_bounce(UUID, TEXT, TEXT, TIMESTAMPTZ, CHAR(64), INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cfms_check_and_migrate_email_suppression(TEXT, INTEGER, TEXT, CHAR(64), INTEGER, CHAR(64), INTEGER, TIMESTAMPTZ) FROM PUBLIC;

-- Harden any pre-grant legacy 4-arg overload until post-20261207140000 grants drop it
CREATE OR REPLACE FUNCTION public.cfms_record_email_bounce(
  p_outbox_id   UUID,
  p_smtp_code   TEXT,
  p_reason_code TEXT,
  p_now         TIMESTAMPTZ DEFAULT pg_catalog.now()
)
RETURNS TABLE(
  recorded                BOOLEAN,
  duplicate               BOOLEAN,
  notification_suppressed BOOLEAN,
  security_suppressed     BOOLEAN,
  admin_alert_triggered   BOOLEAN,
  bounce_count_30d        INTEGER
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT *
  FROM public.cfms_record_email_bounce(
    p_outbox_id,
    p_smtp_code,
    p_reason_code,
    p_now,
    NULL::char(64),
    NULL::integer
  );
$$;
REVOKE ALL ON FUNCTION public.cfms_record_email_bounce(UUID, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
