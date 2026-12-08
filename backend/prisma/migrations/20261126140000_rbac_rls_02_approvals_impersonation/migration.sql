-- RBAC-RLS-02: PostgreSQL Row-Level Security & Integrity Hardening for
-- `approval_requests` and `impersonation_sessions`
--
-- Prerequisites:
--   - 20261126110000_rbac_rls_01_policies (GUC helper functions)
--   - 20261126130000_rbac_mfa_4eyes_impersonation (target tables)
--
-- Security Boundary & GUC Trust Limitation:
--   Custom PostgreSQL GUCs (`app.rls_mode`, `app.current_organization_id`,
--   `app.current_user_id`) are transaction-local signals set by the Node.js
--   application layer (`cfms_app`) via `set_config(..., true)`. PostgreSQL
--   does NOT independently authenticate GUC values or verify caller identity.
--   Therefore:
--     - Database RLS + triggers + CHECK constraints enforce fail-closed
--       defaults (when `app.rls_mode` is unset/empty), mode-level table
--       isolation, Four-Eyes separation, field immutability, status/metadata
--       consistency, Super Admin impersonation exclusion, and no-DELETE rules.
--     - Application middleware and services remain authoritative for JWT/session
--       verification, RBAC permissions, MFA recency, and setting trusted GUCs.
--
-- Runtime Grants:
--   Minimum required privileges for `cfms_app` are applied separately in
--   `backend/prisma/grants/post-20261126140000-runtime-grants.sql` AFTER
--   verifying that RLS and integrity triggers are active on both tables.

-- ============================================================================
-- §1  approval_requests — Metadata Consistency, Immutability & Four-Eyes
-- ============================================================================

ALTER TABLE "approval_requests"
  ADD CONSTRAINT "approval_requests_different_rejecter"
    CHECK ("rejected_by_user_id" IS NULL OR "rejected_by_user_id" <> "requested_by_user_id"),
  ADD CONSTRAINT "approval_requests_approve_reject_exclusive"
    CHECK ("approved_by_user_id" IS NULL OR "rejected_by_user_id" IS NULL),
  ADD CONSTRAINT "approval_requests_status_metadata_chk"
    CHECK (
      ("status" = 'pending'   AND "approved_by_user_id" IS NULL     AND "rejected_by_user_id" IS NULL     AND "resolved_at" IS NULL     AND "executed_at" IS NULL)
      OR ("status" = 'approved'  AND "approved_by_user_id" IS NOT NULL AND "rejected_by_user_id" IS NULL     AND "resolved_at" IS NOT NULL AND "executed_at" IS NULL)
      OR ("status" = 'rejected'  AND "rejected_by_user_id" IS NOT NULL AND "approved_by_user_id" IS NULL     AND "resolved_at" IS NOT NULL AND "executed_at" IS NULL)
      OR ("status" = 'cancelled' AND "rejected_by_user_id" IS NULL                                          AND "resolved_at" IS NOT NULL AND "executed_at" IS NULL)
      OR ("status" = 'expired'   AND "approved_by_user_id" IS NULL     AND "rejected_by_user_id" IS NULL     AND "resolved_at" IS NOT NULL AND "executed_at" IS NULL)
      OR ("status" = 'executed'  AND "approved_by_user_id" IS NOT NULL AND "rejected_by_user_id" IS NULL     AND "resolved_at" IS NOT NULL AND "executed_at" IS NOT NULL AND "executed_at" >= "resolved_at")
    );

CREATE OR REPLACE FUNCTION cfms_guard_approval_requests_integrity()
RETURNS TRIGGER AS $$
BEGIN
  -- 1. Protected request definition & identity fields are immutable after creation.
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."action" IS DISTINCT FROM OLD."action"
     OR NEW."organization_id" IS DISTINCT FROM OLD."organization_id"
     OR NEW."entity_type" IS DISTINCT FROM OLD."entity_type"
     OR NEW."entity_id" IS DISTINCT FROM OLD."entity_id"
     OR NEW."payload_hash" IS DISTINCT FROM OLD."payload_hash"
     OR NEW."payload_snapshot" IS DISTINCT FROM OLD."payload_snapshot"
     OR NEW."reason" IS DISTINCT FROM OLD."reason"
     OR NEW."requested_by_user_id" IS DISTINCT FROM OLD."requested_by_user_id"
     OR NEW."expires_at" IS DISTINCT FROM OLD."expires_at"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'APPROVAL_REQUEST_IMMUTABLE_FIELD: protected fields cannot be modified'
      USING ERRCODE = 'P0001';
  END IF;

  -- 2. Terminal states cannot be reopened or mutated.
  IF OLD."status" IN ('rejected', 'cancelled', 'expired', 'executed') THEN
    RAISE EXCEPTION 'APPROVAL_REQUEST_TERMINAL: terminal status % cannot be modified', OLD."status"
      USING ERRCODE = 'P0001';
  END IF;

  -- 3. Strict state-machine transitions.
  IF OLD."status" = 'pending' AND NEW."status" NOT IN ('approved', 'rejected', 'cancelled', 'expired') THEN
    RAISE EXCEPTION 'APPROVAL_REQUEST_INVALID_TRANSITION: pending -> %', NEW."status"
      USING ERRCODE = 'P0001';
  END IF;

  IF OLD."status" = 'approved' AND NEW."status" NOT IN ('executed', 'cancelled') THEN
    RAISE EXCEPTION 'APPROVAL_REQUEST_INVALID_TRANSITION: approved -> %', NEW."status"
      USING ERRCODE = 'P0001';
  END IF;

  -- 4. Lock resolution & approver metadata against fabrication or post-hoc changes.
  --    Allow resolved_at to remain unchanged or advance (NEW >= OLD) only for approved -> cancelled;
  --    keep resolved_at strictly immutable for all other transitions (especially approved -> executed).
  IF OLD."resolved_at" IS NOT NULL AND NEW."resolved_at" IS DISTINCT FROM OLD."resolved_at" THEN
    IF NOT (
      OLD."status" = 'approved'
      AND NEW."status" = 'cancelled'
      AND NEW."resolved_at" IS NOT NULL
      AND NEW."resolved_at" >= OLD."resolved_at"
    ) THEN
      RAISE EXCEPTION 'APPROVAL_REQUEST_IMMUTABLE_RESOLVED_AT: resolved_at cannot be modified'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF OLD."approved_by_user_id" IS NOT NULL AND NEW."approved_by_user_id" IS DISTINCT FROM OLD."approved_by_user_id" THEN
    RAISE EXCEPTION 'APPROVAL_REQUEST_IMMUTABLE_APPROVER: approved_by_user_id cannot be modified'
      USING ERRCODE = 'P0001';
  END IF;

  -- 5. Cancelled transition rules:
  --    pending -> cancelled must preserve approved_by_user_id = NULL.
  --    approved -> cancelled must preserve the original non-null approver.
  IF NEW."status" = 'cancelled' THEN
    IF OLD."status" = 'pending' AND NEW."approved_by_user_id" IS NOT NULL THEN
      RAISE EXCEPTION 'APPROVAL_REQUEST_FABRICATED_APPROVER: pending -> cancelled must preserve approved_by_user_id = NULL'
        USING ERRCODE = 'P0001';
    END IF;
    IF OLD."status" = 'approved' AND (NEW."approved_by_user_id" IS NULL OR NEW."approved_by_user_id" IS DISTINCT FROM OLD."approved_by_user_id") THEN
      RAISE EXCEPTION 'APPROVAL_REQUEST_IMMUTABLE_APPROVER: approved -> cancelled must preserve original approver'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- 6. Four-Eyes separation for approval and rejection.
  IF NEW."status" = 'approved' AND (
    NEW."approved_by_user_id" IS NULL OR NEW."approved_by_user_id" = OLD."requested_by_user_id"
  ) THEN
    RAISE EXCEPTION 'FOUR_EYES_VIOLATION: valid non-requester approver required'
      USING ERRCODE = 'P0001';
  END IF;

  IF NEW."status" = 'rejected' AND (
    NEW."rejected_by_user_id" IS NULL OR NEW."rejected_by_user_id" = OLD."requested_by_user_id"
  ) THEN
    RAISE EXCEPTION 'FOUR_EYES_VIOLATION: valid non-requester rejecter required'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "approval_requests_integrity_trg" ON "approval_requests";
CREATE TRIGGER "approval_requests_integrity_trg"
  BEFORE UPDATE ON "approval_requests"
  FOR EACH ROW
  EXECUTE FUNCTION cfms_guard_approval_requests_integrity();

ALTER TABLE "approval_requests" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS approval_requests_select ON "approval_requests";
CREATE POLICY approval_requests_select ON "approval_requests"
  FOR SELECT
  USING (cfms_rls_mode() = 'platform_admin');

DROP POLICY IF EXISTS approval_requests_insert ON "approval_requests";
CREATE POLICY approval_requests_insert ON "approval_requests"
  FOR INSERT
  WITH CHECK (
    cfms_rls_mode() = 'platform_admin'
    AND "status" = 'pending'
    AND "approved_by_user_id" IS NULL
    AND "rejected_by_user_id" IS NULL
    AND "resolved_at" IS NULL
    AND "executed_at" IS NULL
  );

DROP POLICY IF EXISTS approval_requests_update ON "approval_requests";
CREATE POLICY approval_requests_update ON "approval_requests"
  FOR UPDATE
  USING (
    cfms_rls_mode() = 'platform_admin'
    AND "status" IN ('pending', 'approved')
  )
  WITH CHECK (
    cfms_rls_mode() = 'platform_admin'
    AND ("approved_by_user_id" IS NULL OR "approved_by_user_id" <> "requested_by_user_id")
    AND ("rejected_by_user_id" IS NULL OR "rejected_by_user_id" <> "requested_by_user_id")
  );

-- DELETE: NO policy — blocked by cfms_app ACLs + RLS.

-- ============================================================================
-- §2  impersonation_sessions — Restricted Visibility, Immutability & Super Admin Exclusion
-- ============================================================================

CREATE OR REPLACE FUNCTION cfms_guard_impersonation_sessions_integrity()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."actor_user_id" IS DISTINCT FROM OLD."actor_user_id"
     OR NEW."target_user_id" IS DISTINCT FROM OLD."target_user_id"
     OR NEW."organization_id" IS DISTINCT FROM OLD."organization_id"
     OR NEW."reason" IS DISTINCT FROM OLD."reason"
     OR NEW."ticket_id" IS DISTINCT FROM OLD."ticket_id"
     OR NEW."mfa_verified_at" IS DISTINCT FROM OLD."mfa_verified_at"
     OR NEW."started_at" IS DISTINCT FROM OLD."started_at"
     OR NEW."expires_at" IS DISTINCT FROM OLD."expires_at"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'IMPERSONATION_SESSION_IMMUTABLE_FIELD: protected fields cannot be modified'
      USING ERRCODE = 'P0001';
  END IF;

  IF OLD."ended_at" IS NOT NULL THEN
    RAISE EXCEPTION 'IMPERSONATION_SESSION_CLOSED: ended session cannot be modified'
      USING ERRCODE = 'P0001';
  END IF;

  IF NEW."ended_at" IS NOT NULL AND NEW."ended_at" < OLD."started_at" THEN
    RAISE EXCEPTION 'IMPERSONATION_SESSION_INVALID_END: ended_at cannot precede started_at'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "impersonation_sessions_integrity_trg" ON "impersonation_sessions";
CREATE TRIGGER "impersonation_sessions_integrity_trg"
  BEFORE UPDATE ON "impersonation_sessions"
  FOR EACH ROW
  EXECUTE FUNCTION cfms_guard_impersonation_sessions_integrity();

ALTER TABLE "impersonation_sessions" ENABLE ROW LEVEL SECURITY;

-- SELECT restricted to platform_admin OR participating user (actor/target) in auth_user mode.
-- Broad tenant-wide SELECT is intentionally omitted.
DROP POLICY IF EXISTS impersonation_sessions_select ON "impersonation_sessions";
CREATE POLICY impersonation_sessions_select ON "impersonation_sessions"
  FOR SELECT
  USING (
    cfms_rls_mode() = 'platform_admin'
    OR (
      cfms_rls_mode() = 'auth_user'
      AND ("actor_user_id" = cfms_current_user_id() OR "target_user_id" = cfms_current_user_id())
    )
  );

DROP POLICY IF EXISTS impersonation_sessions_insert ON "impersonation_sessions";
CREATE POLICY impersonation_sessions_insert ON "impersonation_sessions"
  FOR INSERT
  WITH CHECK (
    cfms_rls_mode() = 'platform_admin'
    AND "actor_user_id" <> "target_user_id"
    AND "ended_at" IS NULL
    AND EXISTS (
      SELECT 1
      FROM public."users" u
      WHERE u."id" = "actor_user_id"
        AND u."is_active" = true
        AND u."is_super_admin" = false
    )
  );

DROP POLICY IF EXISTS impersonation_sessions_update ON "impersonation_sessions";
CREATE POLICY impersonation_sessions_update ON "impersonation_sessions"
  FOR UPDATE
  USING (
    cfms_rls_mode() = 'platform_admin'
    AND "ended_at" IS NULL
  )
  WITH CHECK (cfms_rls_mode() = 'platform_admin');

-- DELETE: NO policy — blocked by cfms_app ACLs + RLS.
