-- P0-1 Work Package C: enforce non-null new SLA rule evidence and retention-safe FK behavior.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "complaint_sla_history"
    WHERE "new_sla_rule_id" IS NULL
  ) THEN
    RAISE EXCEPTION 'Cannot enforce complaint_sla_history.new_sla_rule_id NOT NULL: existing rows contain NULL values';
  END IF;
END $$;

ALTER TABLE "complaint_sla_history"
  ALTER COLUMN "new_sla_rule_id" SET NOT NULL;

ALTER TABLE "complaint_sla_history"
  DROP CONSTRAINT "complaint_sla_history_new_sla_rule_id_fkey";

ALTER TABLE "complaint_sla_history"
  ADD CONSTRAINT "complaint_sla_history_new_sla_rule_id_fkey"
  FOREIGN KEY ("new_sla_rule_id") REFERENCES "sla_rules"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
