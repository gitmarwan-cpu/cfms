-- =============================================================================
-- CFMS Phase 3A-2 (Increment C: PII Retention & Batch Purge Grants)
-- =============================================================================
-- Executed by `postgres` or `cfms_schema_owner` after migration
-- `20261207160000_email_pii_retention_and_purge`.
-- =============================================================================

BEGIN;

DO $email_pii_retention_grants_preflight$
DECLARE
  v_db          TEXT := current_database();
  v_worker_role RECORD;
  v_app_role    RECORD;
BEGIN
  IF NOT (v_db IN ('cfms_db', 'cfms_test') OR v_db ~ '^cfms_test_template_[a-z0-9_]+$') THEN
    RAISE EXCEPTION 'Refusing email PII retention grants on unapproved database: %', v_db;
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
$email_pii_retention_grants_preflight$;

REVOKE ALL ON FUNCTION public.cfms_check_and_migrate_email_suppression(TEXT, INTEGER, TEXT, CHAR(64), INTEGER, CHAR(64), INTEGER, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cfms_check_and_migrate_email_suppression(TEXT, INTEGER, TEXT, CHAR(64), INTEGER, CHAR(64), INTEGER, TIMESTAMPTZ) TO cfms_email_worker;

REVOKE ALL ON FUNCTION public.cfms_record_email_bounce(UUID, TEXT, TEXT, TIMESTAMPTZ, CHAR(64), INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cfms_record_email_bounce(UUID, TEXT, TEXT, TIMESTAMPTZ, CHAR(64), INTEGER) TO cfms_email_worker;

REVOKE ALL ON FUNCTION public.cfms_purge_email_outbox_pii_batch(INTEGER, INTEGER, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cfms_purge_email_outbox_pii_batch(INTEGER, INTEGER, TIMESTAMPTZ) TO cfms_email_worker;

REVOKE ALL ON FUNCTION public.cfms_deactivate_expired_email_suppressions_batch(INTEGER, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cfms_deactivate_expired_email_suppressions_batch(INTEGER, TIMESTAMPTZ) TO cfms_email_worker;

COMMIT;
