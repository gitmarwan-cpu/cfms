-- WP-02: Dedicated Protected Super Administrator Invariant (users.is_super_admin)
-- Pure schema DDL and database-level isolation safeguards.
-- Intentionally performs ZERO automatic promotion of existing users.

ALTER TABLE "users"
  ADD COLUMN "is_super_admin" BOOLEAN NOT NULL DEFAULT false;

-- Partial index for fast active Super Administrator lookups and counts.
CREATE INDEX "users_active_super_admin_idx"
  ON "users"("id")
  WHERE "is_super_admin" = true AND "is_active" = true;

-- Row-level safeguard: Super Administrators never carry tenant-scoped user attributes.
ALTER TABLE "users"
  ADD CONSTRAINT "users_super_admin_no_tenant_attrs_chk"
  CHECK (
    "is_super_admin" = false
    OR ("default_organization_id" IS NULL AND "primary_organization_node_id" IS NULL)
  );

-- Cross-table safeguard 1: prevent creating or promoting a user to Super Administrator
-- if they hold any tenant membership, tenant role, or tenant attribute.
CREATE OR REPLACE FUNCTION cfms_guard_user_super_admin_isolation()
RETURNS TRIGGER AS $$
BEGIN
  IF COALESCE(NEW."is_super_admin", false) = true THEN
    IF NEW."default_organization_id" IS NOT NULL OR NEW."primary_organization_node_id" IS NOT NULL THEN
      RAISE EXCEPTION 'Super Administrator cannot hold default_organization_id or primary_organization_node_id'
        USING ERRCODE = 'P0001';
    END IF;

    IF TG_OP = 'INSERT' OR COALESCE(OLD."is_super_admin", false) = false THEN
      IF EXISTS (SELECT 1 FROM "user_organizations" WHERE "user_id" = NEW."id") THEN
        RAISE EXCEPTION 'Super Administrator cannot hold tenant memberships'
          USING ERRCODE = 'P0001';
      END IF;

      IF EXISTS (SELECT 1 FROM "user_roles" WHERE "user_id" = NEW."id") THEN
        RAISE EXCEPTION 'Super Administrator cannot hold tenant roles'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "users_super_admin_isolation_trg"
  BEFORE INSERT OR UPDATE OF "is_super_admin", "default_organization_id", "primary_organization_node_id"
  ON "users"
  FOR EACH ROW
  EXECUTE FUNCTION cfms_guard_user_super_admin_isolation();

-- Cross-table safeguard 2: prevent inserting or reassigning (including UPDATE changing user_id)
-- tenant memberships or tenant roles onto any Super Administrator account.
-- Locks the target user row FOR UPDATE in Level 3 order to serialize against promotion.
CREATE OR REPLACE FUNCTION cfms_guard_tenant_assignment_against_super_admin()
RETURNS TRIGGER AS $$
DECLARE
  v_is_super_admin BOOLEAN;
BEGIN
  SELECT u."is_super_admin" INTO v_is_super_admin
  FROM "users" u
  WHERE u."id" = NEW."user_id"
  FOR UPDATE;

  IF COALESCE(v_is_super_admin, false) = true THEN
    RAISE EXCEPTION 'Super Administrator cannot hold tenant memberships or tenant roles (% on %)', TG_OP, TG_TABLE_NAME
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "user_organizations_no_super_admin_trg"
  BEFORE INSERT OR UPDATE
  ON "user_organizations"
  FOR EACH ROW
  EXECUTE FUNCTION cfms_guard_tenant_assignment_against_super_admin();

CREATE TRIGGER "user_roles_no_super_admin_trg"
  BEFORE INSERT OR UPDATE
  ON "user_roles"
  FOR EACH ROW
  EXECUTE FUNCTION cfms_guard_tenant_assignment_against_super_admin();

-- Non-inverting last-active-Super-Admin safeguard for direct SQL UPDATE statements.
-- Does not acquire pg_advisory_xact_lock after users row locking, preserving Level 1 -> Level 3 order.
CREATE OR REPLACE FUNCTION cfms_guard_last_active_super_admin()
RETURNS TRIGGER AS $$
BEGIN
  IF COALESCE(OLD."is_super_admin", false) = true
     AND COALESCE(OLD."is_active", false) = true
     AND (NEW."is_super_admin" = false OR NEW."is_active" = false) THEN
    IF NOT EXISTS (
      SELECT 1
      FROM "users" u
      WHERE u."is_super_admin" = true AND u."is_active" = true
    ) THEN
      RAISE EXCEPTION 'LAST_ACTIVE_SUPER_ADMIN: cannot deactivate or demote the last active Super Administrator'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "users_last_active_super_admin_trg"
  AFTER UPDATE OF "is_super_admin", "is_active"
  ON "users"
  FOR EACH ROW
  EXECUTE FUNCTION cfms_guard_last_active_super_admin();
