-- =============================================================================
-- Platform Governance Foundation: Dual-Mode Approvals (four_eyes & self_administrative),
-- Approved-Expiry Support, Active Request Deduplication, Executor Availability Guard,
-- and Database-Layer Invariant Hardening.
-- =============================================================================

DO $gov_preflight$
DECLARE
  v_owner_rec RECORD;
  v_tbl       RECORD;
BEGIN
  SELECT rolcanlogin, rolsuper, rolbypassrls, rolinherit, rolcreatedb, rolcreaterole, rolreplication
  INTO v_owner_rec
  FROM pg_catalog.pg_roles
  WHERE rolname = 'cfms_schema_owner';

  IF FOUND THEN
    IF NOT v_owner_rec.rolcanlogin
       OR v_owner_rec.rolsuper
       OR v_owner_rec.rolbypassrls
       OR v_owner_rec.rolinherit
       OR v_owner_rec.rolcreatedb
       OR v_owner_rec.rolcreaterole
       OR v_owner_rec.rolreplication THEN
      RAISE EXCEPTION 'Role cfms_schema_owner violates non-privileged migration-role policy';
    END IF;
  END IF;

  SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner_name,
         c.relrowsecurity,
         c.relforcerowsecurity
  INTO v_tbl
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname = 'approval_requests';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Required table public.approval_requests is missing';
  END IF;

  IF NOT v_tbl.relrowsecurity OR v_tbl.relforcerowsecurity THEN
    RAISE EXCEPTION 'Table public.approval_requests must have ENABLE ROW LEVEL SECURITY without FORCE';
  END IF;
END
$gov_preflight$;

-- =============================================================================
-- §1  Schema Extensions & Deterministic Deduplication Key
-- =============================================================================

ALTER TABLE "approval_requests"
  ADD COLUMN IF NOT EXISTS "approval_mode" VARCHAR(30) NOT NULL DEFAULT 'four_eyes',
  ADD COLUMN IF NOT EXISTS "mfa_verified_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "dedupe_key" VARCHAR(200);

-- Temporarily disable only `approval_requests_integrity_trg` inside Prisma's single migration
-- transaction so historical active rows (`pending` / `approved`) can receive `dedupe_key`
-- without failing M34 same-status checks (`pending -> pending` / `approved -> approved`).
ALTER TABLE "approval_requests" DISABLE TRIGGER "approval_requests_integrity_trg";

UPDATE "approval_requests"
SET "dedupe_key" = CASE
  WHEN "action" = 'role_template.update' THEN
    "action" || ':role_template:' || COALESCE("payload_snapshot"->>'key', "payload_hash")
  WHEN "action" = 'platform_user.role_change' THEN
    "action" || ':user:' || COALESCE("entity_id"::text, '0') || ':role:' || COALESCE("payload_snapshot"->>'roleId', "payload_hash")
  ELSE
    "action" || ':' || "entity_type" || ':' || COALESCE("entity_id"::text, COALESCE("organization_id"::text, "payload_hash"))
END
WHERE "dedupe_key" IS NULL
  AND "status" IN ('pending', 'approved');

ALTER TABLE "approval_requests" ENABLE TRIGGER "approval_requests_integrity_trg";

CREATE INDEX IF NOT EXISTS "approval_requests_mode_status"
  ON "approval_requests" ("approval_mode", "status");

CREATE UNIQUE INDEX IF NOT EXISTS "approval_requests_active_dedupe_uidx"
  ON "approval_requests" ("dedupe_key")
  WHERE "status" IN ('pending', 'approved');

-- =============================================================================
-- §2  CHECK Constraints (Four-Eyes, Self-Administrative, Approved-Expiry)
-- =============================================================================

ALTER TABLE "approval_requests"
  DROP CONSTRAINT IF EXISTS "approval_requests_different_approver",
  ADD CONSTRAINT "approval_requests_different_approver" CHECK (
    "approved_by_user_id" IS NULL
    OR ("approval_mode" = 'four_eyes' AND "approved_by_user_id" <> "requested_by_user_id")
    OR ("approval_mode" = 'self_administrative' AND "approved_by_user_id" = "requested_by_user_id")
  );

ALTER TABLE "approval_requests"
  DROP CONSTRAINT IF EXISTS "approval_requests_mode_valid",
  ADD CONSTRAINT "approval_requests_mode_valid" CHECK (
    "approval_mode" IN ('four_eyes', 'self_administrative')
  );

ALTER TABLE "approval_requests"
  DROP CONSTRAINT IF EXISTS "approval_requests_self_admin_rules_chk",
  ADD CONSTRAINT "approval_requests_self_admin_rules_chk" CHECK (
    "approval_mode" = 'four_eyes'
    OR (
      "approval_mode" = 'self_administrative'
      AND "action" IN ('role_template.update', 'platform_role.update', 'platform_user.role_change', 'super_admin.status_change')
      AND (
        "action" <> 'super_admin.status_change'
        OR COALESCE(("payload_snapshot"->>'isSuperAdmin')::boolean, false) = true
      )
      AND "reason" IS NOT NULL
      AND pg_catalog.char_length(pg_catalog.btrim("reason")) >= 10
      AND "mfa_verified_at" IS NOT NULL
    )
  );

ALTER TABLE "approval_requests"
  DROP CONSTRAINT IF EXISTS "approval_requests_status_metadata_chk",
  ADD CONSTRAINT "approval_requests_status_metadata_chk" CHECK (
    ("status" = 'pending'   AND "approved_by_user_id" IS NULL     AND "rejected_by_user_id" IS NULL     AND "resolved_at" IS NULL     AND "executed_at" IS NULL)
    OR ("status" = 'approved'  AND "approved_by_user_id" IS NOT NULL AND "rejected_by_user_id" IS NULL     AND "resolved_at" IS NOT NULL AND "executed_at" IS NULL)
    OR ("status" = 'rejected'  AND "rejected_by_user_id" IS NOT NULL AND "approved_by_user_id" IS NULL     AND "resolved_at" IS NOT NULL AND "executed_at" IS NULL)
    OR ("status" = 'cancelled' AND "rejected_by_user_id" IS NULL                                          AND "resolved_at" IS NOT NULL AND "executed_at" IS NULL)
    OR ("status" = 'expired'                                         AND "rejected_by_user_id" IS NULL     AND "resolved_at" IS NOT NULL AND "executed_at" IS NULL)
    OR ("status" = 'executed'  AND "approved_by_user_id" IS NOT NULL AND "rejected_by_user_id" IS NULL     AND "resolved_at" IS NOT NULL AND "executed_at" IS NOT NULL AND "executed_at" >= "resolved_at")
  );

-- =============================================================================
-- §3  BEFORE INSERT & BEFORE UPDATE Integrity Trigger Functions
-- =============================================================================

CREATE OR REPLACE FUNCTION public.cfms_guard_approval_requests_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_active_sa_count INTEGER;
  v_is_requester_sa BOOLEAN;
BEGIN
  IF NEW."action" NOT IN (
    'tenant.archive',
    'super_admin.status_change',
    'platform_user.role_change',
    'platform_role.update',
    'role_template.update',
    'user.mfa_reset'
  ) THEN
    RAISE EXCEPTION 'GOVERNANCE_EXECUTOR_UNAVAILABLE: action % has no active executor', NEW."action"
      USING ERRCODE = 'P0001';
  END IF;

  IF NEW."dedupe_key" IS NULL OR pg_catalog.btrim(NEW."dedupe_key") = '' THEN
    NEW."dedupe_key" := CASE
      WHEN NEW."action" = 'role_template.update' THEN
        NEW."action" || ':role_template:' || COALESCE(NEW."payload_snapshot"->>'key', NEW."payload_hash")
      WHEN NEW."action" = 'platform_user.role_change' THEN
        NEW."action" || ':user:' || COALESCE(NEW."entity_id"::text, '0') || ':role:' || COALESCE(NEW."payload_snapshot"->>'roleId', NEW."payload_hash")
      ELSE
        NEW."action" || ':' || NEW."entity_type" || ':' || COALESCE(NEW."entity_id"::text, COALESCE(NEW."organization_id"::text, NEW."payload_hash"))
    END;
  END IF;

  IF NEW."approval_mode" = 'self_administrative' THEN
    IF NEW."mfa_verified_at" IS NULL
       OR NEW."mfa_verified_at" < pg_catalog.clock_timestamp() - INTERVAL '10 minutes' THEN
      RAISE EXCEPTION 'SELF_ADMIN_MFA_REQUIRED: recent MFA verification required for self_administrative approval'
        USING ERRCODE = 'P0001';
    END IF;

    SELECT pg_catalog.count(*)::INTEGER
    INTO v_active_sa_count
    FROM public."users"
    WHERE "is_super_admin" = true AND "is_active" = true;

    SELECT EXISTS (
      SELECT 1
      FROM public."users"
      WHERE "id" = NEW."requested_by_user_id"
        AND "is_super_admin" = true
        AND "is_active" = true
    )
    INTO v_is_requester_sa;

    IF v_active_sa_count <> 1 OR NOT v_is_requester_sa THEN
      RAISE EXCEPTION 'SELF_ADMIN_APPROVAL_REQUIRES_SOLE_SUPER_ADMIN: self_administrative allowed only for sole active Super Admin'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.cfms_guard_approval_requests_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_active_sa_count INTEGER;
  v_is_approver_sa  BOOLEAN;
BEGIN
  -- 1. Protected request definition & identity fields are immutable after creation.
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."action" IS DISTINCT FROM OLD."action"
     OR NEW."approval_mode" IS DISTINCT FROM OLD."approval_mode"
     OR NEW."organization_id" IS DISTINCT FROM OLD."organization_id"
     OR NEW."entity_type" IS DISTINCT FROM OLD."entity_type"
     OR NEW."entity_id" IS DISTINCT FROM OLD."entity_id"
     OR NEW."payload_hash" IS DISTINCT FROM OLD."payload_hash"
     OR NEW."payload_snapshot" IS DISTINCT FROM OLD."payload_snapshot"
     OR NEW."dedupe_key" IS DISTINCT FROM OLD."dedupe_key"
     OR NEW."reason" IS DISTINCT FROM OLD."reason"
     OR NEW."mfa_verified_at" IS DISTINCT FROM OLD."mfa_verified_at"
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

  -- 3. Strict state-machine transitions (including approved -> expired).
  IF OLD."status" = 'pending' AND NEW."status" NOT IN ('approved', 'rejected', 'cancelled', 'expired') THEN
    RAISE EXCEPTION 'APPROVAL_REQUEST_INVALID_TRANSITION: pending -> %', NEW."status"
      USING ERRCODE = 'P0001';
  END IF;

  IF OLD."status" = 'approved' AND NEW."status" NOT IN ('executed', 'cancelled', 'expired') THEN
    RAISE EXCEPTION 'APPROVAL_REQUEST_INVALID_TRANSITION: approved -> %', NEW."status"
      USING ERRCODE = 'P0001';
  END IF;

  -- 4. Lock resolution & approver metadata against fabrication or post-hoc changes.
  --    Allow resolved_at to remain unchanged or advance (NEW >= OLD) only for approved -> cancelled;
  --    keep resolved_at strictly immutable for all other transitions (approved -> executed, approved -> expired).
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

  -- 5. Expiry transition & post-expiry execution/approval guards.
  IF NEW."status" = 'expired' AND OLD."expires_at" > pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'APPROVAL_REQUEST_NOT_EXPIRED: cannot expire request before expires_at'
      USING ERRCODE = 'P0001';
  END IF;

  IF NEW."status" IN ('approved', 'executed') AND OLD."expires_at" <= pg_catalog.clock_timestamp() THEN
    RAISE EXCEPTION 'APPROVAL_REQUEST_EXPIRED: expired request cannot be approved or executed'
      USING ERRCODE = 'P0001';
  END IF;

  -- 6. Cancelled & expired-from-approved preservation rules.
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

  IF NEW."status" = 'expired' THEN
    IF OLD."status" = 'pending' AND NEW."approved_by_user_id" IS NOT NULL THEN
      RAISE EXCEPTION 'APPROVAL_REQUEST_FABRICATED_APPROVER: pending -> expired must preserve approved_by_user_id = NULL'
        USING ERRCODE = 'P0001';
    END IF;
    IF OLD."status" = 'approved' AND (NEW."approved_by_user_id" IS NULL OR NEW."approved_by_user_id" IS DISTINCT FROM OLD."approved_by_user_id") THEN
      RAISE EXCEPTION 'APPROVAL_REQUEST_IMMUTABLE_APPROVER: approved -> expired must preserve original approver'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- 7. Mode-specific approval & execution enforcement.
  IF NEW."status" = 'approved' THEN
    IF OLD."approval_mode" = 'four_eyes' THEN
      IF NEW."approved_by_user_id" IS NULL OR NEW."approved_by_user_id" = OLD."requested_by_user_id" THEN
        RAISE EXCEPTION 'FOUR_EYES_VIOLATION: valid non-requester approver required'
          USING ERRCODE = 'P0001';
      END IF;
    ELSIF OLD."approval_mode" = 'self_administrative' THEN
      IF NEW."approved_by_user_id" IS NULL OR NEW."approved_by_user_id" <> OLD."requested_by_user_id" THEN
        RAISE EXCEPTION 'SELF_ADMIN_APPROVAL_MISMATCH: self_administrative requires requester as approver'
          USING ERRCODE = 'P0001';
      END IF;

      SELECT pg_catalog.count(*)::INTEGER
      INTO v_active_sa_count
      FROM public."users"
      WHERE "is_super_admin" = true AND "is_active" = true;

      SELECT EXISTS (
        SELECT 1
        FROM public."users"
        WHERE "id" = NEW."approved_by_user_id"
          AND "is_super_admin" = true
          AND "is_active" = true
      )
      INTO v_is_approver_sa;

      IF v_active_sa_count <> 1 OR NOT v_is_approver_sa THEN
        RAISE EXCEPTION 'SELF_ADMIN_APPROVAL_BLOCKED: sole active Super Admin invariant violated'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  IF NEW."status" = 'executed' AND OLD."approval_mode" = 'self_administrative' THEN
    SELECT pg_catalog.count(*)::INTEGER
    INTO v_active_sa_count
    FROM public."users"
    WHERE "is_super_admin" = true AND "is_active" = true;

    SELECT EXISTS (
      SELECT 1
      FROM public."users"
      WHERE "id" = OLD."approved_by_user_id"
        AND "is_super_admin" = true
        AND "is_active" = true
    )
    INTO v_is_approver_sa;

    IF v_active_sa_count <> 1 OR NOT v_is_approver_sa THEN
      RAISE EXCEPTION 'SELF_ADMIN_EXECUTION_BLOCKED: sole active Super Admin invariant violated'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF NEW."status" = 'rejected' AND (
    NEW."rejected_by_user_id" IS NULL OR NEW."rejected_by_user_id" = OLD."requested_by_user_id"
  ) THEN
    RAISE EXCEPTION 'FOUR_EYES_VIOLATION: valid non-requester rejecter required'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

DO $gov_fn_ownership$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cfms_schema_owner') THEN
    ALTER FUNCTION public.cfms_guard_approval_requests_insert() OWNER TO cfms_schema_owner;
    ALTER FUNCTION public.cfms_guard_approval_requests_integrity() OWNER TO cfms_schema_owner;
  END IF;
END
$gov_fn_ownership$;

REVOKE ALL ON FUNCTION public.cfms_guard_approval_requests_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cfms_guard_approval_requests_integrity() FROM PUBLIC;

DO $gov_fn_revoke$
DECLARE
  v_revokee TEXT;
BEGIN
  FOREACH v_revokee IN ARRAY ARRAY['cfms_app', 'cfms_test_admin', 'cfms_test_bootstrap'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_revokee) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.cfms_guard_approval_requests_insert() FROM %I', v_revokee);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.cfms_guard_approval_requests_integrity() FROM %I', v_revokee);
    END IF;
  END LOOP;
END
$gov_fn_revoke$;

DROP TRIGGER IF EXISTS "approval_requests_insert_guard_trg" ON "approval_requests";
CREATE TRIGGER "approval_requests_insert_guard_trg"
  BEFORE INSERT ON "approval_requests"
  FOR EACH ROW
  EXECUTE FUNCTION public.cfms_guard_approval_requests_insert();

DROP TRIGGER IF EXISTS "approval_requests_integrity_trg" ON "approval_requests";
CREATE TRIGGER "approval_requests_integrity_trg"
  BEFORE UPDATE ON "approval_requests"
  FOR EACH ROW
  EXECUTE FUNCTION public.cfms_guard_approval_requests_integrity();

-- =============================================================================
-- §4  Updated RLS Policies on `approval_requests`
-- =============================================================================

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
    AND (
      "approval_mode" = 'four_eyes'
      OR (
        "approval_mode" = 'self_administrative'
        AND "action" IN ('role_template.update', 'platform_role.update', 'platform_user.role_change', 'super_admin.status_change')
        AND (
          "action" <> 'super_admin.status_change'
          OR COALESCE(("payload_snapshot"->>'isSuperAdmin')::boolean, false) = true
        )
        AND "reason" IS NOT NULL
        AND pg_catalog.char_length(pg_catalog.btrim("reason")) >= 10
        AND "mfa_verified_at" IS NOT NULL
      )
    )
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
    AND (
      "approved_by_user_id" IS NULL
      OR ("approval_mode" = 'four_eyes' AND "approved_by_user_id" <> "requested_by_user_id")
      OR ("approval_mode" = 'self_administrative' AND "approved_by_user_id" = "requested_by_user_id")
    )
    AND ("rejected_by_user_id" IS NULL OR "rejected_by_user_id" <> "requested_by_user_id")
  );
