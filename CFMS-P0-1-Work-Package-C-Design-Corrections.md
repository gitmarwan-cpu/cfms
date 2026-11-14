# CFMS P0-1 — Work Package C: Design Corrections

**Mode:** Strict read-only design review  
**Scope:** Corrections to the existing reclassification design and final addendum  
**Inspection date:** 2026-11-14  
**Implementation:** Not performed

## 1. Executive conclusion

**Status: Ready with conditions.**

The approved product decisions now form a coherent implementation design. The principal correction is that `sla_status` must remain a resolution-SLA status, and a resolved complaint must be evaluated against its actual resolution timestamp from status history—not against the time at which it is later reclassified. First-response compliance is a separate historical fact and must not be silently folded into `sla_status`.

Two implementation conditions remain:

1. The new immutable SLA-history table needs an explicit retention/enforcement policy. Application code alone cannot make a table immutable.
2. `write_date` is manually maintained, not an automatic Prisma version field. It can be used as a compare-and-set guard for the observed application mutation paths, but strict protection against stale SLA-worker writes requires the worker's updates to use the same guard. This is the smallest supporting concurrency correction and must be included in the implementation acceptance criteria.

The approved sensitivity decision removes the earlier security blocker: `is_sensitive` is classification metadata only. It must not create a new access boundary or be described as confidentiality.

## 2. Actual Git baseline and preservation

| Item | Verified value |
|---|---|
| Repository | `D:\cfms-project\cfms` |
| Branch | `feature/admin-ui-ux` |
| HEAD | `46221cd3be4405fc54402a0ac2dbe5125e7b549e` |
| Staged files | None |
| Tests executed | None |
| Database access/writes | None |

Current working-tree status was recorded before review:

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
?? CFMS-P0-1-Work-Package-C-Final-Design-Addendum.md
?? CFMS_bb61033_final_review.patch
?? backend/tests/whatsappService.test.js
```

The historical HEAD matches the actual HEAD. All existing modified and untracked files remain present. The previous implementation design and final addendum were read but not modified. The Work Package D rejection changes and the unrelated WhatsApp receipt logging change at `backend/src/services/complaintService.ts:859-863` were preserved.

## 3. Approved sensitivity decision and limitations

The approved product meaning is definitive:

`is_sensitive` is classification metadata only.

It may support classification, operational filters, reports, analytics, and internal handling indicators. It does not restrict visibility, create a new RBAC boundary, override tenant or organization-node visibility, or imply confidentiality.

This matches the current repository behavior:

- Complaint creation sets the flag from the request or category metadata: `backend/src/services/complaintService.ts:734-764`.
- Complaint list filtering treats it as a filter, not authorization: `backend/src/services/complaintService.ts:889-903`.
- Detail and attachment reads use tenant/user/node visibility and do not add an `is_sensitive` predicate: `backend/src/services/complaintService.ts:934-971`.
- Reporting counts sensitive complaints but does not hide them: `backend/src/services/reportService.ts:25-65`; the report route requires `complaints.view_all`: `backend/src/routes/reportRoutes.ts:8-10`.
- The frontend shows badges and filters but cannot enforce access: `frontend/src/pages/admin/ComplaintListPage.tsx:190-205` and `frontend/src/pages/admin/ComplaintDetailPage.tsx:450-454`.

The reclassification service must set `is_sensitive = true` when the new category has `meta.forcesSensitive = true`, and must never lower an existing true value. It must not introduce a sensitivity permission or a new read predicate. Any future requirement for confidential-case access is a separate design initiative outside Work Package C.

## 4. Corrected resolved-complaint SLA calculation

### Verified source of the resolution timestamp

The active `complaints` model has no `resolved_at` column: `backend/prisma/schema.prisma:253-300`. Status changes write an immutable status-history row with `to_status` and `created_at`: `backend/src/services/complaintService.ts:1115-1124`, and detail mapping exposes the history: `backend/src/services/complaintService.ts:619-628`.

For a complaint whose current status is `resolved`, the authoritative resolution timestamp is therefore the `created_at` of its status-history row where:

```text
complaint_id = current complaint ID
to_status = 'resolved'
```

The implementation must read the earliest valid such row inside the reclassification transaction. It must not use the later reclassification timestamp as a substitute. If a complaint is `resolved` but no reliable `resolved` history row exists, the operation must fail without mutation rather than invent a timestamp. Recommended response: `409` with an operational data-integrity message; logging the data-integrity issue is separate from the reclassification audit event.

### Correct calculation

The existing SLA engine calculates deadlines from the supplied anchor using `calculateDueDates()` (`backend/src/services/slaService.ts:114-119`) and computes `sla_status` from `sla_due_at`, status, and current time (`backend/src/services/slaService.ts:121-135`). Reclassification must preserve the original `complaints.create_date` anchor.

For `new` or `in_review`:

```text
new_first_response_due_at = create_date + new_rule.first_response_hours
new_resolution_due_at    = create_date + new_rule.resolution_hours
resolution_sla_status    = computeSlaStatus(new_resolution_due_at, current status, now)
```

For `resolved`:

```text
new_first_response_due_at = create_date + new_rule.first_response_hours
new_resolution_due_at    = create_date + new_rule.resolution_hours
resolution_sla_status    =
  met      when resolved_at <= new_resolution_due_at
  overdue  when resolved_at >  new_resolution_due_at
```

The current time must not replace `resolved_at`. In the example from the request, resolution on November 4 against a November 5 recalculated deadline remains `met` even if reclassification occurs on November 10.

The current complaint field `sla_status` should continue to represent the resolution SLA only. Do not redefine it as a combined first-response/resolution status. For unresolved complaints it is `on_track` or `overdue`; for resolved complaints it is `met` or `overdue`, according to the actual resolution timestamp. The existing status enum treats `resolved` as terminal for SLA evaluation (`backend/src/services/slaService.ts:13-16`).

The existing `resolveComplaintSlaFields()` must not be called as a complete update helper because it resets `sla_first_responded_at`, `escalation_level`, and `last_escalated_at` (`backend/src/services/slaService.ts:318-345`). Reclassification should reuse rule matching and due-date calculation while constructing a narrower patch.

## 5. First-response SLA semantics

The model contains `sla_first_response_due_at` and `sla_first_responded_at`, but no separate first-response status field: `backend/prisma/schema.prisma:268-274`. The current worker does not evaluate the first-response deadline; it selects open complaints by `sla_due_at` and evaluates resolution/escalation (`backend/src/services/slaService.ts:635-673`).

### Case A — no first response yet

1. Preserve `create_date`.
2. Calculate the new first-response deadline from `create_date` and the new rule.
3. Preserve `sla_first_responded_at = null`.
4. At reclassification time, record a separate first-response outcome in history:
   - `pending` if the new target has not passed;
   - `breached` if the new target has passed.
5. Do not grant a new full period and do not change `sla_status` to represent first-response state. `sla_status` remains resolution-only.

The current worker does not detect first-response breaches, so this outcome is historical evidence for the reclassification event, not a new worker behavior. A future first-response SLA feature would require a separate approved design.

### Case B — first response already occurred

1. Preserve the actual `sla_first_responded_at` exactly.
2. Preserve the previous rule snapshot and compare the actual response timestamp only with the rule/target that governed the response, if that target is available in prior history.
3. Do not retroactively judge the response against the newly selected rule as though the new rule had applied earlier.
4. Store the new first-response deadline as the target of the new active rule, but mark the new-rule comparison as `not_recomputed` for historical first-response compliance. The actual response evidence remains authoritative.

Each history row therefore needs at least:

- previous first-response target;
- new first-response target;
- actual first-response timestamp;
- previous first-response outcome (`pending`, `met`, `breached`, or `unknown` when pre-feature evidence is insufficient);
- new first-response outcome at the event (`pending`/`breached` only when no response exists, otherwise `not_recomputed`);
- `evidence_as_of` timestamp;
- previous and new rule parameter snapshots.

No SLA worker change is required for these semantics. The worker must not be changed to reinterpret `sla_status` as combined first-response/resolution state.

## 6. Corrected immutable `complaint_sla_history` design

### Required fields

The minimum model should contain:

```text
complaint_sla_history
  id
  organization_id                  required
  complaint_id                     required
  actor_user_id                    nullable
  event_source                     required, 'reclassification'
  recorded_at                      required
  original_cycle_start             required
  evidence_as_of                   required

  previous_category_item_id        nullable FK
  new_category_item_id             required FK at insert
  previous_category_code           nullable snapshot
  new_category_code                required snapshot
  previous_priority_item_id        nullable FK
  new_priority_item_id             nullable FK
  previous_priority_code           nullable snapshot
  new_priority_code                nullable snapshot
  previous_is_sensitive            required
  new_is_sensitive                 required

  previous_sla_rule_id             nullable FK
  new_sla_rule_id                  required FK
  previous_rule_snapshot           nullable JSON snapshot
  new_rule_snapshot                required JSON snapshot

  previous_first_response_due_at   nullable
  new_first_response_due_at        required
  previous_resolution_due_at       nullable
  new_resolution_due_at            required
  previous_sla_status              nullable
  new_sla_status                   required
  previous_first_response_outcome  nullable
  new_first_response_outcome       required
  previous_resolution_outcome      nullable
  new_resolution_outcome           required
  actual_first_response_at         nullable
  actual_resolution_at              nullable

  previous_escalation_level        required
  new_escalation_level             required
  previous_last_escalated_at       nullable
  new_last_escalated_at            nullable
```

`new_category_item_id` is non-null at creation because every successful reclassification has a valid category. The database relation may use `ON DELETE SET NULL` only as a future deletion safeguard; the immutable `new_category_code` and rule snapshots preserve evidence if the referenced item is later deleted or detached. The creation-time invariant and future referential behavior are separate concerns.

### Relations and indexes

Required relations:

- `organization_id → organizations.id`;
- `complaint_id → complaints.id`;
- nullable `actor_user_id → users.id`;
- nullable previous/new item IDs → `reference_list_items.id`;
- nullable previous/new rule IDs → `sla_rules.id`.

Recommended indexes:

- `(organization_id, complaint_id, recorded_at)`;
- `(complaint_id, recorded_at)`;
- `(organization_id, recorded_at)`;
- optional `(actor_user_id, recorded_at)`.

Use typed columns for values needed in compliance queries and JSON snapshots for immutable SLA rule parameters. The snapshot should include complaint type, category/priority identities, sensitivity criterion, first-response hours, resolution hours, escalation interval, maximum escalation level, and active state. Do not store complaint descriptions, complainant data, tracking PINs, or secrets.

### First and subsequent rows

The first successful reclassification reads the current complaint and writes it as `previous_*`, then writes the selected classification and rule as `new_*`. Each later reclassification snapshots the immediately preceding current state. No synthetic rows are created for periods before this feature existed; existing status history, escalation events, and audit logs remain the evidence for those periods.

## 7. Append-only and retention semantics

“Immutable” must not mean only “there is currently no update endpoint.” The minimum defensible design has two layers:

### Application layer

- The reclassification service exposes only `create` for history.
- No ordinary service/controller may update or delete history rows.
- History creation is inside the same transaction as the complaint update and `complaint.reclassified` audit event.
- The service must not accept a history payload from the client.
- Tests must verify that failed validation, no-rule rejection, stale CAS, and audit failure create no history row.

### Database/deployment layer

The application database role should have `SELECT` and `INSERT` on `complaint_sla_history` but no ordinary `UPDATE` or `DELETE` privilege. A separate, explicitly governed retention/maintenance role may perform deletion only under an approved retention process. Triggers are not proposed in this package.

If the deployment uses one unrestricted database role and cannot separate privileges, the table is append-only by application policy, not database-enforced immutable. That limitation must be accepted explicitly.

### Cascade implications

The current ownership model uses cascading relationships for tenant-owned complaint data, including status history. Cascading `complaint` or `organization` deletion would delete SLA-history rows even though ordinary application code cannot delete them. Therefore:

- `CASCADE` is acceptable only if complaint/tenant deletion is itself governed by the approved retention policy;
- if SLA evidence must survive deletion, use `RESTRICT` or an archive/legal-hold process instead of cascade;
- no ordinary Work Package C endpoint should delete a complaint or history row.

This is a retention decision, not a reason to add a generic event framework.

## 8. Verified CAS/concurrency recommendation

### What `write_date` actually is

`complaints.write_date` is a normal required timestamp field with no Prisma `@updatedAt` annotation: `backend/prisma/schema.prisma:253-284`. It is manually assigned by application code.

Observed complaint mutation paths do set it:

- creation: `backend/src/services/complaintService.ts:748-793`;
- status updates: `backend/src/services/complaintService.ts:1104-1112`;
- assignment: `backend/src/services/complaintService.ts:1327-1340`;
- PIN regeneration: `backend/src/services/complaintService.ts:1471-1479`;
- attachment completion: `backend/src/services/complaintService.ts:1615-1618`;
- escalation: `backend/src/services/slaService.ts:587-600`;
- worker SLA-status updates: `backend/src/services/slaService.ts:693-706`.

However, it is not database-maintained, and direct SQL or any future write path can omit it. It is therefore not a universal version field. The current status and assignment updates also use their own compare-and-set predicates (`status` or assignment values), rather than a shared version condition: `backend/src/services/complaintService.ts:1104-1114` and `:1327-1340`.

### Recommendation

Use `write_date` as a checked CAS value for the reclassification update, but only after loading it and all SLA/classification fields in the same transaction. The update predicate should include:

- complaint ID and organization ID;
- current status;
- previous category ID and priority ID;
- previous `write_date`;
- optionally previous SLA rule ID and escalation level for an additional integrity check.

Require `updateMany().count === 1`; otherwise return 409 and write no history/audit row. This prevents reclassification from silently overwriting any observed application mutation that has already committed and changed `write_date`.

The SLA worker can still have a stale in-flight snapshot: its current updates use `{ id, organization_id }` without a version predicate (`backend/src/services/slaService.ts:693-696`). Strict protection against a worker write overwriting newly recalculated SLA status requires the smallest supporting worker correction: include the worker's previously read `write_date`/SLA state in its update predicate and treat `count === 0` as a stale evaluation. This is not a new field or framework, but it is a necessary implementation prerequisite if the concurrency guarantee includes the worker.

No new database version column is recommended in this review. If worker changes are explicitly excluded, the implementation must document that the CAS guarantee covers user-facing application mutations only, not stale worker snapshots.

## 9. Reference resolver recommendation

The existing behavior is:

- `resolveActiveItem()` selects the organization-owned list first and otherwise the global list, then requires an active item: `backend/src/services/referenceDataService.ts:148-156` and `:347-356`;
- SLA validation accepts either a global or organization-owned list directly: `backend/src/services/slaService.ts:226-254`.

For reclassification, use a narrowly scoped transaction-aware resolver rather than changing the shared resolver globally. It must:

1. Resolve category from the effective `complaint_category` list for the authenticated organization.
2. Resolve priority from the effective `priority` list, allowing explicit null only for the priority value.
3. Require active items and the correct list key.
4. Return the resolved item IDs and codes.
5. Pass those exact IDs into SLA matching.
6. Reject cross-tenant, wrong-list, inactive, or unavailable items with 422.

The resolver must not merge a global item into an organization-owned list, and it must not alter complaint-creation behavior as a side effect. The selected item identities—not independently re-resolved IDs—must be used for the new SLA rule match.

If the implementation reuses `resolveActiveItem()`, add a transaction-client variant without changing its effective-list semantics. Otherwise keep the reclassification resolver local to `complaintService`/the reclassification service.

## 10. Confirmed API and detail response contract

The proposed endpoint remains:

`PATCH /api/complaints/:id/reclassification`

Request fields are reference codes only:

```json
{ "category": "service_quality", "priority": "high" }
```

```json
{ "priority": null }
```

Validation:

- at least one key must be present;
- omitted `category` preserves the current category;
- `category: null`, empty, whitespace-only, inactive, wrong-list, or unknown values return 422;
- omitted `priority` preserves the current priority;
- `priority: null` explicitly clears priority, but the final classification must still match an active SLA rule;
- unchanged effective values return 422 without mutation;
- `closed`/`rejected` return 409;
- no matching active SLA rule returns 422 with no complaint/history/audit change.

The existing detail mapping already includes category/priority IDs and nested items, `isSensitive`, `slaRuleId`, `slaDueAt`, `slaFirstResponseDueAt`, `slaFirstRespondedAt`, `slaStatus`, escalation fields, status history, and escalation events: `backend/src/services/complaintService.ts:320-403` and `:520-647`. The frontend types consume those fields: `frontend/src/api/adminApi.ts:100-155`.

Therefore, a successful response can remain the existing detail response shape:

```json
{
  "success": true,
  "message": "تم إعادة تصنيف الشكوى",
  "data": { "...": "existing AdminComplaintDetail fields" }
}
```

No new history response field or endpoint is required for the mutation itself. If the UI must display SLA-history entries, add that as a separate explicitly scoped read capability; do not overload the existing status-history contract.

## 11. Audit event specification

Write exactly one `complaint.reclassified` audit event in the same transaction as the complaint update and SLA-history row. Use the existing transaction-aware audit writer: `backend/src/services/auditService.ts:5-43`.

Metadata must include:

- previous/new category codes and IDs;
- previous/new priority codes and IDs;
- `previousIsSensitive` and `newIsSensitive`;
- previous/new SLA rule IDs and immutable rule snapshots;
- previous/new first-response deadlines;
- previous/new resolution deadlines;
- previous/new resolution-oriented `slaStatus`;
- first-response and resolution outcome evidence;
- original cycle start and evidence timestamp;
- previous/new escalation level and last-escalated timestamp.

Do not include complaint description, complainant contact details, tracking PIN, or other sensitive complaint content. Do not emit a status-change event because reclassification does not change status.

## 12. Remaining unresolved decisions

The approved product decisions are resolved. The following are implementation governance conditions rather than changes to the product behavior:

1. **Retention:** whether complaint/organization deletion may cascade away SLA history, or whether evidence must be retained with `RESTRICT`/archive/legal hold.
2. **Database privileges:** whether deployment can provide an application role without UPDATE/DELETE on the history table. Without that, append-only is application-enforced only.
3. **Worker CAS:** whether strict concurrency protection includes stale in-flight worker updates. The safe recommendation is yes, with the minimal worker update predicate described above.
4. **Corrupt resolved data:** the response and operational handling for a `resolved` complaint that lacks a `to_status = 'resolved'` history row. Recommended behavior is 409 with no mutation.

## 13. Exact implementation prerequisites and acceptance criteria

### Prerequisites

- Approved new Prisma `complaint_sla_history` model/migration.
- Approved retention and database-privilege policy.
- Transaction-aware effective reference resolver using the existing organization/global precedence.
- Dedicated `complaints.reclassify` permission and explicit role behavior from the previous design.
- Worker CAS adjustment if strict worker concurrency is in scope.

### Acceptance criteria

1. `new`, `in_review`, and `resolved` complaints can be reclassified; `closed` and `rejected` cannot.
2. Only `complaints.reclassify` authorizes the mutation; `complaints.assign` alone is insufficient.
3. Node-scoped grants work only for the exact assigned node; unassigned complaints require tenant-wide authority.
4. Category/priority codes are resolved through the same effective-list semantics and the exact resulting IDs are used for SLA matching.
5. No active matching SLA rule produces 422 and zero complaint/history/audit changes.
6. Both new deadlines use the original `create_date`; the cycle is never reset.
7. Unresolved resolution SLA uses current time; resolved resolution SLA uses the actual `to_status = 'resolved'` history timestamp.
8. Missing reliable resolution evidence prevents a resolved reclassification without inventing a timestamp.
9. `sla_first_responded_at`, escalation level, escalation timestamps, and escalation events are preserved.
10. First-response history distinguishes old target/outcome, new target, actual response timestamp, evidence time, and rule snapshots; new rules are not retroactively applied to old response performance.
11. Each success creates exactly one history row and one `complaint.reclassified` audit event atomically.
12. History rows cannot be ordinarily updated/deleted by application code; database privilege and retention behavior are documented and tested operationally.
13. Concurrent stale reclassification returns 409. A worker stale-write race is either CAS-protected or explicitly excluded and documented before approval.
14. `is_sensitive` changes only classification/operational metadata and never changes tenant/node visibility or RBAC behavior.
15. The existing `AdminComplaintDetail` response remains sufficient for the updated complaint and SLA fields.

## 14. Concise change summary

This correction document supersedes the unresolved portions of:

- `CFMS-P0-1-Work-Package-C-Implementation-Design.md`, especially its open questions about SLA anchoring, sensitivity, priority clearing, reference identity, and concurrency;
- `CFMS-P0-1-Work-Package-C-Final-Design-Addendum.md`, especially its conditional sensitivity blocker, resolved-complaint calculation, first-response semantics, append-only enforcement, required sensitivity snapshots, and `write_date` CAS qualification.

The corrections are:

- sensitivity is definitively metadata-only;
- resolved SLA outcome uses the authoritative status-history resolution timestamp;
- `sla_status` remains resolution-only;
- first-response evidence is preserved without retroactive evaluation under the new rule;
- `previous_is_sensitive` and `new_is_sensitive` are mandatory history snapshots;
- append-only semantics distinguish application restrictions from database privilege enforcement;
- `new_category_item_id` is required at history-row creation even if future deletion uses `SET NULL`;
- `write_date` is manual, not automatic, and worker CAS is required for a full concurrency guarantee;
- the effective reference resolver is narrow and transaction-aware rather than a global semantic change;
- the existing detail response contract is retained.

## Completion confirmation

Only this requested correction document was created. No application source, Prisma schema, migration, test, existing design report, database, dependency, Git index, branch, commit, or other pre-existing file was modified. No tests, migrations, seeders, application commands, or database operations were run.

## 15. SLA outcome semantics clarification (design-only addendum)

This addendum resolves the remaining outcome-semantics questions without changing the approved implementation scope. The definitions below are proposed for explicit product approval. They do not authorize implementation, migration, or test changes.

### 15.1 First-response outcome remains historical

- When `sla_first_responded_at` exists, preserve that timestamp exactly.
- Set `new_first_response_outcome` to `not_recomputed`.
- Do not judge the historical response retroactively against the newly assigned SLA rule.
- Preserve the previous first-response outcome separately in `previous_first_response_outcome`.

This retains the approved policy in Sections 5 and 10: the new first-response target is recorded for the active rule, but it is not represented as the rule that governed the earlier response.

### 15.2 Proposed resolution-outcome vocabulary

For `new_resolution_outcome`:

- `met`: an actual resolution occurred at or before the new resolution deadline.
- `breached`: an actual resolution occurred after the new resolution deadline, or the complaint remains unresolved when the deadline has been reached or passed.
- `pending`: the complaint remains unresolved and the new resolution deadline is still in the future.

`actual_resolution_at = null` is valid for an unresolved complaint. It means that no resolution event has occurred in the current evidence state; it is not, by itself, missing or corrupt resolution evidence. Missing resolution evidence remains an integrity error only when the complaint is marked `resolved`, as specified in Section 4.

### 15.3 Deadline equality

The proposed boundary rules are:

- An actual event timestamp `<= deadline` is `met`.
- For an unresolved complaint, `evidence_as_of >= deadline` is `breached`.
- For an unresolved complaint, `evidence_as_of < deadline` is `pending`.

The equality rule differs from the current implementation semantics. `computeSlaStatus()` uses `now >= slaDueAt` for unresolved complaints (`backend/src/services/slaService.ts:124-138`), which treats equality as `overdue`. However, `complianceOutcome()` currently uses `asOf <= due` for an unresolved outcome (`backend/src/services/complaintService.ts:450-454`), which treats equality as `pending`; the current migration backfill uses the same `<=` boundary (`backend/prisma/migrations/20261114160000_add_sla_outcome_snapshots/migration.sql:11-12,17-18`). This is documented as an implementation discrepancy and is not changed by this addendum.

### 15.4 Resolution-cycle rule

Retain the current approved complaint-lifetime rule: use the earliest `complaint_status_history.created_at` where `to_status = 'resolved'`.

This is intentionally not a current-resolution-cycle rule. If a complaint is resolved, reopened, and resolved again, the earliest valid lifetime resolution event remains the selected evidence under the current requirement. A current-cycle interpretation is deferred as a separate product decision and is outside this clarification.

### 15.5 Previous unknown outcome

- `null` means that no previous outcome could be calculated or that the outcome is not applicable.
- `unknown` may represent insufficient historical evidence when that distinction is supported by the existing schema and implementation.

This clarification does not introduce a new enum, constraint, or database field.

### 15.6 Implementation comparison

The current implementation agrees with the clarified first-response policy: an existing response timestamp produces `new_first_response_outcome = not_recomputed`, and the timestamp is preserved. It also uses the approved lifetime-earliest resolution timestamp rule.

The current implementation and migration do not yet agree with the proposed equality rule for unresolved resolution outcomes: both currently classify `evidence_as_of == new_resolution_due_at` as `pending`, while this clarification proposes `breached`. The resolution vocabulary itself is also being documented here for approval; this addendum does not authorize correcting that discrepancy.
