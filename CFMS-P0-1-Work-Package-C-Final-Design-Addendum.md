# CFMS P0-1 — Work Package C: Final Design Addendum

**Mode:** Strict read-only final design clarification  
**Scope:** Complaint category and priority reclassification  
**Inspection date:** 2026-11-14  
**Confidence:** High for repository facts; high for the approved design decisions; medium for the sensitivity-security boundary because the current implementation has no sensitivity-based access predicate.

## 1. Executive conclusion

The reclassification design is implementation-ready as an atomic, tenant-scoped complaint mutation after applying the approved decisions in this addendum. The existing complaint model already has category, priority, status, SLA, and escalation fields. The missing capability is the route/service/validation layer and an immutable SLA-history model.

There is one material security boundary that must be stated explicitly: `is_sensitive` currently changes classification, filtering, reporting, and frontend presentation, but it does not change backend authorization. If “sensitive” is intended to mean confidentiality or restricted access, implementation is blocked until an approved sensitivity access rule is supplied. If it is classification metadata only, the reclassification implementation can proceed without broadening any existing read scope.

No implementation was performed. The original design report was not modified.

## 2. Actual Git baseline and preservation

| Item | Verified value |
|---|---|
| Repository | `D:\cfms-project\cfms` |
| Branch | `feature/admin-ui-ux` |
| HEAD | `46221cd3be4405fc54402a0ac2dbe5125e7b549e` |
| Staged files | None |
| Tests executed | None |
| Database access/writes | None |

The historical baseline supplied in the request matches the actual branch and HEAD. The working tree is not clean and contains existing Work Package D and unrelated changes:

```text
 M backend/src/services/complaintService.ts
 M backend/src/services/organizationService.ts
 M backend/src/services/whatsappService.ts
 M backend/src/utils/encryption.ts
 M backend/src/validations/complaintValidation.ts
 M backend/src/validations/organizationValidation.ts
 M backend/tests/complaints.test.js
 M backend/tests/organization.test.js
 M frontend/src/api/adminApi.ts
 M frontend/src/pages/admin/ComplaintDetailPage.tsx
 M frontend/src/pages/admin/OrganizationPage.tsx
?? CFMS-P0-1-Readiness-Report.md
?? CFMS-P0-1-Work-Package-C-Implementation-Design.md
?? CFMS_bb61033_final_review.patch
?? backend/tests/whatsappService.test.js
```

All existing files remain present. In particular, the Work Package D rejection changes and the unrelated WhatsApp receipt logging change at `backend/src/services/complaintService.ts:859-863` remain untouched. No source file, schema, migration, database, Git index, branch, commit, or original design report was modified. This addendum is the only new file created for this task.

## 3. Verified repository facts

### Complaint and API paths

- Active complaint columns include `category_item_id`, nullable `priority_item_id`, `is_sensitive`, `status`, `sla_rule_id`, both SLA deadlines, `sla_first_responded_at`, `sla_status`, `escalation_level`, and `last_escalated_at`: `backend/prisma/schema.prisma:253-300`.
- There is no classification update endpoint in the current complaint router. Existing mutations are status, assignment, escalation, PIN regeneration, and attachments: `backend/src/routes/complaintRoutes.ts:23-73`.
- Complaint creation resolves category and priority through `resolveActiveItem()` and calculates SLA fields inside a transaction: `backend/src/services/complaintService.ts:649-668` and `:682-747`.
- Detail responses already map category/priority and SLA values, and include status/escalation history: `backend/src/services/complaintService.ts:520-647` and `:399-403`.

### SLA semantics actually implemented

- `calculateDueDates()` adds rule hours to the supplied cycle anchor: `backend/src/services/slaService.ts:114-119`.
- `resolveComplaintSlaFields()` currently uses `complaint.createdAt`, sets both deadlines, sets `sla_first_responded_at` to null, sets `sla_status` to `on_track`, and resets escalation fields to zero/null: `backend/src/services/slaService.ts:318-345`.
- `computeSlaStatus()` uses only `sla_due_at` and complaint status. It returns `overdue` when the deadline has passed, including for terminal statuses; it has no separate first-response status: `backend/src/services/slaService.ts:121-135`.
- Status changes preserve an existing first-response timestamp or set it when leaving `new`; they do not recalculate deadlines: `backend/src/services/slaService.ts:780-798` and `backend/src/services/complaintService.ts:1096-1112`.
- The current code has no worker path that evaluates `sla_first_response_due_at`. The worker selects open complaints with non-null `sla_due_at`, then evaluates resolution SLA and escalation: `backend/src/services/slaService.ts:627-673`.

### Escalation actually implemented

- `complaint_escalation_events` is an immutable event table containing the rule ID, level transition, reason, actor, assignment snapshot, and timestamp: `backend/prisma/schema.prisma:166-188`.
- The worker computes a target level using the current level and the matched rule maximum: `backend/src/services/slaService.ts:661-673`.
- Persistence is guarded by `escalation_level < toLevel`; it updates the summary and creates an event only when the level increases: `backend/src/services/slaService.ts:570-625`.

### Reference resolution

- `resolveActiveItem()` requires an active item and selects an organization-owned reference list first, otherwise the global system list: `backend/src/services/referenceDataService.ts:148-156` and `:347-356`.
- Complaint creation uses that effective-list behavior: `backend/src/services/complaintService.ts:649-668`.
- SLA rule validation instead accepts an active item whose list belongs either to the organization or is global: `backend/src/services/slaService.ts:226-254`.

These are not equivalent inheritance rules. Reclassification must use one canonical effective-reference rule for both selected items and SLA matching.

### Tenant, node, and read visibility

- Authenticated tenant context comes from validated membership and `req.organizationId`, not request body/query data: `backend/src/middlewares/tenant.ts:112-176` and `docs/TENANT_ISOLATION.md:3-23`.
- Tenant permission matching requires the active organization and permits either a tenant-wide grant or an exact organization-node grant: `backend/src/middlewares/auth.ts:125-163`.
- Complaint actor scope is derived from tenant-matched trusted grants: `backend/src/services/complaintService.ts:147-206`.
- `assertComplaintOperationalAuthority()` checks the complaint's assigned organization node and uses 404 for out-of-scope operational records: `backend/src/services/complaintService.ts:262-280`.
- Read visibility is applied to list/detail/attachment reads through `withComplaintVisibility()`: `backend/src/services/complaintService.ts:868-950` and `:953-971`. Mutation callers currently omit read visibility; the API documentation identifies mutation node scoping as a separate concern: `docs/API_CONVENTIONS.md:61-64`.

### Sensitivity paths

The backend currently uses `is_sensitive` in these ways:

- Creation: category metadata may force `is_sensitive = true`: `backend/src/services/complaintService.ts:734-764`.
- List filtering: callers may filter by `isSensitive`, but this is not an access restriction: `backend/src/services/complaintService.ts:889-903`.
- Detail and attachment reads: visibility is based on tenant, user, and assigned-node scope; no sensitivity predicate is added: `backend/src/services/complaintService.ts:934-971`.
- Reporting: the report counts sensitive complaints but does not hide them based on sensitivity: `backend/src/services/reportService.ts:25-65`; the route requires `complaints.view_all`: `backend/src/routes/reportRoutes.ts:8-10`.
- Frontend: list/detail/dashboard pages display sensitive badges or filters, but do not enforce backend access: `frontend/src/pages/admin/ComplaintListPage.tsx:51-63`, `:190-205`, and `frontend/src/pages/admin/ComplaintDetailPage.tsx:450-454`.

No complaint export route was found. The current evidence therefore supports “sensitive classification metadata,” not “confidential complaint access.”

## 4. Final SLA semantics

The approved anchor is the original complaint cycle start, represented by `complaints.create_date` and exposed as `createdAt`. Reclassification must not reset it or grant a fresh full SLA period.

### On successful reclassification

1. Match the new active rule using the final category, final priority, complaint type, and final sensitivity value.
2. Calculate `new_sla_first_response_due_at = create_date + newRule.first_response_hours`.
3. Calculate `new_sla_due_at = create_date + newRule.resolution_hours`.
4. Preserve `sla_first_responded_at` exactly. The reclassification service must not call the existing `resolveComplaintSlaFields()` as a whole because that helper resets it and also resets escalation state (`backend/src/services/slaService.ts:318-345`). The implementation should reuse `matchSlaRule()` and `calculateDueDates()` while constructing a narrower update patch.
5. Set `sla_status` from the new resolution deadline and current status using the existing `computeSlaStatus()` semantics (`backend/src/services/slaService.ts:121-135`). There is currently one combined SLA status; no separate first-response status exists.
6. Preserve `escalation_level` and `last_escalated_at` exactly. Preserve all existing escalation events.

### First-response evidence

The new first-response deadline is the current target under the newly selected rule. It must not rewrite historical performance. For every history row, store:

- the previous first-response deadline;
- the new first-response deadline;
- the actual first-response timestamp, if any;
- the previous target outcome at reclassification (`pending`, `met`, or `breached`);
- the timestamp at which that outcome was determined.

If first response already occurred, the actual timestamp remains authoritative and the complaint is no longer treated as awaiting first response. The new deadline is retained as the target associated with the new active rule, but it must not be presented as if the new rule had governed the earlier response. The existing model has no first-response status field and the worker does not evaluate this deadline; the history snapshot is therefore required for reliable compliance reconstruction.

### Resolution evidence

The current `sla_status` is resolution-oriented. For an open complaint, a past `sla_due_at` means the new active target is immediately overdue. For a resolved complaint, `computeSlaStatus()` returns `met` or `overdue` according to the current deadline and current time. The implementation must preserve the prior target/outcome in history rather than rewrite it. The actual resolution timestamp can be derived from the status-history row whose `to_status` is `resolved`; the service should snapshot that timestamp when calculating compliance evidence. Status history is mapped from `complaint_status_history`: `backend/src/services/complaintService.ts:619-628`, and status changes write it atomically: `backend/src/services/complaintService.ts:1115-1124`.

## 5. Previously breached complaint behavior

If either recalculated deadline is already in the past at reclassification time:

- The new resolution target is immediately considered overdue when `sla_due_at` is in the past and the status is open or terminal, following `computeSlaStatus()`.
- The original breach evidence remains in the SLA-history snapshot, including the old rule, old deadline, old status, first-response timestamp, and prior compliance outcome.
- The current `sla_status` represents the newly applicable resolution target only. It is not a replacement for historical compliance; consumers must use `complaint_sla_history` for the earlier target/outcome.
- The worker will detect the overdue state on its next cycle because it selects `new`/`in_review` complaints with non-null `sla_due_at` and recomputes status from that deadline: `backend/src/services/slaService.ts:635-673`.
- No fresh SLA period is granted, because both deadlines are anchored to `create_date`.

If a complaint has already received a first response, the worker's current resolution-only behavior means first-response compliance is not recomputed by the worker. The history snapshot is the authoritative evidence for that earlier first-response target.

## 6. Proposed immutable `complaint_sla_history` model

The current complaint row and generic `audit_logs.metadata` are insufficient for reliable, queryable SLA history. Add a first-class immutable model through a new forward-only Prisma migration.

### Smallest recommended model

```text
complaint_sla_history
  id                              Int primary key
  organization_id                 Int not null
  complaint_id                    Int not null
  actor_user_id                   Int nullable
  event_source                    String not null      // 'reclassification'
  recorded_at                     DateTime not null
  original_cycle_start            DateTime not null

  previous_category_item_id      Int nullable
  new_category_item_id           Int nullable
  previous_category_code         String not null
  new_category_code              String not null
  previous_priority_item_id      Int nullable
  new_priority_item_id           Int nullable
  previous_priority_code         String nullable
  new_priority_code              String nullable

  previous_sla_rule_id           Int nullable
  new_sla_rule_id                Int not null
  previous_rule_snapshot         Json nullable
  new_rule_snapshot              Json not null

  previous_first_response_due_at DateTime nullable
  new_first_response_due_at      DateTime not null
  previous_resolution_due_at     DateTime nullable
  new_resolution_due_at          DateTime not null
  previous_sla_status             String nullable
  new_sla_status                  String not null

  actual_first_response_at       DateTime nullable
  actual_resolution_at            DateTime nullable
  previous_first_response_outcome String nullable
  previous_resolution_outcome     String nullable
  evidence_as_of                 DateTime not null

  previous_escalation_level      Int not null
  new_escalation_level            Int not null
  previous_last_escalated_at      DateTime nullable
  new_last_escalated_at           DateTime nullable
```

The exact Prisma naming may follow the repository's snake_case convention. The required relations are:

- `organization_id → organizations.id`;
- `complaint_id → complaints.id`;
- nullable `actor_user_id → users.id`;
- nullable previous/new item IDs → `reference_list_items.id`;
- nullable previous/new rule IDs → `sla_rules.id`.

Reference codes and rule parameter JSON are immutable snapshots, not derived values. IDs remain useful for joins while codes/parameters preserve evidence if an item or rule is later deactivated or renamed. The rule snapshot should contain only relevant parameters: complaint type, category/priority IDs, sensitivity criterion, first-response hours, resolution hours, escalation interval, maximum level, and active state at the time of reclassification.

Recommended indexes:

- `(organization_id, complaint_id, recorded_at)` for tenant-scoped complaint history;
- `(complaint_id, recorded_at)` for ordered reconstruction;
- `(organization_id, recorded_at)` for compliance reporting;
- optional `(actor_user_id, recorded_at)` for audit investigation.

Use `SetNull` for historical item/rule/actor references so later deactivation or deletion does not invalidate the snapshot. Use the existing ownership convention for complaint/organization deletion (`Cascade`) unless a separate retention policy requires legal holds; no complaint deletion path was found. This retention consequence must be documented because cascading complaint deletion would delete its SLA history.

### Recording behavior

- The first successful reclassification snapshots the current complaint state as `previous_*` and the selected rule/classification as `new_*`.
- Every subsequent successful reclassification snapshots the immediately preceding current state, preserving each intermediate rule and deadline.
- No synthetic rows are created for periods before this feature existed. Existing status history, escalation events, and audit records remain the historical evidence for those periods.
- A failed validation, missing rule, stale update, or transaction error creates no history row.

## 7. Escalation compatibility and worker impact

The approved rule is to preserve current escalation state and events. The existing worker already provides the minimum guard needed:

- `computeEscalationLevel()` never returns a value below the current level: `backend/src/services/slaService.ts:138-158`.
- If the new rule maximum is lower than the existing level, `Math.max(currentLevel, ...)` keeps the existing level; the worker will not reduce it.
- `persistEscalation()` updates only when the target is greater than the stored level and creates an event only after that guarded update succeeds: `backend/src/services/slaService.ts:587-615`.
- Reclassification itself must not call `persistEscalation()` and must not create an escalation event.

No worker change is required for duplicate prevention or level preservation. After reclassification, a future worker cycle may create a legitimate higher-level escalation if the complaint remains overdue, the new rule permits that level, and the elapsed time satisfies the new rule's interval. That is a new worker decision under the new active target, not a synthetic reclassification event.

If the current level is already above the new maximum, no new escalation is generated because the computed target cannot exceed the preserved current level. If no rule matches, the operation is rejected with 422, so reclassification never intentionally leaves an updated complaint with a null active SLA rule.

## 8. Sensitivity and access-control findings

Setting `is_sensitive = true` during reclassification follows the approved product rule when the new category has `meta.forcesSensitive = true`. It does not, by itself, change backend access:

- list/detail/attachment access is controlled by tenant, user, and assigned-node visibility, not `is_sensitive` (`backend/src/services/complaintService.ts:868-971`);
- report access is tenant-wide for `complaints.view_all`, and the report counts sensitive records without filtering them (`backend/src/routes/reportRoutes.ts:8-10`, `backend/src/services/reportService.ts:35-65`);
- the frontend currently displays a sensitive badge/filter but cannot enforce security (`frontend/src/pages/admin/ComplaintListPage.tsx:190-205`, `frontend/src/pages/admin/ComplaintDetailPage.tsx:450-454`).

Therefore, reclassification does not currently expose a complaint to a new backend audience merely by setting the flag; the existing visibility predicate remains the authority. Conversely, it also does not remove access from users who could already see the complaint. The minimum safe rule for this work package is:

1. Preserve the existing tenant/node visibility predicate unchanged.
2. Do not advertise `is_sensitive` as confidentiality or use it as a substitute for authorization.
3. Record the sensitivity change in the SLA history/audit payload.
4. If the product requires sensitive complaints to be hidden from otherwise authorized users, stop implementation until a specific approved permission/predicate is defined. That would be a separate access-control change and must not be inferred here.

## 9. Tenant, node, and reference-resolution design

### Authority

- The route uses `authorizePermission('complaints.reclassify')` for the authenticated effective tenant.
- The service requires `actorScope.tenantId === req.organizationId` using `assertComplaintActorScopeTenant()`.
- The complaint query always includes `organization_id = parsedOrganizationId`.
- A tenant-wide `complaints.reclassify` grant may reclassify any complaint in that tenant that is otherwise in an allowed status.
- A node-scoped grant may reclassify only a complaint whose `assigned_to_organization_id` equals that exact node. It may not reclassify an unassigned complaint, a sibling-node complaint, or a complaint assigned to another node.
- An unassigned complaint is therefore accessible only to a tenant-wide reclassification grant.
- No organization or node identifier is accepted in the request body, query, or URL.

### Reference consistency

Use reference codes only and resolve both fields through one transaction-aware effective-list resolver with the complaint creation semantics:

1. Look for the organization-owned list for the requested key.
2. If it exists, use only that list's active item.
3. Otherwise use the global system list's active item.
4. Never merge items from another tenant or fall back from a tenant-owned list to a global item that is not in the selected effective list.

The same resolved item IDs must be passed to SLA matching. The current SLA validator's broader `global OR organization` predicate (`backend/src/services/slaService.ts:226-254`) should not be reused as a second, inconsistent definition. The smallest safe change is a shared transaction-aware effective resolver used by reclassification and SLA matching; do not introduce cross-tenant fallback.

The operation must reject an inactive/unknown/wrong-list category or priority with 422. Explicit `priority: null` is allowed only if the resulting classification still matches an active SLA rule.

## 10. Transaction and concurrency design

Implement the following inside one interactive Prisma transaction:

1. Load the complaint by ID and authenticated organization.
2. Verify tenant-matched `complaints.reclassify` and exact assigned-node authority.
3. Reject `closed`/`rejected`; allow only `new`, `in_review`, and `resolved`.
4. Validate which request keys are present and resolve the final category/priority reference codes.
5. Derive `is_sensitive = oldIsSensitive || newCategoryForcesSensitive`; never lower an existing true value.
6. Match the active SLA rule using the final values and original `create_date`.
7. If no rule matches, throw `ApiError(422, ...)` before any update/history/audit write.
8. Calculate both new deadlines from `create_date`, preserve first-response and escalation fields, and calculate current resolution-oriented `sla_status`.
9. Update the complaint using a compare-and-set predicate containing ID, tenant, current status, previous category ID, previous priority ID, and preferably the previous `write_date`. Require `count === 1`; otherwise throw 409.
10. Insert exactly one `complaint_sla_history` row with old/new snapshots and compliance evidence.
11. Insert exactly one `complaint.reclassified` audit event through `recordAuditEvent(tx, ...)`.
12. Read and return the updated detail using the existing mapper.

The compare-and-set guard prevents two concurrent requests from both writing history against the same old state. If the complaint or classification changed first, the second transaction updates zero rows and rolls back. If the history or audit insert fails, the complaint update rolls back with it. No external notification or generic event framework is needed.

The implementation should use the existing transaction pattern in status updates (`backend/src/services/complaintService.ts:1050-1153`) and should not rely on a frontend check for concurrency or authorization.

## 11. Final API contract

### Request

`PATCH /api/complaints/:id/reclassification`

```json
{ "category": "service_quality", "priority": "high" }
```

```json
{ "priority": null }
```

Rules:

- `category` and `priority` are the only allowed fields.
- At least one key must be present.
- Omitted `category` preserves the current category.
- Explicit `category: null` is invalid with 422; category is required in the final complaint state.
- Omitted `priority` preserves the current priority.
- Explicit `priority: null` clears priority, subject to the active-rule requirement.
- Empty, whitespace-only, malformed, inactive, wrong-list, or cross-tenant reference codes are invalid with 422.
- If the final values equal the current values, return 422 and make no history/audit row.
- Numeric reference IDs are invalid; only reference codes are accepted.
- `closed` and `rejected` return 409 without resolving references or writing anything.
- No active SLA rule for the final classification returns 422 without partial changes.

### Success response

Return the existing detail response shape:

```json
{
  "success": true,
  "message": "تم إعادة تصنيف الشكوى",
  "data": {
    "id": 123,
    "category": "service_quality",
    "priority": "high",
    "isSensitive": false,
    "slaRuleId": 12,
    "slaFirstResponseDueAt": "...",
    "slaDueAt": "...",
    "slaFirstRespondedAt": "...",
    "slaStatus": "on_track",
    "escalationLevel": 1,
    "lastEscalatedAt": "..."
  }
}
```

The actual response should use the existing `AdminComplaintDetail` mapping rather than introduce a second complaint representation.

### Error statuses

- 401 unauthenticated;
- 403 missing tenant-scoped `complaints.reclassify` permission;
- 404 missing, cross-tenant, or node-out-of-scope complaint under the existing existence-hiding contract;
- 409 final status or compare-and-set concurrency conflict;
- 422 invalid request, invalid reference, unchanged values, or no matching active SLA rule.

Use the existing `{ success: false, message, details }` error format from `backend/src/middlewares/validate.ts:6-15` and `backend/src/middlewares/errorHandler.ts:10-24`.

## 12. Audit event specification

Write exactly one event for each successful operation:

```text
action:      complaint.reclassified
entityType:  complaint
entityId:    complaint.id
organizationId: authenticated tenant
actorUserId: authenticated actor
```

Metadata must include:

- previous/new category codes and item IDs;
- previous/new priority codes and item IDs;
- previous/new `isSensitive` values if sensitivity became true;
- previous/new SLA rule IDs;
- previous/new rule parameter snapshots or a reference to the immutable history snapshot;
- previous/new first-response and resolution deadlines;
- previous/new SLA status;
- previous/new escalation level and last-escalated timestamp;
- original cycle start and reclassification timestamp.

Do not include complaint description, complainant contact data, tracking PIN, or other sensitive content. The audit event and SLA-history row are written in the same transaction as the complaint update. No `complaint.status_changed` event is emitted because status does not change.

## 13. Minimal implementation sequence

1. Add `complaints.reclassify` to the active permission catalog in `backend/prisma/seed.ts:127-148`; preserve automatic assignment to the system `admin` role through its existing all-catalog behavior, keep it out of `STAFF_DEFAULT_CODES`, and leave custom-role assignment explicit.
2. Add the new Prisma `complaint_sla_history` model and one forward-only migration with relations/indexes described above. Do not alter an applied migration.
3. Add a transaction-aware effective reference resolver and use it consistently for category/priority validation and SLA matching.
4. Add request validation, route, controller, and service method for the new endpoint.
5. Implement status/node/tenant authorization, compare-and-set concurrency, original-cycle SLA calculation, sensitivity monotonicity, history snapshot, and one audit event.
6. Add backend tests for authorization, tenant/node scope, final statuses, invalid references, null priority, no-rule rollback, first-response preservation, breaches, escalation compatibility, audit, and concurrency.
7. Add typed frontend API support and detail-page controls gated by `complaints.reclassify` and allowed status; keep backend authoritative.
8. Add frontend tests for permission/status gating and server errors.
9. Run migration and targeted verification only after explicit implementation approval.

No SLA worker change is recommended for the approved policy. The existing worker already handles past resolution deadlines and prevents lowering or duplicating escalation levels. Tests should confirm this behavior rather than change the worker preemptively.

## 14. Remaining blockers

1. **Sensitivity security boundary:** current code does not enforce restricted access for `is_sensitive`. Implementation is safe only if the approved meaning is classification metadata. If it means confidential access, an additional approved access predicate/permission is required before implementation.
2. **History retention policy:** the recommended model follows current complaint ownership and cascades on complaint/tenant deletion. If SLA evidence must survive deletion, a retention/legal-hold policy must change that delete behavior.

All other previously open design questions are resolved by the approved decisions in the request: original-cycle anchoring, first-class history, monotonic sensitivity, explicit priority clearing, exact-node authority, admin seed behavior, code-only API, 422 for no matching rule, first-response preservation, and escalation preservation.

## 15. Files likely to change in the future implementation phase

These paths are listed for planning only and were not modified:

- `backend/prisma/schema.prisma`
- `backend/prisma/migrations/<new migration>/migration.sql`
- `backend/prisma/seed.ts`
- `backend/src/routes/complaintRoutes.ts`
- `backend/src/validations/complaintValidation.ts`
- `backend/src/controllers/complaintController.ts`
- `backend/src/services/complaintService.ts`
- `backend/src/services/referenceDataService.ts`
- `backend/src/services/slaService.ts`
- `backend/tests/complaints.test.js`
- `backend/tests/complaintMutationScoping.test.js`
- `backend/tests/sla.test.js`
- `backend/tests/prismaComplaintService.test.js`
- `frontend/src/api/adminApi.ts`
- `frontend/src/pages/admin/ComplaintDetailPage.tsx`
- the existing frontend test location, if present in the project test structure

`backend/src/services/auditService.ts` and `backend/src/services/slaService.ts` should be reused rather than replaced; a worker modification is not expected under the approved policy.

## Completion confirmation

The requested addendum has been created. No application source, Prisma schema, migration, database, test, seed, Git index, branch, commit, or original design report was modified. No tests, migrations, seeders, or state-changing application commands were run. All pre-existing modified and untracked files were preserved.
