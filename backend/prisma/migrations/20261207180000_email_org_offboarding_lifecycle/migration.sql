-- =============================================================================
-- CFMS Phase 3A-2 (Increment D: Safe Organization Offboarding & Email Lifecycle)
-- =============================================================================
-- Forward-only migration; preserves all prior migrations intact.
-- Implements:
--   1. `cfms_claim_email_outbox_batch`: cancels queued/retryable tenant rows
--      belonging to deactivated/archived/inactive organizations with
--      `ORGANIZATION_OFFBOARDED` and never claims them for delivery.
--   2. `cfms_offboard_organization_email_data`: hardened SECURITY DEFINER
--      function callable ONLY by `cfms_app` (or owner) in `platform_admin`
--      RLS mode to safely offboard a single organization's email-outbox data:
--        - Cancels `pending` / `failed_retryable` tenant rows (`ORGANIZATION_OFFBOARDED`).
--        - Reports in-flight `processing` rows without breaking lease invariants.
--        - In `cancel_and_purge_pii` mode: deactivates tenant-scoped
--          `email_suppressions` (preserving platform hard-bounce suppressions)
--          and scrubs PII on terminal `email_outbox` rows for that org only
--          while preserving audit evidence, idempotency, and bounce links.
--        - Strictly scoped to `scope = 'tenant' AND organization_id = p_organization_id`
--          with zero cross-organization or platform impact and zero row deletions.
--        - Records an `audit_logs` entry (`organization.email_outbox.offboarded`).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Harden cfms_claim_email_outbox_batch against offboarded organizations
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

  -- Cancel queued/retryable tenant rows whose organization is deactivated/archived/inactive
  WITH offboarded_candidates AS (
    SELECT eo.id
    FROM public.email_outbox eo
    JOIN public.organizations o ON o.id = eo.organization_id
    WHERE eo.scope = 'tenant'
      AND eo.status IN ('pending', 'failed_retryable')
      AND (
        o.is_active = false
        OR o.deleted_at IS NOT NULL
        OR o.lifecycle_status IN ('deactivated', 'archived')
      )
    ORDER BY eo.created_at ASC
    LIMIT (v_safe_limit * 2)
    FOR UPDATE OF eo SKIP LOCKED
  )
  UPDATE public.email_outbox eo
  SET
    status = 'cancelled',
    reason_code = 'ORGANIZATION_OFFBOARDED',
    lease_owner = NULL,
    worker_id = NULL,
    lease_expires_at = NULL,
    updated_at = p_now
  FROM offboarded_candidates oc
  WHERE eo.id = oc.id;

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
      AND (
        eo.scope = 'platform'
        OR EXISTS (
          SELECT 1
          FROM public.organizations o
          WHERE o.id = eo.organization_id
            AND o.is_active = true
            AND o.deleted_at IS NULL
            AND o.lifecycle_status = 'active'
        )
      )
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

-- -----------------------------------------------------------------------------
-- 2. Safe Organization Offboarding for Email Outbox Data Lifecycle
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cfms_offboard_organization_email_data(
  p_organization_id INTEGER,
  p_mode            TEXT DEFAULT 'cancel_and_purge_pii',
  p_actor_user_id   INTEGER DEFAULT NULL,
  p_now             TIMESTAMPTZ DEFAULT pg_catalog.now()
)
RETURNS TABLE(
  cancelled_pending_count        INTEGER,
  active_processing_count        INTEGER,
  deactivated_suppressions_count INTEGER,
  purged_terminal_pii_count      INTEGER
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_org_exists BOOLEAN := false;
  v_cancelled INTEGER := 0;
  v_processing INTEGER := 0;
  v_deactivated_sup INTEGER := 0;
  v_purged INTEGER := 0;
BEGIN
  IF session_user NOT IN ('cfms_app', 'cfms_schema_owner', 'postgres')
     OR public.cfms_rls_mode() <> 'platform_admin' THEN
    RAISE EXCEPTION 'Unauthorized caller/context for cfms_offboard_organization_email_data (session_user=%, mode=%)',
      session_user, public.cfms_rls_mode()
      USING ERRCODE = '42501';
  END IF;

  IF p_organization_id IS NULL OR p_organization_id <= 0 THEN
    RAISE EXCEPTION 'Valid p_organization_id is required' USING ERRCODE = '22023';
  END IF;

  IF p_mode IS NULL OR p_mode NOT IN ('cancel_only', 'cancel_and_purge_pii') THEN
    RAISE EXCEPTION 'Invalid offboarding mode: %', COALESCE(p_mode, 'NULL') USING ERRCODE = '22023';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.organizations o
    WHERE o.id = p_organization_id
      AND o.parent_id IS NULL
      AND o.root_organization_id IS NULL
      AND o.org_unit_type_id IS NULL
  ) INTO v_org_exists;

  IF NOT v_org_exists THEN
    RAISE EXCEPTION 'ORGANIZATION_NOT_FOUND: %', p_organization_id
      USING ERRCODE = 'P0001';
  END IF;

  -- 1. Cancel all queued/retryable tenant rows for this organization only
  WITH cancelled AS (
    UPDATE public.email_outbox eo
    SET
      status = 'cancelled',
      reason_code = 'ORGANIZATION_OFFBOARDED',
      lease_owner = NULL,
      worker_id = NULL,
      lease_expires_at = NULL,
      updated_at = p_now
    WHERE eo.scope = 'tenant'
      AND eo.organization_id = p_organization_id
      AND eo.status IN ('pending', 'failed_retryable')
    RETURNING eo.id
  )
  SELECT pg_catalog.count(*)::int INTO v_cancelled FROM cancelled;

  -- 2. Count in-flight processing rows (do not break active worker lease invariants)
  SELECT pg_catalog.count(*)::int
  INTO v_processing
  FROM public.email_outbox eo
  WHERE eo.scope = 'tenant'
    AND eo.organization_id = p_organization_id
    AND eo.status = 'processing';

  -- 3. In cancel_and_purge_pii mode: deactivate tenant-scoped suppressions & scrub terminal PII
  IF p_mode = 'cancel_and_purge_pii' THEN
    WITH deactivated_sup AS (
      UPDATE public.email_suppressions s
      SET
        active = false,
        updated_at = p_now
      WHERE s.scope = 'tenant'
        AND s.organization_id = p_organization_id
        AND s.active = true
      RETURNING s.id
    )
    SELECT pg_catalog.count(*)::int INTO v_deactivated_sup FROM deactivated_sup;

    PERFORM pg_catalog.set_config('app.outbox_purge_active', 'on', true);

    WITH purged AS (
      UPDATE public.email_outbox eo
      SET
        recipient_email = NULL,
        recipient_domain = NULL,
        payload_variables = '{}'::jsonb,
        pii_purged_at = p_now,
        updated_at = p_now
      WHERE eo.scope = 'tenant'
        AND eo.organization_id = p_organization_id
        AND eo.pii_purged_at IS NULL
        AND eo.status IN ('sent', 'failed_terminal', 'suppressed', 'cancelled')
      RETURNING eo.id
    )
    SELECT pg_catalog.count(*)::int INTO v_purged FROM purged;

    PERFORM pg_catalog.set_config('app.outbox_purge_active', '', true);
  END IF;

  INSERT INTO public.audit_logs (
    organization_id,
    actor_user_id,
    action,
    entity_type,
    entity_id,
    metadata,
    created_at
  ) VALUES (
    p_organization_id,
    p_actor_user_id,
    'organization.email_outbox.offboarded',
    'organization',
    p_organization_id,
    pg_catalog.jsonb_build_object(
      'source', 'platform',
      'mode', p_mode,
      'cancelledPendingCount', COALESCE(v_cancelled, 0),
      'activeProcessingCount', COALESCE(v_processing, 0),
      'deactivatedSuppressionsCount', COALESCE(v_deactivated_sup, 0),
      'purgedTerminalPiiCount', COALESCE(v_purged, 0)
    ),
    p_now
  );

  cancelled_pending_count := COALESCE(v_cancelled, 0);
  active_processing_count := COALESCE(v_processing, 0);
  deactivated_suppressions_count := COALESCE(v_deactivated_sup, 0);
  purged_terminal_pii_count := COALESCE(v_purged, 0);
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.cfms_claim_email_outbox_batch(TEXT, INTEGER, INTEGER, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cfms_offboard_organization_email_data(INTEGER, TEXT, INTEGER, TIMESTAMPTZ) FROM PUBLIC;
