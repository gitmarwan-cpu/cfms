-- =============================================================================
-- CFMS Centralized File Storage Runtime Database Grants for `cfms_app`
--   Table: `stored_files`
--   Required after migration `20261219100000_add_centralized_stored_files`.
-- =============================================================================

BEGIN;

DO $stored_files_grants_preflight$
DECLARE
  v_app_role RECORD;
  v_owner TEXT;
  v_rls_enabled BOOLEAN;
  v_force_rls BOOLEAN;
  v_policy_count INTEGER;
  v_trg_count INTEGER;
BEGIN
  IF NOT (current_database() IN ('cfms_db', 'cfms_test') OR current_database() ~ '^cfms_test_template_[a-z0-9_]+$') THEN
    RAISE EXCEPTION 'Refusing stored_files runtime grants on unapproved database: %', current_database();
  END IF;
  IF session_user NOT IN ('postgres', 'cfms_schema_owner')
     OR current_user NOT IN ('postgres', 'cfms_schema_owner') THEN
    RAISE EXCEPTION 'Unauthorized session/current user (% / %); expected postgres or cfms_schema_owner',
      session_user, current_user;
  END IF;

  SELECT rolcanlogin, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
  INTO v_app_role
  FROM pg_catalog.pg_roles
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

  SELECT pg_catalog.pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity,
         (SELECT COUNT(*) FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid)
  INTO v_owner, v_rls_enabled, v_force_rls, v_policy_count
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'stored_files' AND c.relkind = 'r';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Required table public.stored_files is missing';
  END IF;
  IF v_owner IS DISTINCT FROM 'cfms_schema_owner' THEN
    RAISE EXCEPTION 'Table public.stored_files owner is %, expected cfms_schema_owner', v_owner;
  END IF;
  IF NOT v_rls_enabled OR v_force_rls THEN
    RAISE EXCEPTION 'Table public.stored_files must have ENABLE ROW LEVEL SECURITY without FORCE';
  END IF;
  IF v_policy_count <> 4 THEN
    RAISE EXCEPTION 'Expected exactly 4 RLS policies on public.stored_files, found %', v_policy_count;
  END IF;

  SELECT COUNT(*) INTO v_trg_count
  FROM pg_catalog.pg_trigger t
  JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'stored_files'
    AND t.tgname = 'stored_files_audit_guard_trg'
    AND NOT t.tgisinternal
    AND t.tgenabled = 'O';
  IF v_trg_count <> 1 THEN
    RAISE EXCEPTION 'Expected enabled trigger stored_files_audit_guard_trg on public.stored_files';
  END IF;
END
$stored_files_grants_preflight$;

DO $stored_files_test_admin_grants$
BEGIN
  IF current_database() ~ '^cfms_test_template_[a-z0-9_]+$'
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cfms_test_admin') THEN
    GRANT SELECT, DELETE ON TABLE public.stored_files TO cfms_test_admin;
  END IF;
END
$stored_files_test_admin_grants$;

REVOKE ALL ON TABLE public.stored_files FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.stored_files TO cfms_app;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.stored_files FROM cfms_app;

REVOKE ALL ON SEQUENCE public.stored_files_id_seq FROM PUBLIC;
GRANT USAGE ON SEQUENCE public.stored_files_id_seq TO cfms_app;
REVOKE SELECT, UPDATE ON SEQUENCE public.stored_files_id_seq FROM cfms_app;

DO $stored_files_grants_postcondition$
DECLARE
  v_public_leak BOOLEAN;
BEGIN
  IF NOT has_table_privilege('cfms_app', 'public.stored_files', 'SELECT')
     OR NOT has_table_privilege('cfms_app', 'public.stored_files', 'INSERT')
     OR NOT has_table_privilege('cfms_app', 'public.stored_files', 'UPDATE')
     OR NOT has_table_privilege('cfms_app', 'public.stored_files', 'DELETE') THEN
    RAISE EXCEPTION 'cfms_app lacks required SELECT/INSERT/UPDATE/DELETE on public.stored_files';
  END IF;

  IF has_table_privilege('cfms_app', 'public.stored_files', 'TRUNCATE')
     OR has_table_privilege('cfms_app', 'public.stored_files', 'REFERENCES')
     OR has_table_privilege('cfms_app', 'public.stored_files', 'TRIGGER') THEN
    RAISE EXCEPTION 'cfms_app holds forbidden privilege(s) on public.stored_files';
  END IF;

  IF NOT has_sequence_privilege('cfms_app', 'public.stored_files_id_seq', 'USAGE')
     OR has_sequence_privilege('cfms_app', 'public.stored_files_id_seq', 'SELECT')
     OR has_sequence_privilege('cfms_app', 'public.stored_files_id_seq', 'UPDATE') THEN
    RAISE EXCEPTION 'cfms_app holds invalid privileges on public.stored_files_id_seq';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE n.nspname = 'public'
      AND c.relname IN ('stored_files', 'stored_files_id_seq')
      AND acl.grantee = 0
  ) INTO v_public_leak;

  IF v_public_leak THEN
    RAISE EXCEPTION 'Unexpected PUBLIC ACL grant exists on stored_files objects';
  END IF;
END
$stored_files_grants_postcondition$;

COMMIT;
