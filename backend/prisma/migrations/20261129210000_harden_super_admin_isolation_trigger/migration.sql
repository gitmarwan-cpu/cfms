-- Hardening migration for WP-02 Super Admin isolation trigger.
-- Converts public.cfms_guard_user_super_admin_isolation() to SECURITY DEFINER owned by
-- cfms_schema_owner with minimal pinned search_path (pg_catalog, pg_temp), schema-qualified
-- lookups, restricted EXECUTE ACL, and READ COMMITTED isolation enforcement on promotion.

DO $sa_isolation_preflight$
DECLARE
  v_owner_rec RECORD;
  v_fn_rec    RECORD;
  v_tbl_name  TEXT;
  v_tbl       RECORD;
BEGIN
  SELECT rolcanlogin, rolsuper, rolbypassrls, rolinherit, rolcreatedb, rolcreaterole, rolreplication
  INTO v_owner_rec
  FROM pg_catalog.pg_roles
  WHERE rolname = 'cfms_schema_owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Required migration role cfms_schema_owner does not exist';
  END IF;

  IF NOT v_owner_rec.rolcanlogin
     OR v_owner_rec.rolsuper
     OR v_owner_rec.rolbypassrls
     OR v_owner_rec.rolinherit
     OR v_owner_rec.rolcreatedb
     OR v_owner_rec.rolcreaterole
     OR v_owner_rec.rolreplication THEN
    RAISE EXCEPTION 'Role cfms_schema_owner violates non-privileged migration-role policy';
  END IF;

  SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner_name
  INTO v_fn_rec
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'cfms_guard_user_super_admin_isolation'
    AND p.pronargs = 0;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Required function public.cfms_guard_user_super_admin_isolation() is missing; apply 20261125120000 first';
  END IF;

  IF v_fn_rec.owner_name IS DISTINCT FROM 'cfms_schema_owner' THEN
    RAISE EXCEPTION 'Function public.cfms_guard_user_super_admin_isolation() is owned by %, expected cfms_schema_owner. Run pre-migration DBA ownership transfer first.',
      v_fn_rec.owner_name;
  END IF;

  FOREACH v_tbl_name IN ARRAY ARRAY['users', 'user_organizations', 'user_roles'] LOOP
    SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner_name,
           c.relrowsecurity,
           c.relforcerowsecurity
    INTO v_tbl
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND c.relname = v_tbl_name;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Required table public.% is missing (expected relkind = r)', v_tbl_name;
    END IF;

    IF v_tbl.owner_name IS DISTINCT FROM 'cfms_schema_owner' THEN
      RAISE EXCEPTION 'Table public.% owner is %, expected cfms_schema_owner', v_tbl_name, v_tbl.owner_name;
    END IF;

    IF v_tbl_name IN ('user_organizations', 'user_roles')
       AND (NOT v_tbl.relrowsecurity OR v_tbl.relforcerowsecurity) THEN
      RAISE EXCEPTION 'Table public.% must keep ENABLE ROW LEVEL SECURITY without FORCE', v_tbl_name;
    END IF;
  END LOOP;
END
$sa_isolation_preflight$;

CREATE OR REPLACE FUNCTION public.cfms_guard_user_super_admin_isolation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_requires_binding_check BOOLEAN := false;
BEGIN
  IF COALESCE(NEW."is_super_admin", false) = true THEN
    IF NEW."default_organization_id" IS NOT NULL OR NEW."primary_organization_node_id" IS NOT NULL THEN
      RAISE EXCEPTION 'Super Administrator cannot hold default_organization_id or primary_organization_node_id'
        USING ERRCODE = 'P0001';
    END IF;

    -- Branch explicitly on TG_OP so OLD is never evaluated during INSERT.
    IF TG_OP = 'INSERT' THEN
      v_requires_binding_check := true;
    ELSIF TG_OP = 'UPDATE' THEN
      v_requires_binding_check := (COALESCE(OLD."is_super_admin", false) = false);
    END IF;

    IF v_requires_binding_check THEN
      IF pg_catalog.current_setting('transaction_isolation', true) IS DISTINCT FROM 'read committed' THEN
        RAISE EXCEPTION 'Super Administrator promotion requires READ COMMITTED isolation'
          USING ERRCODE = 'P0001';
      END IF;

      IF EXISTS (SELECT 1 FROM public."user_organizations" WHERE "user_id" = NEW."id") THEN
        RAISE EXCEPTION 'Super Administrator cannot hold tenant memberships'
          USING ERRCODE = 'P0001';
      END IF;

      IF EXISTS (SELECT 1 FROM public."user_roles" WHERE "user_id" = NEW."id") THEN
        RAISE EXCEPTION 'Super Administrator cannot hold tenant roles'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.cfms_guard_user_super_admin_isolation()
  OWNER TO cfms_schema_owner;

REVOKE ALL ON FUNCTION public.cfms_guard_user_super_admin_isolation() FROM PUBLIC;

DO $sa_isolation_acl$
DECLARE
  v_revokee TEXT;
  v_fn_rec  RECORD;
  v_trg_cnt INTEGER;
BEGIN
  FOREACH v_revokee IN ARRAY ARRAY['cfms_app', 'cfms_test_admin', 'cfms_test_bootstrap'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_revokee) THEN
      EXECUTE pg_catalog.format(
        'REVOKE ALL ON FUNCTION public.cfms_guard_user_super_admin_isolation() FROM %I',
        v_revokee
      );
    END IF;
  END LOOP;

  SELECT p.oid,
         pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
         p.prosecdef,
         p.proconfig,
         p.proacl
  INTO v_fn_rec
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'cfms_guard_user_super_admin_isolation'
    AND p.pronargs = 0;

  IF NOT v_fn_rec.prosecdef
     OR v_fn_rec.owner_name IS DISTINCT FROM 'cfms_schema_owner'
     OR v_fn_rec.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
     OR v_fn_rec.proacl IS NULL
     OR NOT pg_catalog.has_function_privilege('cfms_schema_owner', v_fn_rec.oid, 'EXECUTE')
     OR (
       EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cfms_app')
       AND pg_catalog.has_function_privilege('cfms_app', v_fn_rec.oid, 'EXECUTE')
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.aclexplode(v_fn_rec.proacl) a
       WHERE a.grantee = 0
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.aclexplode(v_fn_rec.proacl) a
       WHERE a.grantee <> 'cfms_schema_owner'::pg_catalog.regrole
     ) THEN
    RAISE EXCEPTION 'Postcondition failed on public.cfms_guard_user_super_admin_isolation() metadata/ACL';
  END IF;

  SELECT pg_catalog.count(*)::INTEGER
  INTO v_trg_cnt
  FROM pg_catalog.pg_trigger t
  WHERE t.tgrelid = 'public.users'::pg_catalog.regclass
    AND t.tgname = 'users_super_admin_isolation_trg'
    AND t.tgfoid = v_fn_rec.oid
    AND t.tgenabled = 'O'
    AND NOT t.tgisinternal;

  IF v_trg_cnt <> 1 THEN
    RAISE EXCEPTION 'Postcondition failed: trigger users_super_admin_isolation_trg attachment/status invalid';
  END IF;
END
$sa_isolation_acl$;
