# CFMS P0-1 Readiness Report

**Scope:** P0-1 Core Complaint Lifecycle Gaps  
**Inspection mode:** Read-only repository inspection; no tests executed  
**Inspection date:** 2026-11-11  
**Confidence:** High for repository facts; product decisions are explicitly marked.

## 1. Verified Git baseline

| Item | Verified value |
|---|---|
| Repository root | `D:\\cfms-project\\cfms` |
| Branch | `feature/admin-ui-ux` — matches the expected branch |
| HEAD | `46221cd3be4405fc54402a0ac2dbe5125e7b549e` (`style(shell): polish command menu sizing and dark mode note contrast`) |
| Remote relation | `feature/admin-ui-ux...origin/feature/admin-ui-ux [ahead 7]`; remote tip is `bb61033` |
| Staged files | None |
| Tests executed | None, as required |
| Database writes | None |

Working-tree state captured before this report was created:

**Modified tracked files:**

- `backend/src/services/complaintService.ts`
- `backend/src/services/organizationService.ts`
- `backend/src/services/whatsappService.ts`
- `backend/src/utils/encryption.ts`
- `backend/src/validations/organizationValidation.ts`
- `backend/tests/organization.test.js`
- `frontend/src/api/adminApi.ts`
- `frontend/src/pages/admin/ComplaintDetailPage.tsx`
- `frontend/src/pages/admin/OrganizationPage.tsx`

**Untracked files:**

- `CFMS_bb61033_final_review.patch`
- `backend/tests/whatsappService.test.js`

The repository contains a prior audit baseline in `gap_analysis.md:3-14`, which records HEAD `6a36faf`, a 2026-09-28 date, and only `backend/tests/complaints.test.js` as modified. The current state therefore differs materially from that reported baseline: it has advanced commits, the current uncommitted files above, and additional complaint workflow/RBAC changes. This comparison is based on the prior report present in the repository; no separate external baseline was available.

This report is the only new file created for the requested deliverable. Creating it necessarily adds one new untracked worktree file; no pre-existing source file, schema, migration, dependency, previous audit report, branch, commit, index, or Git configuration was changed.

## 2. Executive baseline

| P0-1 item | Current status | Evidence-based conclusion |
|---|---|---|
| A. Internal complaint notes | **Not implemented** | There is only a status-history `note`; no internal-notes entity or API. |
| B. Complaint reopening | **Not implemented** | Terminal workflow states have no return transition or reopen endpoint. |
| C. Category/priority reclassification | **Not implemented** | Fields and creation-time SLA matching exist, but no complaint update API exists. |
| D. Mandatory rejection reason | **Not implemented** | Rejection currently succeeds without a note/reason. |
| E. WhatsApp tracking PIN update | **Stub / incomplete** | Current uncommitted receipt delivery calls Meta, but PIN regeneration only logs “not implemented”. |

## 3. A — Internal Complaint Notes

### Facts

- The active complaint model has no notes/comments relation. `complaints` contains the complaint body and `complaint_status_history` is the only related event history: `backend/prisma/schema.prisma:253-307` and `backend/prisma/schema.prisma:120-132`.
- The history table has a nullable `note`, but it is attached to a status transition, not an independent internal note: `backend/src/migrations/20260101100500-create-complaint-status-history.js:19-30`.
- Status changes write this field and expose it as `statusHistory`: `backend/src/services/complaintService.ts:1112-1120` and `backend/src/services/complaintService.ts:619-629`.
- The complaint detail page renders status-history notes only: `frontend/src/pages/admin/ComplaintDetailPage.tsx:705-731`. It has no notes state, API call, list, editor, or visibility control.
- No `notes`, `comments`, or internal-note route/service/model was found in the complaint implementation.

### Visibility and tenant isolation

- Internal reads use tenant context from authenticated membership, not a client-owned organization value: `backend/src/middlewares/tenant.ts:112-177`.
- Complaint read routes require `complaints.view_all` or `complaints.view_own`: `backend/src/routes/complaintRoutes.ts:13-24` and `backend/src/routes/complaintRoutes.ts:46-47`.
- Record-level visibility is derived from trusted RBAC grants and assigned user/node scope in `backend/src/services/complaintService.ts:107-133` and `backend/src/services/complaintService.ts:288-310`.
- Detail access is tenant- and visibility-filtered and returns 404 for out-of-scope records: `backend/src/services/complaintService.ts:934-950`. This is consistent with `docs/TENANT_ISOLATION.md:39-46` and `docs/API_CONVENTIONS.md:39-60`.

### Reusable components

- `recordAuditEvent()` is the common audit writer: `backend/src/services/auditService.ts:31-43`.
- Existing complaint status and escalation history mapping provides a response-shaping pattern: `backend/src/services/complaintService.ts:619-643`.
- Existing complaint actor/tenant scope helpers should be reused: `backend/src/services/complaintService.ts:147-206` and `backend/src/services/complaintService.ts:262-280`.

### Required changes

- **Database:** add an organization-safe complaint-note model/table, author reference, timestamps, and indexes. A separate entity is technically preferable to overloading status history because notes are not transitions. Follow the migration/baseline rules in `docs/DATABASE_CONVENTIONS.md:57` and `docs/PRISMA_BASELINE.md:1-21`.
- **Backend:** add note validation, service methods, controller, and tenant/visibility-scoped routes. Decide whether note creation requires `complaints.assign`, a new `complaints.notes.manage`, or another existing permission.
- **API:** expose only internal notes to authenticated staff; never include them in public tracking (`modules/complaints/README.md:72-74`).
- **Frontend:** add typed API methods and a complaint-detail notes panel with author/time, loading/error states, and permission gating.
- **Audit:** record note creation and any edit/delete operation using `recordAuditEvent()`; define whether edits are allowed. Immutable append-only notes reduce audit ambiguity.
- **Tests:** tenant isolation, node/own visibility, permission denial, author attribution, public tracking exclusion, and audit behavior.

## 4. B — Complaint Reopening

### Existing workflow and validation

- The active status enum is `new`, `in_review`, `resolved`, `closed`, `rejected`: `backend/prisma/schema.prisma:848-856`.
- The default workflow marks `closed` and `rejected` as final and seeds only these transitions: `new → in_review`, `in_review → resolved`, `resolved → closed`, `new → rejected`, and `in_review → rejected`: `backend/src/seeders/20260211110000-seed-default-complaint-workflow.js:31-76` and `backend/prisma/seed.ts:150-161`.
- The service validates the current and target workflow state and requires an actual transition row: `backend/src/services/complaintService.ts:1006-1083`.
- There is no reopen-specific route, service method, transition, status, or permission.

### Status history, audit, SLA, and permissions

- A successful status change updates complaint status/workflow state, writes history, audit, and an assignee notification in one transaction: `backend/src/services/complaintService.ts:1101-1149`.
- The route requires `complaints.assign`; `closed` additionally requires `complaints.close`; rejection currently needs only `complaints.assign`: `backend/src/routes/complaintRoutes.ts:48-59`.
- Service-level operational authority is checked against the complaint's assigned organization node: `backend/src/services/complaintService.ts:1045-1068` and `backend/src/services/complaintService.ts:262-280`.
- Status changes update `sla_first_responded_at` and `sla_status`, but do not recalculate `sla_due_at` or `sla_first_response_due_at`: `backend/src/services/complaintService.ts:1093-1109` and `backend/src/services/slaService.ts:780-798`.
- The SLA worker evaluates only `new` and `in_review`: `backend/src/services/slaService.ts:14-15` and `backend/src/services/slaService.ts:635-641`. Reopening a terminal complaint without a deadline policy could resume it with an old or already-expired deadline.

### Existing tests

- Normal transition history/audit and invalid transitions: `backend/tests/prismaComplaintService.test.js:252-294`.
- HTTP rejection and close permission behavior: `backend/tests/complaints.test.js:633-696` and `backend/tests/complaints.test.js:737-766`.
- Tenant and node-scoped mutation protection: `backend/tests/complaintMutationScoping.test.js:306-425`.
- No test covers reopening because no reopening path exists.

### Required changes and decisions

- Add the approved return transition(s) to the workflow definition/seed path. Whether `closed`/`rejected` remain `is_final=true` while explicitly allowing a reopen transition must be decided; the current execution code checks transition rows, but the seed metadata declares them final.
- Define a reopen permission. Reusing `complaints.assign` is consistent with the current status model but gives no separate governance; a new `complaints.reopen` is more explicit and requires RBAC catalog/role decisions.
- Define SLA semantics before implementation: preserve the original deadline, start a new SLA window, or pause/extend based on a reopen reason. This is a product/data-integrity decision, not a safe inference from current code.
- Record `fromStatus`, `toStatus`, reason, actor, and SLA effects in history/audit. The existing status-history `note` can carry the reopen reason if no separate reason field is approved.
- Add API validation, service transaction logic, frontend transition rendering, and tests for terminal-state authorization, invalid reopen sources, history/audit, SLA fields, and tenant/node isolation.

## 5. C — Category/Priority Reclassification

### Current implementation

- Complaint category is required and priority is nullable in the active model: `backend/prisma/schema.prisma:277-280`.
- Creation resolves active tenant/global reference items, including category and priority: `backend/src/services/complaintService.ts:649-668`.
- Complaint creation computes SLA rule fields from type/category/priority/sensitivity: `backend/src/services/complaintService.ts:741-747` and `backend/src/services/slaService.ts:318-344`.
- List filtering supports category and priority validation, but that is not a mutation API: `backend/src/validations/complaintValidation.ts:43-52` and `backend/src/services/complaintService.ts:868-920`.
- Complaint routes expose create, read, status, assignment, escalation, PIN regeneration, and attachment operations only. There is no `PATCH` complaint classification/update route: `backend/src/routes/complaintRoutes.ts:21-73`.
- No service method updates `category_item_id` or `priority_item_id`; no classification audit action exists.

### Tenant, node, and authorization constraints

- Reference-data resolution is tenant-aware through `resolveActiveItem(..., organizationId)`: `backend/src/services/complaintService.ts:649-668`.
- Existing mutation authorization can be reused, but the current API convention explicitly notes that node scoping of workflow/mutation paths is a separate concern: `docs/API_CONVENTIONS.md:63-64`. Reclassification must not weaken this boundary or use client-supplied organization/node values.
- The existing actor scope and operational authority helpers are reusable: `backend/src/services/complaintService.ts:167-206` and `backend/src/services/complaintService.ts:262-280`.

### SLA impact

- SLA is calculated at creation only. There is no reclassification recalculation today.
- A category may set `is_sensitive` at creation from reference-item metadata: `backend/src/services/complaintService.ts:734-740`; the behavior for changing to/from such a category is undefined.
- Reclassification must define how to handle `sla_rule_id`, resolution/first-response deadlines, `sla_status`, `escalation_level`, `last_escalated_at`, and existing first-response history. Resetting escalation or changing deadlines after work has started can affect compliance reporting.

### Required changes

- Add a narrowly scoped complaint classification update API and schema validation for active category/priority reference items in the effective tenant.
- Perform the mutation and SLA recalculation atomically; preserve tenant ownership and existing status history.
- Add audit metadata containing old/new category and priority IDs/codes, actor, and SLA before/after values.
- Add frontend edit controls in `ComplaintDetailPage` only after the approved permission and SLA policy are fixed.
- Add tests for valid/invalid/inactive/cross-tenant reference items, node scope, audit, SLA recalculation, and concurrent update behavior.

## 6. D — Mandatory Rejection Reason

### Current behavior

- `updateStatusValidation` requires a trimmed note only for `resolved`; for all other statuses, including `rejected`, the note is optional: `backend/src/validations/complaintValidation.ts:55-71`.
- The service enforces the same rule and writes an optional history note: `backend/src/services/complaintService.ts:1085-1091` and `backend/src/services/complaintService.ts:1112-1120`.
- The frontend status form labels the input as optional for every status other than `resolved`: `frontend/src/pages/admin/ComplaintDetailPage.tsx:961-983`; the handler validates only `resolved`: `frontend/src/pages/admin/ComplaintDetailPage.tsx:238-250`.
- Existing tests explicitly accept rejection without a note and verify only status/audit: `backend/tests/complaints.test.js:737-766`. Resolution-note tests exist at `backend/tests/complaints.test.js:827-913`.

### Assessment

This gap can be implemented without a database change if the existing `complaint_status_history.note` is approved as the rejection-reason field. A separate rejection-reason column would be more semantically explicit but would duplicate transition history and require a migration.

### Required changes

- Backend validation and service: require a trimmed non-empty note for `new → rejected` and `in_review → rejected`, with the existing 1,000-character limit.
- Frontend: change the label/placeholder to “سبب الرفض (مطلوب)” for rejected transitions and block blank submission client-side; backend remains authoritative.
- Tests: missing, empty, whitespace-only, over-limit, valid, and non-rejection transition cases; verify history and audit remain atomic.
- Product decision: approve reuse of `status_history.note` versus a distinct rejection-reason field.

## 7. E — WhatsApp Tracking PIN Update

### Current implementation and conflict

- `regenerateTrackingPin()` obtains the complaint's tenant-scoped reference and complainant phone, generates/hashes a new PIN, updates the complaint, and records `complaint.tracking_pin_regenerated` before calling the provider: `backend/src/services/complaintService.ts:1437-1501`.
- The phone comes from `complainants.phone`; the reference comes from `complaints.reference_code`: `backend/src/services/complaintService.ts:1449-1456`.
- The current uncommitted `sendComplaintReceipt()` implementation has a local Meta Graph `fetch` client, encrypted-token decryption, phone normalization, a timeout, and template configuration via `META_GRAPH_API_VERSION`, `META_WHATSAPP_TEMPLATE_NAME`, and `META_WHATSAPP_TEMPLATE_LANGUAGE`: `backend/src/services/whatsappService.ts:44-144` and `backend/src/services/whatsappService.ts:157-196`.
- Organization settings support masked/encrypted WhatsApp API keys and `phoneNumberId`: `backend/src/services/organizationService.ts:146-209` and `backend/src/validations/organizationValidation.ts:10-51`.
- However, `sendTrackingPinUpdate()` only checks enabled settings, logs `Tracking PIN delivery is not implemented in this phase`, and returns the configured provider: `backend/src/services/whatsappService.ts:199-228`. It does not call Meta, does not use `referenceCode` or `trackingPin`, and does not load the Meta template configuration or organization slug.
- The regeneration controller reports success using the returned channel: `backend/src/controllers/complaintController.ts:132-141`. Therefore the current endpoint can claim that the PIN was sent when no message was sent.
- The current untracked `backend/tests/whatsappService.test.js:33-163` tests receipt delivery only. It has no `sendTrackingPinUpdate()` coverage.

### Template and configuration verification

- Repository configuration is sufficient to construct one generic template request, but it does not encode the approved Meta template's parameter schema. The current request sends one body text parameter containing a composed message: `backend/src/services/whatsappService.ts:123-135`.
- The repository cannot prove that the Meta-side approved template has exactly one body parameter, the configured name/language, or the required parameter ordering. That external configuration is not present; the data is insufficient to claim production readiness.
- Current project documentation still says WhatsApp integration is not built and is planned for a later phase: `modules/complaints/README.md:48-50` and `docs/ROADMAP.md:90`. This conflicts with the uncommitted receipt implementation and requires an explicit decision on whether that work is part of P0-1 or should remain separate.

### Failure and data-integrity risks

- PIN regeneration commits the new hash before provider delivery. A provider failure can leave the user with a valid new PIN that was not delivered; a synchronous error can also return failure after the database mutation.
- Receipt delivery intentionally fails open and is fire-and-forget: `backend/src/services/complaintService.ts:859-863` and `backend/src/services/whatsappService.ts:193-196`. PIN update currently has different semantics and should be standardized.
- No provider delivery status, idempotency key, retry policy, or outbox record exists for external WhatsApp messages. The existing `notification_outbox` is designed for authenticated user notifications, not complainant phone delivery: `backend/prisma/schema.prisma:227-250`.

### Required changes and decisions

- Reuse one provider abstraction for receipt and PIN-update templates, or explicitly separate them with clearly different contracts.
- Decide whether PIN regeneration is synchronous, asynchronous via a dedicated external-message outbox, or transactional with a compensating/retry flow. The safest production option is an idempotent outbox, but it is a database/operations change requiring approval.
- Define the approved template name, language, body parameter count/order, and whether receipt and PIN update use separate templates. Store only configuration references and secrets, never PINs or tokens in logs.
- Add tests for Meta request URL/body, encrypted token use, phone/reference/PIN sourcing, disabled/missing configuration, provider HTTP errors/timeouts, no secret/PIN logging, and the post-commit failure contract.

## 8. Reusable architecture components

- **Tenant context:** `backend/src/middlewares/tenant.ts:112-177`.
- **RBAC permission matching:** `backend/src/middlewares/auth.ts:125-213`; policy requires tenant-matched permissions and optional node scope (`docs/RBAC.md:28-35`).
- **Complaint visibility and actor scope:** `backend/src/services/complaintService.ts:107-133` and `backend/src/services/complaintService.ts:167-206`.
- **Workflow state machine:** `backend/src/services/complaintService.ts:417-430`, `backend/src/services/complaintService.ts:1006-1083`, and the default seeder cited above.
- **SLA matching/status:** `backend/src/services/slaService.ts:297-345` and `backend/src/services/slaService.ts:780-798`.
- **Audit:** `backend/src/services/auditService.ts:31-43`.
- **Notifications:** `backend/src/services/notificationService.ts` and in-transaction calls already used by complaint status/assignment services.
- **Frontend complaint API/detail integration:** `frontend/src/api/adminApi.ts:100-163`, `frontend/src/api/adminApi.ts:208-317`, and `frontend/src/pages/admin/ComplaintDetailPage.tsx:705-731` and `:890-1009`.

## 9. Dependencies, risks, and approval decisions

### Dependencies

- Existing Prisma schema/client generation and migration conventions; do not modify applied baseline migrations.
- Existing reference-data records for category and priority.
- Existing tenant/node RBAC grants and permission catalog.
- Existing workflow seed data and status-history table.
- Approved Meta Business template and deployment secrets if WhatsApp is included.

### Main risks

- Reopening or reclassification can corrupt SLA interpretation if deadline/reset semantics are not approved first.
- Adding notes without applying the existing visibility predicate can leak internal data across nodes or tenants.
- Treating the current uncommitted WhatsApp receipt code as complete would conceal that PIN-update delivery is a no-op.
- Synchronous external messaging after a committed PIN change creates an irreconcilable delivery/user-experience failure unless retry/idempotency is designed.
- Existing documentation and current working-tree WhatsApp behavior disagree; implementation scope must be resolved before merging.

### Decisions requiring approval

1. Internal notes: append-only or editable/deletable; permission code; whether node-scoped visibility follows complaint visibility exactly.
2. Reopening: allowed source states, target state, reason requirements, permission (`complaints.assign` versus new permission), and SLA reset/pause policy.
3. Reclassification: who may change category/priority, whether unassigned complaints are editable, sensitivity recalculation, and exact SLA/escalation reset policy.
4. Rejection reason: reuse status-history `note` or add a separate persisted field.
5. WhatsApp: whether the current uncommitted receipt work is in P0-1, approved Meta template contract, and synchronous versus outbox delivery semantics.

## 10. Recommended implementation sequence

1. Approve the five decisions above, especially SLA and WhatsApp delivery semantics.
2. Implement and test mandatory rejection reason first; it is the smallest change and can reuse status history.
3. Implement reclassification with an atomic service transaction, explicit audit, and approved SLA recalculation policy.
4. Implement reopening by extending the existing workflow definition/transition data, then update service authorization, history/audit, and SLA behavior.
5. Implement internal notes with a dedicated tenant-safe model/API and complaint-detail integration.
6. Resolve the WhatsApp scope conflict, then complete PIN-update delivery using the approved template contract and failure/idempotency design.
7. Run targeted backend/frontend tests and migration verification only after approval; this readiness pass intentionally did not execute them.

## 11. Final read-only confirmation

No pre-existing project implementation files or Git metadata were modified during inspection. The only worktree change made by this task is the requested untracked report. No branch switch, commit, stash, reset, clean, staging, dependency installation, database write, migration, or test execution was performed.
