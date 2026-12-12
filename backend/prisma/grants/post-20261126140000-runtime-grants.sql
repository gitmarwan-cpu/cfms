-- =============================================================================
-- CFMS RBAC-RLS-02 Runtime Database Grants for `cfms_app`
--   Tables: `approval_requests`, `impersonation_sessions`
-- =============================================================================
-- Purpose:
--   Grant the minimum required runtime privileges for `cfms_app` ONLY AFTER
--   verifying that RLS policies and integrity triggers from migration
--   `20261126140000_rbac_rls_02_approvals_impersonation` are active.
--
-- Execution policy:
--   - Standalone DBA / schema-owner runbook (NOT auto-executed by Prisma).
--   - Must be executed by `postgres` or `cfms_schema_owner` on `cfms_db` or
--     `cfms_test` only, AFTER `20261126140000_rbac_rls_02_approvals_impersonation`.
-- =============================================================================

BEGIN;

DO $rls02_grants_context_preflight$
BEGIN
  IF NOT (current_database() IN ('cfms_db', 'cfms_test') OR current_database() ~ '^cfms_test_template_[a-z0-9_]+$') THEN
    RAISE EXCEPTION 'Refusing RBAC-RLS-02 runtime grants on unapproved database: %', current_database();
  END IF;
  IF session_user NOT IN ('postgres', 'cfms_schema_owner')
     OR current_user NOT IN ('postgres', 'cfms_schema_owner') THEN
    RAISE EXCEPTION 'Unauthorized session/current user (% / %); expected postgres or cfms_schema_owner',
      session_user, current_user;
  END IF;
END
$rls02_grants_context_preflight$;

-- Hold both relations stable through validation and grants. This blocks DML and
-- concurrent policy DDL until the transaction commits or rolls back.
LOCK TABLE public.approval_requests, public.impersonation_sessions IN SHARE ROW EXCLUSIVE MODE;
SET LOCAL search_path = pg_catalog, public;

DO $rls02_grants_preflight$
DECLARE
  v_app_role RECORD;
  v_tbl TEXT;
  v_seq TEXT;
  v_owner TEXT;
  v_relid OID;
  v_policy_count INTEGER;
  v_actual_policy_count INTEGER;
  v_expected_policy RECORD;
  v_actual_policy RECORD;
  v_expected_catalog_policy RECORD;
  v_actual_roles TEXT[];
  v_actual_using TEXT;
  v_expected_using TEXT;
  v_actual_with_check TEXT;
  v_expected_with_check TEXT;
  v_dependency_mismatch BOOLEAN;
  v_policy_sql TEXT;
  v_rls_enabled BOOLEAN;
  v_force_rls BOOLEAN;
  v_trg_count INTEGER;
BEGIN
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

  FOREACH v_tbl IN ARRAY ARRAY['approval_requests', 'impersonation_sessions'] LOOP
    SELECT c.oid, pg_catalog.pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity
    INTO v_relid, v_owner, v_rls_enabled, v_force_rls
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = v_tbl AND c.relkind = 'r';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Required table public.% is missing', v_tbl;
    END IF;
    IF v_owner IS DISTINCT FROM 'cfms_schema_owner' THEN
      RAISE EXCEPTION 'Table public.% owner is %, expected cfms_schema_owner', v_tbl, v_owner;
    END IF;
    IF NOT v_rls_enabled OR v_force_rls THEN
      RAISE EXCEPTION 'Table public.% must have ENABLE ROW LEVEL SECURITY without FORCE', v_tbl;
    END IF;

    SELECT COUNT(*) INTO v_policy_count
    FROM pg_catalog.pg_policy p
    WHERE p.polrelid = v_relid;
    IF v_policy_count <> 3 THEN
      RAISE EXCEPTION 'RBAC-RLS-02 expected exactly 3 policies on public.%, found %', v_tbl, v_policy_count;
    END IF;
  END LOOP;

  SELECT COUNT(*) INTO v_actual_policy_count
  FROM pg_catalog.pg_policy p
  JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname IN ('approval_requests', 'impersonation_sessions');
  IF v_actual_policy_count <> 6 THEN
    RAISE EXCEPTION 'RBAC-RLS-02 expected exactly 6 policies across approval_requests and impersonation_sessions, found %',
      v_actual_policy_count;
  END IF;

  -- These six expressions are transcribed from the authoritative M34 migration.
  -- Each is compiled by PostgreSQL on the same table as the live policy; native
  -- deparser output and dependency identities are compared without rewriting.
  FOR v_expected_policy IN
    SELECT * FROM (VALUES
      ('approval_requests', 'approval_requests_select', 'SELECT', TRUE, ARRAY['PUBLIC']::text[],
        $expr$cfms_rls_mode() = 'platform_admin'$expr$, NULL::text),
      ('approval_requests', 'approval_requests_insert', 'INSERT', TRUE, ARRAY['PUBLIC']::text[], NULL::text,
        $expr$cfms_rls_mode() = 'platform_admin'
    AND "status" = 'pending'
    AND "approved_by_user_id" IS NULL
    AND "rejected_by_user_id" IS NULL
    AND "resolved_at" IS NULL
    AND "executed_at" IS NULL$expr$),
      ('approval_requests', 'approval_requests_update', 'UPDATE', TRUE, ARRAY['PUBLIC']::text[],
        $expr$cfms_rls_mode() = 'platform_admin'
    AND "status" IN ('pending', 'approved')$expr$,
        $expr$cfms_rls_mode() = 'platform_admin'
    AND ("approved_by_user_id" IS NULL OR "approved_by_user_id" <> "requested_by_user_id")
    AND ("rejected_by_user_id" IS NULL OR "rejected_by_user_id" <> "requested_by_user_id")$expr$),
      ('impersonation_sessions', 'impersonation_sessions_select', 'SELECT', TRUE, ARRAY['PUBLIC']::text[],
        $expr$cfms_rls_mode() = 'platform_admin'
    OR (
      cfms_rls_mode() = 'auth_user'
      AND ("actor_user_id" = cfms_current_user_id() OR "target_user_id" = cfms_current_user_id())
    )$expr$, NULL::text),
      ('impersonation_sessions', 'impersonation_sessions_insert', 'INSERT', TRUE, ARRAY['PUBLIC']::text[], NULL::text,
        $expr$cfms_rls_mode() = 'platform_admin'
    AND "actor_user_id" <> "target_user_id"
    AND "ended_at" IS NULL
    AND EXISTS (
      SELECT 1
      FROM public."users" u
      WHERE u."id" = "actor_user_id"
        AND u."is_active" = true
        AND u."is_super_admin" = false
    )$expr$),
      ('impersonation_sessions', 'impersonation_sessions_update', 'UPDATE', TRUE, ARRAY['PUBLIC']::text[],
        $expr$cfms_rls_mode() = 'platform_admin'
    AND "ended_at" IS NULL$expr$,
        $expr$cfms_rls_mode() = 'platform_admin'$expr$)
    ) AS expected(tablename, policyname, cmd, permissive, roles, using_sql, with_check_sql)
  LOOP
    SELECT c.oid INTO v_relid
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = v_expected_policy.tablename
      AND c.relkind = 'r';

    SELECT COUNT(*) INTO v_policy_count
    FROM pg_catalog.pg_policy p
    WHERE p.polrelid = v_relid AND p.polname = v_expected_policy.policyname;
    IF v_policy_count <> 1 THEN
      RAISE EXCEPTION 'RBAC-RLS-02 expected exactly one policy public.%.%, found %',
        v_expected_policy.tablename, v_expected_policy.policyname, v_policy_count;
    END IF;

    SELECT p.oid, p.polrelid, p.polname, p.polcmd, p.polpermissive, p.polroles, p.polqual, p.polwithcheck
    INTO v_actual_policy
    FROM pg_catalog.pg_policy p
    WHERE p.polrelid = v_relid AND p.polname = v_expected_policy.policyname;

    SELECT array_agg(
      CASE WHEN role_entry.role_oid = 0 THEN 'PUBLIC'::text ELSE r.rolname::text END
      ORDER BY role_entry.role_oid
    )
    INTO v_actual_roles
    FROM unnest(v_actual_policy.polroles) AS role_entry(role_oid)
    LEFT JOIN pg_catalog.pg_roles r ON r.oid = role_entry.role_oid;

    IF v_actual_policy.polcmd::text IS DISTINCT FROM CASE v_expected_policy.cmd
         WHEN 'SELECT' THEN 'r' WHEN 'INSERT' THEN 'a' WHEN 'UPDATE' THEN 'w' ELSE '?' END
       OR v_actual_policy.polpermissive IS DISTINCT FROM v_expected_policy.permissive
       OR v_actual_roles IS DISTINCT FROM v_expected_policy.roles
       OR (v_actual_policy.polqual IS NULL) IS DISTINCT FROM (v_expected_policy.using_sql IS NULL)
       OR (v_actual_policy.polwithcheck IS NULL) IS DISTINCT FROM (v_expected_policy.with_check_sql IS NULL) THEN
      RAISE EXCEPTION 'RBAC-RLS-02 policy public.%.% has an unexpected command, role set, mode, or expression presence',
        v_expected_policy.tablename, v_expected_policy.policyname;
    END IF;

    v_policy_sql := format(
      'CREATE POLICY %I ON public.%I AS %s FOR %s TO PUBLIC',
      '__cfms_m34_expected',
      v_expected_policy.tablename,
      CASE WHEN v_expected_policy.permissive THEN 'PERMISSIVE' ELSE 'RESTRICTIVE' END,
      v_expected_policy.cmd
    );
    IF v_expected_policy.using_sql IS NOT NULL THEN
      v_policy_sql := v_policy_sql || format(' USING (%s)', v_expected_policy.using_sql);
    END IF;
    IF v_expected_policy.with_check_sql IS NOT NULL THEN
      v_policy_sql := v_policy_sql || format(' WITH CHECK (%s)', v_expected_policy.with_check_sql);
    END IF;
    EXECUTE v_policy_sql;

    SELECT p.oid, p.polqual, p.polwithcheck
    INTO v_expected_catalog_policy
    FROM pg_catalog.pg_policy p
    WHERE p.polrelid = v_relid AND p.polname = '__cfms_m34_expected';

    SELECT pg_catalog.pg_get_expr(v_actual_policy.polqual, v_relid, false),
           pg_catalog.pg_get_expr(v_expected_catalog_policy.polqual, v_relid, false),
           pg_catalog.pg_get_expr(v_actual_policy.polwithcheck, v_relid, false),
           pg_catalog.pg_get_expr(v_expected_catalog_policy.polwithcheck, v_relid, false)
    INTO v_actual_using, v_expected_using, v_actual_with_check, v_expected_with_check;

    SELECT EXISTS (
      (SELECT d.refclassid, d.refobjid, d.refobjsubid, d.deptype
       FROM pg_catalog.pg_depend d
       WHERE d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = v_actual_policy.oid
       EXCEPT ALL
       SELECT d.refclassid, d.refobjid, d.refobjsubid, d.deptype
       FROM pg_catalog.pg_depend d
       WHERE d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = v_expected_catalog_policy.oid)
      UNION ALL
      (SELECT d.refclassid, d.refobjid, d.refobjsubid, d.deptype
       FROM pg_catalog.pg_depend d
       WHERE d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = v_expected_catalog_policy.oid
       EXCEPT ALL
       SELECT d.refclassid, d.refobjid, d.refobjsubid, d.deptype
       FROM pg_catalog.pg_depend d
       WHERE d.classid = 'pg_catalog.pg_policy'::regclass AND d.objid = v_actual_policy.oid)
    ) INTO v_dependency_mismatch;

    IF v_actual_using IS DISTINCT FROM v_expected_using
       OR v_actual_with_check IS DISTINCT FROM v_expected_with_check
       OR v_dependency_mismatch THEN
      RAISE EXCEPTION 'RBAC-RLS-02 policy public.%.% expression differs from the M34 catalog-compiled definition',
        v_expected_policy.tablename, v_expected_policy.policyname;
    END IF;

    EXECUTE format('DROP POLICY %I ON public.%I', '__cfms_m34_expected', v_expected_policy.tablename);
  END LOOP;

  FOREACH v_seq IN ARRAY ARRAY['approval_requests_id_seq', 'impersonation_sessions_id_seq'] LOOP
    SELECT pg_catalog.pg_get_userbyid(c.relowner)
    INTO v_owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = v_seq AND c.relkind = 'S';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Required sequence public.% is missing', v_seq;
    END IF;
    IF v_owner IS DISTINCT FROM 'cfms_schema_owner' THEN
      RAISE EXCEPTION 'Sequence public.% owner is %, expected cfms_schema_owner', v_seq, v_owner;
    END IF;
  END LOOP;

  SELECT COUNT(*) INTO v_trg_count
  FROM pg_catalog.pg_trigger t
  JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND NOT t.tgisinternal
    AND t.tgenabled = 'O'
    AND (
      (c.relname = 'approval_requests' AND t.tgname = 'approval_requests_integrity_trg')
      OR (c.relname = 'impersonation_sessions' AND t.tgname = 'impersonation_sessions_integrity_trg')
    );
  IF v_trg_count <> 2 THEN
    RAISE EXCEPTION 'Expected 2 enabled integrity triggers for RBAC-RLS-02, found %', v_trg_count;
  END IF;
END
$rls02_grants_preflight$;

-- Preserve isolated fixture inspection privileges, but only after the same
-- fail-closed M34 policy gate has succeeded.
DO $rls02_test_admin_grants$
BEGIN
  IF current_database() ~ '^cfms_test_template_[a-z0-9_]+$'
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cfms_test_admin') THEN
    GRANT SELECT ON TABLE public.approval_requests, public.impersonation_sessions TO cfms_test_admin;
  END IF;
END
$rls02_test_admin_grants$;

REVOKE ALL ON TABLE public.approval_requests, public.impersonation_sessions FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE public.approval_requests, public.impersonation_sessions TO cfms_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.approval_requests, public.impersonation_sessions FROM cfms_app;

REVOKE ALL ON SEQUENCE public.approval_requests_id_seq, public.impersonation_sessions_id_seq FROM PUBLIC;
GRANT USAGE ON SEQUENCE public.approval_requests_id_seq, public.impersonation_sessions_id_seq TO cfms_app;
REVOKE SELECT, UPDATE ON SEQUENCE public.approval_requests_id_seq, public.impersonation_sessions_id_seq FROM cfms_app;

DO $rls02_grants_postcondition$
DECLARE
  v_tbl TEXT;
  v_seq TEXT;
  v_public_leak BOOLEAN;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY['approval_requests', 'impersonation_sessions'] LOOP
    IF NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'SELECT')
       OR NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'INSERT')
       OR NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'UPDATE') THEN
      RAISE EXCEPTION 'cfms_app lacks required SELECT/INSERT/UPDATE on public.%', v_tbl;
    END IF;

    IF has_table_privilege('cfms_app', 'public.' || v_tbl, 'DELETE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'TRUNCATE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'REFERENCES')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'TRIGGER') THEN
      RAISE EXCEPTION 'cfms_app holds forbidden privilege(s) on public.%', v_tbl;
    END IF;
  END LOOP;

  FOREACH v_seq IN ARRAY ARRAY['approval_requests_id_seq', 'impersonation_sessions_id_seq'] LOOP
    IF NOT has_sequence_privilege('cfms_app', 'public.' || v_seq, 'USAGE')
       OR has_sequence_privilege('cfms_app', 'public.' || v_seq, 'SELECT')
       OR has_sequence_privilege('cfms_app', 'public.' || v_seq, 'UPDATE') THEN
      RAISE EXCEPTION 'cfms_app holds invalid privileges on public.%', v_seq;
    END IF;
  END LOOP;

  SELECT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE n.nspname = 'public'
      AND c.relname IN (
        'approval_requests', 'impersonation_sessions',
        'approval_requests_id_seq', 'impersonation_sessions_id_seq'
      )
      AND acl.grantee = 0
  ) INTO v_public_leak;

  IF v_public_leak THEN
    RAISE EXCEPTION 'Unexpected PUBLIC ACL grant exists on RBAC-RLS-02 objects';
  END IF;
END
$rls02_grants_postcondition$;

COMMIT;
