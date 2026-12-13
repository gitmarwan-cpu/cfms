# CFMS — PostgreSQL Row-Level Security (RLS) Architecture (`RBAC-RLS-01`)

> Authoritative Reference: `docs/RBAC-FOUNDATION-RULES-v1.2.md` §14.

## 1. Design Principles

1. **Non-Owner, Non-Bypass Runtime Role:** The application connects exclusively as `cfms_app` (`NOSUPERUSER`, `NOBYPASSRLS`, `NOINHERIT`, zero memberships in owner or privileged roles), verified at startup by `backend/src/prisma/runtimeRoleVerification.ts`.
2. **Transaction-Local Context (`SET LOCAL` / `set_config(..., true)`):** Because Prisma uses connection pooling, tenant/session variables are **never** set at session scope (`SET`). Every database operation inside an RLS scope sets PostgreSQL GUCs using `SELECT set_config(..., true)` (`is_local = true`) inside an explicit PostgreSQL transaction (`BEGIN ... COMMIT/ROLLBACK`). When the transaction ends, PostgreSQL discards the context automatically.
3. **Fail-Closed Default:** When `app.rls_mode` is unset or empty, all RLS policies on tenant-scoped tables evaluate to `false` (0 rows visible; writes rejected with `42501`).

## 2. GUC Variables & Modes

| GUC | Purpose | Allowed Values |
|---|---|---|
| `app.rls_mode` | Active execution boundary | `'tenant'`, `'auth_user'`, `'auth_anonymous'`, `'platform_admin'`, `'worker_outbox'`, `''` |
| `app.current_organization_id` | Trusted server-resolved tenant root ID | Positive integer string (when `app.rls_mode = 'tenant'`) |
| `app.current_user_id` | Authenticated or authenticating user ID | Positive integer string (when `app.rls_mode = 'auth_user'`) |

## 3. Table Classification & Policy Matrix

### Group A — Strictly Tenant-Scoped Case & Configuration Data
Tables: `complainants`, `complaints`, `complaint_attachments`, `complaint_status_history`, `complaint_feedback`, `complaint_communication_outcomes`, `sla_rules`, `complaint_escalation_events`, `complaint_sla_history`.

- **Access:** Permitted **only** when `app.rls_mode = 'tenant'` and `organization_id = cfms_current_org_id()` (or parent `complaints.organization_id = cfms_current_org_id()` for `complaint_attachments` and `complaint_status_history`).
- **`platform_admin`, `auth_user`, `auth_anonymous`, `worker_outbox`, and unset modes receive 0 rows and cannot write.** This enforces v1.2 §3.3 at the PostgreSQL layer: Super Admin / Platform Admin endpoints cannot read or mutate individual complaint content or complainant data.

### Group B — Organizational Structure & Notifications
- `org_unit_types`: `rls_mode = 'tenant' AND organization_id = cfms_current_org_id()`, plus `INSERT`/`SELECT` under `rls_mode = 'platform_admin'` for tenant provisioning (`tenantProvisioningService.ts`).
- `notifications`: `rls_mode = 'tenant' AND organization_id = cfms_current_org_id()`, plus `INSERT`/`SELECT` under `rls_mode = 'worker_outbox'` (`organization_id IS NOT NULL`) for outbox delivery.
- `notification_outbox`: `rls_mode = 'tenant' AND organization_id = cfms_current_org_id()`, plus `SELECT`/`INSERT`/`UPDATE` under `rls_mode = 'worker_outbox'` (`slaWorker.ts`).

### Group C — Tenant Membership, Role Assignment, & Overrides
- `user_organizations`, `user_roles`:
  - `rls_mode = 'tenant' AND organization_id = cfms_current_org_id()`
  - `rls_mode = 'auth_user' AND user_id = cfms_current_user_id()` (`SELECT` only — used by `authenticate`, `resolveAuthenticatedTenant`, `getMyOrganizations`, and `rbacService`)
  - `rls_mode = 'platform_admin'` (used by `platformUserService`, `platformMembershipService`, `platformMembershipDiscoveryService`, `tenantProvisioningService`)
  - Cross-tenant membership existence predicate (`cfms_user_has_other_active_org(user_id, organization_id)`): `SECURITY DEFINER` boolean helper owned by `cfms_schema_owner` used by `userAdminService` and `sessionService` to preserve cross-boundary multi-org guards without exposing other tenants' `user_organizations` rows.
- `user_permission_overrides`:
  - `rls_mode = 'tenant' AND organization_id = cfms_current_org_id()`
  - `rls_mode = 'auth_user' AND user_id = cfms_current_user_id()` (`SELECT` only — used by `rbacService`)
  - `rls_mode = 'platform_admin'` (`SELECT` only — used by `membershipService.countActiveAdmins`)

### Group D — Hybrid Template+Override & Audit Tables
- `roles`: `SELECT` allows system templates (`organization_id IS NULL`), current tenant roles, `auth_user`, or `platform_admin`. Mutations are confined to matching tenant custom roles (`rls_mode = 'tenant' AND organization_id = cfms_current_org_id()`) or platform roles (`rls_mode = 'platform_admin' AND organization_id IS NULL`).
- `reference_lists`, `reference_list_items`: `SELECT` allows global lists (`organization_id IS NULL`) or current tenant lists (`rls_mode = 'tenant' AND organization_id = cfms_current_org_id()`). Mutations confined to current tenant.
- `audit_logs`:
  - `SELECT`: `rls_mode = 'tenant' AND organization_id = cfms_current_org_id()`, OR `rls_mode = 'platform_admin'` for platform-level (`organization_id IS NULL`) and platform-originated/lifecycle events (`metadata->>'source' = 'platform'` or `action IN ('organization.created', 'organization.lifecycle.changed')`).
  - `INSERT`: allowed in `'tenant'` (matching `organization_id`), `'platform_admin'`, `'worker_outbox'` (non-null `organization_id`), `'auth_user'` (null `organization_id` or active membership org), and `'auth_anonymous'` (`organization_id IS NULL AND actor_user_id IS NULL AND action = 'auth.login.failed'`).
  - `UPDATE`/`DELETE`: prohibited by `cfms_app` ACLs and `audit_logs_append_only_trg`.

### Group E — Pre-Tenant & Global Tables (No Tenant RLS)
- `users`, `user_sessions`, `user_platform_roles`, `password_reset_tokens`, `permissions`, `role_permissions`, `platform_settings`, `organizations`, `countries`, `governorates`, `districts`, `workflow_definitions`, `workflow_states`, `workflow_transitions`.
- Note on `organizations`: needed before tenant context exists (`resolvePublicTenant(slug)`, `getMyOrganizations`, `platformTenantService`, `evaluateAllOrganizationsSla`). Tenant-scoped node mutations remain guarded by `organizationService` + `resolveAuthenticatedTenant`.

## 4. Access Path Coverage

1. **Authenticated Tenant API (`resolveAuthenticatedTenant`):** Enters `runWithRlsContext({ mode: 'tenant', organizationId }, ...)` after membership and active lifecycle validation.
2. **Public Complainant Portal (`resolvePublicTenant`):** Resolves `organizations.slug`, then enters `runWithRlsContext({ mode: 'tenant', organizationId }, ...)` for complaint submission, PIN tracking, information response, and feedback.
3. **Authentication & `GET /auth/me` (`authenticate`, `login`, `me`, `changePassword`):** Runs RBAC/membership resolution inside `runWithRlsContext({ mode: 'auth_user', userId }, ...)`; unknown-account login failures run under `auth_anonymous`.
4. **Platform Endpoints (`/api/platform/*`):** Enter `runWithRlsContext({ mode: 'platform_admin' }, ...)` after `authorizePlatformPermission*` or `authorizeSuperAdmin`.
5. **Background Worker (`slaWorker.ts`):** `evaluateAllOrganizationsSla` wraps each organization in `runWithRlsContext({ mode: 'tenant', organizationId }, ...)`; `processNotificationOutboxBatch` wraps each claim/delivery cycle in `runWithRlsContext({ mode: 'worker_outbox' }, ...)`.
6. **Migrations, Seed, & Test Cleanup:** `ENABLE ROW LEVEL SECURITY` (without `FORCE ROW LEVEL SECURITY`) ensures `cfms_app` (`NOBYPASSRLS`, non-owner) cannot bypass RLS, while `cfms_schema_owner` (migrations/seed) and `postgres` (test cleanup) continue operating normally.

## 5. Signed RLS Policy Snapshot Foundation (Phase 1)

`backend/src/prisma/rlsPolicySnapshot.ts` defines the version-1 snapshot envelope and verifier. This is artifact foundation only: no final snapshots are checked in, verification is not called by template lifecycle code, and no signing command or trusted production key is configured.

### Artifact and signature contract

The artifact is one RFC 8785 JSON Canonicalization Scheme document using a deliberately restricted JSON domain (plain objects, arrays, strings, booleans, null, and safe integers only). Arrays of tables, policies, and target role names are sorted and duplicate identities are rejected. Unknown/missing fields and non-canonical input bytes are rejected. The payload binds:

- profile ID and exact migration cutoff;
- schema SHA-256, selected migrations SHA-256, and historical schema commit where applicable;
- generator format version;
- PostgreSQL image reference **and immutable image digest**, selected platform, `server_version_num`, and `version()` output;
- canonical table RLS flags and policy definitions.

The Ed25519 signature covers the UTF-8 bytes of RFC 8785 canonical JSON for `{ domain, format, formatVersion, keyId, payload }`, where `domain` is `CFMS-RLS-POLICY-SNAPSHOT-SIGNATURE-V1`. The base64 signature and key ID are envelope fields. The payload digest is SHA-256 of the canonical payload bytes only; it does not include or depend on any template-manifest field, avoiding a digest cycle.

### Profiles and source pins

Only `m27` (cutoff `20261117100000_add_notification_outbox_view_permission`) and `full-head` (cutoff `20261207180000_email_org_offboarding_lifecycle`) are recognized. Their schema and migration digests are pinned in source; unsupported or ambiguous cutoffs are rejected. The full-head source pins describe the exact repository working-tree bytes used for this Phase 1 preflight. They must be reviewed and deliberately updated when schema or selected migration contents change. This phase does not create either policy-state snapshot.

### Trust, signing, and rotation

`RLS_POLICY_SNAPSHOT_TRUST` intentionally contains **no active or previous public keys**. Therefore the production verifier rejects every artifact until a reviewed public key is added; signing is blocked because no trustworthy signing workflow or authorized key was provided. Never generate or store a production private key in the repository. Unit tests use a fixed synthetic public verification vector only; no private key is present, generated, or persisted by the tests.

For a future rotation, add the new reviewed public key as active and move the old active key to `previousKeys` only for a bounded verification transition. Re-sign artifacts with the new key, then remove the old key and list its fingerprint in `revokedKeyIds`. Revocation is immediate and takes precedence over active/previous entries; a revoked or unknown key always fails verification. Trust changes require a separately reviewed source change. Do not remove an old verification key until all supported artifacts have been replaced, unless immediate revocation is required.

### PostgreSQL image pin status

The isolated compose file currently specifies mutable tag `postgres:16-alpine`; no platform is declared. No digest was guessed or written. Safe pinning requires selecting the intended OS/architecture/variant, resolving the official Docker Library `postgres` manifest for that platform to an immutable digest, recording whether the digest is the multi-platform index or platform-specific image, and verifying the selected image's PostgreSQL `version()` and `server_version_num` without relying on the mutable tag. No Docker command was run for this phase.
