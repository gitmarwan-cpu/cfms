-- Tenant RBAC completion: explicit user permission exceptions and server-side
-- JWT session revocation.  This migration intentionally adds no role grants.
-- Existing roles retain exactly their current permissions.
--
-- IMPORTANT (Runtime DB Role): cfms_app has no blanket default privileges on
-- new tables/sequences. Before starting the updated runtime, the DBA must
-- grant SELECT, INSERT, UPDATE on "user_permission_overrides" and
-- "user_sessions", and USAGE on "user_permission_overrides_id_seq" to cfms_app
-- (see docs/DATABASE_ROLE_SETUP.md).

-- 1. Pre-flight data integrity and permission catalog compatibility checks
DO $cfms_preflight$
DECLARE
  v_dup_roles INTEGER;
  v_perm RECORD;
  v_existing RECORD;
BEGIN
  SELECT COUNT(*) INTO v_dup_roles
  FROM (
    SELECT "user_id", "role_id", "organization_id", COALESCE("organization_node_id", 0) AS scope_node
    FROM "user_roles"
    GROUP BY "user_id", "role_id", "organization_id", COALESCE("organization_node_id", 0)
    HAVING COUNT(*) > 1
  ) dup;

  IF v_dup_roles > 0 THEN
    RAISE EXCEPTION 'Cannot recreate user_roles_scope_unique: % duplicate (user_id, role_id, organization_id, COALESCE(organization_node_id, 0)) group(s) exist. Resolve duplicates before migrating.', v_dup_roles;
  END IF;

  FOR v_perm IN
    SELECT * FROM (VALUES
      ('users.create', 'users', 'إنشاء المستخدمين'),
      ('users.update', 'users', 'تعديل المستخدمين'),
      ('users.delete', 'users', 'حذف أو إلغاء تفعيل المستخدمين'),
      ('users.export', 'users', 'تصدير المستخدمين'),
      ('roles.create', 'roles', 'إنشاء الأدوار'),
      ('roles.update', 'roles', 'تعديل الأدوار والصلاحيات'),
      ('roles.delete', 'roles', 'حذف الأدوار'),
      ('roles.assign', 'roles', 'إسناد الأدوار للمستخدمين'),
      ('audit_logs.view', 'audit', 'عرض سجل تدقيق المستأجر'),
      ('audit_logs.export', 'audit', 'تصدير سجل تدقيق المستأجر'),
      ('sessions.view', 'sessions', 'عرض جلسات وأجهزة المستخدمين'),
      ('sessions.revoke', 'sessions', 'إلغاء جلسات المستخدمين'),
      ('permissions.assign', 'permissions', 'منح أو رفض الصلاحيات الفردية للمستخدمين')
    ) AS expected("code", "module", "description_ar")
  LOOP
    SELECT "module", "description_ar" INTO v_existing
    FROM "permissions"
    WHERE "code" = v_perm."code";

    IF FOUND THEN
      IF v_existing."module" <> v_perm."module" OR v_existing."description_ar" IS DISTINCT FROM v_perm."description_ar" THEN
        RAISE EXCEPTION 'Permission % already exists with an incompatible definition (found module=%, expected module=%).',
          v_perm."code", v_existing."module", v_perm."module";
      END IF;
    END IF;
  END LOOP;
END
$cfms_preflight$;

CREATE TYPE "enum_permission_override_effect" AS ENUM ('grant', 'deny');

CREATE TABLE "user_permission_overrides" (
  "id" SERIAL PRIMARY KEY,
  "user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "permission_id" INTEGER NOT NULL REFERENCES "permissions"("id") ON DELETE CASCADE,
  "organization_id" INTEGER NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "organization_node_id" INTEGER REFERENCES "organizations"("id") ON DELETE CASCADE,
  "effect" "enum_permission_override_effect" NOT NULL,
  "expires_at" TIMESTAMPTZ(6),
  "revoked_at" TIMESTAMPTZ(6),
  "revoked_by_user_id" INTEGER REFERENCES "users"("id") ON DELETE SET NULL,
  "create_date" TIMESTAMPTZ(6) NOT NULL,
  "write_date" TIMESTAMPTZ(6) NOT NULL,
  "create_uid" INTEGER REFERENCES "users"("id") ON DELETE SET NULL,
  "write_uid" INTEGER REFERENCES "users"("id") ON DELETE SET NULL,
  CONSTRAINT "user_permission_overrides_expiry_valid"
    CHECK ("expires_at" IS NULL OR "expires_at" > "create_date")
);

CREATE INDEX "user_permission_overrides_effective"
  ON "user_permission_overrides" ("user_id", "organization_id", "revoked_at", "expires_at");
CREATE INDEX "user_permission_overrides_scope"
  ON "user_permission_overrides" ("organization_id", "organization_node_id");
CREATE INDEX "user_permission_overrides_permission_id"
  ON "user_permission_overrides" ("permission_id");
-- Expression + partial unique index preventing concurrent duplicate active overrides
CREATE UNIQUE INDEX "user_permission_overrides_active_unique"
  ON "user_permission_overrides" ("user_id", "permission_id", "organization_id", COALESCE("organization_node_id", 0))
  WHERE "revoked_at" IS NULL;

-- Recreate role-assignment scope uniqueness lost when legacy org_unit_id was dropped
CREATE UNIQUE INDEX "user_roles_scope_unique"
  ON "user_roles" ("user_id", "role_id", "organization_id", COALESCE("organization_node_id", 0));

CREATE TABLE "user_sessions" (
  "id" UUID PRIMARY KEY,
  "user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "device_id" VARCHAR(150),
  "user_agent" VARCHAR(500),
  "ip_address" VARCHAR(64),
  "created_at" TIMESTAMPTZ(6) NOT NULL,
  "last_activity_at" TIMESTAMPTZ(6) NOT NULL,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "revoked_at" TIMESTAMPTZ(6),
  "revoked_by_user_id" INTEGER REFERENCES "users"("id") ON DELETE SET NULL,
  "revocation_reason" VARCHAR(100),
  CONSTRAINT "user_sessions_expiry_valid" CHECK ("expires_at" > "created_at")
);

CREATE INDEX "user_sessions_active" ON "user_sessions" ("user_id", "revoked_at", "expires_at");
CREATE INDEX "user_sessions_expires_at" ON "user_sessions" ("expires_at");

-- The platform stays backward-compatible while new granular permissions are
-- introduced.  They are catalog entries only; no existing role is changed.
INSERT INTO "permissions" ("code", "module", "description_ar", "create_date", "write_date")
VALUES
  ('users.create', 'users', 'إنشاء المستخدمين', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('users.update', 'users', 'تعديل المستخدمين', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('users.delete', 'users', 'حذف أو إلغاء تفعيل المستخدمين', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('users.export', 'users', 'تصدير المستخدمين', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('roles.create', 'roles', 'إنشاء الأدوار', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('roles.update', 'roles', 'تعديل الأدوار والصلاحيات', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('roles.delete', 'roles', 'حذف الأدوار', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('roles.assign', 'roles', 'إسناد الأدوار للمستخدمين', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('audit_logs.view', 'audit', 'عرض سجل تدقيق المستأجر', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('audit_logs.export', 'audit', 'تصدير سجل تدقيق المستأجر', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('sessions.view', 'sessions', 'عرض جلسات وأجهزة المستخدمين', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('sessions.revoke', 'sessions', 'إلغاء جلسات المستخدمين', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('permissions.assign', 'permissions', 'منح أو رفض الصلاحيات الفردية للمستخدمين', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;
