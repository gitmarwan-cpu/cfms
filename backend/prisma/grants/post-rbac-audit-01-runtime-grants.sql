-- =============================================================================
-- CFMS RBAC-AUDIT-01 Runtime Database Grants for `cfms_app` on `audit_logs`
-- =============================================================================
-- Purpose:
--   Enforce and verify minimum required append-only runtime privileges for
--   `cfms_app` on `public.audit_logs` and `public.audit_logs_id_seq`, and verify
--   the `audit_logs_append_only_trg` trigger installed by migration
--   `20261126100000_rbac_audit_01_hardening`.
--
-- Execution policy:
--   - Standalone DBA / schema-owner runbook (NOT auto-executed by Prisma).
--   - Must be executed by `postgres` or `cfms_schema_owner` after migration
--     `20261126100000_rbac_audit_01_hardening` on `cfms_db` or `cfms_test` only.
-- =============================================================================

BEGIN;

DO $audit_grants_preflight$
DECLARE
  v_app_role        RECORD;
  v_owner_name      TEXT;
  v_fn_rec          RECORD;
  v_trg_rec         RECORD;
BEGIN
  IF NOT (current_database() IN ('cfms_db', 'cfms_test') OR current_database() ~ '^cfms_test_template_[a-z0-9_]+$') THEN
    RAISE EXCEPTION 'Refusing RBAC-AUDIT-01 runtime grants on unapproved database: %', current_database();
  END IF;

  IF session_user = 'cfms_app' OR current_user = 'cfms_app' THEN
    RAISE EXCEPTION 'RBAC-AUDIT-01 runtime grants must be applied by an authorized DBA/schema owner, not cfms_app';
  END IF;

  IF session_user NOT IN ('postgres', 'cfms_schema_owner')
     OR current_user NOT IN ('postgres', 'cfms_schema_owner') THEN
    RAISE EXCEPTION 'Unauthorized session/current user (% / %); expected postgres or cfms_schema_owner',
      session_user, current_user;
  END IF;

  SELECT rolcanlogin, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, oid
  INTO v_app_role
  FROM pg_roles
  WHERE rolname = 'cfms_app';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Required runtime role cfms_app does not exist';
  END IF;

  IF NOT v_app_role.rolcanlogin
     OR v_app_role.rolsuper
     OR v_app_role.rolinherit
     OR v_app_role.rolcreatedb
     OR v_app_role.rolcreaterole
     OR v_app_role.rolreplication
     OR v_app_role.rolbypassrls THEN
    RAISE EXCEPTION 'Role cfms_app violates least-privilege runtime attributes';
  END IF;

  IF to_regclass('public.audit_logs') IS NULL OR to_regclass('public.audit_logs_id_seq') IS NULL THEN
    RAISE EXCEPTION 'Required audit_logs table or sequence is missing';
  END IF;

  FOR v_owner_name IN
    SELECT pg_get_userbyid(c.relowner)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname IN ('audit_logs', 'audit_logs_id_seq')
  LOOP
    IF v_owner_name IS DISTINCT FROM 'cfms_schema_owner' THEN
      RAISE EXCEPTION 'audit_logs object owner is %, expected cfms_schema_owner', v_owner_name;
    END IF;
  END LOOP;

  SELECT pg_get_userbyid(p.proowner) AS owner_name, p.prosecdef AS is_security_definer
  INTO v_fn_rec
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'cfms_guard_audit_logs_append_only'
    AND p.pronargs = 0;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Required trigger function public.cfms_guard_audit_logs_append_only() is missing';
  END IF;
  IF v_fn_rec.owner_name IS DISTINCT FROM 'cfms_schema_owner' THEN
    RAISE EXCEPTION 'Function public.cfms_guard_audit_logs_append_only() owner is %, expected cfms_schema_owner', v_fn_rec.owner_name;
  END IF;
  IF v_fn_rec.is_security_definer THEN
    RAISE EXCEPTION 'Function public.cfms_guard_audit_logs_append_only() must remain SECURITY INVOKER';
  END IF;

  SELECT p.proname AS attached_fn, t.tgenabled AS enabled_mode
  INTO v_trg_rec
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_proc p ON p.oid = t.tgfoid
  WHERE n.nspname = 'public'
    AND c.relname = 'audit_logs'
    AND t.tgname = 'audit_logs_append_only_trg'
    AND NOT t.tgisinternal;

  IF NOT FOUND OR v_trg_rec.attached_fn IS DISTINCT FROM 'cfms_guard_audit_logs_append_only' THEN
    RAISE EXCEPTION 'Required trigger audit_logs_append_only_trg on public.audit_logs is missing';
  END IF;
  IF v_trg_rec.enabled_mode IS DISTINCT FROM 'O' THEN
    RAISE EXCEPTION 'Trigger audit_logs_append_only_trg must have tgenabled=''O''';
  END IF;
END
$audit_grants_preflight$;

GRANT SELECT, INSERT ON TABLE public.audit_logs TO cfms_app;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.audit_logs FROM cfms_app;
REVOKE ALL ON TABLE public.audit_logs FROM PUBLIC;

GRANT USAGE ON SEQUENCE public.audit_logs_id_seq TO cfms_app;
REVOKE SELECT, UPDATE ON SEQUENCE public.audit_logs_id_seq FROM cfms_app;
REVOKE ALL ON SEQUENCE public.audit_logs_id_seq FROM PUBLIC;

DO $audit_grants_postcondition$
DECLARE
  v_public_leak BOOLEAN;
BEGIN
  IF NOT has_table_privilege('cfms_app', 'public.audit_logs', 'SELECT')
     OR NOT has_table_privilege('cfms_app', 'public.audit_logs', 'INSERT') THEN
    RAISE EXCEPTION 'cfms_app lacks required SELECT/INSERT on public.audit_logs';
  END IF;

  IF has_table_privilege('cfms_app', 'public.audit_logs', 'UPDATE')
     OR has_table_privilege('cfms_app', 'public.audit_logs', 'DELETE')
     OR has_table_privilege('cfms_app', 'public.audit_logs', 'TRUNCATE')
     OR has_table_privilege('cfms_app', 'public.audit_logs', 'REFERENCES')
     OR has_table_privilege('cfms_app', 'public.audit_logs', 'TRIGGER') THEN
    RAISE EXCEPTION 'cfms_app holds forbidden privilege(s) on public.audit_logs';
  END IF;

  IF NOT has_sequence_privilege('cfms_app', 'public.audit_logs_id_seq', 'USAGE')
     OR has_sequence_privilege('cfms_app', 'public.audit_logs_id_seq', 'SELECT')
     OR has_sequence_privilege('cfms_app', 'public.audit_logs_id_seq', 'UPDATE') THEN
    RAISE EXCEPTION 'cfms_app holds invalid privileges on public.audit_logs_id_seq';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE n.nspname = 'public'
      AND c.relname IN ('audit_logs', 'audit_logs_id_seq')
      AND acl.grantee = 0
  ) INTO v_public_leak;

  IF v_public_leak THEN
    RAISE EXCEPTION 'Unexpected PUBLIC ACL grant exists on public.audit_logs or audit_logs_id_seq';
  END IF;
END
$audit_grants_postcondition$;

COMMIT;
