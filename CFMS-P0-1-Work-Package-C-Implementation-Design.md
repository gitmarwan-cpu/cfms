# CFMS P0-1 — Work Package C: Reclassification Implementation Design

**Mode:** Strict read-only design review  
**Scope:** Complaint category and priority reclassification only  
**Inspection date:** 2026-11-11  
**Confidence:** High for current repository facts; medium for proposed SLA semantics pending approval.

## 1. Verified repository facts

### Git baseline

| Item | Verified value |
|---|---|
| Repository | `D:\cfms-project\cfms` |
| Branch | `feature/admin-ui-ux` |
| HEAD | `46221cd3be4405fc54402a0ac2dbe5125e7b549e` |
| Staged files | None |
| Tests executed | None |
| Database writes | None |

The previously reported Work Package D changes are still present:

- Backend rejection validation: `backend/src/validations/complaintValidation.ts:55-78`.
- Service-level rejection validation and status-history persistence: `backend/src/services/complaintService.ts:1085-1124`.
- Frontend rejection validation and required field presentation: `frontend/src/pages/admin/ComplaintDetailPage.tsx:238-270` and `:965-1017`.
- Focused `in_review` HTTP rejection tests: `backend/tests/complaints.test.js` in the close-authorization suite.

The unrelated WhatsApp receipt logging change remains in `backend/src/services/complaintService.ts:859-863`.

Compared with the readiness report, the relevant additional changes are the completed Work Package D files (`backend/src/validations/complaintValidation.ts` and `backend/tests/complaints.test.js`). No relevant change to the reclassification code path was found because that path does not yet exist. Existing unrelated modified and untracked files remain present and were not changed.

### Current complaint implementation

1. The active complaint model already stores `category_item_id` and nullable `priority_item_id`: `backend/prisma/schema.prisma:253-300`.
2. Complaint creation resolves active category/priority reference items and calculates SLA fields in one transaction: `backend/src/services/complaintService.ts:649-668` and `:682-747`.
3. The only complaint mutation routes are create, status, assignment, escalation, PIN regeneration, and attachments. There is no category/priority update route: `backend/src/routes/complaintRoutes.ts:23-73`.
4. `ComplaintPayload` is creation-oriented, and no service method updates either classification column: `backend/src/services/complaintService.ts:18-43` and `:1037-1154`.
5. The frontend detail model already exposes category/priority IDs and nested reference items, but the API has no reclassification method: `frontend/src/api/adminApi.ts:100-155` and `:208-317`.

### Reference resolution

- `resolveActiveItem()` accepts a list key, code, and trusted organization ID; it requires `is_active = true`: `backend/src/services/referenceDataService.ts:148-157` and `:347-356`.
- The effective-list rule is list-level: an organization-owned list is selected first; otherwise the system list is used. It does not merge individual items from both lists: `backend/src/services/referenceDataService.ts:148-156`.
- Complaint creation uses this resolver for `complaint_category` and `priority`: `backend/src/services/complaintService.ts:649-668`.
- SLA rule validation uses a different predicate that accepts either a global or organization-owned item directly: `backend/src/services/slaService.ts:226-254`.

This difference must be resolved before implementation; otherwise a reference item can be valid for an SLA rule but not valid under the complaint creation/effective-list semantics.

### Visibility, tenant, and node scope

- Authenticated tenant context is resolved from a validated membership, not from a body value: `backend/src/middlewares/tenant.ts:112-176` and `docs/TENANT_ISOLATION.md:3-23`.
- Permission matching requires the effective tenant and supports tenant-wide or exact organization-node grants: `backend/src/middlewares/auth.ts:125-163`.
- Complaint actor scope is derived from trusted tenant-matched permission grants: `backend/src/services/complaintService.ts:147-206`.
- `assertComplaintOperationalAuthority()` currently checks the complaint's assigned node and hides an out-of-scope record as 404: `backend/src/services/complaintService.ts:262-280`.
- Current complaint mutation paths intentionally do not apply read visibility; the API documentation calls node scoping for mutations a separate concern: `docs/API_CONVENTIONS.md:61-64`. Reclassification must add its own service-level node check and must not rely on a client-supplied node or read permission.

### SLA and history

- SLA matching is active-rule based and selects the most specific rule: `backend/src/services/slaService.ts:297-316`.
- Initial deadlines are calculated from `createdAt`; the helper also resets first-response, escalation level, and last escalation fields: `backend/src/services/slaService.ts:318-345`.
- The complaint currently stores only the current SLA rule/deadlines/status and current escalation summary: `backend/prisma/schema.prisma:253-300`.
- Escalation events are append-only records with the rule, levels, reason, actor, assignment snapshot, and timestamp: `backend/prisma/schema.prisma:166-188`.
- The SLA worker evaluates only `new` and `in_review`: `backend/src/services/slaService.ts:13-16` and `:627-655`.
- There is no first-class SLA deadline/compliance history table. `audit_logs` is generic JSON (`backend/prisma/schema.prisma:190-205`), and existing escalation history does not record every prior deadline or rule snapshot.

### Workflow/status facts

The active status enum is `new`, `in_review`, `resolved`, `closed`, and `rejected`: `backend/prisma/schema.prisma:848-854`. Current workflow seed data marks `closed` and `rejected` final and defines no reclassification transition because reclassification is not a status transition: `backend/prisma/seed.ts:150-161` and `:375-394`.

### Audit and permissions

- Audit events accept a transaction client and arbitrary JSON metadata: `backend/src/services/auditService.ts:5-43`.
- Existing status changes update the complaint, status history, audit, and notification within one transaction: `backend/src/services/complaintService.ts:1050-1153`.
- `complaints.reclassify` is not in the current catalog. Active permission seeding is in `backend/prisma/seed.ts:127-148` and role assignment is in `:305-328`; the older Sequelize seeder is historical according to `docs/DATABASE_CONVENTIONS.md:23-27`.
- The current system `admin` seed role receives all catalog permissions, while `STAFF_DEFAULT_CODES` is deliberately limited: `backend/prisma/seed.ts:317-328`.

## 2. Proposed API and service design

### Endpoint

Add:

`PATCH /api/complaints/:id/reclassification`

Request body:

```json
{
  "category": "service_quality",
  "priority": "high"
}
```

Rules:

- At least one of `category` or `priority` must be supplied.
- `category` is a non-empty reference code and cannot be cleared.
- `priority` is a reference code or explicit `null` if clearing priority is approved.
- Reject unknown fields, malformed values, and unchanged effective values with `422`.
- Use reference codes, not client-supplied foreign keys, to match complaint creation and avoid exposing reference ownership decisions to the client. The service resolves the codes to IDs.

### Authorization and status checks

1. Route middleware: `authenticate`, `resolveAuthenticatedTenant`, then `authorizePermission('complaints.reclassify')`.
2. Controller passes only `req.organizationId`, `req.params.id`, the validated body, `req.user.id`, and `resolveComplaintActorScope(...)` to the service.
3. Service loads the complaint by `{ id, organization_id }`; a missing or cross-tenant record returns the existing 404 contract.
4. Service calls `assertComplaintOperationalAuthority(complaint, actorScope, 'complaints.reclassify')`. A node-scoped grant covers only the complaint's assigned node; an unassigned complaint requires a tenant-wide grant. No request field may select the node.
5. Service rejects `closed` and `rejected` with `409` before any reference or SLA mutation. `new`, `in_review`, and `resolved` are allowed.
6. Status is not changed and no workflow transition is created.

### Reference validation and transaction

Resolve the final category and priority against active effective-tenant reference data inside the transaction. The preferred implementation is to make the reference resolver accept the transaction client, or to use equivalent `tx.reference_lists` / `tx.reference_list_items` queries. This prevents a deactivation or list change between validation and update.

The transaction should:

1. Read the complaint's current classification and SLA/escalation fields.
2. Recheck tenant/node authority and allowed status.
3. Resolve the final active category/priority items.
4. Match the new SLA rule.
5. Insert the immutable SLA snapshot if the schema change is approved.
6. Update category, priority, any explicitly approved sensitivity effect, current SLA fields, and write metadata.
7. Record `complaint.reclassified` through `recordAuditEvent(tx, ...)`.
8. Return the updated complaint using the existing detail mapper.

Use an optimistic concurrency guard in the update (`id`, tenant, status, and previous category/priority or `write_date`) and require exactly one updated row. A conflict returns `409` and does not write history or audit. This preserves the existing transaction pattern without silently overwriting a concurrent reclassification.

### Error contract

Use the existing response shape `{ success: false, message, details }` from `backend/src/middlewares/validate.ts:6-15` and `backend/src/middlewares/errorHandler.ts:10-24`:

| Situation | Status | Contract |
|---|---:|---|
| Missing/invalid authentication | 401 | Existing authentication error |
| No tenant-scoped `complaints.reclassify` grant | 403 | Existing authorization error |
| Missing, foreign-tenant, or node-out-of-scope complaint | 404 | Existing existence-hiding contract |
| `closed` or `rejected` complaint | 409 | Final-status error |
| Malformed body, no effective change, inactive/unknown/wrong-list item | 422 | Validation/reference error |
| Concurrent update detected | 409 | Conflict; no partial audit/history |

## 3. SLA recalculation policy

### Recommended policy, pending product approval

Use the existing rule matcher (`matchSlaRule`) and the current engine's original `createdAt` anchor. This avoids granting a fresh SLA window merely because classification changed:

- Recompute `sla_rule_id`, `sla_due_at`, and `sla_first_response_due_at` from the original complaint creation time and the new rule.
- Preserve `sla_first_responded_at` exactly; never reset it.
- Recompute current `sla_status` from the new due date and current status using existing status semantics.
- Preserve `escalation_level` and `last_escalated_at`; never reduce or zero them.
- Preserve all existing `complaint_escalation_events`; do not create a synthetic escalation event for reclassification.
- If no active SLA rule matches, set the current rule/deadlines to null and current status to `none`, but retain escalation fields and the historical snapshot.
- For `resolved`, no worker escalation is resumed because the existing worker treats only `new` and `in_review` as open. Reclassification must not reopen the complaint.

This policy can make a newly selected deadline immediately overdue. That is a deliberate consequence of preserving elapsed time, and is preferable to silently granting a new SLA period. The previous and new SLA states must be visible in history/audit so a later `on_track` or `none` state cannot erase evidence of an earlier breach.

### Schema capability assessment

The current schema can store the current reclassification in `complaints` and an old/new snapshot in `audit_logs.metadata`, but it cannot provide a reliable first-class SLA compliance history. Existing `complaint_escalation_events` preserves escalation events only, not every prior rule/deadline/status snapshot.

Recommended minimum migration:

`complaint_sla_history` with tenant and complaint ownership plus immutable fields for:

- actor and timestamp;
- previous/new category and priority item IDs;
- previous/new SLA rule IDs;
- previous/new resolution and first-response deadlines;
- previous/new SLA status;
- previous/new escalation level and last-escalated timestamp;
- a marker for the reclassification event/version.

Add Prisma model, complaint and organization relations, complaint/timestamp indexes, and foreign keys with `SET NULL` where historical references may later be deactivated. The migration must be a new forward-only Prisma migration under `backend/prisma/migrations`; do not alter the baseline migration.

If the product accepts audit JSON as the sole historical evidence, no schema migration is strictly required for the category/priority columns. That is weaker for compliance queries and is not the recommended production design.

### Unresolved SLA decisions

Approval is required for:

1. Original-creation anchoring (recommended) versus a new/remaining-time anchor at reclassification time.
2. Whether a prior breach must remain a visible current-state flag when the new rule's deadline is later. A history row preserves evidence, but the current `sla_status` alone cannot express both states.
3. Whether category metadata `forcesSensitive` changes `is_sensitive` during reclassification. Current creation uses `payload.isSensitive || categoryMeta.forcesSensitive` (`backend/src/services/complaintService.ts:734-740`), but no update policy exists. Recommendation: never clear an existing true value automatically; setting it true from a new forcing category requires explicit product approval because it changes sensitivity/access behavior.
4. Whether clearing priority is allowed. The active column is nullable, but the product/UI policy is not defined.

## 4. Audit and permission design

### Permission

Define `complaints.reclassify` in module `complaints` with an Arabic description such as “إعادة تصنيف الشكاوى”. Add it to the active permission catalog in `backend/prisma/seed.ts:127-138`.

Recommended assignment behavior:

- Do not add it to `STAFF_DEFAULT_CODES`.
- Do not treat `complaints.assign`, `complaints.close`, or any status permission as an implicit substitute.
- Custom tenant roles receive it only when explicitly selected through the existing role-permission management path.
- The current system-admin convention grants all catalog permissions to the system `admin` role (`backend/prisma/seed.ts:317-320`). Whether `complaints.reclassify` should follow that convention or require an explicit system-admin grant is a product decision; it must not be assumed that every human administrator should receive it.

### Audit event

Record exactly one event per successful reclassification:

`action: 'complaint.reclassified'`, `entityType: 'complaint'`, `entityId: complaint.id`, tenant and actor from trusted context.

Suggested metadata:

```json
{
  "previousCategoryItemId": 1,
  "newCategoryItemId": 2,
  "previousCategoryCode": "service_quality",
  "newCategoryCode": "safeguarding",
  "previousPriorityItemId": 3,
  "newPriorityItemId": 4,
  "previousPriorityCode": "normal",
  "newPriorityCode": "high",
  "previousSlaRuleId": 10,
  "newSlaRuleId": 12,
  "previousSlaDueAt": "...",
  "newSlaDueAt": "...",
  "previousSlaFirstResponseDueAt": "...",
  "newSlaFirstResponseDueAt": "...",
  "previousSlaStatus": "overdue",
  "newSlaStatus": "overdue"
}
```

Do not include complaint description, complainant contact details, tracking PIN, or other sensitive content. Audit and complaint/history writes must use the same Prisma transaction. Do not emit a second generic status-change event because reclassification is not a status transition.

## 5. Frontend design

Make the smallest changes to the existing detail page:

1. Add `canReclassify = hasPermission('complaints.reclassify', activeOrganizationId)` alongside the existing permission checks (`frontend/src/pages/admin/ComplaintDetailPage.tsx:43-73`).
2. Render category/priority edit controls only when `canReclassify` and `data.status` is one of `new`, `in_review`, or `resolved`. Do not render editable controls for `closed` or `rejected`; the backend still enforces this.
3. Load active items through the existing admin reference-data API (`frontend/src/api/adminApi.ts:600-604`) or a narrowly typed wrapper. Do not hardcode options.
4. Add `reclassifyComplaint(id, payload)` to `frontend/src/api/adminApi.ts` using the new endpoint.
5. Preserve current page error handling (`ApiClientError`) and display server validation/reference/final-status errors in the existing alert area.
6. On success, replace `data` with the returned complaint and show the resulting category, priority, SLA rule/deadline, and any available history indication. No redesign or unrelated CSS changes.

The current page uses `complaints.assign` for status actions and `complaints.escalate` for escalation (`frontend/src/pages/admin/ComplaintDetailPage.tsx:46-61`); reclassification must not reuse either check.

## 6. Focused test matrix

### Backend HTTP/service tests

Add tests in the existing complaint test/scoping structure:

1. `complaints.reclassify` granted tenant-wide: category-only, priority-only, and combined changes succeed.
2. Permission denied when the caller has `complaints.assign` only, `complaints.close` only, or no reclassification grant.
3. Permission grant from another tenant is rejected.
4. Node-scoped grant succeeds only for a complaint assigned to that exact node; sibling-node, unassigned, and cross-node cases follow the approved operational rule.
5. `new`, `in_review`, and `resolved` succeed; `closed` and `rejected` return 409 with no complaint/history/audit changes.
6. Unknown, inactive, global/tenant-inapplicable, wrong-list, and cross-tenant reference items return 422 with no partial update.
7. Category-only preserves priority; priority-only preserves category; combined changes both; priority clearing follows the approved decision.
8. Correct SLA rule and deadline recalculation, including no matching rule.
9. Previously breached complaint retains immutable SLA snapshot and existing escalation level/timestamp/events.
10. Already escalated complaint does not receive a synthetic escalation event or reset its level.
11. Audit has exactly one `complaint.reclassified` event with old/new classification and SLA metadata and no sensitive complaint content.
12. Concurrent stale updates return 409 and do not create a misleading audit/history row.

Relevant existing patterns are in `backend/tests/complaints.test.js:393-503`, `backend/tests/complaintMutationScoping.test.js:305-430`, `backend/tests/complaintVisibility.test.js:416-459`, `backend/tests/referenceData.test.js:35-98`, and `backend/tests/sla.test.js:81-194`.

### Frontend tests

Cover permission visibility, status gating, active option loading, successful update of displayed data/SLA fields, and 422/403/409 server-error presentation. Keep tests aligned with the existing frontend test framework if/when one is established for admin pages; no new framework is proposed.

## 7. Risks and dependencies

- SLA deadline semantics are under-specified; implementing before approval can either grant time unfairly or create an immediate breach unexpectedly.
- The current reference resolver and SLA-rule validator use different global/tenant inheritance predicates.
- Without a first-class SLA history table, audit JSON can preserve evidence but is less queryable and easier to omit from compliance reporting.
- Reclassifying a category that changes sensitivity may alter access and SLA matching; this is not safe to infer.
- Current mutation node scoping is service-level and differs from read visibility; the new endpoint must explicitly use `complaints.reclassify` against the complaint's trusted assigned node.
- Changing an SLA rule while preserving an existing escalation level can leave the level above the new rule's maximum. Reducing the level would violate the approved history-preservation rule; future escalation behavior must be defined.
- Reference deactivation and concurrent reclassification require transaction-aware lookup and optimistic conflict handling.

## 8. Unresolved product/technical decisions requiring approval

1. SLA deadline anchor and behavior after an earlier breach.
2. Whether an immutable `complaint_sla_history` table is mandatory or audit JSON is sufficient.
3. Whether `is_sensitive` changes when the new category has `forcesSensitive` metadata.
4. Whether priority can be cleared.
5. Exact node-scope rule for an unassigned complaint and whether reclassification requires a separate read-visibility grant in addition to the dedicated mutation grant.
6. Whether the system `admin` role receives the new permission automatically under the current all-catalog convention.
7. Whether the API accepts reference codes only (recommended) or numeric item IDs.

## 9. Recommended implementation sequence

1. Approve the seven decisions above, especially SLA anchoring/history and permission defaults.
2. Add `complaints.reclassify` to the active catalog/seed path and define explicit role assignment behavior.
3. If approved, add the forward-only SLA history schema/migration and Prisma relations.
4. Make reference resolution transaction-aware and define one effective-list inheritance rule.
5. Add request validation, route, thin controller, and service authorization/status checks.
6. Implement the atomic classification update, SLA recalculation, history snapshot, and single audit event with concurrency protection.
7. Add backend HTTP/service tests, including tenant/node and SLA-history cases.
8. Add the typed frontend API and detail-page controls with permission/status gating.
9. Add frontend tests and run the targeted verification suite after approval.

## 10. Read-only confirmation

No application source, Prisma schema, migration, dependency, permission assignment, database contents, branch, commit, index, or Git configuration was modified during this inspection. No tests were executed. The only file created for this deliverable is this design report; all previously existing modified and untracked files were preserved.
