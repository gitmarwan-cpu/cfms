-- Additive workflow transitions. Existing SLA and status history remain intact.
INSERT INTO "workflow_transitions" (
    "workflow_definition_id", "from_state_id", "to_state_id", "code",
    "name_ar", "name_en", "requires_permission", "create_date", "write_date"
)
SELECT d."id", from_state."id", to_state."id", transition."code",
       transition."name_ar", transition."name_en", NULL, NOW(), NOW()
FROM "workflow_definitions" d
JOIN "workflow_states" from_state ON from_state."workflow_definition_id" = d."id"
JOIN "workflow_states" to_state ON to_state."workflow_definition_id" = d."id"
CROSS JOIN (VALUES
  ('reopen_resolved', 'إعادة فتح الشكوى بعد الحل', 'Reopen Resolved Complaint', 'resolved'),
  ('reopen_closed', 'إعادة فتح الشكوى المغلقة', 'Reopen Closed Complaint', 'closed')
) AS transition("code", "name_ar", "name_en", "from_code")
WHERE d."code" = 'complaint_default'
  AND d."organization_id" IS NULL
  AND from_state."code" = transition."from_code"
  AND to_state."code" = 'in_review'
  AND NOT EXISTS (
    SELECT 1 FROM "workflow_transitions" existing
    WHERE existing."workflow_definition_id" = d."id"
      AND existing."code" = transition."code"
  );
