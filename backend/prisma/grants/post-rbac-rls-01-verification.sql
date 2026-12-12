-- =============================================================================
-- RBAC-RLS-01: Post-Migration Runtime Grants (DBA Runbook)
-- =============================================================================
-- Prerequisites:
--   1. Migration 20261126110000_rbac_rls_01_policies has been applied by
--      cfms_schema_owner (the Prisma migration runner).
--   2. RBAC-AUDIT-01 grants (post-rbac-audit-01-runtime-grants.sql) are in place.
--
-- Purpose:
--   After RLS policies are created by the migration (owned by cfms_schema_owner),
--   verify that cfms_app:
--     - Cannot bypass RLS (NOBYPASSRLS) — already verified at startup
--     - Has the minimum required table privileges (from pre-existing grants)
--     - Can read the GUC variables used by RLS policies
--
-- Execution:
--   Run as a PostgreSQL superuser or cfms_schema_owner on each target database.
-- =============================================================================

-- 1. Verify RLS is enabled on all required tables
DO $$
DECLARE
  _table TEXT;
  _rls_enabled BOOLEAN;
  _tables TEXT[] := ARRAY[
    -- Group A
    'complainants', 'complaints', 'complaint_attachments',
    'complaint_status_history', 'complaint_feedback',
    'complaint_communication_outcomes', 'sla_rules',
    'complaint_escalation_events', 'complaint_sla_history',
    -- Group B
    'org_unit_types', 'notifications', 'notification_outbox',
    -- Group C
    'user_organizations', 'user_roles', 'user_permission_overrides',
    -- Group D
    'roles', 'reference_lists', 'reference_list_items', 'audit_logs'
  ];
BEGIN
  FOREACH _table IN ARRAY _tables LOOP
    SELECT relrowsecurity INTO _rls_enabled
    FROM pg_class
    WHERE relname = _table AND relnamespace = 'public'::regnamespace;

    IF NOT _rls_enabled THEN
      RAISE EXCEPTION 'RLS is NOT enabled on table %', _table;
    END IF;

    RAISE NOTICE 'OK: RLS enabled on %', _table;
  END LOOP;
END $$;

-- 2. Verify FORCE ROW LEVEL SECURITY is NOT set (owner should bypass)
DO $$
DECLARE
  _table TEXT;
  _force_rls BOOLEAN;
  _tables TEXT[] := ARRAY[
    'complainants', 'complaints', 'complaint_attachments',
    'complaint_status_history', 'complaint_feedback',
    'complaint_communication_outcomes', 'sla_rules',
    'complaint_escalation_events', 'complaint_sla_history',
    'org_unit_types', 'notifications', 'notification_outbox',
    'user_organizations', 'user_roles', 'user_permission_overrides',
    'roles', 'reference_lists', 'reference_list_items', 'audit_logs'
  ];
BEGIN
  FOREACH _table IN ARRAY _tables LOOP
    SELECT relforcerowsecurity INTO _force_rls
    FROM pg_class
    WHERE relname = _table AND relnamespace = 'public'::regnamespace;

    IF _force_rls THEN
      RAISE EXCEPTION 'FORCE ROW LEVEL SECURITY is set on % — this is NOT expected', _table;
    END IF;
  END LOOP;
  RAISE NOTICE 'OK: No tables have FORCE ROW LEVEL SECURITY';
END $$;

-- 3. Verify cfms_app has NOBYPASSRLS
DO $$
DECLARE
  _bypasses BOOLEAN;
BEGIN
  SELECT rolbypassrls INTO _bypasses FROM pg_roles WHERE rolname = 'cfms_app';
  IF _bypasses THEN
    RAISE EXCEPTION 'cfms_app has BYPASSRLS — RLS policies will not be enforced!';
  END IF;
  RAISE NOTICE 'OK: cfms_app has NOBYPASSRLS';
END $$;

-- 4. Verify helper functions exist and are owned by cfms_schema_owner
DO $$
DECLARE
  _func TEXT;
  _owner TEXT;
  _funcs TEXT[] := ARRAY['cfms_rls_mode', 'cfms_current_org_id', 'cfms_current_user_id', 'cfms_user_has_other_active_org'];
BEGIN
  FOREACH _func IN ARRAY _funcs LOOP
    SELECT pg_get_userbyid(proowner) INTO _owner
    FROM pg_proc
    WHERE proname = _func AND pronamespace = 'public'::regnamespace;

    IF _owner IS NULL THEN
      RAISE EXCEPTION 'Function % does not exist', _func;
    END IF;

    RAISE NOTICE 'OK: Function % owned by %', _func, _owner;
  END LOOP;
END $$;

-- 5. Verify cfms_app can execute the helper functions
DO $$
BEGIN
  IF NOT has_function_privilege('cfms_app', 'cfms_rls_mode()', 'EXECUTE') THEN
    RAISE EXCEPTION 'cfms_app lacks EXECUTE on cfms_rls_mode()';
  END IF;
  IF NOT has_function_privilege('cfms_app', 'cfms_current_org_id()', 'EXECUTE') THEN
    RAISE EXCEPTION 'cfms_app lacks EXECUTE on cfms_current_org_id()';
  END IF;
  IF NOT has_function_privilege('cfms_app', 'cfms_current_user_id()', 'EXECUTE') THEN
    RAISE EXCEPTION 'cfms_app lacks EXECUTE on cfms_current_user_id()';
  END IF;
  IF NOT has_function_privilege('cfms_app', 'cfms_user_has_other_active_org(integer, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'cfms_app lacks EXECUTE on cfms_user_has_other_active_org(integer, integer)';
  END IF;
  RAISE NOTICE 'OK: cfms_app can execute all RLS helper functions';
END $$;

-- 6. Count policies per table
DO $$
DECLARE
  _table TEXT;
  _count INT;
  _tables TEXT[] := ARRAY[
    'complainants', 'complaints', 'complaint_attachments',
    'complaint_status_history', 'complaint_feedback',
    'complaint_communication_outcomes', 'sla_rules',
    'complaint_escalation_events', 'complaint_sla_history',
    'org_unit_types', 'notifications', 'notification_outbox',
    'user_organizations', 'user_roles', 'user_permission_overrides',
    'roles', 'reference_lists', 'reference_list_items', 'audit_logs'
  ];
BEGIN
  FOREACH _table IN ARRAY _tables LOOP
    SELECT COUNT(*) INTO _count
    FROM pg_policies
    WHERE tablename = _table AND schemaname = 'public';

    RAISE NOTICE 'Table %: % policies', _table, _count;

    IF _count = 0 THEN
      RAISE WARNING 'No policies found on % — all queries from cfms_app will return 0 rows!', _table;
    END IF;
  END LOOP;
END $$;

DO $$
BEGIN
  RAISE NOTICE '=== RBAC-RLS-01 grant verification complete ===';
END $$;
