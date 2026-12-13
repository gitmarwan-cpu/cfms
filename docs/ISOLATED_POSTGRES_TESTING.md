# CFMS Isolated PostgreSQL Test Infrastructure

This document defines setup, execution, cleanup, role separation, RLS inventory, and recovery procedures for CFMS's **container-isolated, disposable PostgreSQL integration test infrastructure**.

> **Mandatory Isolation Boundary:** Do **not** provision `CREATEDB` roles on the shared local development PostgreSQL service (port `5432`, which hosts `cfms_db`, static `cfms_test`, and Odoo). If Docker is unavailable, stop and fix Docker rather than falling back to the shared local cluster.

---

## 1. Architecture Overview

- **Container:** Dedicated `postgres:16-alpine` instance (`backend/docker/isolated-postgres/docker-compose.yml`), bound strictly to `127.0.0.1:${CFMS_TEST_CONTAINER_PORT:-55432}:5432`.
- **Control Database:** `cfms_test_bootstrap_ctl` (`cfms_db`, `cfms_test`, and `odoo*` never exist inside this container; enforced by `public.cfms_isolated_container_marker` and negative cluster checks).
- **Versioned Template (`cfms_test_template_<16hex>`):** Its manifest combines schema and migration digests, the migration-selected SQL artifacts in `grantsDigest`, the catalog source (`prisma/templateCatalogSpec.ts` and `prisma/buildTestTemplateCatalog.ts`), and derived RLS inventory fields (`src/prisma/rlsInventory.ts`). The full-head digest inputs include `post-rbac-rls-01-verification.sql`; this verification-only file is hashed but is **not** executed by the template builder. At full head the builder executes its separate, explicit list of nine current grant scripts.
- **Disposable Clone (`cfms_test_run_<epoch>_<hex>`):** Created via `CREATE DATABASE ... WITH TEMPLATE ... OWNER cfms_test_provisioner` per Jest invocation, stamped with `CONNECT` grants only to test roles, and dropped in `finally` teardown (`backend/scripts/runIsolatedPostgresTests.ts`).
- **No Shared Mutable Org (`test-org`):** The template contains **only** global read-only reference/system catalog data (`0` rows in `organizations`). Each suite creates and isolates its own uniquely slugged organization via `backend/tests/setup.js`.

---

## 2. Database Role & Privilege Separation

| Role | Attributes | Purpose | Permitted Databases |
| :--- | :--- | :--- | :--- |
| `cfms_schema_owner` | `LOGIN`, `NOINHERIT`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOBYPASSRLS` | Owns all 38 active tables, 34 sequences, triggers, functions; runs `prisma migrate deploy`, grant scripts, and `buildTestTemplateCatalog.ts` | `cfms_test_template_*` (during build only; `CONNECT` revoked afterward) |
| `cfms_app` | `LOGIN`, `NOINHERIT`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOBYPASSRLS` | Application runtime role under least-privilege table and sequence grants | `cfms_test_run_*` only (denied on `cfms_test_template_*`) |
| `cfms_test_admin` | `LOGIN`, `NOINHERIT`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOBYPASSRLS` | Scoped fixture cleanup on registered non-immutable test records | `cfms_test_run_*` only |
| `cfms_test_provisioner` | `LOGIN`, `NOINHERIT`, `NOSUPERUSER`, `CREATEDB`, `NOCREATEROLE`, `NOBYPASSRLS` (+ `pg_signal_backend` **isolated container only**) | Owns `cfms_test_template_*` and `cfms_test_run_*`; runs clone/drop lifecycle & crashed-run orphan sweep | `cfms_test_bootstrap_ctl` (`CREATEDB` / `DROP DATABASE` only) |
| `cfms_test_role_verifier` | `LOGIN`, `NOINHERIT`, `NOSUPERUSER`, `NOCREATEDB`, `CREATEROLE`, `NOBYPASSRLS` | Isolated-container-only role for `tests/runtimeRoleVerification.test.js` (`CREATE ROLE` / `DROP ROLE` edge checks + `WITH GRANT OPTION` on `complaint_sla_history` only) | `cfms_test_run_*` when `role-verification` suite runs |
| `cfms_email_worker` | `LOGIN`, `NOINHERIT`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`, `NOBYPASSRLS` | Dedicated least-privilege email outbox worker; receives restricted table/function grants from email grant scripts | `cfms_test_run_*` disposable clones only; `CONNECT` is revoked on the template and granted on each clone |

`cfms_email_worker` is created by `backend/docker/isolated-postgres/init/01-init-isolated-roles.sh`, not by a grant script. The email grant scripts validate that it exists with the expected restricted attributes and fail closed otherwise; they grant limited access to email outbox, suppression, and bounce data plus designated worker functions. During template finalization, database `CONNECT` is revoked from this role. The isolated runner grants `CONNECT` and `TEMPORARY` on each disposable clone, then drops that clone in its `finally` teardown; any remaining permitted test-role sessions may be terminated during teardown. The worker role therefore has no template database connection and its clone access ends with that disposable database.

### Necessity Justification for Isolated `pg_signal_backend`
In PostgreSQL 16, `DROP DATABASE ... WITH (FORCE)` or `pg_terminate_backend(pid)` requires `pg_signal_backend` (or superuser) to terminate residual sessions belonging to *other* roles (`cfms_app`, `cfms_test_admin`, `cfms_test_role_verifier`, `cfms_email_worker`). Wait-and-drain closes pools first; `pg_signal_backend` is granted **only** inside `backend/docker/isolated-postgres/init/01-init-isolated-roles.sh` (verified non-shared container with `cfms_db`/`odoo` absent) to guarantee deterministic cleanup after timed-out or crashed Jest workers.

---

## 3. Audit Log Protection, PostgreSQL 16 Evaluation, & `cfms_test_admin` Matrix

### PostgreSQL 16 Interaction on `audit_logs`
1. `cfms_app` holds `SELECT, INSERT` only (`DELETE`, `UPDATE`, `TRUNCATE` revoked by `post-rbac-audit-01-runtime-grants.sql`).
2. Migration `20261126110000_rbac_rls_01_policies` enables RLS (`ENABLE ROW LEVEL SECURITY`, without `FORCE`) on `audit_logs` with `FOR SELECT` and `FOR INSERT` policies only (**zero `FOR DELETE` policy**).
3. In PostgreSQL 16, `NOBYPASSRLS` roles evaluate row-level security **before** statement/row triggers: without a `FOR DELETE` policy, `DELETE FROM audit_logs` matches 0 rows (or fails `42501` without table ACL) — regardless of `cfms_guard_audit_logs_append_only()`.
4. `cfms_test_admin` receives **`REVOKE ALL` (`0` privileges)** on `audit_logs` and `_prisma_migrations` (`baseline-runtime-grants.sql`), preserving append-only guarantees. When a registered test `user` or `organization` is pinned by `audit_logs.actor_user_id` / `organization_id` (`ON DELETE SET NULL`), `platformAdminFixtureRegistry.ts` detects provenance and fails closed (`FixtureCleanupBlockedError`), and `ON DELETE SET NULL` trigger invocation is prevented from violating `AUDIT_LOG_IMMUTABLE`. Complete test-run audit disposal occurs cleanly via `DROP DATABASE` on the disposable `cfms_test_run_*` clone.

### Explicit Per-Table Privileges for `cfms_test_admin` (35-table core cleanup matrix + `_prisma_migrations`)

This matrix covers the 35 core tables listed below; it is not the full schema inventory, which currently has 38 active tables. The email tables are not listed in this cleanup matrix.

| Category | Tables | Privileges | Behavior / Constraints |
| :--- | :--- | :--- | :--- |
| **Private / Audit** | `_prisma_migrations`, `audit_logs` | **None (`REVOKE ALL`)** | Zero visibility or mutation; prevents any general audit delete bypass |
| **Immutable Events & 4-Eyes** | `complaint_status_history`, `complaint_sla_history`, `complaint_feedback`, `complaint_communication_outcomes`, `complaint_escalation_events`, `approval_requests`, `impersonation_sessions` | **`SELECT` only** | `INSERT`/`UPDATE`/`DELETE`/`TRUNCATE` explicitly revoked |
| **Reference & System Catalog** | `countries`, `governorates`, `districts`, `permissions`, `roles`, `role_permissions`, `reference_lists`, `reference_list_items`, `workflow_definitions`, `workflow_states`, `workflow_transitions`, `platform_settings` | **`SELECT` only** | Template integrity preserved; verified read-only by `tests/setup.js` |
| **Mutable Non-RLS Test Entities (Group E)** | `organizations`, `users`, `user_platform_roles`, `user_sessions`, `password_reset_tokens` | **`SELECT, DELETE`** | Direct primary-key cleanup of registered fixtures (`platformAdminFixtureRegistry`); blocked by FK/trigger if pinned by `audit_logs` or complaints |
| **Mutable RLS Test Entities (Groups A/B/C)** | `complainants`, `complaints`, `complaint_attachments`, `sla_rules`, `org_unit_types`, `notifications`, `notification_outbox`, `user_organizations`, `user_roles`, `user_permission_overrides` | **`SELECT, DELETE`** *(subject to `NOBYPASSRLS`)* | RLS remains enforced (`ENABLE ROW LEVEL SECURITY`); no cross-tenant cleanup without policy match |

---

## 4. Derived Schema & RLS Inventory Reconciliation

The repository-derived inventory (`backend/src/prisma/rlsInventory.ts`, from `backend/prisma/schema.prisma` and `backend/prisma/migrations/**`) is:
- **Total Prisma schema models:** `42` (`38` active models/tables + `4` legacy `@@ignore` models: `AuditLog`, `Complaint`, `SequelizeMeta`, `User`).
- **Active sequences:** `34` (`27` runtime-accessible via `USAGE` + `7` read-only catalog sequences denied to `cfms_app`; `user_sessions` uses a UUID PK).
- **RLS-enabled active tables:** `24`.
- **RLS policies:** `88`.
- **Non-RLS active tables:** `14` (`38` active tables minus `24` RLS-enabled tables).

---

## 5. Setup, Execution, Cleanup, & Recovery Procedures

### A. Start the Isolated PostgreSQL 16 Container
Ensure Docker Desktop / Engine is running, then from `backend/docker/isolated-postgres`:
```powershell
docker compose up -d --wait
```
Verify healthy readiness (`pg_isready`) against `127.0.0.1:55432` (never port `5432`):
```powershell
docker compose ps
```

### B. Build / Verify the Versioned Template
From `backend/`:
```powershell
npx tsx scripts/provisionTestTemplate.ts
# Optional flags: --rebuild (force fresh rebuild), --sweep (drop expired cfms_test_run_* orphans)
```

### C. Run Unit vs Isolated PostgreSQL Suites

Do not invoke `npm run test:integration`, `npm run test:role-verification`, or the PostgreSQL Jest configuration directly under this isolation contract. Those direct commands invoke Jest against `CFMS_TEST_DATABASE_URL`; in the documented non-clone configuration that target is the static `cfms_test` database. They do not themselves ensure a verified template, create and pin a disposable `cfms_test_run_*` clone, or drop that clone in a `finally` teardown. Use `runIsolatedPostgresTests.ts` below for PostgreSQL suites; it ensures the template, creates and targets a disposable clone, and drops the clone during teardown.

```powershell
# 1. Database-independent unit tests (no container needed)
npm test

# 2. PostgreSQL integration suite inside a fresh cfms_test_run_* clone (drops clone automatically)
npx tsx scripts/runIsolatedPostgresTests.ts --suite integration

# 3. Restricted-role & SLA history verification suite inside a fresh clone (uses isolated cfms_test_role_verifier)
npx tsx scripts/runIsolatedPostgresTests.ts --suite role-verification

# 4. Run a selected PostgreSQL integration test safely in a disposable clone
npx tsx scripts/runIsolatedPostgresTests.ts --suite custom -- --config jest.postgres.integration.config.js --runTestsByPath tests/complaintCommunication.postgres.integration.test.js
```

### D. Proposed Optional `package.json` Scripts (Requires Owner Sign-Off)
Per project governance, `backend/package.json` was not modified automatically. If desired, approve adding:
- `"db:test:template": "tsx scripts/provisionTestTemplate.ts"`
- `"test:integration:isolated": "tsx scripts/runIsolatedPostgresTests.ts --suite integration"`
- `"test:role-verification:isolated": "tsx scripts/runIsolatedPostgresTests.ts --suite role-verification"`

### E. Crash Recovery & Orphan Cleanup
If a Jest process is killed hard (`SIGKILL`):
1. Orphaned `cfms_test_run_*` databases older than 30 minutes are automatically swept on the next `runIsolatedPostgresTests.ts` run (ONLY after verifying `cfms_isolated_container_marker`, `pg_prepared_xacts = 0`, `pg_replication_slots = 0`, and no non-test sessions).
2. To sweep orphans immediately: `npx tsx scripts/provisionTestTemplate.ts --sweep`
3. If teardown reports **prepared transactions** or **replication slots** (`TEARDOWN_BLOCKED_BY_DB_STATE`), inspect `pg_prepared_xacts` / `pg_replication_slots` inside the isolated container (`127.0.0.1:55432`), roll back the prepared transaction or drop the slot inside the container, then re-run `--sweep` — or recreate the disposable container completely:
```powershell
cd backend/docker/isolated-postgres
docker compose down -v
```
