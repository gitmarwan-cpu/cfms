-- Phase: Add independent notifications.outbox.view permission
-- Description: Creates notifications.outbox.view permission and grants it strictly to the authoritative active system tenant admin role template.

-- 1. Pre-flight schema & role compatibility assertion
DO $cfms_preflight$
DECLARE
  v_admin_active BOOLEAN;
  v_existing_module VARCHAR(60);
  v_existing_desc VARCHAR(255);
BEGIN
  -- A. Assert required authoritative system tenant admin template role exists and is active
  SELECT "is_active"
  INTO v_admin_active
  FROM "roles"
  WHERE "code" = 'admin'
    AND "scope" = 'tenant'
    AND "is_system" = true
    AND "organization_id" IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Authoritative system role admin (scope=tenant, is_system=true, organization_id=NULL) is missing. Cannot grant notifications.outbox.view.';
  ELSIF NOT v_admin_active THEN
    RAISE EXCEPTION 'Authoritative system role admin (scope=tenant, is_system=true, organization_id=NULL) exists but is inactive. Cannot grant notifications.outbox.view.';
  END IF;

  -- B. If permission notifications.outbox.view already exists, assert exact compatibility of module and description_ar
  SELECT "module", "description_ar"
  INTO v_existing_module, v_existing_desc
  FROM "permissions"
  WHERE "code" = 'notifications.outbox.view';

  IF FOUND THEN
    IF v_existing_module <> 'notifications' THEN
      RAISE EXCEPTION 'Permission notifications.outbox.view already exists with an incompatible module definition (found "%", expected "notifications").', v_existing_module;
    END IF;

    IF v_existing_desc IS DISTINCT FROM 'عرض صحة صندوق الإشعارات' THEN
      RAISE EXCEPTION 'Permission notifications.outbox.view already exists with an incompatible description_ar (found "%", expected "عرض صحة صندوق الإشعارات").', v_existing_desc;
    END IF;
  END IF;
END
$cfms_preflight$;

-- 2. Create notifications.outbox.view permission idempotently
INSERT INTO "permissions"
  ("code", "module", "description_ar", "create_date", "write_date")
SELECT
  'notifications.outbox.view',
  'notifications',
  'عرض صحة صندوق الإشعارات',
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
WHERE NOT EXISTS (
  SELECT 1 FROM "permissions" WHERE "code" = 'notifications.outbox.view'
);

-- 3. Grant permission strictly to the active system tenant admin template role idempotently
INSERT INTO "role_permissions" ("role_id", "permission_id", "created_at")
SELECT r."id", p."id", CURRENT_TIMESTAMP
FROM "roles" r
JOIN "permissions" p
  ON p."code" = 'notifications.outbox.view'
  AND p."module" = 'notifications'
WHERE r."code" = 'admin'
  AND r."scope" = 'tenant'
  AND r."is_system" = true
  AND r."is_active" = true
  AND r."organization_id" IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM "role_permissions" rp
    WHERE rp."role_id" = r."id" AND rp."permission_id" = p."id"
  );
