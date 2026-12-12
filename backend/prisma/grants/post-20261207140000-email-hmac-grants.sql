-- =============================================================================
-- CFMS Phase 3A-2 (Increment A Security Hardening + Increment B Grants)
-- =============================================================================
-- Executed by `postgres` or `cfms_schema_owner` after migration
-- `20261207140000_email_hmac_rotation_and_security_hardening`.
-- =============================================================================

BEGIN;

DO $email_hmac_grants_preflight$
DECLARE
  v_db          TEXT := current_database();
  v_worker_role RECORD;
  v_app_role    RECORD;
BEGIN
  IF NOT (v_db IN ('cfms_db', 'cfms_test') OR v_db ~ '^cfms_test_template_[a-z0-9_]+$') THEN
    RAISE EXCEPTION 'Refusing email HMAC grants on unapproved database: %', v_db;
  END IF;

  IF session_user NOT IN ('postgres', 'cfms_schema_owner')
     OR current_user NOT IN ('postgres', 'cfms_schema_owner') THEN
    RAISE EXCEPTION 'Unauthorized session/current user (% / %); expected postgres or cfms_schema_owner',
      session_user, current_user;
  END IF;

  SELECT rolcanlogin, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
  INTO v_app_role FROM pg_roles WHERE rolname = 'cfms_app';
  IF NOT FOUND OR NOT v_app_role.rolcanlogin OR v_app_role.rolsuper OR v_app_role.rolinherit
     OR v_app_role.rolcreatedb OR v_app_role.rolcreaterole OR v_app_role.rolreplication OR v_app_role.rolbypassrls THEN
    RAISE EXCEPTION 'Role cfms_app missing or violates least-privilege attributes';
  END IF;

  SELECT rolcanlogin, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
  INTO v_worker_role FROM pg_roles WHERE rolname = 'cfms_email_worker';
  IF NOT FOUND OR NOT v_worker_role.rolcanlogin OR v_worker_role.rolsuper OR v_worker_role.rolinherit
     OR v_worker_role.rolcreatedb OR v_worker_role.rolcreaterole OR v_worker_role.rolreplication OR v_worker_role.rolbypassrls THEN
    RAISE EXCEPTION 'Role cfms_email_worker missing or violates least-privilege attributes';
  END IF;
END
$email_hmac_grants_preflight$;

-- Restrict INSERT on email_outbox for cfms_app to exclude server-managed `admin_alert` and `pii_purged_at`
REVOKE INSERT ON TABLE public.email_outbox FROM cfms_app;
GRANT INSERT (
  id, scope, message_class, organization_id, category,
  recipient_type, recipient_user_id, recipient_email, recipient_domain,
  recipient_email_hash, hash_key_version,
  event_type, entity_id, idempotency_key, payload_fingerprint,
  template_key, payload_variables, language, timezone,
  status, attempts, max_attempts, next_attempt_at, expires_at,
  lease_owner, worker_id, lease_expires_at,
  last_error_code, reason_code, provider_message_id,
  created_at, updated_at
) ON TABLE public.email_outbox TO cfms_app;

-- Tighten column UPDATE grant on email_outbox for cfms_email_worker:
-- Remove `admin_alert` from direct worker UPDATE so admin_alert can ONLY be set
-- inside SECURITY DEFINER functions owned by cfms_schema_owner.
REVOKE UPDATE ON TABLE public.email_outbox FROM cfms_email_worker;
GRANT UPDATE (
  status, attempts, next_attempt_at, lease_owner, worker_id, lease_expires_at,
  last_error_code, reason_code, provider_message_id, updated_at
) ON TABLE public.email_outbox TO cfms_email_worker;

-- Drop redundant legacy 4-arg overload so only the single 6-arg hardened signature remains
DROP FUNCTION IF EXISTS public.cfms_record_email_bounce(UUID, TEXT, TEXT, TIMESTAMPTZ);

-- Grant EXECUTE on hardened SECURITY DEFINER functions to cfms_email_worker only
REVOKE ALL ON FUNCTION public.cfms_record_email_bounce(UUID, TEXT, TEXT, TIMESTAMPTZ, CHAR(64), INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cfms_record_email_bounce(UUID, TEXT, TEXT, TIMESTAMPTZ, CHAR(64), INTEGER) TO cfms_email_worker;

REVOKE ALL ON FUNCTION public.cfms_check_and_migrate_email_suppression(TEXT, INTEGER, TEXT, CHAR(64), INTEGER, CHAR(64), INTEGER, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cfms_check_and_migrate_email_suppression(TEXT, INTEGER, TEXT, CHAR(64), INTEGER, CHAR(64), INTEGER, TIMESTAMPTZ) TO cfms_email_worker;

COMMIT;
