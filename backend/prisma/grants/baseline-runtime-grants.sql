-- =============================================================================
-- CFMS Baseline Runtime + Isolated Test Cleanup Grants (Idempotent)
-- =============================================================================
-- Purpose:
--   Encode the baseline runtime privilege matrix for `cfms_app` (aligned with
--   the post-RBAC-RLS-02 schema), withholding `approval_requests` and
--   `impersonation_sessions` and their sequences until the fail-closed M34 gate
--   succeeds. Also encode the isolated per-table cleanup matrix for
--   `cfms_test_admin` and scoped `WITH GRANT OPTION` privileges for
--   `cfms_test_role_verifier` ONLY inside `cfms_test_template_*` databases.
--
-- Execution policy:
--   - Must be executed by `cfms_schema_owner` (or container DBA where authorized)
--     ONLY on `cfms_db`, `cfms_test`, or `^cfms_test_template_[a-z0-9_]+$`.
--   - `cfms_test_admin` and `cfms_test_role_verifier` grants are STRICTLY skipped
--     outside `^cfms_test_template_[a-z0-9_]+$`.
-- =============================================================================

BEGIN;

DO $baseline_grants_preflight$
DECLARE
  v_db TEXT := current_database();
  v_app_role RECORD;
  v_tbl TEXT;
  v_expected_tables TEXT[] := ARRAY[
    'complainants', 'complaint_attachments', 'complaint_status_history',
    'complaint_feedback', 'complaint_communication_outcomes', 'sla_rules',
    'complaint_escalation_events', 'complaint_sla_history', 'audit_logs',
    'notifications', 'notification_outbox', 'complaints', 'countries',
    'districts', 'governorates', 'org_unit_types', 'organizations',
    'permissions', 'reference_list_items', 'reference_lists',
    'role_permissions', 'roles', 'user_organizations', 'user_roles',
    'user_permission_overrides', 'user_sessions', 'user_platform_roles',
    'platform_settings', 'password_reset_tokens', 'users',
    'workflow_definitions', 'workflow_states', 'workflow_transitions',
    'approval_requests', 'impersonation_sessions'
  ];
BEGIN
  IF NOT (v_db IN ('cfms_db', 'cfms_test') OR v_db ~ '^cfms_test_template_[a-z0-9_]+$') THEN
    RAISE EXCEPTION 'Refusing baseline grants on unapproved database: %', v_db;
  END IF;

  IF session_user = 'cfms_app' OR current_user = 'cfms_app' THEN
    RAISE EXCEPTION 'Baseline grants cannot be executed by cfms_app';
  END IF;

  SELECT rolcanlogin, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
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
    RAISE EXCEPTION 'Role cfms_app violates least-privilege attributes';
  END IF;

  FOREACH v_tbl IN ARRAY v_expected_tables LOOP
    IF to_regclass('public.' || quote_ident(v_tbl)) IS NULL THEN
      RAISE EXCEPTION 'Expected active table public.% is missing before grant application', v_tbl;
    END IF;
  END LOOP;
END
$baseline_grants_preflight$;

-- Schema baseline
GRANT USAGE ON SCHEMA public TO cfms_app;

-- Revoke PUBLIC baseline table/sequence defaults on active objects
REVOKE ALL ON TABLE
  public.complainants, public.complaint_attachments, public.complaint_status_history,
  public.complaint_feedback, public.complaint_communication_outcomes, public.sla_rules,
  public.complaint_escalation_events, public.complaint_sla_history, public.audit_logs,
  public.notifications, public.notification_outbox, public.complaints,
  public.countries, public.districts, public.governorates, public.org_unit_types,
  public.organizations, public.permissions, public.reference_list_items,
  public.reference_lists, public.role_permissions, public.roles,
  public.user_organizations, public.user_roles, public.user_permission_overrides,
  public.user_sessions, public.user_platform_roles, public.platform_settings,
  public.password_reset_tokens, public.users, public.workflow_definitions,
  public.workflow_states, public.workflow_transitions,
  public.approval_requests, public.impersonation_sessions,
  public._prisma_migrations
FROM PUBLIC;

-- Prisma migration metadata: zero runtime access
REVOKE ALL ON TABLE public._prisma_migrations FROM cfms_app;

-- RBAC-RLS-02 objects stay inaccessible until their exact policies, owners,
-- RLS state, and integrity triggers pass the post-M34 grant gate.
REVOKE ALL ON TABLE public.approval_requests, public.impersonation_sessions FROM cfms_app;
REVOKE ALL ON SEQUENCE
  public.approval_requests_id_seq,
  public.impersonation_sessions_id_seq
FROM PUBLIC, cfms_app;

-- Read/Write runtime tables (`S, I, U`)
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
  public.user_permission_overrides,
  public.user_sessions,
  public.password_reset_tokens,
  public.platform_settings
TO cfms_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.complaints, public.sla_rules, public.notifications, public.notification_outbox,
  public.organizations, public.org_unit_types, public.reference_list_items,
  public.users, public.user_organizations, public.user_permission_overrides,
  public.user_sessions, public.password_reset_tokens, public.platform_settings
FROM cfms_app;

-- Full CRUD runtime tables (`S, I, U, D`)
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.roles,
  public.user_roles
TO cfms_app;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.roles, public.user_roles
FROM cfms_app;

-- Non-updated mapping runtime tables (`S, I, D`)
GRANT SELECT, INSERT, DELETE ON TABLE
  public.role_permissions,
  public.user_platform_roles
TO cfms_app;
REVOKE UPDATE, TRUNCATE, REFERENCES, TRIGGER ON TABLE
  public.role_permissions, public.user_platform_roles
FROM cfms_app;

-- Append-only / insert-only runtime tables (`S, I`)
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
  public.complainants, public.complaint_attachments,
  public.complaint_communication_outcomes, public.complaint_feedback,
  public.complaint_status_history, public.complaint_escalation_events,
  public.complaint_sla_history, public.audit_logs, public.reference_lists
FROM cfms_app;

-- Read-only system catalog runtime tables (`S` only)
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
  public.permissions, public.countries, public.governorates, public.districts,
  public.workflow_definitions, public.workflow_states, public.workflow_transitions
FROM cfms_app;

-- Baseline runtime sequences receive USAGE only (7 catalog sequences keep zero grants;
-- user_sessions uses UUID PK; the two M34 sequences remain withheld until the post-M34 gate).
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
  public.user_permission_overrides_id_seq,
  public.users_id_seq
TO cfms_app;

REVOKE SELECT, UPDATE ON SEQUENCE
  public.audit_logs_id_seq, public.complainants_id_seq,
  public.complaint_attachments_id_seq, public.complaint_communication_outcomes_id_seq,
  public.complaint_escalation_events_id_seq, public.complaint_feedback_id_seq,
  public.complaint_sla_history_id_seq, public.complaint_status_history_id_seq,
  public.complaints_id_seq,
  public.notification_outbox_id_seq, public.notifications_id_seq,
  public.org_unit_types_id_seq, public.organizations_id_seq,
  public.password_reset_tokens_id_seq, public.platform_settings_id_seq,
  public.reference_list_items_id_seq, public.reference_lists_id_seq,
  public.role_permissions_id_seq, public.roles_id_seq, public.sla_rules_id_seq,
  public.user_organizations_id_seq, public.user_platform_roles_id_seq,
  public.user_roles_id_seq, public.user_permission_overrides_id_seq, public.users_id_seq
FROM cfms_app;

REVOKE ALL ON SEQUENCE
  public.countries_id_seq,
  public.districts_id_seq,
  public.governorates_id_seq,
  public.permissions_id_seq,
  public.workflow_definitions_id_seq,
  public.workflow_states_id_seq,
  public.workflow_transitions_id_seq
FROM PUBLIC, cfms_app;

-- Future tables and sequences receive no runtime privileges by default. New
-- objects, including any recreated M34 object, require an explicit reviewed grant.
ALTER DEFAULT PRIVILEGES FOR ROLE cfms_schema_owner
IN SCHEMA public
REVOKE ALL ON TABLES FROM cfms_app;
ALTER DEFAULT PRIVILEGES FOR ROLE cfms_schema_owner
IN SCHEMA public
REVOKE ALL ON SEQUENCES FROM cfms_app;

-- =============================================================================
-- Isolated Template-Only Test-Admin & Role-Verifier Privileges
-- Never executed on cfms_db or static cfms_test.
-- =============================================================================
DO $isolated_test_role_grants$
BEGIN
  IF current_database() ~ '^cfms_test_template_[a-z0-9_]+$' THEN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cfms_test_admin') THEN
      GRANT USAGE ON SCHEMA public TO cfms_test_admin;

      -- 1. Metadata & audit_logs: zero privileges for cfms_test_admin (append-only & migration-private)
      REVOKE ALL ON TABLE public._prisma_migrations, public.audit_logs FROM cfms_test_admin;

      -- 2. Immutable history & 4-eyes / operational logs: SELECT only (NO UPDATE, NO DELETE)
      REVOKE ALL ON TABLE
        public.complaint_status_history,
        public.complaint_sla_history,
        public.complaint_feedback,
        public.complaint_communication_outcomes,
        public.complaint_escalation_events,
        public.approval_requests,
        public.impersonation_sessions
      FROM cfms_test_admin;
      GRANT SELECT ON TABLE
        public.complaint_status_history,
        public.complaint_sla_history,
        public.complaint_feedback,
        public.complaint_communication_outcomes,
        public.complaint_escalation_events
      TO cfms_test_admin;

      -- 3. Reference / catalog tables: SELECT only (read verification, no catalog mutation)
      REVOKE ALL ON TABLE
        public.countries, public.governorates, public.districts,
        public.permissions, public.roles, public.role_permissions,
        public.reference_lists, public.reference_list_items,
        public.workflow_definitions, public.workflow_states, public.workflow_transitions,
        public.platform_settings
      FROM cfms_test_admin;
      GRANT SELECT ON TABLE
        public.countries, public.governorates, public.districts,
        public.permissions, public.roles, public.role_permissions,
        public.reference_lists, public.reference_list_items,
        public.workflow_definitions, public.workflow_states, public.workflow_transitions,
        public.platform_settings
      TO cfms_test_admin;

      -- 4. Mutable entity cleanup targets (`SELECT, DELETE` only; Group A/B/C stay RLS-protected under NOBYPASSRLS)
      REVOKE ALL ON TABLE
        public.organizations,
        public.users,
        public.user_platform_roles,
        public.user_sessions,
        public.password_reset_tokens,
        public.complainants,
        public.complaints,
        public.complaint_attachments,
        public.sla_rules,
        public.org_unit_types,
        public.notifications,
        public.notification_outbox,
        public.user_organizations,
        public.user_roles,
        public.user_permission_overrides
      FROM cfms_test_admin;
      GRANT SELECT, DELETE ON TABLE
        public.organizations,
        public.users,
        public.user_platform_roles,
        public.user_sessions,
        public.password_reset_tokens,
        public.complainants,
        public.complaints,
        public.complaint_attachments,
        public.sla_rules,
        public.org_unit_types,
        public.notifications,
        public.notification_outbox,
        public.user_organizations,
        public.user_roles,
        public.user_permission_overrides
      TO cfms_test_admin;
    END IF;

    -- Isolated-only role-verifier grants (`WITH GRANT OPTION` strictly limited to schema USAGE & complaint_sla_history)
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cfms_test_role_verifier') THEN
      GRANT USAGE ON SCHEMA public TO cfms_test_role_verifier WITH GRANT OPTION;
      GRANT SELECT, INSERT, UPDATE ON TABLE public.complaint_sla_history TO cfms_test_role_verifier WITH GRANT OPTION;
      GRANT USAGE, SELECT ON SEQUENCE public.complaint_sla_history_id_seq TO cfms_test_role_verifier WITH GRANT OPTION;
    END IF;
  END IF;
END
$isolated_test_role_grants$;

COMMIT;
