-- Additive communication metadata. Apply only through the approved Prisma
-- migration process after reviewing the target database identity.
ALTER TABLE "complaint_communication_outcomes"
  ADD COLUMN "channel" VARCHAR(20),
  ADD COLUMN "idempotency_key" VARCHAR(255);

ALTER TABLE "complaint_communication_outcomes"
  ADD CONSTRAINT "complaint_communication_outcomes_channel_check"
  CHECK ("channel" IS NULL OR "channel" IN ('phone', 'email', 'whatsapp', 'in_person', 'other'));

CREATE UNIQUE INDEX "complaint_communication_outcomes_idempotency_unique"
  ON "complaint_communication_outcomes"("organization_id", "complaint_id", "recorded_by_user_id", "idempotency_key");
