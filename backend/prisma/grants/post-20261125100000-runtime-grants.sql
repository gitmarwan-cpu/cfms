-- =============================================================================
-- CFMS WP-02 Runtime Database Grants for `cfms_app`
-- =============================================================================
-- Purpose:
--   Apply the minimum required runtime privileges for `cfms_app` on the objects
--   introduced by WP-02 migration:
--     `20261125100000_add_tenant_permission_overrides_and_sessions`
--   and verify compatibility with WP-02 migrations:
--     `20261125120000_explicit_super_admin_invariant`
--     `20261129210000_harden_super_admin_isolation_trigger`.
--
-- Execution policy:
--   - Standalone DBA / schema-owner runbook (NOT auto-executed by Prisma).
--   - Must be executed by an authorized DBA (`postgres` or `cfms_schema_owner`),
--     NEVER by `cfms_app`, after WP-02 migrations complete and BEFORE starting
--     the updated backend application.
--   - Approved targets: `cfms_db`, `cfms_test`, or a strictly validated `cfms_test_template_<16 lowercase hex>` database.
--   - Checking this file into source control defines the required grants only;
--     it does not mean any database has had these grants applied or verified.
--
-- Note on REVOKE semantics:
--   `REVOKE ... FROM cfms_app` removes direct ACL entries granted to `cfms_app`
--   only; it does NOT revoke privileges inherited via `PUBLIC` or other roles.
--   Therefore, the postcondition block verifies both effective privileges
--   (`has_table_privilege` / `has_sequence_privilege`), absence of `PUBLIC` ACL
--   grants on these objects, and zero role memberships for `cfms_app`.
-- =============================================================================

BEGIN;

-- 1. Fail-closed preflight checks
DO $wp02_grants_preflight$
DECLARE
  -- PostgreSQL pg_trigger.tgtype bitmasks (from catalog/pg_trigger_d.h):
  --   ROW = (1 << 0) = 1 (STATEMENT = 0; LEVEL_MASK = 1)
  --   BEFORE = (1 << 1) = 2, AFTER = 0, INSTEAD = (1 << 6) = 64
  --     (TIMING_MASK = BEFORE | INSTEAD = 66)
  --   INSERT = (1 << 2) = 4, DELETE = (1 << 3) = 8,
  --   UPDATE = (1 << 4) = 16, TRUNCATE = (1 << 5) = 32
  --     (EVENT_MASK = INSERT | DELETE | UPDATE | TRUNCATE = 60)
  c_trg_row         CONSTANT INTEGER := 1;
  c_trg_before      CONSTANT INTEGER := 2;
  c_trg_after       CONSTANT INTEGER := 0;
  c_trg_insert      CONSTANT INTEGER := 4;
  c_trg_delete      CONSTANT INTEGER := 8;
  c_trg_update      CONSTANT INTEGER := 16;
  c_trg_truncate    CONSTANT INTEGER := 32;
  c_trg_instead     CONSTANT INTEGER := 64;
  c_trg_level_mask  CONSTANT INTEGER := c_trg_row;
  c_trg_timing_mask CONSTANT INTEGER := (c_trg_before | c_trg_instead);
  c_trg_event_mask  CONSTANT INTEGER := (c_trg_insert | c_trg_delete | c_trg_update | c_trg_truncate);

  v_app_role        RECORD;
  v_owner_role      RECORD;
  v_owner_name      TEXT;
  v_type_owner      TEXT;
  v_seq_linked      BOOLEAN;
  v_fn_rec          RECORD;
  v_fn_name         TEXT;
  v_tbl_name        TEXT;
  v_trg_name        TEXT;
  v_expected_fn     TEXT;
  v_expected_timing INTEGER;
  v_expected_events INTEGER;
  v_expected_cols   TEXT[];
  v_trg_rec         RECORD;
BEGIN
  IF current_database() NOT IN ('cfms_db', 'cfms_test')
     AND current_database() !~ '^cfms_test_template_[0-9a-f]{16}$' THEN
    RAISE EXCEPTION 'Refusing WP-02 runtime grants on unapproved database: %', current_database();
  END IF;

  IF session_user = 'cfms_app' OR current_user = 'cfms_app' THEN
    RAISE EXCEPTION 'WP-02 runtime grants must be applied by an authorized DBA/schema owner, not cfms_app';
  END IF;

  IF session_user NOT IN ('postgres', 'cfms_schema_owner')
     OR current_user NOT IN ('postgres', 'cfms_schema_owner') THEN
    RAISE EXCEPTION 'Unauthorized session/current user (% / %); expected postgres or cfms_schema_owner',
      session_user, current_user;
  END IF;

  -- Verify cfms_app role exists and obeys non-privileged runtime policy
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

  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = v_app_role.oid) THEN
    RAISE EXCEPTION 'Role cfms_app must not hold any PostgreSQL role memberships';
  END IF;

  -- Verify cfms_schema_owner role exists and obeys non-superuser policy
  SELECT rolcanlogin, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
  INTO v_owner_role
  FROM pg_roles
  WHERE rolname = 'cfms_schema_owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Required schema-owner role cfms_schema_owner does not exist';
  END IF;

  IF NOT v_owner_role.rolcanlogin
     OR v_owner_role.rolsuper
     OR v_owner_role.rolinherit
     OR v_owner_role.rolcreatedb
     OR v_owner_role.rolcreaterole
     OR v_owner_role.rolreplication
     OR v_owner_role.rolbypassrls THEN
    RAISE EXCEPTION 'Role cfms_schema_owner violates non-superuser migration-role policy';
  END IF;

  -- Verify WP-02 tables/sequences and prerequisite tables exist
  IF to_regclass('public.user_permission_overrides') IS NULL
     OR to_regclass('public.user_permission_overrides_id_seq') IS NULL
     OR to_regclass('public.user_sessions') IS NULL
     OR to_regclass('public.users') IS NULL
     OR to_regclass('public.user_organizations') IS NULL
     OR to_regclass('public.user_roles') IS NULL THEN
    RAISE EXCEPTION 'Required WP-02 tables or sequence are missing; run WP-02 Prisma migrations first';
  END IF;

  -- Verify enum_permission_override_effect exists and is owned by cfms_schema_owner
  SELECT pg_get_userbyid(t.typowner)
  INTO v_type_owner
  FROM pg_type t
  JOIN pg_namespace n ON n.oid = t.typnamespace
  WHERE n.nspname = 'public'
    AND t.typname = 'enum_permission_override_effect';

  IF v_type_owner IS NULL THEN
    RAISE EXCEPTION 'Required enum type public.enum_permission_override_effect is missing';
  END IF;
  IF v_type_owner IS DISTINCT FROM 'cfms_schema_owner' THEN
    RAISE EXCEPTION 'public.enum_permission_override_effect owner is %, expected cfms_schema_owner', v_type_owner;
  END IF;

  -- Verify ownership of WP-02 tables and sequence
  FOREACH v_fn_name IN ARRAY ARRAY['user_permission_overrides', 'user_permission_overrides_id_seq', 'user_sessions'] LOOP
    SELECT pg_get_userbyid(c.relowner)
    INTO v_owner_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = v_fn_name;

    IF v_owner_name IS DISTINCT FROM 'cfms_schema_owner' THEN
      RAISE EXCEPTION 'Object public.% owner is %, expected cfms_schema_owner', v_fn_name, v_owner_name;
    END IF;
  END LOOP;

  -- Verify user_permission_overrides_id_seq is owned-by (SERIAL) user_permission_overrides.id
  SELECT EXISTS (
    SELECT 1
    FROM pg_class tbl
    JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
    JOIN pg_attribute col ON col.attrelid = tbl.oid AND col.attname = 'id'
    JOIN pg_depend dep ON dep.refclassid = 'pg_class'::regclass
                      AND dep.refobjid = tbl.oid
                      AND dep.refobjsubid = col.attnum
                      AND dep.deptype = 'a'
    JOIN pg_class seq ON seq.oid = dep.objid
                     AND seq.relnamespace = ns.oid
                     AND seq.relkind = 'S'
                     AND seq.relname = 'user_permission_overrides_id_seq'
    WHERE ns.nspname = 'public'
      AND tbl.relname = 'user_permission_overrides'
  ) INTO v_seq_linked;

  IF NOT v_seq_linked THEN
    RAISE EXCEPTION 'Sequence public.user_permission_overrides_id_seq is not linked to user_permission_overrides.id';
  END IF;

  -- Verify cfms_schema_owner owns prerequisite tables (approved WP-02 ownership invariant)
  FOREACH v_tbl_name IN ARRAY ARRAY['users', 'user_organizations', 'user_roles'] LOOP
    SELECT pg_get_userbyid(c.relowner)
    INTO v_owner_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = v_tbl_name;

    IF v_owner_name IS DISTINCT FROM 'cfms_schema_owner' THEN
      RAISE EXCEPTION 'Prerequisite table public.% owner is %, expected cfms_schema_owner',
        v_tbl_name, v_owner_name;
    END IF;
  END LOOP;

  -- Verify WP-02 Super Admin trigger functions exist and are owned by cfms_schema_owner.
  -- Sibling functions remain strictly SECURITY INVOKER (prosecdef = false);
  -- cfms_guard_user_super_admin_isolation must be hardened SECURITY DEFINER with
  -- pinned safe search_path (pg_catalog, pg_temp) and owner-only EXECUTE ACL.
  FOREACH v_fn_name IN ARRAY ARRAY[
    'cfms_guard_user_super_admin_isolation',
    'cfms_guard_tenant_assignment_against_super_admin',
    'cfms_guard_last_active_super_admin'
  ] LOOP
    SELECT p.oid,
           pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
           p.prosecdef AS is_security_definer,
           p.proconfig AS fn_config,
           p.proacl AS fn_acl
    INTO v_fn_rec
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = v_fn_name
      AND p.pronargs = 0;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Required WP-02 trigger function public.%() is missing; apply migration 20261125120000 first', v_fn_name;
    END IF;
    IF v_fn_rec.owner_name IS DISTINCT FROM 'cfms_schema_owner' THEN
      RAISE EXCEPTION 'Function public.%() owner is %, expected cfms_schema_owner', v_fn_name, v_fn_rec.owner_name;
    END IF;
    IF v_fn_name = 'cfms_guard_user_super_admin_isolation' THEN
      IF NOT v_fn_rec.is_security_definer
         OR v_fn_rec.fn_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
         OR v_fn_rec.fn_acl IS NULL
         OR NOT pg_catalog.has_function_privilege('cfms_schema_owner', v_fn_rec.oid, 'EXECUTE')
         OR pg_catalog.has_function_privilege('cfms_app', v_fn_rec.oid, 'EXECUTE')
         OR EXISTS (
           SELECT 1
           FROM pg_catalog.aclexplode(v_fn_rec.fn_acl) a
           WHERE a.grantee = 0
         )
         OR EXISTS (
           SELECT 1
           FROM pg_catalog.aclexplode(v_fn_rec.fn_acl) a
           WHERE a.grantee <> 'cfms_schema_owner'::pg_catalog.regrole
         ) THEN
        RAISE EXCEPTION 'Function public.cfms_guard_user_super_admin_isolation() must be hardened SECURITY DEFINER with safe search_path and owner-only EXECUTE ACL';
      END IF;
    ELSIF v_fn_rec.is_security_definer THEN
      RAISE EXCEPTION 'Function public.%() must remain SECURITY INVOKER (prosecdef = false)', v_fn_name;
    END IF;
  END LOOP;

  -- Verify WP-02 triggers exist, are attached to the expected function (tgfoid),
  -- are enabled strictly in origin/local mode (tgenabled = 'O'), match exact
  -- FOR EACH ROW timing and events (tgtype), and target exact UPDATE OF columns (tgattr).
  FOR v_trg_name, v_tbl_name, v_expected_fn, v_expected_timing, v_expected_events, v_expected_cols IN
    SELECT * FROM (VALUES
      (
        'users_super_admin_isolation_trg',
        'users',
        'cfms_guard_user_super_admin_isolation',
        c_trg_before,
        (c_trg_insert | c_trg_update),
        ARRAY['default_organization_id', 'is_super_admin', 'primary_organization_node_id']::TEXT[]
      ),
      (
        'users_last_active_super_admin_trg',
        'users',
        'cfms_guard_last_active_super_admin',
        c_trg_after,
        c_trg_update,
        ARRAY['is_active', 'is_super_admin']::TEXT[]
      ),
      (
        'user_organizations_no_super_admin_trg',
        'user_organizations',
        'cfms_guard_tenant_assignment_against_super_admin',
        c_trg_before,
        (c_trg_insert | c_trg_update),
        ARRAY[]::TEXT[]
      ),
      (
        'user_roles_no_super_admin_trg',
        'user_roles',
        'cfms_guard_tenant_assignment_against_super_admin',
        c_trg_before,
        (c_trg_insert | c_trg_update),
        ARRAY[]::TEXT[]
      )
    ) AS expected_triggers(trg_name, tbl_name, fn_name, expected_timing, expected_events, expected_cols)
  LOOP
    SELECT p.proname     AS attached_fn,
           fn_ns.nspname AS attached_fn_schema,
           p.pronargs    AS attached_fn_nargs,
           t.tgenabled   AS enabled_mode,
           t.tgtype      AS tgtype,
           cardinality(t.tgattr) AS tgattr_len,
           COALESCE((
             SELECT array_agg(a.attname::TEXT ORDER BY a.attname)
             FROM unnest(t.tgattr) AS col_attnum
             JOIN pg_attribute a
               ON a.attrelid = c.oid
              AND a.attnum = col_attnum
              AND a.attnum > 0
              AND NOT a.attisdropped
           ), ARRAY[]::TEXT[]) AS update_columns
    INTO v_trg_rec
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_proc p ON p.oid = t.tgfoid
    JOIN pg_namespace fn_ns ON fn_ns.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND c.relname = v_tbl_name
      AND t.tgname = v_trg_name
      AND NOT t.tgisinternal;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Required WP-02 trigger % on public.% is missing', v_trg_name, v_tbl_name;
    END IF;
    IF v_trg_rec.attached_fn_schema IS DISTINCT FROM 'public'
       OR v_trg_rec.attached_fn IS DISTINCT FROM v_expected_fn
       OR v_trg_rec.attached_fn_nargs <> 0 THEN
      RAISE EXCEPTION 'Trigger % on public.% is attached to %.%(nargs=%), expected public.%()',
        v_trg_name, v_tbl_name, v_trg_rec.attached_fn_schema, v_trg_rec.attached_fn,
        v_trg_rec.attached_fn_nargs, v_expected_fn;
    END IF;
    IF v_trg_rec.enabled_mode IS DISTINCT FROM 'O' THEN
      RAISE EXCEPTION 'Trigger % on public.% must have tgenabled=''O'' (found %)',
        v_trg_name, v_tbl_name, v_trg_rec.enabled_mode;
    END IF;
    IF (v_trg_rec.tgtype & c_trg_level_mask) <> c_trg_row THEN
      RAISE EXCEPTION 'Trigger % on public.% must be FOR EACH ROW (tgtype=%)',
        v_trg_name, v_tbl_name, v_trg_rec.tgtype;
    END IF;
    IF (v_trg_rec.tgtype & c_trg_timing_mask) <> v_expected_timing THEN
      RAISE EXCEPTION 'Trigger % on public.% has unexpected timing (tgtype=%, timing_bits=%, expected=%)',
        v_trg_name, v_tbl_name, v_trg_rec.tgtype, (v_trg_rec.tgtype & c_trg_timing_mask), v_expected_timing;
    END IF;
    IF (v_trg_rec.tgtype & c_trg_event_mask) <> v_expected_events THEN
      RAISE EXCEPTION 'Trigger % on public.% has unexpected events (tgtype=%, event_bits=%, expected=%)',
        v_trg_name, v_tbl_name, v_trg_rec.tgtype, (v_trg_rec.tgtype & c_trg_event_mask), v_expected_events;
    END IF;
    IF v_trg_rec.tgtype <> (c_trg_row | v_expected_timing | v_expected_events) THEN
      RAISE EXCEPTION 'Trigger % on public.% has unexpected tgtype=% (expected %)',
        v_trg_name, v_tbl_name, v_trg_rec.tgtype, (c_trg_row | v_expected_timing | v_expected_events);
    END IF;
    IF v_trg_rec.tgattr_len <> COALESCE(array_length(v_trg_rec.update_columns, 1), 0) THEN
      RAISE EXCEPTION 'Trigger % on public.% has unresolved or dropped tgattr column reference(s)',
        v_trg_name, v_tbl_name;
    END IF;
    IF v_trg_rec.update_columns IS DISTINCT FROM v_expected_cols THEN
      RAISE EXCEPTION 'Trigger % on public.% targets columns %, expected %',
        v_trg_name, v_tbl_name, v_trg_rec.update_columns, v_expected_cols;
    END IF;
  END LOOP;
END
$wp02_grants_preflight$;

-- 2. Apply exact minimum WP-02 runtime privileges to `cfms_app` (idempotent)
GRANT SELECT, INSERT, UPDATE ON TABLE public.user_permission_overrides TO cfms_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.user_permission_overrides FROM cfms_app;

GRANT USAGE ON SEQUENCE public.user_permission_overrides_id_seq TO cfms_app;
REVOKE SELECT, UPDATE ON SEQUENCE public.user_permission_overrides_id_seq FROM cfms_app;

GRANT SELECT, INSERT, UPDATE ON TABLE public.user_sessions TO cfms_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.user_sessions FROM cfms_app;

-- 3. Fail-closed postcondition checks (inside transaction before COMMIT)
DO $wp02_grants_postcondition$
DECLARE
  v_owner_name   TEXT;
  v_public_leak  BOOLEAN;
  v_fn_name      TEXT;
  v_fn_rec       RECORD;
BEGIN
  IF (current_database() NOT IN ('cfms_db', 'cfms_test')
      AND current_database() !~ '^cfms_test_template_[0-9a-f]{16}$')
     OR session_user NOT IN ('postgres', 'cfms_schema_owner')
     OR current_user NOT IN ('postgres', 'cfms_schema_owner') THEN
    RAISE EXCEPTION 'Postcondition identity check failed';
  END IF;

  IF NOT has_schema_privilege('cfms_app', 'public', 'USAGE') THEN
    RAISE EXCEPTION 'cfms_app lacks required USAGE privilege on schema public';
  END IF;

  -- Effective privileges on public.user_permission_overrides (includes PUBLIC / role paths)
  IF NOT has_table_privilege('cfms_app', 'public.user_permission_overrides', 'SELECT')
     OR NOT has_table_privilege('cfms_app', 'public.user_permission_overrides', 'INSERT')
     OR NOT has_table_privilege('cfms_app', 'public.user_permission_overrides', 'UPDATE') THEN
    RAISE EXCEPTION 'cfms_app is missing required SELECT/INSERT/UPDATE on public.user_permission_overrides';
  END IF;

  IF has_table_privilege('cfms_app', 'public.user_permission_overrides', 'DELETE')
     OR has_table_privilege('cfms_app', 'public.user_permission_overrides', 'TRUNCATE')
     OR has_table_privilege('cfms_app', 'public.user_permission_overrides', 'REFERENCES')
     OR has_table_privilege('cfms_app', 'public.user_permission_overrides', 'TRIGGER') THEN
    RAISE EXCEPTION 'cfms_app holds forbidden effective privilege(s) on public.user_permission_overrides';
  END IF;

  -- Effective privileges on public.user_permission_overrides_id_seq
  IF NOT has_sequence_privilege('cfms_app', 'public.user_permission_overrides_id_seq', 'USAGE') THEN
    RAISE EXCEPTION 'cfms_app is missing required USAGE on public.user_permission_overrides_id_seq';
  END IF;

  IF has_sequence_privilege('cfms_app', 'public.user_permission_overrides_id_seq', 'SELECT')
     OR has_sequence_privilege('cfms_app', 'public.user_permission_overrides_id_seq', 'UPDATE') THEN
    RAISE EXCEPTION 'cfms_app holds forbidden SELECT/UPDATE on public.user_permission_overrides_id_seq';
  END IF;

  -- Effective privileges on public.user_sessions
  IF NOT has_table_privilege('cfms_app', 'public.user_sessions', 'SELECT')
     OR NOT has_table_privilege('cfms_app', 'public.user_sessions', 'INSERT')
     OR NOT has_table_privilege('cfms_app', 'public.user_sessions', 'UPDATE') THEN
    RAISE EXCEPTION 'cfms_app is missing required SELECT/INSERT/UPDATE on public.user_sessions';
  END IF;

  IF has_table_privilege('cfms_app', 'public.user_sessions', 'DELETE')
     OR has_table_privilege('cfms_app', 'public.user_sessions', 'TRUNCATE')
     OR has_table_privilege('cfms_app', 'public.user_sessions', 'REFERENCES')
     OR has_table_privilege('cfms_app', 'public.user_sessions', 'TRIGGER') THEN
    RAISE EXCEPTION 'cfms_app holds forbidden effective privilege(s) on public.user_sessions';
  END IF;

  -- Confirm zero PUBLIC ACL grants on WP-02 tables/sequence and zero role memberships
  SELECT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE n.nspname = 'public'
      AND c.relname IN ('user_permission_overrides', 'user_permission_overrides_id_seq', 'user_sessions')
      AND acl.grantee = 0
  ) INTO v_public_leak;

  IF v_public_leak THEN
    RAISE EXCEPTION 'Unexpected PUBLIC ACL grant exists on WP-02 table or sequence';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_auth_members m
    JOIN pg_roles r ON r.oid = m.member
    WHERE r.rolname = 'cfms_app'
  ) THEN
    RAISE EXCEPTION 'Role cfms_app gained unexpected role memberships';
  END IF;

  -- Verify prerequisite privileges for remaining SECURITY INVOKER Super Admin triggers
  -- (cfms_guard_tenant_assignment_against_super_admin, cfms_guard_last_active_super_admin)
  -- and re-verify WP-02 trigger function ACL/security-mode postconditions.
  -- Note: PostgreSQL checks function EXECUTE at CREATE TRIGGER time, not at
  -- runtime trigger firing; no cfms_app EXECUTE grant is required.
  IF NOT has_table_privilege('cfms_app', 'public.users', 'SELECT')
     OR NOT has_table_privilege('cfms_app', 'public.users', 'UPDATE')
     OR NOT has_table_privilege('cfms_app', 'public.user_organizations', 'SELECT')
     OR NOT has_table_privilege('cfms_app', 'public.user_roles', 'SELECT') THEN
    RAISE EXCEPTION 'cfms_app lacks prerequisite privileges required by SECURITY INVOKER Super Admin triggers';
  END IF;

  FOREACH v_fn_name IN ARRAY ARRAY[
    'cfms_guard_user_super_admin_isolation',
    'cfms_guard_tenant_assignment_against_super_admin',
    'cfms_guard_last_active_super_admin'
  ] LOOP
    SELECT p.oid,
           pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
           p.prosecdef AS is_security_definer,
           p.proconfig AS fn_config,
           p.proacl AS fn_acl
    INTO v_fn_rec
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = v_fn_name
      AND p.pronargs = 0;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Postcondition trigger function public.%() is missing', v_fn_name;
    END IF;
    IF v_fn_rec.owner_name IS DISTINCT FROM 'cfms_schema_owner' THEN
      RAISE EXCEPTION 'Postcondition ownership mismatch on public.%(): %', v_fn_name, v_fn_rec.owner_name;
    END IF;
    IF v_fn_name = 'cfms_guard_user_super_admin_isolation' THEN
      IF NOT v_fn_rec.is_security_definer
         OR v_fn_rec.fn_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
         OR v_fn_rec.fn_acl IS NULL
         OR NOT pg_catalog.has_function_privilege('cfms_schema_owner', v_fn_rec.oid, 'EXECUTE')
         OR pg_catalog.has_function_privilege('cfms_app', v_fn_rec.oid, 'EXECUTE')
         OR EXISTS (
           SELECT 1
           FROM pg_catalog.aclexplode(v_fn_rec.fn_acl) a
           WHERE a.grantee = 0
         )
         OR EXISTS (
           SELECT 1
           FROM pg_catalog.aclexplode(v_fn_rec.fn_acl) a
           WHERE a.grantee <> 'cfms_schema_owner'::pg_catalog.regrole
         ) THEN
        RAISE EXCEPTION 'Postcondition failed: public.cfms_guard_user_super_admin_isolation() violates SECURITY DEFINER, search_path, or ACL hardening';
      END IF;
    ELSIF v_fn_rec.is_security_definer THEN
      RAISE EXCEPTION 'Postcondition failed: public.%() must remain SECURITY INVOKER (prosecdef = false)', v_fn_name;
    END IF;
  END LOOP;

  -- Re-verify ownership remains cfms_schema_owner (never cfms_app)
  FOREACH v_fn_name IN ARRAY ARRAY['user_permission_overrides', 'user_permission_overrides_id_seq', 'user_sessions'] LOOP
    SELECT pg_get_userbyid(c.relowner)
    INTO v_owner_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = v_fn_name;

    IF v_owner_name IS DISTINCT FROM 'cfms_schema_owner' THEN
      RAISE EXCEPTION 'Postcondition ownership mismatch on public.%: %', v_fn_name, v_owner_name;
    END IF;
  END LOOP;
END
$wp02_grants_postcondition$;

COMMIT;

-- =============================================================================
-- 4. Read-only verification queries (for DBA inspection after COMMIT)
-- =============================================================================

SELECT current_database() AS database_name,
       session_user       AS session_user_name,
       current_user       AS current_user_name;

-- Ownership of WP-02 relations and enum
SELECT c.relname                   AS object_name,
       c.relkind                   AS object_kind,
       pg_get_userbyid(c.relowner) AS object_owner
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN ('user_permission_overrides', 'user_permission_overrides_id_seq', 'user_sessions')
ORDER BY c.relname;

SELECT t.typname                   AS enum_name,
       pg_get_userbyid(t.typowner) AS enum_owner
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE n.nspname = 'public'
  AND t.typname = 'enum_permission_override_effect';

-- Effective privileges for `cfms_app` on WP-02 tables (includes PUBLIC/role paths)
SELECT tbl                                                 AS table_name,
       has_table_privilege('cfms_app', tbl, 'SELECT')     AS can_select,
       has_table_privilege('cfms_app', tbl, 'INSERT')     AS can_insert,
       has_table_privilege('cfms_app', tbl, 'UPDATE')     AS can_update,
       has_table_privilege('cfms_app', tbl, 'DELETE')     AS can_delete,
       has_table_privilege('cfms_app', tbl, 'TRUNCATE')   AS can_truncate,
       has_table_privilege('cfms_app', tbl, 'REFERENCES') AS can_references,
       has_table_privilege('cfms_app', tbl, 'TRIGGER')    AS can_trigger
FROM unnest(ARRAY[
  'public.user_permission_overrides',
  'public.user_sessions'
]) AS tbl;

-- Effective privileges for `cfms_app` on WP-02 sequence
SELECT 'public.user_permission_overrides_id_seq'                                         AS sequence_name,
       has_sequence_privilege('cfms_app', 'public.user_permission_overrides_id_seq', 'USAGE')  AS can_usage,
       has_sequence_privilege('cfms_app', 'public.user_permission_overrides_id_seq', 'SELECT') AS can_select,
       has_sequence_privilege('cfms_app', 'public.user_permission_overrides_id_seq', 'UPDATE') AS can_update;

-- Direct ACL entries vs PUBLIC ACL entries on WP-02 relations
SELECT c.relname AS object_name,
       CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END AS grantee,
       acl.privilege_type,
       acl.is_grantable
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN LATERAL aclexplode(c.relacl) acl
WHERE n.nspname = 'public'
  AND c.relname IN ('user_permission_overrides', 'user_permission_overrides_id_seq', 'user_sessions')
ORDER BY c.relname, grantee, acl.privilege_type;

-- Trigger-function ownership, security mode, search_path, ACL, and diagnostic
-- EXECUTE visibility (PostgreSQL checks EXECUTE at CREATE TRIGGER time).
SELECT p.proname                                                       AS function_name,
       pg_catalog.pg_get_userbyid(p.proowner)                          AS function_owner,
       p.prosecdef                                                     AS is_security_definer,
       NOT p.prosecdef                                                 AS is_security_invoker,
       p.proconfig                                                     AS function_config,
       p.proacl::text                                                  AS function_acl,
       pg_catalog.has_function_privilege('cfms_schema_owner', p.oid, 'EXECUTE') AS schema_owner_can_execute,
       pg_catalog.has_function_privilege('cfms_app', p.oid, 'EXECUTE') AS cfms_app_can_execute
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'cfms_guard_user_super_admin_isolation',
    'cfms_guard_tenant_assignment_against_super_admin',
    'cfms_guard_last_active_super_admin'
  )
  AND p.pronargs = 0
ORDER BY p.proname;
