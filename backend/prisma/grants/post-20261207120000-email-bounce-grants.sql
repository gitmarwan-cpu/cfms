-- =============================================================================
-- CFMS Phase 3A-2 (Increment A) Grants for Bounce Processing
-- =============================================================================
-- Executed by `postgres` or `cfms_schema_owner` after migration
-- `20261207120000_harden_email_bounce_and_suppression`.
-- =============================================================================

BEGIN;

DO $email_bounce_grants_preflight$
DECLARE
  v_db          TEXT := current_database();
  v_worker_role RECORD;
BEGIN
  IF NOT (v_db IN ('cfms_db', 'cfms_test') OR v_db ~ '^cfms_test_template_[a-z0-9_]+$') THEN
    RAISE EXCEPTION 'Refusing email bounce grants on unapproved database: %', v_db;
  END IF;

  IF session_user NOT IN ('postgres', 'cfms_schema_owner')
     OR current_user NOT IN ('postgres', 'cfms_schema_owner') THEN
    RAISE EXCEPTION 'Unauthorized session/current user (% / %); expected postgres or cfms_schema_owner',
      session_user, current_user;
  END IF;

  SELECT rolcanlogin, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
  INTO v_worker_role
  FROM pg_roles WHERE rolname = 'cfms_email_worker';
  IF NOT FOUND OR NOT v_worker_role.rolcanlogin OR v_worker_role.rolsuper OR v_worker_role.rolinherit
     OR v_worker_role.rolcreatedb OR v_worker_role.rolcreaterole OR v_worker_role.rolreplication OR v_worker_role.rolbypassrls THEN
    RAISE EXCEPTION 'Role cfms_email_worker missing or violates least-privilege attributes';
  END IF;
END
$email_bounce_grants_preflight$;

REVOKE ALL ON FUNCTION public.cfms_record_email_bounce(UUID, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cfms_record_email_bounce(UUID, TEXT, TEXT, TIMESTAMPTZ) TO cfms_email_worker;

COMMIT;
