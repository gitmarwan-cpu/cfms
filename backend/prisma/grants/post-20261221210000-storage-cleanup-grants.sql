-- =============================================================================
-- CFMS Phase 4 Runtime Database Grants for `cfms_app`
--   Objects:
--     - FUNCTION public.cfms_count_storage_key_references(TEXT, TEXT)
--     - TABLE    public.stored_file_cleanup_jobs
--   Required after migration `20261221210000_storage_durable_cleanup_and_global_refs`.
-- =============================================================================

BEGIN;

DO $storage_cleanup_grants_preflight$
DECLARE
  v_app_role RECORD;
  v_owner TEXT;
  v_fn_owner TEXT;
  v_fn_secdef BOOLEAN;
  v_rls_enabled BOOLEAN;
  v_force_rls BOOLEAN;
  v_policy_count INTEGER;
  v_trg_count INTEGER;
BEGIN
  IF NOT (current_database() IN ('cfms_db', 'cfms_test') OR current_database() ~ '^cfms_test_template_[a-z0-9_]+$') THEN
    RAISE EXCEPTION 'Refusing storage cleanup grants on unapproved database: %', current_database();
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

  IF NOT FOUND
     OR NOT v_app_role.rolcanlogin
     OR v_app_role.rolsuper
     OR v_app_role.rolinherit
     OR v_app_role.rolcreatedb
     OR v_app_role.rolcreaterole
     OR v_app_role.rolreplication
     OR v_app_role.rolbypassrls THEN
    RAISE EXCEPTION 'Role cfms_app missing or violates least-privilege runtime attributes';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(p.proowner), p.prosecdef
  INTO v_fn_owner, v_fn_secdef
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'cfms_count_storage_key_references'
    AND pg_catalog.pg_get_function_identity_arguments(p.oid) = 'p_storage_backend text, p_storage_key text';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Required function public.cfms_count_storage_key_references(text, text) is missing';
  END IF;
  IF v_fn_owner IS DISTINCT FROM 'cfms_schema_owner' THEN
    RAISE EXCEPTION 'Function public.cfms_count_storage_key_references owner is %, expected cfms_schema_owner', v_fn_owner;
  END IF;
  IF NOT v_fn_secdef THEN
    RAISE EXCEPTION 'Function public.cfms_count_storage_key_references must be SECURITY DEFINER';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity,
         (SELECT COUNT(*) FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid)
  INTO v_owner, v_rls_enabled, v_force_rls, v_policy_count
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'stored_file_cleanup_jobs' AND c.relkind = 'r';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Required table public.stored_file_cleanup_jobs is missing';
  END IF;
  IF v_owner IS DISTINCT FROM 'cfms_schema_owner' THEN
    RAISE EXCEPTION 'Table public.stored_file_cleanup_jobs owner is %, expected cfms_schema_owner', v_owner;
  END IF;
  IF NOT v_rls_enabled OR v_force_rls THEN
    RAISE EXCEPTION 'Table public.stored_file_cleanup_jobs must have ENABLE ROW LEVEL SECURITY without FORCE';
  END IF;
  IF v_policy_count <> 3 THEN
    RAISE EXCEPTION 'Expected exactly 3 RLS policies on public.stored_file_cleanup_jobs, found %', v_policy_count;
  END IF;

  SELECT COUNT(*) INTO v_trg_count
  FROM pg_catalog.pg_trigger t
  JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'stored_file_cleanup_jobs'
    AND t.tgname = 'stored_file_cleanup_jobs_guard_trg'
    AND NOT t.tgisinternal
    AND t.tgenabled = 'O';
  IF v_trg_count <> 1 THEN
    RAISE EXCEPTION 'Expected enabled trigger stored_file_cleanup_jobs_guard_trg on public.stored_file_cleanup_jobs';
  END IF;
END
$storage_cleanup_grants_preflight$;

REVOKE ALL ON FUNCTION public.cfms_count_storage_key_references(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cfms_count_storage_key_references(TEXT, TEXT) TO cfms_app;

REVOKE ALL ON TABLE public.stored_file_cleanup_jobs FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE public.stored_file_cleanup_jobs TO cfms_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.stored_file_cleanup_jobs FROM cfms_app;

DO $storage_cleanup_grants_postcondition$
DECLARE
  v_public_leak BOOLEAN;
BEGIN
  IF NOT has_function_privilege('cfms_app', 'public.cfms_count_storage_key_references(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'cfms_app lacks EXECUTE on public.cfms_count_storage_key_references';
  END IF;
  IF has_function_privilege('public', 'public.cfms_count_storage_key_references(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC unexpectedly holds EXECUTE on public.cfms_count_storage_key_references';
  END IF;

  IF NOT has_table_privilege('cfms_app', 'public.stored_file_cleanup_jobs', 'SELECT')
     OR NOT has_table_privilege('cfms_app', 'public.stored_file_cleanup_jobs', 'INSERT')
     OR NOT has_table_privilege('cfms_app', 'public.stored_file_cleanup_jobs', 'UPDATE') THEN
    RAISE EXCEPTION 'cfms_app lacks required SELECT/INSERT/UPDATE on public.stored_file_cleanup_jobs';
  END IF;

  IF has_table_privilege('cfms_app', 'public.stored_file_cleanup_jobs', 'DELETE')
     OR has_table_privilege('cfms_app', 'public.stored_file_cleanup_jobs', 'TRUNCATE')
     OR has_table_privilege('cfms_app', 'public.stored_file_cleanup_jobs', 'REFERENCES')
     OR has_table_privilege('cfms_app', 'public.stored_file_cleanup_jobs', 'TRIGGER') THEN
    RAISE EXCEPTION 'cfms_app holds forbidden privilege(s) on public.stored_file_cleanup_jobs';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE n.nspname = 'public'
      AND c.relname = 'stored_file_cleanup_jobs'
      AND acl.grantee = 0
  ) INTO v_public_leak;

  IF v_public_leak THEN
    RAISE EXCEPTION 'Unexpected PUBLIC ACL grant exists on public.stored_file_cleanup_jobs';
  END IF;
END
$storage_cleanup_grants_postcondition$;

COMMIT;
