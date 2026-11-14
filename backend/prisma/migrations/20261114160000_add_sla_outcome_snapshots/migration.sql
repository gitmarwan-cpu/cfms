-- Existing SLA history rows contain all inputs needed to derive the outcome
-- observed at evidence_as_of. No event timestamp is fabricated by this backfill.
ALTER TABLE "complaint_sla_history"
  ADD COLUMN "new_first_response_outcome" VARCHAR(20),
  ADD COLUMN "new_resolution_outcome" VARCHAR(20);

UPDATE "complaint_sla_history"
SET
  "new_first_response_outcome" = CASE
    WHEN "actual_first_response_at" IS NOT NULL THEN 'not_recomputed'
    WHEN "evidence_as_of" <= "new_first_response_due_at" THEN 'pending'
    ELSE 'breached'
  END,
  "new_resolution_outcome" = CASE
    WHEN "actual_resolution_at" IS NOT NULL AND "actual_resolution_at" <= "new_resolution_due_at" THEN 'met'
    WHEN "actual_resolution_at" IS NOT NULL THEN 'breached'
    WHEN "evidence_as_of" <= "new_resolution_due_at" THEN 'pending'
    ELSE 'breached'
  END;

ALTER TABLE "complaint_sla_history"
  ALTER COLUMN "new_first_response_outcome" SET NOT NULL,
  ALTER COLUMN "new_resolution_outcome" SET NOT NULL;
