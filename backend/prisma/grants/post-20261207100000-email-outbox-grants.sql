-- =============================================================================
-- CFMS Phase 3A-1 Runtime Database Grants for Email Outbox
--   Roles: `cfms_app` (column-level SELECT excluding raw `recipient_email`,
--          `INSERT`, masked view `SELECT`), `cfms_email_worker` (least-privilege
--          outbox worker role)
-- =============================================================================
-- Execution policy:
--   - Standalone DBA / schema-owner runbook (NOT auto-executed by Prisma).
--   - Must be executed by `postgres` or `cfms_schema_owner` on `cfms_db`,
--     `cfms_test`, or `^cfms_test_template_[a-z0-9_]+$` only, AFTER migration
--     `20261207100000_add_email_outbox_foundation`.
-- =============================================================================

BEGIN;

DO $email_outbox_grants_preflight$
DECLARE
  v_db           TEXT := current_database();
  v_app_role     RECORD;
  v_worker_role  RECORD;
  v_tbl          TEXT;
  v_owner        TEXT;
  v_rls_enabled  BOOLEAN;
  v_force_rls    BOOLEAN;
  v_policy_count INTEGER;
BEGIN
  IF NOT (v_db IN ('cfms_db', 'cfms_test') OR v_db ~ '^cfms_test_template_[a-z0-9_]+$') THEN
    RAISE EXCEPTION 'Refusing email outbox grants on unapproved database: %', v_db;
  END IF;

  IF session_user NOT IN ('postgres', 'cfms_schema_owner')
     OR current_user NOT IN ('postgres', 'cfms_schema_owner') THEN
    RAISE EXCEPTION 'Unauthorized session/current user (% / %); expected postgres or cfms_schema_owner',
      session_user, current_user;
  END IF;

  SELECT rolcanlogin, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
  INTO v_app_role
  FROM pg_roles WHERE rolname = 'cfms_app';
  IF NOT FOUND OR NOT v_app_role.rolcanlogin OR v_app_role.rolsuper OR v_app_role.rolinherit
     OR v_app_role.rolcreatedb OR v_app_role.rolcreaterole OR v_app_role.rolreplication OR v_app_role.rolbypassrls THEN
    RAISE EXCEPTION 'Role cfms_app missing or violates least-privilege attributes';
  END IF;

  SELECT rolcanlogin, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
  INTO v_worker_role
  FROM pg_roles WHERE rolname = 'cfms_email_worker';
  IF NOT FOUND OR NOT v_worker_role.rolcanlogin OR v_worker_role.rolsuper OR v_worker_role.rolinherit
     OR v_worker_role.rolcreatedb OR v_worker_role.rolcreaterole OR v_worker_role.rolreplication OR v_worker_role.rolbypassrls THEN
    RAISE EXCEPTION 'Role cfms_email_worker missing or violates least-privilege attributes';
  END IF;

  FOREACH v_tbl IN ARRAY ARRAY['email_outbox', 'email_suppressions', 'email_bounce_events'] LOOP
    SELECT pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity
    INTO v_owner, v_rls_enabled, v_force_rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = v_tbl AND c.relkind = 'r';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Table public.% not found', v_tbl;
    END IF;
    IF v_owner IS DISTINCT FROM 'cfms_schema_owner' THEN
      RAISE EXCEPTION 'Table public.% owner is %, expected cfms_schema_owner', v_tbl, v_owner;
    END IF;
    IF NOT v_rls_enabled OR v_force_rls THEN
      RAISE EXCEPTION 'Table public.% must have ENABLE ROW LEVEL SECURITY without FORCE', v_tbl;
    END IF;

    SELECT count(*)::int INTO v_policy_count
    FROM pg_policies WHERE schemaname = 'public' AND tablename = v_tbl;
    IF v_policy_count < 2 THEN
      RAISE EXCEPTION 'Table public.% has insufficient RLS policies (%)', v_tbl, v_policy_count;
    END IF;
  END LOOP;
END
$email_outbox_grants_preflight$;

-- Revoke PUBLIC defaults
REVOKE ALL ON TABLE
  public.email_outbox,
  public.email_suppressions,
  public.email_bounce_events,
  public.email_outbox_masked
FROM PUBLIC;

-- =============================================================================
-- 1. cfms_app (Application runtime role)
--    - Column-level SELECT on `email_outbox` EXCLUDING raw `recipient_email`
--      (required both for enqueue/idempotency reads and security_invoker view)
--    - INSERT on `email_outbox` (enqueue only; RLS requires status='pending')
--    - UI/Admin reads must use `email_outbox_masked`
--    - Zero direct access to `email_bounce_events`
-- =============================================================================
REVOKE ALL ON TABLE public.email_outbox FROM cfms_app;
GRANT SELECT (
  id, scope, message_class, organization_id, scope_org_key, category,
  recipient_type, recipient_user_id, recipient_domain, recipient_email_hash, hash_key_version,
  event_type, entity_id, idempotency_key, payload_fingerprint,
  template_key, payload_variables, language, timezone,
  status, attempts, max_attempts, next_attempt_at, expires_at,
  lease_owner, worker_id, lease_expires_at,
  last_error_code, reason_code, provider_message_id, admin_alert, pii_purged_at,
  created_at, updated_at
) ON public.email_outbox TO cfms_app;
GRANT INSERT ON TABLE public.email_outbox TO cfms_app;

GRANT SELECT ON TABLE public.email_outbox_masked TO cfms_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.email_suppressions TO cfms_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.email_suppressions FROM cfms_app;
REVOKE ALL ON TABLE public.email_bounce_events FROM cfms_app;

-- =============================================================================
-- 2. cfms_email_worker (Dedicated Outbox worker role)
--    - Zero direct access to platform_settings, complaints, complaint_attachments,
--      password_reset_tokens, users, user_organizations, etc.
--    - Reads raw `recipient_email` ONLY through SECURITY DEFINER claim/complete path
--      (and column-scoped UPDATE only on lifecycle/lease columns)
--    - Audit logging limited to INSERT on audit_logs (via worker_email_outbox RLS)
-- =============================================================================
GRANT USAGE ON SCHEMA public TO cfms_email_worker;

GRANT SELECT ON TABLE public.email_outbox_masked TO cfms_email_worker;
GRANT SELECT ON TABLE public.email_outbox TO cfms_email_worker;
GRANT UPDATE (
  status, attempts, next_attempt_at, lease_owner, worker_id, lease_expires_at,
  last_error_code, reason_code, provider_message_id, admin_alert, updated_at
) ON TABLE public.email_outbox TO cfms_email_worker;
REVOKE INSERT, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.email_outbox FROM cfms_email_worker;

GRANT SELECT, INSERT, UPDATE ON TABLE public.email_suppressions TO cfms_email_worker;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.email_suppressions FROM cfms_email_worker;

GRANT SELECT, INSERT ON TABLE public.email_bounce_events TO cfms_email_worker;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.email_bounce_events FROM cfms_email_worker;

GRANT SELECT, INSERT ON TABLE public.audit_logs TO cfms_email_worker;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.audit_logs FROM cfms_email_worker;
GRANT USAGE ON SEQUENCE public.audit_logs_id_seq TO cfms_email_worker;
REVOKE SELECT, UPDATE ON SEQUENCE public.audit_logs_id_seq FROM cfms_email_worker;

-- RLS GUC helpers + hardened SECURITY DEFINER worker functions ONLY
GRANT EXECUTE ON FUNCTION public.cfms_rls_mode() TO cfms_email_worker;
GRANT EXECUTE ON FUNCTION public.cfms_current_org_id() TO cfms_email_worker;
GRANT EXECUTE ON FUNCTION public.cfms_current_user_id() TO cfms_email_worker;
GRANT EXECUTE ON FUNCTION public.cfms_claim_email_outbox_batch(TEXT, INTEGER, INTEGER, TIMESTAMPTZ) TO cfms_email_worker;
GRANT EXECUTE ON FUNCTION public.cfms_recover_expired_email_outbox_leases(TIMESTAMPTZ, INTEGER, INTEGER, DOUBLE PRECISION, INTEGER) TO cfms_email_worker;
GRANT EXECUTE ON FUNCTION public.cfms_sweep_expired_email_outbox(TIMESTAMPTZ, INTEGER) TO cfms_email_worker;
GRANT EXECUTE ON FUNCTION public.cfms_complete_email_outbox(UUID, UUID, TEXT, TIMESTAMPTZ, TEXT, TEXT, TIMESTAMPTZ) TO cfms_email_worker;
GRANT EXECUTE ON FUNCTION public.cfms_get_worker_email_smtp_settings() TO cfms_email_worker;

COMMIT;
