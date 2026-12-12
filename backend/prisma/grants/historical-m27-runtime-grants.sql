-- =============================================================================
-- CFMS Historical Migration-27 Runtime & Isolated Test Grants (Idempotent)
-- =============================================================================
-- Authoritative Cutoff:
--   Migration 27: `20261117100000_add_notification_outbox_view_permission`
--   Historical Schema Commit: `670bfb7e76367880f4feeaee04c592c3e42eddeb`
--
-- Derived M27 Inventory (31 active tables, 31 sequences, 0 RLS tables/policies,
-- 0 custom SQL functions/triggers):
--   - `cfms_app` (31 tables, 24 writable sequences):
--     * 11 read/write (`SELECT, INSERT, UPDATE`):
--         complaints, sla_rules, notifications, notification_outbox,
--         organizations, org_unit_types, reference_list_items, users,
--         user_organizations, password_reset_tokens, platform_settings
--     *  2 full CRUD (`SELECT, INSERT, UPDATE, DELETE`):
--         roles, user_roles
--     *  2 non-updated mapping (`SELECT, INSERT, DELETE`):
--         role_permissions, user_platform_roles
--     *  9 append-only (`SELECT, INSERT`):
--         complainants, complaint_attachments,
--         complaint_communication_outcomes, complaint_feedback,
--         complaint_status_history, complaint_escalation_events,
--         complaint_sla_history, audit_logs, reference_lists
--     *  7 read-only catalog (`SELECT`):
--         permissions, countries, governorates, districts,
--         workflow_definitions, workflow_states, workflow_transitions
--     * 24 runtime sequences (`USAGE` only); 7 catalog sequences (`REVOKE ALL`).
--   - `cfms_test_admin` (isolated template/clone cleanup role):
--     *  0 privileges on `_prisma_migrations` and `audit_logs`
--     *  5 immutable history tables (`SELECT` only):
--         complaint_status_history, complaint_sla_history, complaint_feedback,
--         complaint_communication_outcomes, complaint_escalation_events
--     * 12 reference/catalog tables (`SELECT` only):
--         countries, governorates, districts, permissions, roles,
--         role_permissions, reference_lists, reference_list_items,
--         workflow_definitions, workflow_states, workflow_transitions,
--         platform_settings
--     * 13 mutable cleanup targets (`SELECT, DELETE` only):
--         organizations, users, user_platform_roles, password_reset_tokens,
--         complainants, complaints, complaint_attachments, sla_rules,
--         org_unit_types, notifications, notification_outbox,
--         user_organizations, user_roles
--     *  0 sequence privileges.
--   - `cfms_test_role_verifier` (only if role exists; required by M27 test
--     `backend/tests/runtimeRoleVerification.test.js`):
--     * `USAGE` on `SCHEMA public` (`WITH GRANT OPTION`)
--     * `SELECT, INSERT, UPDATE` on `public.complaint_sla_history` (`WITH GRANT OPTION`)
--     * `USAGE, SELECT` on `public.complaint_sla_history_id_seq` (`WITH GRANT OPTION`)
--   - Database privileges (`CONNECT`, `TEMPORARY`):
--     * Managed outside this script by `isolatedLifecycle.ts` (revoked on
--       `cfms_test_template_*` templates; granted only on disposable
--       `cfms_test_run_*` clones).
--   - `ALTER DEFAULT PRIVILEGES`: intentionally omitted (frozen M27 snapshot).
--   - `cfms_email_worker`: intentionally omitted (email outbox added post-M27).
-- =============================================================================

BEGIN;

-- 1. Fail-closed preflight checks
DO $m27_grants_preflight$
DECLARE
  v_db                TEXT := current_database();
  v_role_rec          RECORD;
  v_tbl               TEXT;
  v_seq               TEXT;
  v_owner             TEXT;
  v_rls_enabled       BOOLEAN;
  v_force_rls         BOOLEAN;
  v_mig_count         INTEGER;
  v_post27_mig_count  INTEGER;
  v_m27_applied       BOOLEAN;
  v_extra_tbl_count   INTEGER;
  v_extra_seq_count   INTEGER;
  v_rls_policy_count  INTEGER;
  v_custom_trg_count  INTEGER;
  v_custom_fn_count   INTEGER;
  v_expected_tables   TEXT[] := ARRAY[
    'audit_logs',
    'complainants',
    'complaint_attachments',
    'complaint_communication_outcomes',
    'complaint_escalation_events',
    'complaint_feedback',
    'complaint_sla_history',
    'complaint_status_history',
    'complaints',
    'countries',
    'districts',
    'governorates',
    'notification_outbox',
    'notifications',
    'org_unit_types',
    'organizations',
    'password_reset_tokens',
    'permissions',
    'platform_settings',
    'reference_list_items',
    'reference_lists',
    'role_permissions',
    'roles',
    'sla_rules',
    'user_organizations',
    'user_platform_roles',
    'user_roles',
    'users',
    'workflow_definitions',
    'workflow_states',
    'workflow_transitions'
  ];
  v_expected_sequences TEXT[] := ARRAY[
    'audit_logs_id_seq',
    'complainants_id_seq',
    'complaint_attachments_id_seq',
    'complaint_communication_outcomes_id_seq',
    'complaint_escalation_events_id_seq',
    'complaint_feedback_id_seq',
    'complaint_sla_history_id_seq',
    'complaint_status_history_id_seq',
    'complaints_id_seq',
    'countries_id_seq',
    'districts_id_seq',
    'governorates_id_seq',
    'notification_outbox_id_seq',
    'notifications_id_seq',
    'org_unit_types_id_seq',
    'organizations_id_seq',
    'password_reset_tokens_id_seq',
    'permissions_id_seq',
    'platform_settings_id_seq',
    'reference_list_items_id_seq',
    'reference_lists_id_seq',
    'role_permissions_id_seq',
    'roles_id_seq',
    'sla_rules_id_seq',
    'user_organizations_id_seq',
    'user_platform_roles_id_seq',
    'user_roles_id_seq',
    'users_id_seq',
    'workflow_definitions_id_seq',
    'workflow_states_id_seq',
    'workflow_transitions_id_seq'
  ];
BEGIN
  IF v_db !~ '^cfms_test_template_[a-z0-9_]{8,40}$' THEN
    RAISE EXCEPTION 'Refusing historical M27 grants outside isolated template database (got %)', v_db;
  END IF;

  IF session_user = 'cfms_app' OR current_user = 'cfms_app' THEN
    RAISE EXCEPTION 'Historical M27 grants cannot be executed by cfms_app';
  END IF;

  IF session_user NOT IN ('postgres', 'cfms_schema_owner')
     OR current_user NOT IN ('postgres', 'cfms_schema_owner') THEN
    RAISE EXCEPTION 'Unauthorized session/current user (% / %); expected postgres or cfms_schema_owner',
      session_user, current_user;
  END IF;

  -- Verify cfms_schema_owner, cfms_app, and cfms_test_admin attributes and zero memberships
  FOR v_role_rec IN
    SELECT rolname, oid, rolcanlogin, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
    FROM pg_roles
    WHERE rolname IN ('cfms_schema_owner', 'cfms_app', 'cfms_test_admin')
  LOOP
    IF NOT v_role_rec.rolcanlogin
       OR v_role_rec.rolsuper
       OR v_role_rec.rolinherit
       OR v_role_rec.rolcreatedb
       OR v_role_rec.rolcreaterole
       OR v_role_rec.rolreplication
       OR v_role_rec.rolbypassrls THEN
      RAISE EXCEPTION 'Role % violates least-privilege attributes', v_role_rec.rolname;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = v_role_rec.oid) THEN
      RAISE EXCEPTION 'Role % must not hold PostgreSQL role memberships', v_role_rec.rolname;
    END IF;
  END LOOP;

  IF (SELECT COUNT(*) FROM pg_roles WHERE rolname IN ('cfms_schema_owner', 'cfms_app', 'cfms_test_admin')) <> 3 THEN
    RAISE EXCEPTION 'Required roles cfms_schema_owner, cfms_app, or cfms_test_admin are missing';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cfms_test_role_verifier') THEN
    SELECT rolcanlogin, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, oid
    INTO v_role_rec
    FROM pg_roles
    WHERE rolname = 'cfms_test_role_verifier';

    IF NOT v_role_rec.rolcanlogin
       OR v_role_rec.rolsuper
       OR v_role_rec.rolinherit
       OR v_role_rec.rolcreatedb
       OR NOT v_role_rec.rolcreaterole
       OR v_role_rec.rolreplication
       OR v_role_rec.rolbypassrls
       OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = v_role_rec.oid) THEN
      RAISE EXCEPTION 'Role cfms_test_role_verifier violates expected isolated attributes';
    END IF;
  END IF;

  -- Verify exact Migration-27 migration history (27 applied, 0 post-M27)
  IF to_regclass('public._prisma_migrations') IS NULL THEN
    RAISE EXCEPTION 'Required table public._prisma_migrations is missing';
  END IF;

  SELECT
    COUNT(*) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL),
    COUNT(*) FILTER (WHERE migration_name >= '20261125'),
    BOOL_OR(migration_name = '20261117100000_add_notification_outbox_view_permission' AND finished_at IS NOT NULL AND rolled_back_at IS NULL)
  INTO v_mig_count, v_post27_mig_count, v_m27_applied
  FROM public._prisma_migrations;

  IF v_mig_count <> 27 OR COALESCE(v_post27_mig_count, 0) <> 0 OR NOT COALESCE(v_m27_applied, false) THEN
    RAISE EXCEPTION 'Database does not match M27 migration baseline (applied=%, post27=%, m27_present=%)',
      v_mig_count, v_post27_mig_count, v_m27_applied;
  END IF;

  -- Verify exact 31 M27 active tables and ownership
  FOREACH v_tbl IN ARRAY v_expected_tables LOOP
    SELECT pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity
    INTO v_owner, v_rls_enabled, v_force_rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = v_tbl AND c.relkind = 'r';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Expected historical M27 table public.% is missing', v_tbl;
    END IF;
    IF v_owner IS DISTINCT FROM 'cfms_schema_owner' THEN
      RAISE EXCEPTION 'Historical M27 table public.% owner is %, expected cfms_schema_owner', v_tbl, v_owner;
    END IF;
    IF v_rls_enabled OR v_force_rls THEN
      RAISE EXCEPTION 'Historical M27 table public.% unexpectedly has RLS enabled', v_tbl;
    END IF;
  END LOOP;

  SELECT COUNT(*)
  INTO v_extra_tbl_count
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname NOT IN ('_prisma_migrations', '_cfms_template_manifest')
    AND NOT (c.relname = ANY(v_expected_tables));

  IF v_extra_tbl_count <> 0 THEN
    RAISE EXCEPTION 'Detected % unexpected table(s) outside M27 historical inventory', v_extra_tbl_count;
  END IF;

  -- Verify exact 31 M27 sequences and ownership
  FOREACH v_seq IN ARRAY v_expected_sequences LOOP
    SELECT pg_get_userbyid(c.relowner)
    INTO v_owner
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = v_seq AND c.relkind = 'S';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Expected historical M27 sequence public.% is missing', v_seq;
    END IF;
    IF v_owner IS DISTINCT FROM 'cfms_schema_owner' THEN
      RAISE EXCEPTION 'Historical M27 sequence public.% owner is %, expected cfms_schema_owner', v_seq, v_owner;
    END IF;
  END LOOP;

  SELECT COUNT(*)
  INTO v_extra_seq_count
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'S'
    AND NOT (c.relname = ANY(v_expected_sequences));

  IF v_extra_seq_count <> 0 THEN
    RAISE EXCEPTION 'Detected % unexpected sequence(s) outside M27 historical inventory', v_extra_seq_count;
  END IF;

  -- Verify M27 baseline has 0 RLS policies, 0 custom triggers, and 0 custom SQL functions
  SELECT COUNT(*) INTO v_rls_policy_count FROM pg_policies WHERE schemaname = 'public';
  IF v_rls_policy_count <> 0 THEN
    RAISE EXCEPTION 'Expected 0 RLS policies at M27 baseline, found %', v_rls_policy_count;
  END IF;

  SELECT COUNT(*)
  INTO v_custom_trg_count
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND NOT t.tgisinternal;

  IF v_custom_trg_count <> 0 THEN
    RAISE EXCEPTION 'Expected 0 custom triggers at M27 baseline, found %', v_custom_trg_count;
  END IF;

  SELECT COUNT(*)
  INTO v_custom_fn_count
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e');

  IF v_custom_fn_count <> 0 THEN
    RAISE EXCEPTION 'Expected 0 custom SQL functions at M27 baseline, found %', v_custom_fn_count;
  END IF;
END
$m27_grants_preflight$;

-- 2. Schema privileges (explicit separation from database & table privileges)
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM cfms_app, cfms_test_admin;
GRANT USAGE ON SCHEMA public TO cfms_app;
GRANT USAGE ON SCHEMA public TO cfms_test_admin;

-- 3. Revoke PUBLIC defaults across all M27 active tables & Prisma migration metadata
REVOKE ALL ON TABLE
  public.audit_logs,
  public.complainants,
  public.complaint_attachments,
  public.complaint_communication_outcomes,
  public.complaint_escalation_events,
  public.complaint_feedback,
  public.complaint_sla_history,
  public.complaint_status_history,
  public.complaints,
  public.countries,
  public.districts,
  public.governorates,
  public.notification_outbox,
  public.notifications,
  public.org_unit_types,
  public.organizations,
  public.password_reset_tokens,
  public.permissions,
  public.platform_settings,
  public.reference_list_items,
  public.reference_lists,
  public.role_permissions,
  public.roles,
  public.sla_rules,
  public.user_organizations,
  public.user_platform_roles,
  public.user_roles,
  public.users,
  public.workflow_definitions,
  public.workflow_states,
  public.workflow_transitions,
  public._prisma_migrations
FROM PUBLIC;

-- Prisma migration metadata: zero runtime/test-admin access
REVOKE ALL ON TABLE public._prisma_migrations FROM cfms_app, cfms_test_admin;

-- 4. Runtime privileges for `cfms_app` (31 M27 tables)
-- 4a. Read/Write runtime tables (11 tables: SELECT, INSERT, UPDATE)
GRANT SELECT, INSERT, UPDATE ON TABLE
  public.complaints,
  public.sla_rules,
  public.notifications,
  public.notification_outbox,
  public.organizations,
  public.org_unit_types,
  public.reference_list_items,
  public.users,
  public.user_organizations,
  public.password_reset_tokens,
  public.platform_settings
TO cfms_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.complaints,
  public.sla_rules,
  public.notifications,
  public.notification_outbox,
  public.organizations,
  public.org_unit_types,
  public.reference_list_items,
  public.users,
  public.user_organizations,
  public.password_reset_tokens,
  public.platform_settings
FROM cfms_app;

-- 4b. Full CRUD runtime tables (2 tables: SELECT, INSERT, UPDATE, DELETE)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.roles,
  public.user_roles
TO cfms_app;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.roles,
  public.user_roles
FROM cfms_app;

-- 4c. Non-updated mapping runtime tables (2 tables: SELECT, INSERT, DELETE)
GRANT SELECT, INSERT, DELETE ON TABLE
  public.role_permissions,
  public.user_platform_roles
TO cfms_app;
REVOKE UPDATE, TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.role_permissions,
  public.user_platform_roles
FROM cfms_app;

-- 4d. Append-only / insert-only runtime tables (9 tables: SELECT, INSERT)
GRANT SELECT, INSERT ON TABLE
  public.complainants,
  public.complaint_attachments,
  public.complaint_communication_outcomes,
  public.complaint_feedback,
  public.complaint_status_history,
  public.complaint_escalation_events,
  public.complaint_sla_history,
  public.audit_logs,
  public.reference_lists
TO cfms_app;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.complainants,
  public.complaint_attachments,
  public.complaint_communication_outcomes,
  public.complaint_feedback,
  public.complaint_status_history,
  public.complaint_escalation_events,
  public.complaint_sla_history,
  public.audit_logs,
  public.reference_lists
FROM cfms_app;

-- 4e. Read-only system catalog runtime tables (7 tables: SELECT only)
GRANT SELECT ON TABLE
  public.permissions,
  public.countries,
  public.governorates,
  public.districts,
  public.workflow_definitions,
  public.workflow_states,
  public.workflow_transitions
TO cfms_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.permissions,
  public.countries,
  public.governorates,
  public.districts,
  public.workflow_definitions,
  public.workflow_states,
  public.workflow_transitions
FROM cfms_app;

-- 5. Sequence privileges (31 M27 sequences)
REVOKE ALL ON SEQUENCE
  public.audit_logs_id_seq,
  public.complainants_id_seq,
  public.complaint_attachments_id_seq,
  public.complaint_communication_outcomes_id_seq,
  public.complaint_escalation_events_id_seq,
  public.complaint_feedback_id_seq,
  public.complaint_sla_history_id_seq,
  public.complaint_status_history_id_seq,
  public.complaints_id_seq,
  public.countries_id_seq,
  public.districts_id_seq,
  public.governorates_id_seq,
  public.notification_outbox_id_seq,
  public.notifications_id_seq,
  public.org_unit_types_id_seq,
  public.organizations_id_seq,
  public.password_reset_tokens_id_seq,
  public.permissions_id_seq,
  public.platform_settings_id_seq,
  public.reference_list_items_id_seq,
  public.reference_lists_id_seq,
  public.role_permissions_id_seq,
  public.roles_id_seq,
  public.sla_rules_id_seq,
  public.user_organizations_id_seq,
  public.user_platform_roles_id_seq,
  public.user_roles_id_seq,
  public.users_id_seq,
  public.workflow_definitions_id_seq,
  public.workflow_states_id_seq,
  public.workflow_transitions_id_seq
FROM PUBLIC, cfms_test_admin;

-- 5a. 24 writable-table sequences: USAGE only for `cfms_app`
GRANT USAGE ON SEQUENCE
  public.audit_logs_id_seq,
  public.complainants_id_seq,
  public.complaint_attachments_id_seq,
  public.complaint_communication_outcomes_id_seq,
  public.complaint_escalation_events_id_seq,
  public.complaint_feedback_id_seq,
  public.complaint_sla_history_id_seq,
  public.complaint_status_history_id_seq,
  public.complaints_id_seq,
  public.notification_outbox_id_seq,
  public.notifications_id_seq,
  public.org_unit_types_id_seq,
  public.organizations_id_seq,
  public.password_reset_tokens_id_seq,
  public.platform_settings_id_seq,
  public.reference_list_items_id_seq,
  public.reference_lists_id_seq,
  public.role_permissions_id_seq,
  public.roles_id_seq,
  public.sla_rules_id_seq,
  public.user_organizations_id_seq,
  public.user_platform_roles_id_seq,
  public.user_roles_id_seq,
  public.users_id_seq
TO cfms_app;
REVOKE SELECT, UPDATE ON SEQUENCE
  public.audit_logs_id_seq,
  public.complainants_id_seq,
  public.complaint_attachments_id_seq,
  public.complaint_communication_outcomes_id_seq,
  public.complaint_escalation_events_id_seq,
  public.complaint_feedback_id_seq,
  public.complaint_sla_history_id_seq,
  public.complaint_status_history_id_seq,
  public.complaints_id_seq,
  public.notification_outbox_id_seq,
  public.notifications_id_seq,
  public.org_unit_types_id_seq,
  public.organizations_id_seq,
  public.password_reset_tokens_id_seq,
  public.platform_settings_id_seq,
  public.reference_list_items_id_seq,
  public.reference_lists_id_seq,
  public.role_permissions_id_seq,
  public.roles_id_seq,
  public.sla_rules_id_seq,
  public.user_organizations_id_seq,
  public.user_platform_roles_id_seq,
  public.user_roles_id_seq,
  public.users_id_seq
FROM cfms_app;

-- 5b. 7 read-only catalog sequences: zero access for `cfms_app`
REVOKE ALL ON SEQUENCE
  public.countries_id_seq,
  public.districts_id_seq,
  public.governorates_id_seq,
  public.permissions_id_seq,
  public.workflow_definitions_id_seq,
  public.workflow_states_id_seq,
  public.workflow_transitions_id_seq
FROM cfms_app;

-- 6. Isolated cleanup role privileges for `cfms_test_admin` (31 M27 tables)
-- 6a. Metadata & audit_logs: zero privileges
REVOKE ALL ON TABLE public._prisma_migrations, public.audit_logs FROM cfms_test_admin;

-- 6b. Immutable history logs (5 tables: SELECT only)
REVOKE ALL ON TABLE
  public.complaint_status_history,
  public.complaint_sla_history,
  public.complaint_feedback,
  public.complaint_communication_outcomes,
  public.complaint_escalation_events
FROM cfms_test_admin;
GRANT SELECT ON TABLE
  public.complaint_status_history,
  public.complaint_sla_history,
  public.complaint_feedback,
  public.complaint_communication_outcomes,
  public.complaint_escalation_events
TO cfms_test_admin;

-- 6c. Reference / catalog tables (12 tables: SELECT only)
REVOKE ALL ON TABLE
  public.countries,
  public.governorates,
  public.districts,
  public.permissions,
  public.roles,
  public.role_permissions,
  public.reference_lists,
  public.reference_list_items,
  public.workflow_definitions,
  public.workflow_states,
  public.workflow_transitions,
  public.platform_settings
FROM cfms_test_admin;
GRANT SELECT ON TABLE
  public.countries,
  public.governorates,
  public.districts,
  public.permissions,
  public.roles,
  public.role_permissions,
  public.reference_lists,
  public.reference_list_items,
  public.workflow_definitions,
  public.workflow_states,
  public.workflow_transitions,
  public.platform_settings
TO cfms_test_admin;

-- 6d. Mutable test-cleanup targets (13 tables: SELECT, DELETE only)
REVOKE ALL ON TABLE
  public.organizations,
  public.users,
  public.user_platform_roles,
  public.password_reset_tokens,
  public.complainants,
  public.complaints,
  public.complaint_attachments,
  public.sla_rules,
  public.org_unit_types,
  public.notifications,
  public.notification_outbox,
  public.user_organizations,
  public.user_roles
FROM cfms_test_admin;
GRANT SELECT, DELETE ON TABLE
  public.organizations,
  public.users,
  public.user_platform_roles,
  public.password_reset_tokens,
  public.complainants,
  public.complaints,
  public.complaint_attachments,
  public.sla_rules,
  public.org_unit_types,
  public.notifications,
  public.notification_outbox,
  public.user_organizations,
  public.user_roles
TO cfms_test_admin;

-- 7. Conditional manifest table protection (idempotent re-runs) & M27 role-verifier grants
DO $m27_conditional_grants$
BEGIN
  IF to_regclass('public._cfms_template_manifest') IS NOT NULL THEN
    REVOKE ALL ON TABLE public._cfms_template_manifest FROM PUBLIC, cfms_app, cfms_test_admin;
  END IF;

  -- Strictly required by M27 integration test `backend/tests/runtimeRoleVerification.test.js`
  -- when executed in isolated clone mode (`CFMS_TEST_ROLE_VERIFIER_DATABASE_URL`).
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cfms_test_role_verifier') THEN
    REVOKE ALL ON SCHEMA public FROM cfms_test_role_verifier;
    GRANT USAGE ON SCHEMA public TO cfms_test_role_verifier WITH GRANT OPTION;

    REVOKE ALL ON TABLE public.complaint_sla_history FROM cfms_test_role_verifier;
    GRANT SELECT, INSERT, UPDATE ON TABLE public.complaint_sla_history TO cfms_test_role_verifier WITH GRANT OPTION;

    REVOKE ALL ON SEQUENCE public.complaint_sla_history_id_seq FROM cfms_test_role_verifier;
    GRANT USAGE, SELECT ON SEQUENCE public.complaint_sla_history_id_seq TO cfms_test_role_verifier WITH GRANT OPTION;
  END IF;
END
$m27_conditional_grants$;

-- 8. Fail-closed postcondition checks (inside transaction before COMMIT)
DO $m27_grants_postcondition$
DECLARE
  v_tbl             TEXT;
  v_seq             TEXT;
  v_public_leak     BOOLEAN;
  v_grant_opt_leak  BOOLEAN;
  v_rw_tables       TEXT[] := ARRAY[
    'complaints', 'sla_rules', 'notifications', 'notification_outbox',
    'organizations', 'org_unit_types', 'reference_list_items', 'users',
    'user_organizations', 'password_reset_tokens', 'platform_settings'
  ];
  v_crud_tables     TEXT[] := ARRAY['roles', 'user_roles'];
  v_map_tables      TEXT[] := ARRAY['role_permissions', 'user_platform_roles'];
  v_append_tables   TEXT[] := ARRAY[
    'complainants', 'complaint_attachments', 'complaint_communication_outcomes',
    'complaint_feedback', 'complaint_status_history', 'complaint_escalation_events',
    'complaint_sla_history', 'audit_logs', 'reference_lists'
  ];
  v_catalog_tables  TEXT[] := ARRAY[
    'permissions', 'countries', 'governorates', 'districts',
    'workflow_definitions', 'workflow_states', 'workflow_transitions'
  ];
  v_admin_ro_tables TEXT[] := ARRAY[
    'complaint_status_history', 'complaint_sla_history', 'complaint_feedback',
    'complaint_communication_outcomes', 'complaint_escalation_events',
    'countries', 'governorates', 'districts', 'permissions', 'roles',
    'role_permissions', 'reference_lists', 'reference_list_items',
    'workflow_definitions', 'workflow_states', 'workflow_transitions',
    'platform_settings'
  ];
  v_admin_del_tables TEXT[] := ARRAY[
    'organizations', 'users', 'user_platform_roles', 'password_reset_tokens',
    'complainants', 'complaints', 'complaint_attachments', 'sla_rules',
    'org_unit_types', 'notifications', 'notification_outbox',
    'user_organizations', 'user_roles'
  ];
  v_writable_seqs   TEXT[] := ARRAY[
    'audit_logs_id_seq', 'complainants_id_seq', 'complaint_attachments_id_seq',
    'complaint_communication_outcomes_id_seq', 'complaint_escalation_events_id_seq',
    'complaint_feedback_id_seq', 'complaint_sla_history_id_seq',
    'complaint_status_history_id_seq', 'complaints_id_seq', 'notification_outbox_id_seq',
    'notifications_id_seq', 'org_unit_types_id_seq', 'organizations_id_seq',
    'password_reset_tokens_id_seq', 'platform_settings_id_seq',
    'reference_list_items_id_seq', 'reference_lists_id_seq', 'role_permissions_id_seq',
    'roles_id_seq', 'sla_rules_id_seq', 'user_organizations_id_seq',
    'user_platform_roles_id_seq', 'user_roles_id_seq', 'users_id_seq'
  ];
  v_catalog_seqs    TEXT[] := ARRAY[
    'countries_id_seq', 'districts_id_seq', 'governorates_id_seq',
    'permissions_id_seq', 'workflow_definitions_id_seq',
    'workflow_states_id_seq', 'workflow_transitions_id_seq'
  ];
BEGIN
  IF NOT has_schema_privilege('cfms_app', 'public', 'USAGE')
     OR has_schema_privilege('cfms_app', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'cfms_app schema privileges invalid';
  END IF;

  IF NOT has_schema_privilege('cfms_test_admin', 'public', 'USAGE')
     OR has_schema_privilege('cfms_test_admin', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'cfms_test_admin schema privileges invalid';
  END IF;

  IF has_table_privilege('cfms_app', 'public._prisma_migrations', 'SELECT')
     OR has_table_privilege('cfms_test_admin', 'public._prisma_migrations', 'SELECT') THEN
    RAISE EXCEPTION '_prisma_migrations must not be readable by cfms_app or cfms_test_admin';
  END IF;

  -- Verify cfms_app table groups
  FOREACH v_tbl IN ARRAY v_rw_tables LOOP
    IF NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'SELECT')
       OR NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'INSERT')
       OR NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'UPDATE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'DELETE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'TRUNCATE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'REFERENCES')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'TRIGGER') THEN
      RAISE EXCEPTION 'cfms_app read/write privilege check failed on public.%', v_tbl;
    END IF;
  END LOOP;

  FOREACH v_tbl IN ARRAY v_crud_tables LOOP
    IF NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'SELECT')
       OR NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'INSERT')
       OR NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'UPDATE')
       OR NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'DELETE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'TRUNCATE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'REFERENCES')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'TRIGGER') THEN
      RAISE EXCEPTION 'cfms_app CRUD privilege check failed on public.%', v_tbl;
    END IF;
  END LOOP;

  FOREACH v_tbl IN ARRAY v_map_tables LOOP
    IF NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'SELECT')
       OR NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'INSERT')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'UPDATE')
       OR NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'DELETE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'TRUNCATE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'REFERENCES')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'TRIGGER') THEN
      RAISE EXCEPTION 'cfms_app mapping privilege check failed on public.%', v_tbl;
    END IF;
  END LOOP;

  FOREACH v_tbl IN ARRAY v_append_tables LOOP
    IF NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'SELECT')
       OR NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'INSERT')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'UPDATE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'DELETE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'TRUNCATE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'REFERENCES')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'TRIGGER') THEN
      RAISE EXCEPTION 'cfms_app append-only privilege check failed on public.%', v_tbl;
    END IF;
  END LOOP;

  FOREACH v_tbl IN ARRAY v_catalog_tables LOOP
    IF NOT has_table_privilege('cfms_app', 'public.' || v_tbl, 'SELECT')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'INSERT')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'UPDATE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'DELETE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'TRUNCATE')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'REFERENCES')
       OR has_table_privilege('cfms_app', 'public.' || v_tbl, 'TRIGGER') THEN
      RAISE EXCEPTION 'cfms_app catalog read-only privilege check failed on public.%', v_tbl;
    END IF;
  END LOOP;

  -- Verify cfms_app sequence privileges
  FOREACH v_seq IN ARRAY v_writable_seqs LOOP
    IF NOT has_sequence_privilege('cfms_app', 'public.' || v_seq, 'USAGE')
       OR has_sequence_privilege('cfms_app', 'public.' || v_seq, 'SELECT')
       OR has_sequence_privilege('cfms_app', 'public.' || v_seq, 'UPDATE') THEN
      RAISE EXCEPTION 'cfms_app writable sequence privilege check failed on public.%', v_seq;
    END IF;
  END LOOP;

  FOREACH v_seq IN ARRAY v_catalog_seqs LOOP
    IF has_sequence_privilege('cfms_app', 'public.' || v_seq, 'USAGE')
       OR has_sequence_privilege('cfms_app', 'public.' || v_seq, 'SELECT')
       OR has_sequence_privilege('cfms_app', 'public.' || v_seq, 'UPDATE') THEN
      RAISE EXCEPTION 'cfms_app catalog sequence privilege leak on public.%', v_seq;
    END IF;
  END LOOP;

  -- Verify cfms_test_admin table & sequence privileges
  IF has_table_privilege('cfms_test_admin', 'public.audit_logs', 'SELECT')
     OR has_table_privilege('cfms_test_admin', 'public.audit_logs', 'INSERT')
     OR has_table_privilege('cfms_test_admin', 'public.audit_logs', 'UPDATE')
     OR has_table_privilege('cfms_test_admin', 'public.audit_logs', 'DELETE') THEN
    RAISE EXCEPTION 'cfms_test_admin must have zero privileges on public.audit_logs';
  END IF;

  FOREACH v_tbl IN ARRAY v_admin_ro_tables LOOP
    IF NOT has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'SELECT')
       OR has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'INSERT')
       OR has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'UPDATE')
       OR has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'DELETE')
       OR has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'TRUNCATE')
       OR has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'REFERENCES')
       OR has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'TRIGGER') THEN
      RAISE EXCEPTION 'cfms_test_admin read-only privilege check failed on public.%', v_tbl;
    END IF;
  END LOOP;

  FOREACH v_tbl IN ARRAY v_admin_del_tables LOOP
    IF NOT has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'SELECT')
       OR has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'INSERT')
       OR has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'UPDATE')
       OR NOT has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'DELETE')
       OR has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'TRUNCATE')
       OR has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'REFERENCES')
       OR has_table_privilege('cfms_test_admin', 'public.' || v_tbl, 'TRIGGER') THEN
      RAISE EXCEPTION 'cfms_test_admin cleanup privilege check failed on public.%', v_tbl;
    END IF;
  END LOOP;

  FOREACH v_seq IN ARRAY (v_writable_seqs || v_catalog_seqs) LOOP
    IF has_sequence_privilege('cfms_test_admin', 'public.' || v_seq, 'USAGE')
       OR has_sequence_privilege('cfms_test_admin', 'public.' || v_seq, 'SELECT')
       OR has_sequence_privilege('cfms_test_admin', 'public.' || v_seq, 'UPDATE') THEN
      RAISE EXCEPTION 'cfms_test_admin sequence privilege leak on public.%', v_seq;
    END IF;
  END LOOP;

  -- Verify zero PUBLIC ACL grants and zero WITH GRANT OPTION on cfms_app / cfms_test_admin
  SELECT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'S')
      AND acl.grantee = 0
  ) INTO v_public_leak;

  IF v_public_leak THEN
    RAISE EXCEPTION 'Unexpected PUBLIC ACL grant exists on M27 table or sequence';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) acl
    JOIN pg_roles r ON r.oid = acl.grantee
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'S')
      AND r.rolname IN ('cfms_app', 'cfms_test_admin')
      AND acl.is_grantable
  ) INTO v_grant_opt_leak;

  IF v_grant_opt_leak THEN
    RAISE EXCEPTION 'Unexpected WITH GRANT OPTION privilege granted to cfms_app or cfms_test_admin';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cfms_test_role_verifier') THEN
    IF NOT has_schema_privilege('cfms_test_role_verifier', 'public', 'USAGE WITH GRANT OPTION')
       OR has_schema_privilege('cfms_test_role_verifier', 'public', 'CREATE') THEN
      RAISE EXCEPTION 'cfms_test_role_verifier schema privileges invalid';
    END IF;

    IF NOT has_table_privilege('cfms_test_role_verifier', 'public.complaint_sla_history', 'SELECT WITH GRANT OPTION')
       OR NOT has_table_privilege('cfms_test_role_verifier', 'public.complaint_sla_history', 'INSERT WITH GRANT OPTION')
       OR NOT has_table_privilege('cfms_test_role_verifier', 'public.complaint_sla_history', 'UPDATE WITH GRANT OPTION')
       OR has_table_privilege('cfms_test_role_verifier', 'public.complaint_sla_history', 'DELETE') THEN
      RAISE EXCEPTION 'cfms_test_role_verifier table privileges on complaint_sla_history invalid';
    END IF;

    IF NOT has_sequence_privilege('cfms_test_role_verifier', 'public.complaint_sla_history_id_seq', 'USAGE WITH GRANT OPTION')
       OR NOT has_sequence_privilege('cfms_test_role_verifier', 'public.complaint_sla_history_id_seq', 'SELECT WITH GRANT OPTION')
       OR has_sequence_privilege('cfms_test_role_verifier', 'public.complaint_sla_history_id_seq', 'UPDATE') THEN
      RAISE EXCEPTION 'cfms_test_role_verifier sequence privileges on complaint_sla_history_id_seq invalid';
    END IF;

    FOREACH v_tbl IN ARRAY (v_rw_tables || v_crud_tables || v_map_tables || v_append_tables || v_catalog_tables) LOOP
      IF v_tbl <> 'complaint_sla_history'
         AND (
           has_table_privilege('cfms_test_role_verifier', 'public.' || v_tbl, 'SELECT')
           OR has_table_privilege('cfms_test_role_verifier', 'public.' || v_tbl, 'INSERT')
           OR has_table_privilege('cfms_test_role_verifier', 'public.' || v_tbl, 'UPDATE')
           OR has_table_privilege('cfms_test_role_verifier', 'public.' || v_tbl, 'DELETE')
         ) THEN
        RAISE EXCEPTION 'cfms_test_role_verifier holds unexpected privilege on public.%', v_tbl;
      END IF;
    END LOOP;
  END IF;
END
$m27_grants_postcondition$;

COMMIT;
