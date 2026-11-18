# API Conventions

## صيغة الاستجابة

```json
// نجاح
{ "success": true, "data": ..., "message": "..." (اختياري) }

// قائمة مع ترقيم صفحات
{ "success": true, "data": [...], "pagination": { "total", "page", "limit", "totalPages" } }

// خطأ
{ "success": false, "message": "نص عربي واضح للمستخدم النهائي" }
```

في الإنتاج، لا تُعرض تفاصيل الأخطاء الداخلية (stack traces) أبداً.

## المصادقة

`Authorization: Bearer <JWT>` لكل المسارات الداخلية. لا Refresh Token حالياً
(توكن واحد صالح 8 ساعات — قيد معروف).

## تحديد المؤسسة (Tenant Context)

- مسارات عامة: عبر `:orgSlug` في الرابط.
- مسارات داخلية: هيدر اختياري `X-Organization-Id`. **لا يُقبل** `organizationId`
  في body/query أبداً.

## Operational endpoints

- `GET /api/audit-logs`: requires `audit.view`; returns audit events scoped to the active organization.
- `GET /api/notifications/outbox`: requires `notifications.outbox.view`; returns notification outbox events and metrics scoped to the active organization.
- `GET /api/notifications`: authenticated users receive only their own notifications in the active organization.
- `PATCH /api/notifications/:id/read`: marks one notification read only when it belongs to the authenticated user and active organization.
- `PATCH /api/complaints/:id/assignment`: requires `complaints.assign`. Accepts optional `assigneeUserId` and/or `assigneeOrganizationId` (nullable ints). Omitted/null values clear that side of the assignment; both null clears assignment. User assignees must be active tenant members with an active role granting `complaints.view_own` or `complaints.view_all` in the applicable organization scope (tenant-wide or the selected organizational node); organization nodes must be active, non-deleted, and belong to the active organization.
- `PATCH /api/complaints/:id/reclassification`: requires `complaints.reclassify` within the complaint's tenant and assigned organization-node scope. Accepts only `category` and/or `priority` reference codes; both are resolved against the tenant override or global active reference list, and inactive/unavailable values are rejected. Reclassification is available only for `new`, `in_review`, and `resolved` complaints. The service recalculates SLA from the original complaint cycle and records old/new classification, SLA, and escalation evidence transactionally.
- `GET /api/complaints/:id/transitions`: requires `complaints.assign` and returns the workflow transitions currently defined for the complaint's current state within the active tenant context and the caller's applicable organization-node scope. The service omits the `closed` transition when the caller lacks `complaints.close`; frontend filtering is supplementary, and backend authorization remains authoritative.
- `PATCH /api/complaints/:id/status`: requires `complaints.assign`; a `resolved` target requires a trimmed, non-empty `note` of at most 1,000 characters, and a `rejected` target requires a trimmed, non-empty rejection reason in the same `note` field, also limited to 1,000 characters. Reopening from `resolved` or `closed` to `in_review` uses the same service-layer transition rule and requires a trimmed, non-empty reason; the dedicated `POST /api/complaints/:id/reopen` endpoint is the frontend operation for that transition. The reason is stored in the internal status history and is not returned by public tracking. Notes remain optional for other statuses. Closing (target status `closed`) additionally requires `complaints.close`. All transitions remain subject to the caller's tenant and organization-node scope. Transitions that are not defined from the complaint's current state are rejected with 409.
- `GET /api/reports/complaints`: requires `complaints.view_all` and returns tenant-scoped status/category/assignment/sensitivity/monthly aggregates. Optional `from` and `to` filters use `YYYY-MM-DD`. Assigned counts include individual or organization-node ownership.
- `GET /api/complaints/:id/timeline` and the timeline embedded in `GET /api/complaints/:id` require the same complaint read scope as detail and return status changes plus classified internal/external communication events. Staff timeline entries include the recorded actor and timestamp when available; public tracking strips actor and internal audit metadata. Rejection reasons and other status-history notes are internal staff data; public tracking exposes only status transitions and timestamps, never the `note` field.
- `POST /api/complaints/:id/notes`, `/messages`, and `/information-requests` require `complaints.assign`; they append tenant-scoped audit events and accept an optional idempotency key. External content is available through the existing PIN-protected tracking channel with `deliveryStatus = available_in_tracking` (no external provider delivery is claimed).
- `POST /api/complaints/:id/communication-outcomes` requires `complaints.assign`, a channel (`phone`, `email`, `whatsapp`, `in_person`, or `other`), one of the supported outcomes (`contact_successful`, `no_answer`, `details_unavailable`, `follow_up_required`, `further_contact_requested`, or `other`), and an idempotency key in the body or `Idempotency-Key` header. The outcome row and one `complaint.communication_outcome_recorded` audit event are created in one transaction; audit metadata contains only complaint/outcome identifiers, channel, and outcome, never the note. Repeated requests with the same actor/tenant/complaint/key and payload return the original record without a new audit event, while a different payload is rejected. The record is not delivery proof; WhatsApp/provider delivery remains deferred. Historical rows may have a null channel.
- `POST /api/complaints/:id/reopen` requires `complaints.assign`, accepts a non-empty reason, and reopens only `resolved`/`closed` complaints through the workflow transition to `in_review`. Existing SLA timestamps and history are preserved.
- `POST /api/public/:orgSlug/complaints/track/feedback` requires a valid reference code and PIN, accepts one rating from 1–5 and an optional comment, and is available only after `resolved` or `closed`.
- `POST /api/public/:orgSlug/complaints/track/respond` requires the reference code, PIN, and a valid pending information-request event; it records the complainant response without changing complaint status automatically.

`GET /api/complaints` supports tenant-scoped operational filters: `status`, `type`, `category`, `priority`, `isSensitive`, `slaStatus` (`none`, `on_track`, `overdue`, `met`), `assignment` (`all`, `assigned`, `unassigned`, `mine`), and `search`. Search is executed server-side across the reference code, description, and permitted complainant name; it is never limited to the currently loaded page. The `mine` filter uses the authenticated user from trusted RBAC context, not a client-supplied user identifier.

`GET /api/reports/complaints` returns actual persisted operational metrics. `open` counts `new` and `in_review` cases; `overdue` counts currently open cases with `sla_status = overdue`; `escalated` counts cases with `escalation_level > 0`; average response uses `sla_first_responded_at - create_date`; average resolution uses the first `resolved` status-history timestamp minus `create_date`; SLA compliance is `met / (met + overdue)` for terminal cases with an evaluated SLA. A metric with no valid denominator is returned as `null`, not zero. Optional `organizationNodeId` filters assigned cases to a tenant-owned active organizational node and requires a tenant-wide or exact-node `complaints.view_all` grant.

## Complaint read visibility (implemented)

`GET /api/complaints` and `GET /api/complaints/:id` accept either `complaints.view_all` or
`complaints.view_own` for the active organization. Data scope is resolved server-side from
trusted RBAC data only (`req.user.permissions[].organizationId` / `.orgUnitId` plus the
authenticated user id) — never from query parameters, body, URL parameters or client headers.

| Granted scope | Visible complaints |
|---|---|
| `complaints.view_all` without a node | every complaint of the active tenant |
| `complaints.view_all` with `organization_node_id = N` | complaints assigned to node `N` only (exact node; no subtree traversal) |
| `complaints.view_own` without a node | complaints assigned directly to the authenticated user |
| `complaints.view_own` with `organization_node_id = N` | assigned-to-me **plus** node `N` |
| unassigned complaints (`assigned_to_organization_id IS NULL`) | `complaints.view_all` holders only |

- Multiple role assignments are combined as a union: `view_all` ∪ allowed node scopes ∪ `view_own`.
- List and detail use the same visibility predicate: any complaint reachable through
  `GET /:id` is also present in the list for the same user and scope.
- An out-of-scope complaint returns the existing **404** (never 403) through `GET /:id` and
  through `GET /:id/attachments/:attachmentId` — the tenant-isolation/existence-hiding
  contract is preserved (`docs/TENANT_ISOLATION.md`).
- A caller without any complaint read permission is still rejected with 403 (route level).
- Mutation paths (`PATCH /:id/assignment`, `PATCH /:id/status`, `POST /:id/escalate`,
  `POST /:id/regenerate-pin`) and `GET /:id/transitions` remain tenant-scoped under
  their own permissions (`complaints.assign`, `complaints.close`,
  `complaints.escalate`) and enforce the applicable source-complaint organization-node
  scope in the service layer. Tenant-wide grants apply across the tenant; node-scoped
  grants apply only to the assigned node where the operation supports node scoping.

## Rate Limiting

مُفعَّل حالياً على: `POST /auth/login`, `POST /public/:orgSlug/complaints`,
`POST /public/:orgSlug/complaints/track`, `POST /public/:orgSlug/complaints/track/respond`. أي مسار عام جديد حسّاس يجب أن يحصل
على Rate Limiter مخصص قبل الدمج.

## التحقق (Validation)

القيم من قوائم مرجعية تُتحقَّق عبر `custom(isActiveReferenceCode(listKey))` —
**ليس** `isIn([...قيم ثابتة])`.

## رفع الملفات

حد 5MB، حتى 3 ملفات، أنواع مسموحة مُتحقَّقة عبر `mimetype`، والامتداد المُخزَّن
يُشتق من خريطة ثابتة (**وليس** من اسم الملف الذي يرسله العميل).
