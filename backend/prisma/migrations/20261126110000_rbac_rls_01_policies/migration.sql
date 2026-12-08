-- RBAC-RLS-01: PostgreSQL Row-Level Security policies for CFMS
-- Implements tenant isolation at the database layer per docs/RLS_ARCHITECTURE.md
--
-- Design principles:
--   1. cfms_app is NOBYPASSRLS — RLS is enforced for all application queries.
--   2. ENABLE ROW LEVEL SECURITY (not FORCE) — owner roles and postgres bypass naturally.
--   3. Fail-closed: when app.rls_mode is unset/empty, all policies evaluate to false.
--   4. Transaction-local GUCs via set_config(..., true) — never session-scope SET.
--   5. DROP POLICY IF EXISTS before CREATE POLICY for idempotency.

-- ============================================================================
-- §1  GUC HELPER FUNCTIONS
-- ============================================================================

-- Returns the current RLS execution mode, or '' when unset.
CREATE OR REPLACE FUNCTION cfms_rls_mode()
RETURNS TEXT
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT COALESCE(NULLIF(current_setting('app.rls_mode', true), ''), '');
$$;

-- Returns the trusted organization ID set by the application layer, or NULL.
CREATE OR REPLACE FUNCTION cfms_current_org_id()
RETURNS INTEGER
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT NULLIF(current_setting('app.current_organization_id', true), '')::INTEGER;
$$;

-- Returns the authenticated user ID set by the application layer, or NULL.
CREATE OR REPLACE FUNCTION cfms_current_user_id()
RETURNS INTEGER
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  SELECT NULLIF(current_setting('app.current_user_id', true), '')::INTEGER;
$$;

-- Narrow boolean predicate for tenant cross-boundary isolation guards
-- (assertTenantIsolatedAccountTarget / assertTenantIsolatedSessionSubject):
-- returns TRUE iff the given user holds an active membership in `p_organization_id`
-- AND also holds at least one active membership in another organization, without
-- exposing the other organization IDs or rows to tenant RLS queries.
CREATE OR REPLACE FUNCTION cfms_user_has_other_active_org(
  p_user_id INTEGER,
  p_organization_id INTEGER
)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    (
      cfms_rls_mode() = 'platform_admin'
      OR (
        cfms_rls_mode() = 'tenant'
        AND p_organization_id = cfms_current_org_id()
        AND EXISTS (
          SELECT 1
          FROM public.user_organizations uo_self
          WHERE uo_self.user_id = p_user_id
            AND uo_self.organization_id = p_organization_id
            AND uo_self.is_active = true
        )
      )
    )
    AND EXISTS (
      SELECT 1
      FROM public.user_organizations uo_other
      WHERE uo_other.user_id = p_user_id
        AND uo_other.organization_id <> p_organization_id
        AND uo_other.is_active = true
    );
$$;

REVOKE ALL ON FUNCTION cfms_rls_mode() FROM PUBLIC;
REVOKE ALL ON FUNCTION cfms_current_org_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION cfms_current_user_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION cfms_user_has_other_active_org(INTEGER, INTEGER) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION cfms_rls_mode() TO cfms_app;
GRANT EXECUTE ON FUNCTION cfms_current_org_id() TO cfms_app;
GRANT EXECUTE ON FUNCTION cfms_current_user_id() TO cfms_app;
GRANT EXECUTE ON FUNCTION cfms_user_has_other_active_org(INTEGER, INTEGER) TO cfms_app;


-- ============================================================================
-- §2  GROUP A — STRICTLY TENANT-SCOPED TABLES
-- ============================================================================
-- Access permitted ONLY when app.rls_mode = 'tenant' AND organization_id matches.
-- platform_admin, auth_user, auth_anonymous, worker_outbox, and unset modes
-- receive 0 rows and cannot write.


-- ----------------------------------------------------------------------------
-- A.1  complainants (direct organization_id)
-- ----------------------------------------------------------------------------
ALTER TABLE complainants ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS complainants_tenant_select ON complainants;
CREATE POLICY complainants_tenant_select ON complainants
  FOR SELECT
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complainants_tenant_insert ON complainants;
CREATE POLICY complainants_tenant_insert ON complainants
  FOR INSERT
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complainants_tenant_update ON complainants;
CREATE POLICY complainants_tenant_update ON complainants
  FOR UPDATE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complainants_tenant_delete ON complainants;
CREATE POLICY complainants_tenant_delete ON complainants
  FOR DELETE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());


-- ----------------------------------------------------------------------------
-- A.2  complaints (direct organization_id)
-- ----------------------------------------------------------------------------
ALTER TABLE complaints ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS complaints_tenant_select ON complaints;
CREATE POLICY complaints_tenant_select ON complaints
  FOR SELECT
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaints_tenant_insert ON complaints;
CREATE POLICY complaints_tenant_insert ON complaints
  FOR INSERT
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaints_tenant_update ON complaints;
CREATE POLICY complaints_tenant_update ON complaints
  FOR UPDATE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaints_tenant_delete ON complaints;
CREATE POLICY complaints_tenant_delete ON complaints
  FOR DELETE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());


-- ----------------------------------------------------------------------------
-- A.3  complaint_feedback (direct organization_id)
-- ----------------------------------------------------------------------------
ALTER TABLE complaint_feedback ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS complaint_feedback_tenant_select ON complaint_feedback;
CREATE POLICY complaint_feedback_tenant_select ON complaint_feedback
  FOR SELECT
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaint_feedback_tenant_insert ON complaint_feedback;
CREATE POLICY complaint_feedback_tenant_insert ON complaint_feedback
  FOR INSERT
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaint_feedback_tenant_update ON complaint_feedback;
CREATE POLICY complaint_feedback_tenant_update ON complaint_feedback
  FOR UPDATE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaint_feedback_tenant_delete ON complaint_feedback;
CREATE POLICY complaint_feedback_tenant_delete ON complaint_feedback
  FOR DELETE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());


-- ----------------------------------------------------------------------------
-- A.4  complaint_communication_outcomes (direct organization_id)
-- ----------------------------------------------------------------------------
ALTER TABLE complaint_communication_outcomes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS complaint_communication_outcomes_tenant_select ON complaint_communication_outcomes;
CREATE POLICY complaint_communication_outcomes_tenant_select ON complaint_communication_outcomes
  FOR SELECT
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaint_communication_outcomes_tenant_insert ON complaint_communication_outcomes;
CREATE POLICY complaint_communication_outcomes_tenant_insert ON complaint_communication_outcomes
  FOR INSERT
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaint_communication_outcomes_tenant_update ON complaint_communication_outcomes;
CREATE POLICY complaint_communication_outcomes_tenant_update ON complaint_communication_outcomes
  FOR UPDATE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaint_communication_outcomes_tenant_delete ON complaint_communication_outcomes;
CREATE POLICY complaint_communication_outcomes_tenant_delete ON complaint_communication_outcomes
  FOR DELETE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());


-- ----------------------------------------------------------------------------
-- A.5  sla_rules (direct organization_id)
-- ----------------------------------------------------------------------------
ALTER TABLE sla_rules ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sla_rules_tenant_select ON sla_rules;
CREATE POLICY sla_rules_tenant_select ON sla_rules
  FOR SELECT
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS sla_rules_tenant_insert ON sla_rules;
CREATE POLICY sla_rules_tenant_insert ON sla_rules
  FOR INSERT
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS sla_rules_tenant_update ON sla_rules;
CREATE POLICY sla_rules_tenant_update ON sla_rules
  FOR UPDATE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS sla_rules_tenant_delete ON sla_rules;
CREATE POLICY sla_rules_tenant_delete ON sla_rules
  FOR DELETE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());


-- ----------------------------------------------------------------------------
-- A.6  complaint_escalation_events (direct organization_id)
-- ----------------------------------------------------------------------------
ALTER TABLE complaint_escalation_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS complaint_escalation_events_tenant_select ON complaint_escalation_events;
CREATE POLICY complaint_escalation_events_tenant_select ON complaint_escalation_events
  FOR SELECT
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaint_escalation_events_tenant_insert ON complaint_escalation_events;
CREATE POLICY complaint_escalation_events_tenant_insert ON complaint_escalation_events
  FOR INSERT
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaint_escalation_events_tenant_update ON complaint_escalation_events;
CREATE POLICY complaint_escalation_events_tenant_update ON complaint_escalation_events
  FOR UPDATE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaint_escalation_events_tenant_delete ON complaint_escalation_events;
CREATE POLICY complaint_escalation_events_tenant_delete ON complaint_escalation_events
  FOR DELETE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());


-- ----------------------------------------------------------------------------
-- A.7  complaint_sla_history (direct organization_id)
-- ----------------------------------------------------------------------------
ALTER TABLE complaint_sla_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS complaint_sla_history_tenant_select ON complaint_sla_history;
CREATE POLICY complaint_sla_history_tenant_select ON complaint_sla_history
  FOR SELECT
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaint_sla_history_tenant_insert ON complaint_sla_history;
CREATE POLICY complaint_sla_history_tenant_insert ON complaint_sla_history
  FOR INSERT
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaint_sla_history_tenant_update ON complaint_sla_history;
CREATE POLICY complaint_sla_history_tenant_update ON complaint_sla_history
  FOR UPDATE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

DROP POLICY IF EXISTS complaint_sla_history_tenant_delete ON complaint_sla_history;
CREATE POLICY complaint_sla_history_tenant_delete ON complaint_sla_history
  FOR DELETE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());


-- ----------------------------------------------------------------------------
-- A.8  complaint_attachments (parent join through complaints.organization_id)
-- ----------------------------------------------------------------------------
ALTER TABLE complaint_attachments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS complaint_attachments_tenant_select ON complaint_attachments;
CREATE POLICY complaint_attachments_tenant_select ON complaint_attachments
  FOR SELECT
  USING (
    cfms_rls_mode() = 'tenant'
    AND EXISTS (
      SELECT 1 FROM complaints c
      WHERE c.id = complaint_attachments.complaint_id
        AND c.organization_id = cfms_current_org_id()
    )
  );

DROP POLICY IF EXISTS complaint_attachments_tenant_insert ON complaint_attachments;
CREATE POLICY complaint_attachments_tenant_insert ON complaint_attachments
  FOR INSERT
  WITH CHECK (
    cfms_rls_mode() = 'tenant'
    AND EXISTS (
      SELECT 1 FROM complaints c
      WHERE c.id = complaint_attachments.complaint_id
        AND c.organization_id = cfms_current_org_id()
    )
  );

DROP POLICY IF EXISTS complaint_attachments_tenant_update ON complaint_attachments;
CREATE POLICY complaint_attachments_tenant_update ON complaint_attachments
  FOR UPDATE
  USING (
    cfms_rls_mode() = 'tenant'
    AND EXISTS (
      SELECT 1 FROM complaints c
      WHERE c.id = complaint_attachments.complaint_id
        AND c.organization_id = cfms_current_org_id()
    )
  )
  WITH CHECK (
    cfms_rls_mode() = 'tenant'
    AND EXISTS (
      SELECT 1 FROM complaints c
      WHERE c.id = complaint_attachments.complaint_id
        AND c.organization_id = cfms_current_org_id()
    )
  );

DROP POLICY IF EXISTS complaint_attachments_tenant_delete ON complaint_attachments;
CREATE POLICY complaint_attachments_tenant_delete ON complaint_attachments
  FOR DELETE
  USING (
    cfms_rls_mode() = 'tenant'
    AND EXISTS (
      SELECT 1 FROM complaints c
      WHERE c.id = complaint_attachments.complaint_id
        AND c.organization_id = cfms_current_org_id()
    )
  );


-- ----------------------------------------------------------------------------
-- A.9  complaint_status_history (parent join through complaints.organization_id)
-- ----------------------------------------------------------------------------
ALTER TABLE complaint_status_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS complaint_status_history_tenant_select ON complaint_status_history;
CREATE POLICY complaint_status_history_tenant_select ON complaint_status_history
  FOR SELECT
  USING (
    cfms_rls_mode() = 'tenant'
    AND EXISTS (
      SELECT 1 FROM complaints c
      WHERE c.id = complaint_status_history.complaint_id
        AND c.organization_id = cfms_current_org_id()
    )
  );

DROP POLICY IF EXISTS complaint_status_history_tenant_insert ON complaint_status_history;
CREATE POLICY complaint_status_history_tenant_insert ON complaint_status_history
  FOR INSERT
  WITH CHECK (
    cfms_rls_mode() = 'tenant'
    AND EXISTS (
      SELECT 1 FROM complaints c
      WHERE c.id = complaint_status_history.complaint_id
        AND c.organization_id = cfms_current_org_id()
    )
  );

DROP POLICY IF EXISTS complaint_status_history_tenant_update ON complaint_status_history;
CREATE POLICY complaint_status_history_tenant_update ON complaint_status_history
  FOR UPDATE
  USING (
    cfms_rls_mode() = 'tenant'
    AND EXISTS (
      SELECT 1 FROM complaints c
      WHERE c.id = complaint_status_history.complaint_id
        AND c.organization_id = cfms_current_org_id()
    )
  )
  WITH CHECK (
    cfms_rls_mode() = 'tenant'
    AND EXISTS (
      SELECT 1 FROM complaints c
      WHERE c.id = complaint_status_history.complaint_id
        AND c.organization_id = cfms_current_org_id()
    )
  );

DROP POLICY IF EXISTS complaint_status_history_tenant_delete ON complaint_status_history;
CREATE POLICY complaint_status_history_tenant_delete ON complaint_status_history
  FOR DELETE
  USING (
    cfms_rls_mode() = 'tenant'
    AND EXISTS (
      SELECT 1 FROM complaints c
      WHERE c.id = complaint_status_history.complaint_id
        AND c.organization_id = cfms_current_org_id()
    )
  );


-- ============================================================================
-- §3  GROUP B — ORGANIZATIONAL STRUCTURE & NOTIFICATIONS
-- ============================================================================


-- ----------------------------------------------------------------------------
-- B.1  org_unit_types
-- ----------------------------------------------------------------------------
ALTER TABLE org_unit_types ENABLE ROW LEVEL SECURITY;

-- SELECT: tenant mode (matching org) OR platform_admin (sees all)
DROP POLICY IF EXISTS org_unit_types_select ON org_unit_types;
CREATE POLICY org_unit_types_select ON org_unit_types
  FOR SELECT
  USING (
    cfms_rls_mode() IN ('tenant', 'platform_admin')
    AND (
      (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
      OR cfms_rls_mode() = 'platform_admin'
    )
  );

-- INSERT: tenant mode (matching org) OR platform_admin
DROP POLICY IF EXISTS org_unit_types_insert ON org_unit_types;
CREATE POLICY org_unit_types_insert ON org_unit_types
  FOR INSERT
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'platform_admin'
  );

-- UPDATE: tenant mode only, matching org
DROP POLICY IF EXISTS org_unit_types_update ON org_unit_types;
CREATE POLICY org_unit_types_update ON org_unit_types
  FOR UPDATE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

-- DELETE: tenant mode only, matching org
DROP POLICY IF EXISTS org_unit_types_delete ON org_unit_types;
CREATE POLICY org_unit_types_delete ON org_unit_types
  FOR DELETE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());


-- ----------------------------------------------------------------------------
-- B.2  notifications
-- ----------------------------------------------------------------------------
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;

-- SELECT: tenant mode matching org, OR worker_outbox (idempotency check during delivery)
DROP POLICY IF EXISTS notifications_select ON notifications;
CREATE POLICY notifications_select ON notifications
  FOR SELECT
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR (cfms_rls_mode() = 'worker_outbox' AND organization_id IS NOT NULL)
  );

-- INSERT: tenant mode matching org, worker_outbox delivery, OR platform_admin membership notices
DROP POLICY IF EXISTS notifications_insert ON notifications;
CREATE POLICY notifications_insert ON notifications
  FOR INSERT
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR (cfms_rls_mode() = 'worker_outbox' AND organization_id IS NOT NULL)
    OR (
      cfms_rls_mode() = 'platform_admin'
      AND organization_id IS NOT NULL
      AND notification_type IN ('membership.granted', 'membership.revoked')
    )
  );

-- UPDATE: tenant mode matching org (marking read) OR worker_outbox (idempotent upsert delivery)
DROP POLICY IF EXISTS notifications_update ON notifications;
CREATE POLICY notifications_update ON notifications
  FOR UPDATE
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR (cfms_rls_mode() = 'worker_outbox' AND organization_id IS NOT NULL)
  )
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR (cfms_rls_mode() = 'worker_outbox' AND organization_id IS NOT NULL)
  );

-- DELETE: tenant mode matching org
DROP POLICY IF EXISTS notifications_delete ON notifications;
CREATE POLICY notifications_delete ON notifications
  FOR DELETE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());


-- ----------------------------------------------------------------------------
-- B.3  notification_outbox
-- ----------------------------------------------------------------------------
ALTER TABLE notification_outbox ENABLE ROW LEVEL SECURITY;

-- SELECT: tenant mode matching org, OR worker_outbox mode
DROP POLICY IF EXISTS notification_outbox_select ON notification_outbox;
CREATE POLICY notification_outbox_select ON notification_outbox
  FOR SELECT
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'worker_outbox'
  );

-- INSERT: tenant mode matching org, OR worker_outbox mode (organization_id IS NOT NULL)
DROP POLICY IF EXISTS notification_outbox_insert ON notification_outbox;
CREATE POLICY notification_outbox_insert ON notification_outbox
  FOR INSERT
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR (cfms_rls_mode() = 'worker_outbox' AND organization_id IS NOT NULL)
  );

-- UPDATE: tenant mode matching org, OR worker_outbox mode (for claim/deliver)
DROP POLICY IF EXISTS notification_outbox_update ON notification_outbox;
CREATE POLICY notification_outbox_update ON notification_outbox
  FOR UPDATE
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'worker_outbox'
  )
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'worker_outbox'
  );

-- DELETE: tenant mode matching org
DROP POLICY IF EXISTS notification_outbox_delete ON notification_outbox;
CREATE POLICY notification_outbox_delete ON notification_outbox
  FOR DELETE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());


-- ============================================================================
-- §4  GROUP C — TENANT MEMBERSHIP, ROLE ASSIGNMENT & OVERRIDES
-- ============================================================================


-- ----------------------------------------------------------------------------
-- C.1  user_organizations
-- ----------------------------------------------------------------------------
ALTER TABLE user_organizations ENABLE ROW LEVEL SECURITY;

-- SELECT: tenant + org match, OR auth_user + user match, OR platform_admin
DROP POLICY IF EXISTS user_organizations_select ON user_organizations;
CREATE POLICY user_organizations_select ON user_organizations
  FOR SELECT
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR (cfms_rls_mode() = 'auth_user' AND user_id = cfms_current_user_id())
    OR cfms_rls_mode() = 'platform_admin'
  );

-- INSERT: tenant + org match, OR platform_admin
DROP POLICY IF EXISTS user_organizations_insert ON user_organizations;
CREATE POLICY user_organizations_insert ON user_organizations
  FOR INSERT
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'platform_admin'
  );

-- UPDATE: tenant + org match, OR platform_admin
DROP POLICY IF EXISTS user_organizations_update ON user_organizations;
CREATE POLICY user_organizations_update ON user_organizations
  FOR UPDATE
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'platform_admin'
  )
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'platform_admin'
  );

-- DELETE: tenant + org match, OR platform_admin
DROP POLICY IF EXISTS user_organizations_delete ON user_organizations;
CREATE POLICY user_organizations_delete ON user_organizations
  FOR DELETE
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'platform_admin'
  );


-- ----------------------------------------------------------------------------
-- C.2  user_roles
-- ----------------------------------------------------------------------------
ALTER TABLE user_roles ENABLE ROW LEVEL SECURITY;

-- SELECT: tenant + org match, OR auth_user + user match, OR platform_admin
DROP POLICY IF EXISTS user_roles_select ON user_roles;
CREATE POLICY user_roles_select ON user_roles
  FOR SELECT
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR (cfms_rls_mode() = 'auth_user' AND user_id = cfms_current_user_id())
    OR cfms_rls_mode() = 'platform_admin'
  );

-- INSERT: tenant + org match, OR platform_admin
DROP POLICY IF EXISTS user_roles_insert ON user_roles;
CREATE POLICY user_roles_insert ON user_roles
  FOR INSERT
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'platform_admin'
  );

-- UPDATE: tenant + org match, OR platform_admin
DROP POLICY IF EXISTS user_roles_update ON user_roles;
CREATE POLICY user_roles_update ON user_roles
  FOR UPDATE
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'platform_admin'
  )
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'platform_admin'
  );

-- DELETE: tenant + org match, OR platform_admin
DROP POLICY IF EXISTS user_roles_delete ON user_roles;
CREATE POLICY user_roles_delete ON user_roles
  FOR DELETE
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'platform_admin'
  );


-- ----------------------------------------------------------------------------
-- C.3  user_permission_overrides
-- ----------------------------------------------------------------------------
ALTER TABLE user_permission_overrides ENABLE ROW LEVEL SECURITY;

-- SELECT: tenant + org match, OR auth_user + user match, OR platform_admin (last-admin check)
DROP POLICY IF EXISTS user_permission_overrides_select ON user_permission_overrides;
CREATE POLICY user_permission_overrides_select ON user_permission_overrides
  FOR SELECT
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR (cfms_rls_mode() = 'auth_user' AND user_id = cfms_current_user_id())
    OR cfms_rls_mode() = 'platform_admin'
  );

-- INSERT: tenant + org match only
DROP POLICY IF EXISTS user_permission_overrides_insert ON user_permission_overrides;
CREATE POLICY user_permission_overrides_insert ON user_permission_overrides
  FOR INSERT
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

-- UPDATE: tenant + org match only
DROP POLICY IF EXISTS user_permission_overrides_update ON user_permission_overrides;
CREATE POLICY user_permission_overrides_update ON user_permission_overrides
  FOR UPDATE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

-- DELETE: tenant + org match only
DROP POLICY IF EXISTS user_permission_overrides_delete ON user_permission_overrides;
CREATE POLICY user_permission_overrides_delete ON user_permission_overrides
  FOR DELETE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());


-- ============================================================================
-- §5  GROUP D — HYBRID TABLES
-- ============================================================================


-- ----------------------------------------------------------------------------
-- D.1  roles
-- ----------------------------------------------------------------------------
ALTER TABLE roles ENABLE ROW LEVEL SECURITY;

-- SELECT: system templates (organization_id IS NULL) always visible,
--         OR tenant mode + org match, OR auth_user (all visible for RBAC resolution),
--         OR platform_admin
DROP POLICY IF EXISTS roles_select ON roles;
CREATE POLICY roles_select ON roles
  FOR SELECT
  USING (
    organization_id IS NULL
    OR (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'auth_user'
    OR cfms_rls_mode() = 'platform_admin'
  );

-- INSERT: tenant + org match (custom roles), OR platform_admin + organization_id IS NULL
DROP POLICY IF EXISTS roles_insert ON roles;
CREATE POLICY roles_insert ON roles
  FOR INSERT
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR (cfms_rls_mode() = 'platform_admin' AND organization_id IS NULL)
  );

-- UPDATE: tenant + org match, OR platform_admin + organization_id IS NULL
DROP POLICY IF EXISTS roles_update ON roles;
CREATE POLICY roles_update ON roles
  FOR UPDATE
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR (cfms_rls_mode() = 'platform_admin' AND organization_id IS NULL)
  )
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR (cfms_rls_mode() = 'platform_admin' AND organization_id IS NULL)
  );

-- DELETE: tenant + org match, OR platform_admin + organization_id IS NULL
DROP POLICY IF EXISTS roles_delete ON roles;
CREATE POLICY roles_delete ON roles
  FOR DELETE
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR (cfms_rls_mode() = 'platform_admin' AND organization_id IS NULL)
  );


-- ----------------------------------------------------------------------------
-- D.2  reference_lists
-- ----------------------------------------------------------------------------
ALTER TABLE reference_lists ENABLE ROW LEVEL SECURITY;

-- SELECT: global (organization_id IS NULL) always visible, OR tenant + org match
DROP POLICY IF EXISTS reference_lists_select ON reference_lists;
CREATE POLICY reference_lists_select ON reference_lists
  FOR SELECT
  USING (
    organization_id IS NULL
    OR (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
  );

-- INSERT: tenant + org match only
DROP POLICY IF EXISTS reference_lists_insert ON reference_lists;
CREATE POLICY reference_lists_insert ON reference_lists
  FOR INSERT
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

-- UPDATE: tenant + org match only
DROP POLICY IF EXISTS reference_lists_update ON reference_lists;
CREATE POLICY reference_lists_update ON reference_lists
  FOR UPDATE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
  WITH CHECK (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());

-- DELETE: tenant + org match only
DROP POLICY IF EXISTS reference_lists_delete ON reference_lists;
CREATE POLICY reference_lists_delete ON reference_lists
  FOR DELETE
  USING (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id());


-- ----------------------------------------------------------------------------
-- D.3  reference_list_items (parent join through reference_lists)
-- ----------------------------------------------------------------------------
ALTER TABLE reference_list_items ENABLE ROW LEVEL SECURITY;

-- SELECT: items from global lists (parent organization_id IS NULL),
--         OR tenant mode + parent list org match
DROP POLICY IF EXISTS reference_list_items_select ON reference_list_items;
CREATE POLICY reference_list_items_select ON reference_list_items
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM reference_lists rl
      WHERE rl.id = reference_list_items.reference_list_id
        AND (
          rl.organization_id IS NULL
          OR (cfms_rls_mode() = 'tenant' AND rl.organization_id = cfms_current_org_id())
        )
    )
  );

-- INSERT: tenant mode + parent list org match
DROP POLICY IF EXISTS reference_list_items_insert ON reference_list_items;
CREATE POLICY reference_list_items_insert ON reference_list_items
  FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM reference_lists rl
      WHERE rl.id = reference_list_items.reference_list_id
        AND cfms_rls_mode() = 'tenant'
        AND rl.organization_id = cfms_current_org_id()
    )
  );

-- UPDATE: tenant mode + parent list org match
DROP POLICY IF EXISTS reference_list_items_update ON reference_list_items;
CREATE POLICY reference_list_items_update ON reference_list_items
  FOR UPDATE
  USING (
    EXISTS (
      SELECT 1 FROM reference_lists rl
      WHERE rl.id = reference_list_items.reference_list_id
        AND cfms_rls_mode() = 'tenant'
        AND rl.organization_id = cfms_current_org_id()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM reference_lists rl
      WHERE rl.id = reference_list_items.reference_list_id
        AND cfms_rls_mode() = 'tenant'
        AND rl.organization_id = cfms_current_org_id()
    )
  );

-- DELETE: tenant mode + parent list org match
DROP POLICY IF EXISTS reference_list_items_delete ON reference_list_items;
CREATE POLICY reference_list_items_delete ON reference_list_items
  FOR DELETE
  USING (
    EXISTS (
      SELECT 1 FROM reference_lists rl
      WHERE rl.id = reference_list_items.reference_list_id
        AND cfms_rls_mode() = 'tenant'
        AND rl.organization_id = cfms_current_org_id()
    )
  );


-- ----------------------------------------------------------------------------
-- D.4  audit_logs
-- ----------------------------------------------------------------------------
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;

-- SELECT: tenant + org match, OR platform_admin for platform-level events
DROP POLICY IF EXISTS audit_logs_select ON audit_logs;
CREATE POLICY audit_logs_select ON audit_logs
  FOR SELECT
  USING (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR (
      cfms_rls_mode() = 'platform_admin'
      AND (
        organization_id IS NULL
        OR metadata->>'source' = 'platform'
        OR action IN ('organization.created', 'organization.lifecycle.changed')
      )
    )
  );

-- INSERT: tenant + org match, OR platform_admin, OR worker_outbox (non-null org),
--         OR auth_user (own/null actor), OR auth_anonymous (null org, null actor, login failure / password reset)
DROP POLICY IF EXISTS audit_logs_insert ON audit_logs;
CREATE POLICY audit_logs_insert ON audit_logs
  FOR INSERT
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND organization_id = cfms_current_org_id())
    OR cfms_rls_mode() = 'platform_admin'
    OR (cfms_rls_mode() = 'worker_outbox' AND organization_id IS NOT NULL)
    OR (cfms_rls_mode() = 'auth_user' AND (actor_user_id IS NULL OR actor_user_id = cfms_current_user_id()))
    OR (
      cfms_rls_mode() = 'auth_anonymous'
      AND organization_id IS NULL
      AND actor_user_id IS NULL
      AND action IN ('auth.login.failed', 'user.password_reset')
    )
  );

-- UPDATE: NO policy — blocked by cfms_app ACLs + audit_logs_append_only_trg
-- DELETE: NO policy — blocked by cfms_app ACLs + audit_logs_append_only_trg


-- ============================================================================
-- §6  GROUP E — NO RLS (explicitly listed for documentation)
-- ============================================================================
-- The following tables do NOT have RLS enabled. They are either:
--   - Pre-tenant / global tables accessed before tenant context exists
--   - Protected by application-layer authorization only
--   - Legacy @@ignore tables
--
-- Tables:
--   users, user_sessions, user_platform_roles, password_reset_tokens,
--   permissions, role_permissions, platform_settings, organizations,
--   countries, governorates, districts, workflow_definitions,
--   workflow_states, workflow_transitions
--
-- Legacy @@ignore tables (AuditLog, Complaint, User, SequelizeMeta):
--   Not application tables — no RLS needed.
