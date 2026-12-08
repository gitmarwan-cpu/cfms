-- WP-06: Escalation configuration destinations & complaints.escalation.manage compatibility check
-- Additive migration; does not alter existing roles or permissions rows directly.

ALTER TABLE "sla_rules"
  ADD COLUMN IF NOT EXISTS "escalation_target_user_id" INTEGER REFERENCES "users"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "escalation_target_organization_id" INTEGER REFERENCES "organizations"("id") ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS "sla_rules_escalation_target_user_id"
  ON "sla_rules" ("escalation_target_user_id");

CREATE INDEX IF NOT EXISTS "sla_rules_escalation_target_organization_id"
  ON "sla_rules" ("escalation_target_organization_id");
