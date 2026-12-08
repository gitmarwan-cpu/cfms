-- RBAC-AUDIT-01: Audit Log Hardening (ip_address + database-level append-only trigger)
-- Additive migration; does not modify existing audit rows or runtime role ACLs directly
-- (runtime ACL verification and enforcement live in backend/prisma/grants/post-rbac-audit-01-runtime-grants.sql).

ALTER TABLE "audit_logs"
  ADD COLUMN IF NOT EXISTS "ip_address" VARCHAR(64);

-- Enforce append-only semantics at the database trigger layer:
--   - UPDATE is unconditionally forbidden on audit_logs.
--   - DELETE is forbidden on all non-test databases and for runtime application roles.
--     On isolated test databases (cfms_test / cfms_test_*), approved test-cleanup
--     maintenance roles (postgres, cfms_schema_owner, cfms_test_admin) may clean
--     up test fixtures.
CREATE OR REPLACE FUNCTION cfms_guard_audit_logs_append_only()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'AUDIT_LOG_IMMUTABLE: audit_logs records are append-only and cannot be updated'
      USING ERRCODE = 'P0001';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF current_database() ~ '^cfms_test(?:_|$)'
       AND current_user IN ('postgres', 'cfms_schema_owner', 'cfms_test_admin') THEN
      RETURN OLD;
    END IF;

    RAISE EXCEPTION 'AUDIT_LOG_IMMUTABLE: audit_logs records are append-only and cannot be deleted'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "audit_logs_append_only_trg" ON "audit_logs";

CREATE TRIGGER "audit_logs_append_only_trg"
  BEFORE UPDATE OR DELETE
  ON "audit_logs"
  FOR EACH ROW
  EXECUTE FUNCTION cfms_guard_audit_logs_append_only();
