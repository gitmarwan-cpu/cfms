-- P0-1 Work Package C: immutable SLA evidence for complaint reclassification.
CREATE TABLE "complaint_sla_history" (
    "id" SERIAL NOT NULL,
    "organization_id" INTEGER NOT NULL,
    "complaint_id" INTEGER NOT NULL,
    "actor_user_id" INTEGER,
    "event_source" VARCHAR(30) NOT NULL,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL,
    "original_cycle_start" TIMESTAMPTZ(6) NOT NULL,
    "previous_category_item_id" INTEGER,
    "new_category_item_id" INTEGER,
    "previous_category_code" VARCHAR(60) NOT NULL,
    "new_category_code" VARCHAR(60) NOT NULL,
    "previous_priority_item_id" INTEGER,
    "new_priority_item_id" INTEGER,
    "previous_priority_code" VARCHAR(60),
    "new_priority_code" VARCHAR(60),
    "previous_is_sensitive" BOOLEAN NOT NULL,
    "new_is_sensitive" BOOLEAN NOT NULL,
    "previous_sla_rule_id" INTEGER,
    "new_sla_rule_id" INTEGER,
    "previous_rule_snapshot" JSONB,
    "new_rule_snapshot" JSONB NOT NULL,
    "previous_first_response_due_at" TIMESTAMPTZ(6),
    "new_first_response_due_at" TIMESTAMPTZ(6) NOT NULL,
    "previous_resolution_due_at" TIMESTAMPTZ(6),
    "new_resolution_due_at" TIMESTAMPTZ(6) NOT NULL,
    "previous_sla_status" VARCHAR(30),
    "new_sla_status" VARCHAR(30) NOT NULL,
    "actual_first_response_at" TIMESTAMPTZ(6),
    "actual_resolution_at" TIMESTAMPTZ(6),
    "previous_first_response_outcome" VARCHAR(20),
    "previous_resolution_outcome" VARCHAR(20),
    "evidence_as_of" TIMESTAMPTZ(6) NOT NULL,
    "previous_escalation_level" INTEGER NOT NULL,
    "new_escalation_level" INTEGER NOT NULL,
    "previous_last_escalated_at" TIMESTAMPTZ(6),
    "new_last_escalated_at" TIMESTAMPTZ(6),

    CONSTRAINT "complaint_sla_history_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "complaint_sla_history_organization_complaint_recorded_at"
  ON "complaint_sla_history"("organization_id", "complaint_id", "recorded_at");
CREATE INDEX "complaint_sla_history_complaint_recorded_at"
  ON "complaint_sla_history"("complaint_id", "recorded_at");
CREATE INDEX "complaint_sla_history_organization_recorded_at"
  ON "complaint_sla_history"("organization_id", "recorded_at");
CREATE INDEX "complaint_sla_history_actor_recorded_at"
  ON "complaint_sla_history"("actor_user_id", "recorded_at");

ALTER TABLE "complaint_sla_history"
  ADD CONSTRAINT "complaint_sla_history_organization_id_fkey"
  FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "complaint_sla_history"
  ADD CONSTRAINT "complaint_sla_history_complaint_id_fkey"
  FOREIGN KEY ("complaint_id") REFERENCES "complaints"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "complaint_sla_history"
  ADD CONSTRAINT "complaint_sla_history_actor_user_id_fkey"
  FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "complaint_sla_history"
  ADD CONSTRAINT "complaint_sla_history_previous_category_item_id_fkey"
  FOREIGN KEY ("previous_category_item_id") REFERENCES "reference_list_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "complaint_sla_history"
  ADD CONSTRAINT "complaint_sla_history_new_category_item_id_fkey"
  FOREIGN KEY ("new_category_item_id") REFERENCES "reference_list_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "complaint_sla_history"
  ADD CONSTRAINT "complaint_sla_history_previous_priority_item_id_fkey"
  FOREIGN KEY ("previous_priority_item_id") REFERENCES "reference_list_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "complaint_sla_history"
  ADD CONSTRAINT "complaint_sla_history_new_priority_item_id_fkey"
  FOREIGN KEY ("new_priority_item_id") REFERENCES "reference_list_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "complaint_sla_history"
  ADD CONSTRAINT "complaint_sla_history_previous_sla_rule_id_fkey"
  FOREIGN KEY ("previous_sla_rule_id") REFERENCES "sla_rules"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "complaint_sla_history"
  ADD CONSTRAINT "complaint_sla_history_new_sla_rule_id_fkey"
  FOREIGN KEY ("new_sla_rule_id") REFERENCES "sla_rules"("id") ON DELETE SET NULL ON UPDATE CASCADE;
