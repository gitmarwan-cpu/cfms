# CFMS Phase 2A — Local Database Role Provisioning Execution Plan

**Mode:** Planning only. No provisioning was executed.  
**Target:** Local development database `cfms_db` only.  
**Branch:** `feature/admin-ui-ux`  
**HEAD:** `46221cd3be4405fc54402a0ac2dbe5125e7b549e`

## 1. Executive summary

This document converts the approved Phase 1D role design into a reviewable execution plan for separating:

- `cfms_schema_owner`: a dedicated migration-only login role that owns active Prisma-managed objects.
- `cfms_app`: a dedicated runtime-only login role with the minimum source-verified application privileges.

The plan is intentionally not a blind executable script. Ownership transfer is object-by-object because the current catalog contains objects owned by both `postgres` and `odoo`.

The plan preserves the Phase 1D decisions:

- Do not transfer ownership of the shared `public` schema.
- Do not change `PUBLIC TEMPORARY` in this phase.
- Grant runtime sequence `USAGE` on 22 sequences only.
- Keep `complaint_sla_history`, `audit_logs`, and `complaint_status_history` append-only for the runtime role.
- Keep migration and application credentials separate.
- Require an automated migration-identity check before `prisma migrate deploy`.

## 2. Safety and repository baseline

### 2.1 Prohibited in Phase 2A

- Database connections, except a separately approved read-only inspection. This plan did not connect to the database.
- `CREATE`, `ALTER`, `DROP`, `GRANT`, `REVOKE`, or ownership changes.
- Migrations, seeds, tests, builds, application startup, or workers.
- Changes to `.env`, `.env.test`, source code, Prisma schema, migrations, or deployment configuration.
- Git staging, commit, push, reset, checkout, stash, rebase, clean, or branch changes.

### 2.2 Git baseline

Verified before document creation:

- Repository: `D:\cfms-project\cfms`
- Branch: `feature/admin-ui-ux`
- HEAD: `46221cd3be4405fc54402a0ac2dbe5125e7b549e`
- Staged files: none.
- Existing modified and untracked files were preserved.

The only file created by this task is this document:

`D:\cfms-project\cfms\CFMS-Phase-2A-Database-Role-Provisioning-Execution-Plan.md`

### 2.3 Files reviewed

- `docs/DATABASE_ROLE_SETUP.md`
- `docs/DATABASE_CONVENTIONS.md`
- `backend/prisma/schema.prisma`
- `backend/prisma.config.ts`
- `backend/package.json`
- `backend/src/prisma/databaseUrl.ts`
- `backend/src/prisma/client.ts`
- `backend/src/server.ts`
- `backend/src/prisma/runtimeRoleVerification.ts`
- Relevant Prisma migrations, including platform-settings and WP-C migrations.
- Phase 1B, Phase 1C, and Phase 1D findings available in the working context.

## 2A. Shared PostgreSQL Server and Odoo Protection

The PostgreSQL service is shared by two actively used projects: CFMS and Odoo. This plan protects that shared boundary explicitly.

### 2A.1 Database and server boundary

- `cfms_db` is the only database authorized for CFMS Phase 2A provisioning.
- No operation may target the Odoo database, even if it is hosted on the same PostgreSQL server.
- Every execution session must positively verify `current_database() = 'cfms_db'` before any provisioning operation.
- No global PostgreSQL configuration, cluster setting, shared service account, or server-wide privilege may be changed in Phase 2A.
- Do not restart, reload, reconfigure, or otherwise interrupt the shared PostgreSQL service.
- A connection or target mismatch is an immediate stop condition; do not continue to inspect or repair by assumption.

### 2A.2 Protection of the existing `odoo` role

The role `odoo` is a shared-server administrative identity. It currently owns four objects inside `cfms_db`, but this plan does not establish that the Odoo application depends on those CFMS tables.

CFMS execution must not:

- Drop, rename, disable, or recreate the `odoo` role.
- Change the `odoo` password, role attributes, memberships, `INHERIT`, `SET`, or `ADMIN OPTION` state.
- Change global privileges or attempt to restrict the role because it owns CFMS objects.
- Treat the current ownership as evidence that the role is safe to remove, weaken, or repurpose.
- Use `odoo` as the application runtime role or as a substitute for `cfms_schema_owner`.

Any ownership operation must be limited to explicitly approved CFMS objects inside `cfms_db`. It must not alter the role itself or objects in another database.

### 2A.3 Object-by-object ownership scope

The currently identified legacy-owned CFMS tables are:

- `public.audit_logs`
- `public.notifications`
- `public.sla_rules`
- `public.complaint_escalation_events`

Their associated sequences, indexes, composite row types, constraints, and other explicitly inventoried CFMS-owned objects may be considered individually after dependency review. Broad wildcard ownership-transfer scripts are prohibited.

The approved inventory and dependency analysis confirm that `public.sla_rules` uses `public.enum_complaints_type`. That enum must be included explicitly in the ownership and future-DDL review if it is required by the migration-owner design. Its ownership must not be changed implicitly or through a broad catalog-wide operation.

Foreign keys, sequences, indexes, composite types, enum dependencies, triggers, views, rules, functions, and extension dependencies must be rechecked immediately before any transfer. Ambiguous ownership or dependency evidence is a stop condition.

### 2A.4 Backup and recovery gate

Provisioning must not begin until all of the following are accepted:

1. A verified backup or snapshot of `cfms_db` has been produced using an approved PostgreSQL backup method.
2. The backup identity, timestamp, scope, and storage location are recorded without exposing credentials.
3. Backup completion is verified by more than the dump process exit code, including archive/listing validation and a documented restore rehearsal or independently accepted restoration evidence.
4. A restoration procedure identifies the approved restore target and responsible operator. It must not restore into the Odoo database or overwrite the shared PostgreSQL service without separate authorization.
5. The operator confirms that the backup is restorable before any role, ownership, ACL, or default-privilege change.

No backup, restore, or recovery action is performed by this documentation-only plan.

### 2A.5 Odoo operational protection

Before and after any future CFMS provisioning activity, the operator must record:

- Whether the Odoo application is operational.
- Whether the Odoo database is reachable through its approved application path.
- A basic read-only Odoo health check and its result.
- The shared PostgreSQL server identity and relevant service health indicators.

The post-provision results must be compared with the pre-provision baseline. Do not write test records into Odoo or its database. Stop immediately if Odoo shows unexpected errors, latency/degradation, loss of connectivity, or any shared-server change that is not explained by the approved CFMS operation.

This plan does not claim that Odoo depends on `audit_logs`, `notifications`, `sla_rules`, or `complaint_escalation_events`; that dependency has not been established and must not be inferred from the role name or ownership alone.

### 2A.6 Shared-server stop conditions

Stop the CFMS execution immediately if:

- The target cannot be positively identified as the local `cfms_db` database.
- A command could affect the Odoo database or any other database.
- A command would change shared PostgreSQL configuration, restart/reload the service, or alter a global setting.
- A planned operation would alter the `odoo` role, its password, attributes, memberships, or administrative options.
- Ownership, dependencies, or the scope of an object are ambiguous.
- Backup integrity, restore evidence, or restoration readiness cannot be established.
- Odoo connectivity or read-only health checks degrade unexpectedly.

These controls are additional Phase 2A gates. They do not authorize provisioning, ownership transfer, role creation, or Phase 2B work.

## 3. Verified facts versus assumptions

### Verified facts

- The active Prisma schema contains 29 active application models, excluding legacy `@@ignore` models.
- The previously verified local catalog contained 29 sequences and 34 tables in `public`.
- No user-defined functions, views, or materialized views were found in `public`.
- The three WP-C migrations were recorded as completed in local `cfms_db`.
- `complaint_sla_history` existed and contained zero rows during the previous approved read-only inspection.
- Most objects were owned by `postgres`; `audit_logs`, `notifications`, `sla_rules`, and `complaint_escalation_events` were owned by `odoo`.
- Active enum types were owned by `postgres`.
- `PUBLIC` had database `CONNECT` and `TEMPORARY`; `PUBLIC` had schema `USAGE`; no `PUBLIC` table or sequence grants were found; no custom default ACL rows were found.
- `backend/prisma.config.ts:66-68` uses `DATABASE_URL` for Prisma CLI operations.
- `backend/package.json:81` routes the approved migration command through `scripts/migrateWithIdentity.ts`.
- `backend/src/prisma/databaseUrl.ts:34-42` requires `CFMS_APP_DATABASE_URL` for every non-test runtime and rejects other database names.
- `backend/src/server.ts:29-37` runs runtime-role verification in every non-test environment before workers and HTTP startup.

### Assumptions requiring confirmation during execution

- No external local service depends on `PUBLIC TEMPORARY`; Phase 1D therefore leaves it unchanged in this phase.
- Migration credentials will be managed separately and never exposed to the application process.
- No future migration requires an ignored legacy object. If one does, execution stops and the inventory is expanded.
- The catalog inventory is rerun immediately before provisioning; this plan does not replace that preflight.

## 4. Final role architecture

### `cfms_schema_owner`

Recommended attributes:

- `LOGIN`, `NOINHERIT`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`, `NOBYPASSRLS`.
- Owns active Prisma tables, sequences, enum types, and `_prisma_migrations`.
- Used only by reviewed Prisma migration execution.
- Receives `USAGE, CREATE` on schema `public`.
- Is never used by the application or workers.

It does not need to own the shared `public` schema. Schema ownership remains with the existing database/schema ownership model.

### `cfms_app`

Recommended attributes:

- `LOGIN`, `NOINHERIT`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`, `NOBYPASSRLS`.
- Owns no tables, sequences, enums, or `_prisma_migrations`.
- Receives `USAGE` on `public`, but not `CREATE`.
- Has no membership or `SET ROLE` path to `cfms_schema_owner` or another privileged role.

## 5. Ownership inventory

All entries have status `Pending review`. Expected owners come from the Phase 1B/1C read-only catalog evidence and must be rechecked during preflight.

### 5.1 Active Prisma tables

| Schema | Type | Object | Expected current owner | Target owner | Dependencies to review | Status |
|---|---|---|---|---|---|---|
| public | Table | `complainants` | postgres | cfms_schema_owner | organizations, users; referenced by complaints; FKs/indexes | Pending review |
| public | Table | `complaint_attachments` | postgres | cfms_schema_owner | complaints, users; FKs/indexes | Pending review |
| public | Table | `complaint_status_history` | postgres | cfms_schema_owner | complaints, users; FKs/indexes | Pending review |
| public | Table | `sla_rules` | odoo | cfms_schema_owner | organizations, reference_list_items, users; referenced by complaints/escalation/history | Pending review |
| public | Table | `complaint_escalation_events` | odoo | cfms_schema_owner | organizations, complaints, sla_rules, users | Pending review |
| public | Table | `complaint_sla_history` | postgres | cfms_schema_owner | organizations, complaints, users, reference items, SLA rules | Pending review |
| public | Table | `audit_logs` | odoo | cfms_schema_owner | organizations, users; append-only runtime policy | Pending review |
| public | Table | `notifications` | odoo | cfms_schema_owner | organizations, users | Pending review |
| public | Table | `notification_outbox` | postgres | cfms_schema_owner | organizations, complaints, users; worker updates | Pending review |
| public | Table | `complaints` | postgres | cfms_schema_owner | reference data, organizations, users, complainants, workflows; child cascades | Pending review |
| public | Table | `countries` | postgres | cfms_schema_owner | users; referenced by governorates/organizations | Pending review |
| public | Table | `districts` | postgres | cfms_schema_owner | governorates, users; referenced by complaints/organizations | Pending review |
| public | Table | `governorates` | postgres | cfms_schema_owner | countries, users; referenced by districts/complaints/organizations | Pending review |
| public | Table | `org_unit_types` | postgres | cfms_schema_owner | self-reference, organizations, users | Pending review |
| public | Table | `organizations` | postgres | cfms_schema_owner | self-reference, geography, org_unit_types, users | Pending review |
| public | Table | `permissions` | postgres | cfms_schema_owner | users; referenced by role_permissions | Pending review |
| public | Table | `reference_list_items` | postgres | cfms_schema_owner | reference_lists, users; referenced by complaints/SLA/history | Pending review |
| public | Table | `reference_lists` | postgres | cfms_schema_owner | organizations, users; parent of reference items | Pending review |
| public | Table | `role_permissions` | postgres | cfms_schema_owner | roles, permissions | Pending review |
| public | Table | `roles` | postgres | cfms_schema_owner | organizations, users; referenced by assignments | Pending review |
| public | Table | `user_organizations` | postgres | cfms_schema_owner | users, organizations | Pending review |
| public | Table | `user_roles` | postgres | cfms_schema_owner | users, roles, organizations | Pending review |
| public | Table | `user_platform_roles` | postgres | cfms_schema_owner | users, roles | Pending review |
| public | Table | `platform_settings` | postgres | cfms_schema_owner | unique category; platform_settings_id_seq | Pending review |
| public | Table | `password_reset_tokens` | postgres | cfms_schema_owner | users; unique token/indexes | Pending review |
| public | Table | `users` | postgres | cfms_schema_owner | organizations, hierarchy, roles, audit references | Pending review |
| public | Table | `workflow_definitions` | postgres | cfms_schema_owner | organizations, users; parent of states/transitions | Pending review |
| public | Table | `workflow_states` | postgres | cfms_schema_owner | workflow definitions, users; referenced by complaints/transitions | Pending review |
| public | Table | `workflow_transitions` | postgres | cfms_schema_owner | definitions, source/target states, users | Pending review |

The four `odoo`-owned active tables require individual dependency approval before transfer:

- `audit_logs`
- `notifications`
- `sla_rules`
- `complaint_escalation_events`

If an external `odoo` process still depends on ownership-derived privileges, stop and request an architecture decision.

### 5.2 Migration metadata

| Schema | Type | Object | Expected current owner | Target owner | Dependencies | Status |
|---|---|---|---|---|---|---|
| public | Table | `_prisma_migrations` | postgres | cfms_schema_owner | Prisma migration metadata | Pending review |

The runtime role must not receive access to this table.

### 5.3 Active enum types

| Schema | Type | Object | Expected current owner | Target owner | Dependency | Status |
|---|---|---|---|---|---|---|
| public | Enum | `enum_complaints_status` | postgres | cfms_schema_owner | complaints.status | Pending review |
| public | Enum | `enum_complaints_type` | postgres | cfms_schema_owner | complaints.type | Pending review |
| public | Enum | `enum_organizations_anonymous_complaints_policy` | postgres | cfms_schema_owner | organizations policy column | Pending review |
| public | Enum | `enum_organizations_lifecycle_status` | postgres | cfms_schema_owner | organizations lifecycle column | Pending review |
| public | Enum | `enum_role_scope` | postgres | cfms_schema_owner | roles.scope | Pending review |

Legacy `@@ignore` tables and legacy enums are explicitly excluded unless a concrete migration dependency is established.

### 5.4 Active sequences

The catalog contains 29 sequences. The four sequences associated with the `odoo`-owned active tables are expected to be `odoo`-owned; the remaining sequences are expected to be `postgres`-owned. Every sequence must be checked individually and its `OWNED BY` relationship preserved.

| Schema | Type | Sequence | Table | Expected owner | Target owner | `OWNED BY` verification | Status |
|---|---|---|---|---|---|---|---|
| public | Sequence | `complainants_id_seq` | complainants | postgres | cfms_schema_owner | Verify dependency on complainants.id | Pending review |
| public | Sequence | `complaint_attachments_id_seq` | complaint_attachments | postgres | cfms_schema_owner | Verify dependency on complaint_attachments.id | Pending review |
| public | Sequence | `complaint_sla_history_id_seq` | complaint_sla_history | postgres | cfms_schema_owner | Verify dependency on complaint_sla_history.id | Pending review |
| public | Sequence | `complaint_status_history_id_seq` | complaint_status_history | postgres | cfms_schema_owner | Verify dependency on complaint_status_history.id | Pending review |
| public | Sequence | `complaints_id_seq` | complaints | postgres | cfms_schema_owner | Verify dependency on complaints.id | Pending review |
| public | Sequence | `audit_logs_id_seq` | audit_logs | odoo | cfms_schema_owner | Verify dependency on audit_logs.id | Pending review |
| public | Sequence | `complaint_escalation_events_id_seq` | complaint_escalation_events | odoo | cfms_schema_owner | Verify dependency on complaint_escalation_events.id | Pending review |
| public | Sequence | `notifications_id_seq` | notifications | odoo | cfms_schema_owner | Verify dependency on notifications.id | Pending review |
| public | Sequence | `sla_rules_id_seq` | sla_rules | odoo | cfms_schema_owner | Verify dependency on sla_rules.id | Pending review |
| public | Sequence | `countries_id_seq` | countries | postgres | cfms_schema_owner | Verify dependency on countries.id | Pending review |
| public | Sequence | `districts_id_seq` | districts | postgres | cfms_schema_owner | Verify dependency on districts.id | Pending review |
| public | Sequence | `governorates_id_seq` | governorates | postgres | cfms_schema_owner | Verify dependency on governorates.id | Pending review |
| public | Sequence | `notification_outbox_id_seq` | notification_outbox | postgres | cfms_schema_owner | Verify dependency on notification_outbox.id | Pending review |
| public | Sequence | `org_unit_types_id_seq` | org_unit_types | postgres | cfms_schema_owner | Verify dependency on org_unit_types.id | Pending review |
| public | Sequence | `organizations_id_seq` | organizations | postgres | cfms_schema_owner | Verify dependency on organizations.id | Pending review |
| public | Sequence | `password_reset_tokens_id_seq` | password_reset_tokens | postgres | cfms_schema_owner | Verify dependency on password_reset_tokens.id | Pending review |
| public | Sequence | `permissions_id_seq` | permissions | postgres | cfms_schema_owner | Verify dependency on permissions.id | Pending review |
| public | Sequence | `platform_settings_id_seq` | platform_settings | postgres | cfms_schema_owner | Verify dependency on platform_settings.id | Pending review |
| public | Sequence | `reference_list_items_id_seq` | reference_list_items | postgres | cfms_schema_owner | Verify dependency on reference_list_items.id | Pending review |
| public | Sequence | `reference_lists_id_seq` | reference_lists | postgres | cfms_schema_owner | Verify dependency on reference_lists.id | Pending review |
| public | Sequence | `role_permissions_id_seq` | role_permissions | postgres | cfms_schema_owner | Verify dependency on role_permissions.id | Pending review |
| public | Sequence | `roles_id_seq` | roles | postgres | cfms_schema_owner | Verify dependency on roles.id | Pending review |
| public | Sequence | `user_organizations_id_seq` | user_organizations | postgres | cfms_schema_owner | Verify dependency on user_organizations.id | Pending review |
| public | Sequence | `user_platform_roles_id_seq` | user_platform_roles | postgres | cfms_schema_owner | Verify dependency on user_platform_roles.id | Pending review |
| public | Sequence | `user_roles_id_seq` | user_roles | postgres | cfms_schema_owner | Verify dependency on user_roles.id | Pending review |
| public | Sequence | `users_id_seq` | users | postgres | cfms_schema_owner | Verify dependency on users.id | Pending review |
| public | Sequence | `workflow_definitions_id_seq` | workflow_definitions | postgres | cfms_schema_owner | Verify dependency on workflow_definitions.id | Pending review |
| public | Sequence | `workflow_states_id_seq` | workflow_states | postgres | cfms_schema_owner | Verify dependency on workflow_states.id | Pending review |
| public | Sequence | `workflow_transitions_id_seq` | workflow_transitions | postgres | cfms_schema_owner | Verify dependency on workflow_transitions.id | Pending review |

## 6. Ordered execution plan

All SQL in this section is proposed only. It must be executed, if approved, by an operator connected explicitly to local `cfms_db`. No statement below was executed during Phase 2A.

### Phase 0 — Read-only preflight

```sql
BEGIN READ ONLY;

SELECT current_database() AS database_name,
       current_user,
       session_user,
       inet_server_addr() AS server_address,
       inet_server_port() AS server_port,
       pg_is_in_recovery() AS in_recovery,
       current_setting('transaction_read_only') AS transaction_read_only;

SELECT version();

-- Also inspect migration history, object inventory, owners, ACLs,
-- memberships, default privileges, and dependencies here.

ROLLBACK;
```

Stop if the database is not exactly `cfms_db`, the host/port is not the approved local instance, recovery is active, the transaction is not read-only, the operator is not approved, `cfms_test` or a remote/production target is detected, migration state is failed or partial, or a restorable backup cannot be identified.

The operator must confirm that the three WP-C migrations remain complete and record the backup/snapshot identifier before any write phase.

### Phase 1 — Role creation

Proposed SQL; password values are placeholders only:

```sql
CREATE ROLE cfms_schema_owner
  LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOREPLICATION NOBYPASSRLS PASSWORD '<SCHEMA_OWNER_PASSWORD>';

CREATE ROLE cfms_app
  LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOREPLICATION NOBYPASSRLS PASSWORD '<APP_PASSWORD>';
```

Role creation is cluster-wide in PostgreSQL, so the local `cfms_db` identity preflight must be completed immediately before it. Passwords must be supplied interactively or through an external secret manager.

### Phase 2 — Database and schema grants

```sql
GRANT CONNECT ON DATABASE cfms_db
  TO cfms_schema_owner, cfms_app;

GRANT USAGE, CREATE ON SCHEMA public
  TO cfms_schema_owner;

GRANT USAGE ON SCHEMA public
  TO cfms_app;
```

Do not transfer ownership of `public`. Do not grant `CREATE` on `public` to `cfms_app`. Do not change `PUBLIC TEMPORARY` in this phase.

### Phase 3 — Individual ownership review and transfer

For every table, sequence, active enum, and `_prisma_migrations` entry in Section 5:

1. Query the exact owner.
2. Confirm that the object is active Prisma-managed scope.
3. Query constraints, indexes, dependencies, and sequence ownership.
4. Confirm that no `odoo` or other external process still depends on ownership.
5. Transfer only that reviewed object to `cfms_schema_owner`.
6. Re-query the owner and dependency relationship.

Do not use an unreviewed `DO` block or wildcard ownership-transfer command. Stop if an owner differs from the expected inventory, a dependency is not understood, or the object is not managed by the active Prisma schema.

### Phase 4 — Runtime table grants

The following grants are the deduplicated Phase 1D matrix:

```sql
GRANT SELECT, INSERT, UPDATE ON
  public.complaints,
  public.sla_rules,
  public.notifications,
  public.notification_outbox,
  public.organizations,
  public.org_unit_types,
  public.reference_list_items,
  public.users,
  public.user_organizations,
  public.password_reset_tokens,
  public.platform_settings
TO cfms_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.user_roles
TO cfms_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.roles
TO cfms_app;

GRANT SELECT, INSERT, DELETE ON
  public.role_permissions,
  public.user_platform_roles
TO cfms_app;

GRANT SELECT, INSERT ON
  public.complainants,
  public.complaint_attachments,
  public.complaint_status_history,
  public.complaint_escalation_events,
  public.complaint_sla_history,
  public.audit_logs,
  public.reference_lists
TO cfms_app;

GRANT SELECT ON
  public.permissions,
  public.countries,
  public.governorates,
  public.districts,
  public.workflow_definitions,
  public.workflow_states,
  public.workflow_transitions
TO cfms_app;
```

No runtime `UPDATE` or `DELETE` is permitted on `complaint_sla_history`, `audit_logs`, or `complaint_status_history`. No runtime grant is required for `_prisma_migrations`.

### Phase 5 — Runtime sequence grants

Only the 22 sequences backing tables with verified runtime inserts receive `USAGE`:

```sql
GRANT USAGE ON SEQUENCE
  public.audit_logs_id_seq,
  public.complainants_id_seq,
  public.complaint_attachments_id_seq,
  public.complaint_escalation_events_id_seq,
  public.complaint_sla_history_id_seq,
  public.complaint_status_history_id_seq,
  public.complaints_id_seq,
  public.notification_outbox_id_seq,
  public.notifications_id_seq,
  public.org_unit_types_id_seq,
  public.organizations_id_seq,
  public.password_reset_tokens_id_seq,
  public.platform_settings_id_seq,
  public.reference_list_items_id_seq,
  public.reference_lists_id_seq,
  public.role_permissions_id_seq,
  public.roles_id_seq,
  public.sla_rules_id_seq,
  public.user_organizations_id_seq,
  public.user_platform_roles_id_seq,
  public.user_roles_id_seq,
  public.users_id_seq
TO cfms_app;
```

No runtime `SELECT` or `UPDATE` sequence grant is approved. The seven read-only-table sequences are intentionally omitted:

```text
countries_id_seq
districts_id_seq
governorates_id_seq
permissions_id_seq
workflow_definitions_id_seq
workflow_states_id_seq
workflow_transitions_id_seq
```

### Phase 6 — Owner-specific default privileges

These commands must be executed by, or explicitly scoped to, `cfms_schema_owner`:

```sql
ALTER DEFAULT PRIVILEGES FOR ROLE cfms_schema_owner
IN SCHEMA public
GRANT SELECT ON TABLES TO cfms_app;
```

Default privileges are owner-specific and do not alter existing tables or sequences. No default `INSERT`, `UPDATE`, or `DELETE` is granted to `cfms_app`. Each future table must be reviewed in its migration; grant `INSERT` explicitly only when the approved runtime matrix requires it, and grant `UPDATE` or `DELETE` explicitly only for the reviewed table operation. No blanket default sequence privilege is granted to `cfms_app`. Each future sequence must be reviewed in its migration; grant `USAGE` explicitly only when its associated table requires approved runtime inserts. The runtime role must not receive sequence `SELECT` or `UPDATE`.

## 7. Migration identity enforcement proposal

Current facts:

- `prisma migrate deploy` is the current migration command.
- `backend/prisma.config.ts` reads `DATABASE_URL`.
- `backend/package.json` exposes `npm run migrate` as the approved entry point.
- `backend/scripts/migrateWithIdentity.ts` invokes `runMigrationsWithIdentity()`.
- `backend/src/prisma/migrationIdentity.ts` verifies the actual database identity before invoking Prisma and reuses the exact verified URL for the CLI.

Minimum future control:

1. The approved `npm run migrate` wrapper injects only the schema-owner URL into `DATABASE_URL`.
2. Before Prisma starts, it establishes a connection and asserts:

```sql
SELECT current_database(), current_user;
```

3. The wrapper fails unless `current_database() = 'cfms_db'` and `current_user = 'cfms_schema_owner'`.
4. Only after the check succeeds may it invoke `prisma migrate deploy`.
5. The application process receives only `CFMS_APP_DATABASE_URL`.

The repository implements this check in `backend/src/prisma/migrationIdentity.ts`. A direct
`npx prisma migrate deploy` invocation can still bypass the wrapper because the repository
contains no CI/CD or deployment definition that technically blocks such an invocation. It is
therefore not an approved operational path and remains an external deployment-control prerequisite.

## 8. Environment separation

| Variable | Required role and database | Allowed consumer |
|---|---|---|
| `CFMS_APP_DATABASE_URL` | `cfms_app` → local `cfms_db` for runtime | Application and workers only |
| `DATABASE_URL` | `cfms_schema_owner` → local `cfms_db` for Prisma CLI | Migration command only |
| `CFMS_TEST_DATABASE_URL` | Restricted test role → `cfms_test` | Test application connection |
| `CFMS_TEST_ADMIN_DATABASE_URL` | Separate admin role → `cfms_test` | Test reset and cleanup only |

The application must not receive the migration URL. The test admin URL must not be used as an application runtime URL.

Every non-test application startup fails closed when `CFMS_APP_DATABASE_URL` is missing or does not target `cfms_db`. Runtime-role verification executes in development and production after connection and before workers or HTTP startup. Test workflows remain separately controlled by their dedicated test-database guards.

## 9. Pre-provision verification SQL

The following queries are proposed for the operator's verified local session. They must run inside a read-only transaction before any provisioning command:

```sql
BEGIN READ ONLY;

SELECT current_database(), current_user, session_user,
       inet_server_addr(), inet_server_port(),
       pg_is_in_recovery(), current_setting('transaction_read_only');

SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb,
       rolreplication, rolbypassrls, rolcanlogin
FROM pg_roles
WHERE rolname IN ('postgres', 'odoo', 'cfms_app', 'cfms_schema_owner');

SELECT m.member::regrole AS member_role,
       m.roleid::regrole AS granted_role,
       m.inherit_option, m.set_option, m.admin_option
FROM pg_auth_members m
WHERE m.member::regrole::text IN ('cfms_app', 'cfms_schema_owner');

SELECT migration_name, started_at, finished_at,
       applied_steps_count, rolled_back_at, logs
FROM _prisma_migrations
ORDER BY started_at;

-- Also inspect pg_class, pg_type, pg_sequence, pg_depend,
-- pg_constraint, pg_default_acl, ACL expansion, and schema/database ACLs.

ROLLBACK;
```

The preflight must also verify that a restorable backup exists, that the three WP-C migrations are complete, and that Git state has not changed unexpectedly.

## 10. Post-provision verification SQL

These are review templates for the separate post-provision verification phase:

```sql
-- Role attributes
SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb,
       rolreplication, rolbypassrls, rolcanlogin
FROM pg_roles
WHERE rolname IN ('cfms_app', 'cfms_schema_owner');

-- Direct memberships and SET/ADMIN capabilities
SELECT member::regrole AS member_role,
       roleid::regrole AS granted_role,
       inherit_option, set_option, admin_option
FROM pg_auth_members
WHERE member::regrole::text IN ('cfms_app', 'cfms_schema_owner');

-- Protected table effective privileges
SELECT has_table_privilege('cfms_app', 'public.complaint_sla_history', 'SELECT') AS history_select,
       has_table_privilege('cfms_app', 'public.complaint_sla_history', 'INSERT') AS history_insert,
       has_table_privilege('cfms_app', 'public.complaint_sla_history', 'UPDATE') AS history_update,
       has_table_privilege('cfms_app', 'public.complaint_sla_history', 'DELETE') AS history_delete,
       has_table_privilege('cfms_app', 'public.audit_logs', 'UPDATE') AS audit_update,
       has_table_privilege('cfms_app', 'public.audit_logs', 'DELETE') AS audit_delete,
       has_schema_privilege('cfms_app', 'public', 'CREATE') AS public_create;

-- Effective sequence privileges
SELECT has_sequence_privilege('cfms_app', 'public.platform_settings_id_seq', 'USAGE') AS settings_usage,
       has_sequence_privilege('cfms_app', 'public.platform_settings_id_seq', 'SELECT') AS settings_select,
       has_sequence_privilege('cfms_app', 'public.platform_settings_id_seq', 'UPDATE') AS settings_update;

-- Ownership of representative active objects and migration metadata
SELECT n.nspname, c.relname, pg_get_userbyid(c.relowner) AS owner
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN ('_prisma_migrations', 'complaints',
                    'complaint_sla_history', 'platform_settings');

-- Active enum ownership
SELECT n.nspname, t.typname, pg_get_userbyid(t.typowner) AS owner
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE n.nspname = 'public'
  AND t.typname IN (
    'enum_complaints_status',
    'enum_complaints_type',
    'enum_organizations_anonymous_complaints_policy',
    'enum_organizations_lifecycle_status',
    'enum_role_scope'
  );

-- Owner-specific default privileges
SELECT defaclrole::regrole AS owner_role,
       defaclnamespace::regnamespace AS target_schema,
       defaclobjtype, defaclacl
FROM pg_default_acl
WHERE defaclrole::regrole::text = 'cfms_schema_owner';
```

The post-provision checks must additionally use a recursive membership query following `INHERIT`, `SET`, and `ADMIN` paths. Direct ACL inspection alone is insufficient.

## 11. Stop conditions and recovery

| Phase | Possible change | Verification | Stop condition | Safe response |
|---|---|---|---|---|
| Preflight | None; read-only only | Identity, migration state, backup, Git | Any identity or backup mismatch | Roll back read-only transaction and stop |
| Role creation | Two cluster roles | Role flags and memberships | Existing conflicting role or unsafe attribute | Stop; do not alter existing role |
| Database/schema grants | Database/schema ACLs | Effective privileges | Unexpected PUBLIC or owner path | Stop and review ACL plan |
| Ownership transfer | Owner of one reviewed object | Owner/dependency query after each object | Unknown dependency or `odoo` conflict | Stop; preserve current state and request review |
| Table grants | Runtime ACLs | Effective privilege queries | Protected table writable by app | Stop; correct through reviewed ACL operation |
| Sequence grants | Runtime sequence ACLs | `has_sequence_privilege` | Extra SELECT/UPDATE or missing required USAGE | Stop; do not continue |
| Default privileges | Future-object defaults | `pg_default_acl` | Wrong owner or default UPDATE/DELETE | Stop and correct owner-specific defaults |
| Migration execution | Migration metadata/schema | Current user and migration status | Current user is not `cfms_schema_owner` | Do not run migration; fail closed |

Recovery rules:

- Do not use `DROP ... CASCADE`.
- Do not delete or edit `_prisma_migrations` rows manually.
- Do not edit an applied migration.
- Do not use the runtime role for recovery or migrations.
- Preserve backup, command output, and catalog evidence.
- If ownership transfer fails, stop and use only the approved database recovery process after review.
- Do not continue to migration execution until ownership and effective privileges are reverified.

## 12. Risk register

| Risk | Severity | Mitigation |
|---|---|---|
| Migration credentials reach the application | Critical | Separate migration `DATABASE_URL` from runtime `CFMS_APP_DATABASE_URL` |
| `cfms_app` inherits a privileged role | Critical | No memberships and recursive `INHERIT/SET/ADMIN` verification |
| `odoo` depends on ownership of four active tables | High | Individual pre-transfer review and stop condition |
| Direct Prisma CLI invocation bypasses migration identity wrapper | High | Use only `npm run migrate`; deployment tooling must block or prohibit direct CLI invocation |
| `PUBLIC TEMPORARY` remains available | Medium | Leave unchanged now; evaluate separately after dependency review |
| Default privileges are set by the wrong role | High | Verify `current_user = cfms_schema_owner` before migration |
| Sequence ownership or `OWNED BY` linkage is lost | High | Verify each sequence with catalog dependency queries |
| Future mutable tables inherit append-only grants | Medium | Add explicit reviewed UPDATE/DELETE grants per migration |
| Legacy ignored objects are transferred unnecessarily | Medium | Exclude unless a concrete migration dependency exists |

## 13. Explicit execution approval checklist

- [ ] Repository path, branch, HEAD, and Git status recorded.
- [ ] No unexpected Git changes exist.
- [ ] Connection is verified as local `cfms_db`.
- [ ] Host and port are approved local values.
- [ ] Target is not `cfms_test`, production, or a remote database.
- [ ] `pg_is_in_recovery()` is false.
- [ ] Read-only preflight completed and rolled back.
- [ ] Backup/snapshot exists and recovery is understood.
- [ ] WP-C migration history is complete and consistent.
- [ ] Role creation SQL reviewed with placeholders only.
- [ ] All 29 active tables reviewed individually.
- [ ] `_prisma_migrations` reviewed.
- [ ] All 29 sequences and `OWNED BY` relationships reviewed.
- [ ] All five active enums reviewed.
- [ ] Four `odoo`-owned tables received individual dependency approval.
- [ ] `public` schema ownership will not be changed.
- [ ] `PUBLIC TEMPORARY` will not be changed in this phase.
- [ ] Table grants match the approved matrix exactly.
- [ ] `user_roles` has one consolidated grant only.
- [ ] Protected tables have no runtime UPDATE/DELETE.
- [ ] Exactly 22 runtime sequence `USAGE` grants are planned.
- [ ] No runtime sequence SELECT/UPDATE grants are planned.
- [ ] Default privileges are scoped to `cfms_schema_owner` and grant no default runtime INSERT.
- [ ] No blanket default sequence privilege exists for `cfms_app`; future sequence `USAGE` is explicit and reviewed.
- [ ] Automated migration identity enforcement is available or separately approved as a prerequisite.
- [ ] Post-provision verification queries are prepared.
- [ ] Recovery and stop conditions are accepted.

## 14. Completion status

This document is the Phase 2A planning deliverable. It does not authorize provisioning and does not start Phase 2B.

No database connection, write, role creation, `GRANT`, `REVOKE`, `ALTER OWNER`, migration, seed, test, build, startup, environment change, source change, or Git state change was performed while creating this plan.

## 15. Phase 2A verification-plan completion addendum

This addendum completes the verification controls required before any future provisioning approval. It is documentation only. The queries below are templates for a later post-provision verification session and were not executed in Phase 2A.

### 15.1 Complete role-attribute verification

The role check must evaluate every approved attribute, not only `rolsuper` and `rolbypassrls`:

```sql
SELECT rolname,
       rolsuper,
       rolinherit,
       rolcreaterole,
       rolcreatedb,
       rolreplication,
       rolbypassrls,
       rolcanlogin
FROM pg_roles
WHERE rolname IN ('cfms_app', 'cfms_schema_owner')
ORDER BY rolname;
```

Acceptance:

- Both roles are `rolcanlogin = true`.
- Both roles are not superusers, do not bypass RLS, cannot create roles, cannot create databases, and are not replication roles.
- `cfms_app` has no administrative or ownership-derived privilege.
- `cfms_schema_owner` is restricted to migration/schema ownership duties and is not an application credential.

### 15.2 Recursive membership, INHERIT, SET, and ADMIN verification

Direct membership inspection is insufficient. The following PostgreSQL 16-compatible recursive CTE enumerates every reachable membership path from `cfms_app`, including paths with more than one intermediate role:

```sql
WITH RECURSIVE role_paths AS (
  SELECT
    m.member AS root_oid,
    m.roleid AS reached_oid,
    ARRAY[m.member, m.roleid]::oid[] AS oid_path,
    ARRAY[format('%s -> %s', m.member::regrole, m.roleid::regrole)]::text[] AS edge_path,
    ARRAY[m.inherit_option]::boolean[] AS inherit_path,
    ARRAY[m.set_option]::boolean[] AS set_path,
    ARRAY[m.admin_option]::boolean[] AS admin_path
  FROM pg_auth_members AS m
  WHERE m.member = 'cfms_app'::regrole

  UNION ALL

  SELECT
    p.root_oid,
    m.roleid,
    p.oid_path || m.roleid,
    p.edge_path || format('%s -> %s', m.member::regrole, m.roleid::regrole),
    p.inherit_path || m.inherit_option,
    p.set_path || m.set_option,
    p.admin_path || m.admin_option
  FROM role_paths AS p
  JOIN pg_auth_members AS m ON m.member = p.reached_oid
  WHERE NOT (m.roleid = ANY(p.oid_path))
)
SELECT
  root_oid::regrole AS original_member,
  reached_oid::regrole AS reached_role,
  array_to_string(edge_path, ' | ') AS membership_path,
  inherit_path,
  set_path,
  admin_path,
  NOT (false = ANY(inherit_path)) AS all_memberships_allow_inherit,
  NOT (false = ANY(set_path)) AS all_membership_edges_allow_set,
  array_positions(admin_path, true) AS admin_option_edge_indexes,
  r.rolsuper,
  r.rolinherit,
  r.rolcreaterole,
  r.rolcreatedb,
  r.rolreplication,
  r.rolbypassrls,
  r.rolcanlogin,
  (r.rolname = 'cfms_schema_owner'
   OR r.rolsuper
   OR r.rolcreaterole
   OR r.rolcreatedb
   OR r.rolbypassrls) AS reached_prohibited_role,
  NOT (
    (r.rolname = 'cfms_schema_owner'
     OR r.rolsuper
     OR r.rolcreaterole
     OR r.rolcreatedb
     OR r.rolbypassrls)
    AND NOT (false = ANY(inherit_path))
  ) AS inheritance_capability_check_passed,
  NOT (
    (r.rolname = 'cfms_schema_owner'
     OR r.rolsuper
     OR r.rolcreaterole
     OR r.rolcreatedb
     OR r.rolbypassrls)
    AND NOT (false = ANY(set_path))
  ) AS set_role_capability_check_passed,
  NOT (
    (r.rolname = 'cfms_schema_owner'
     OR r.rolsuper
     OR r.rolcreaterole
     OR r.rolcreatedb
     OR r.rolbypassrls)
    OR cardinality(array_positions(admin_path, true)) > 0
  ) AS admin_option_check_passed,
  NOT (
    r.rolname = 'cfms_schema_owner'
    OR r.rolsuper
    OR r.rolcreaterole
    OR r.rolcreatedb
    OR r.rolbypassrls
  ) AS membership_reachability_check_passed
FROM role_paths AS p
JOIN pg_roles AS r ON r.oid = p.reached_oid
ORDER BY membership_path;
```

The three capability dimensions are intentionally separate. The aggregate columns below are path predicates or descriptive diagnostics, not claims that PostgreSQL will necessarily grant the resulting capability:

1. `all_memberships_allow_inherit` says that every membership edge in the path has `inherit_option = true`. The role-level `rolinherit` attribute is not an additional runtime requirement; it is a default used when memberships are created. This path predicate is not a substitute for PostgreSQL effective-privilege checks.
2. `all_membership_edges_allow_set` says that every edge in the path has `set_option = true`. It is only a necessary path condition for a multi-hop `SET ROLE` analysis; it is not proof that the entire path can be assumed in one operation.
3. `admin_option_edge_indexes` identifies the individual membership edges carrying `ADMIN OPTION`. `ADMIN OPTION` applies to the corresponding membership edge; any non-empty result must be reviewed separately and must not be interpreted as proof that the final reached role's memberships can be administered.

The result exposes independent reachability, inheritance, SET ROLE, and ADMIN OPTION indicators. A failure in one capability does not make a reachable prohibited role acceptable; the reachability result remains a separate hard failure. These are conservative membership-path rejection indicators, not a complete security proof.

Membership reachability itself is conservative: every reached role is treated as reachable for rejection purposes, regardless of the option flags. This prevents an indirect path to `cfms_schema_owner` or another prohibited role from being accepted merely because one option is false. A clean result does not establish that every possible PostgreSQL privilege-escalation route is absent; ownership, `PUBLIC` grants, object ACLs, database/schema ACLs, `SECURITY DEFINER` functions, and privileged role attributes require separate verification.

Required additional checks:

```sql
-- Direct membership rows involving the runtime role.
SELECT member::regrole AS member_role,
       roleid::regrole AS granted_role,
       inherit_option,
       set_option,
       admin_option
FROM pg_auth_members
WHERE member = 'cfms_app'::regrole;

-- Explicitly reject a direct or reachable schema-owner role.
WITH RECURSIVE reachable(role_oid) AS (
  SELECT 'cfms_app'::regrole::oid
  UNION
  SELECT m.roleid
  FROM reachable r
  JOIN pg_auth_members m ON m.member = r.role_oid
)
SELECT EXISTS (
  SELECT 1 FROM reachable WHERE role_oid = 'cfms_schema_owner'::regrole::oid
) AS app_can_reach_schema_owner;

-- Conservative rejection set for reachable privileged roles.
WITH RECURSIVE reachable(role_oid) AS (
  SELECT 'cfms_app'::regrole::oid
  UNION
  SELECT m.roleid
  FROM reachable r
  JOIN pg_auth_members m ON m.member = r.role_oid
)
SELECT r.rolname,
       r.rolsuper,
       r.rolcreaterole,
       r.rolcreatedb,
       r.rolbypassrls
FROM reachable AS x
JOIN pg_roles AS r ON r.oid = x.role_oid
WHERE r.rolname = 'cfms_schema_owner'
   OR r.rolsuper
   OR r.rolcreaterole
   OR r.rolcreatedb
   OR r.rolbypassrls;
```

The CTE proves membership reachability and reports separate capability indicators only. It does not, by itself, prove the absence of every PostgreSQL privilege path. The final assessment must also consider ownership, `PUBLIC`, database/schema ACLs, `BYPASSRLS`, `SECURITY DEFINER` functions, object grants, and superuser-owned objects. This limitation must be recorded with the verification result.

Acceptance:

- No direct or indirect path from `cfms_app` reaches `cfms_schema_owner`.
- No path reaches a superuser, RLS-bypass, role-management, or otherwise privileged role.
- No unapproved `SET ROLE` or `ADMIN OPTION` membership edge exists.
- The conservative rejection query returns zero rows; any row is a failure requiring review.
- Every membership path has all four explicit capability checks set to `true`.

### 15.3 Complete active-table privilege verification

The following inventory must be used rather than checking only representative tables:

```sql
WITH expected(table_name, want_select, want_insert, want_update, want_delete) AS (
  VALUES
    ('complainants', true, true, false, false),
    ('complaint_attachments', true, true, false, false),
    ('complaint_status_history', true, true, false, false),
    ('sla_rules', true, true, true, false),
    ('complaint_escalation_events', true, true, false, false),
    ('complaint_sla_history', true, true, false, false),
    ('audit_logs', true, true, false, false),
    ('notifications', true, true, true, false),
    ('notification_outbox', true, true, true, false),
    ('complaints', true, true, true, false),
    ('countries', true, false, false, false),
    ('districts', true, false, false, false),
    ('governorates', true, false, false, false),
    ('org_unit_types', true, true, true, false),
    ('organizations', true, true, true, false),
    ('permissions', true, false, false, false),
    ('reference_list_items', true, true, true, false),
    ('reference_lists', true, true, false, false),
    ('role_permissions', true, true, false, true),
    ('roles', true, true, true, true),
    ('user_organizations', true, true, true, false),
    ('user_roles', true, true, true, true),
    ('user_platform_roles', true, true, false, true),
    ('platform_settings', true, true, true, false),
    ('password_reset_tokens', true, true, true, false),
    ('users', true, true, true, false),
    ('workflow_definitions', true, false, false, false),
    ('workflow_states', true, false, false, false),
    ('workflow_transitions', true, false, false, false)
)
, expected_extended AS (
  SELECT e.*,
         false AS want_truncate,
         false AS want_references,
         false AS want_trigger
  FROM expected AS e
)
, actual AS (
  SELECT e.table_name,
         e.want_select,
         e.want_insert,
         e.want_update,
         e.want_delete,
         e.want_truncate,
         e.want_references,
         e.want_trigger,
         to_regclass(format('public.%I', e.table_name)) IS NOT NULL AS table_exists,
         CASE WHEN to_regclass(format('public.%I', e.table_name)) IS NULL THEN NULL
              ELSE has_table_privilege('cfms_app', format('public.%I', e.table_name), 'SELECT') END AS actual_select,
         CASE WHEN to_regclass(format('public.%I', e.table_name)) IS NULL THEN NULL
              ELSE has_table_privilege('cfms_app', format('public.%I', e.table_name), 'INSERT') END AS actual_insert,
         CASE WHEN to_regclass(format('public.%I', e.table_name)) IS NULL THEN NULL
              ELSE has_table_privilege('cfms_app', format('public.%I', e.table_name), 'UPDATE') END AS actual_update,
         CASE WHEN to_regclass(format('public.%I', e.table_name)) IS NULL THEN NULL
              ELSE has_table_privilege('cfms_app', format('public.%I', e.table_name), 'DELETE') END AS actual_delete,
         CASE WHEN to_regclass(format('public.%I', e.table_name)) IS NULL THEN NULL
              ELSE has_table_privilege('cfms_app', format('public.%I', e.table_name), 'TRUNCATE') END AS actual_truncate,
         CASE WHEN to_regclass(format('public.%I', e.table_name)) IS NULL THEN NULL
              ELSE has_table_privilege('cfms_app', format('public.%I', e.table_name), 'REFERENCES') END AS actual_references,
         CASE WHEN to_regclass(format('public.%I', e.table_name)) IS NULL THEN NULL
              ELSE has_table_privilege('cfms_app', format('public.%I', e.table_name), 'TRIGGER') END AS actual_trigger
  FROM expected_extended AS e
)
SELECT a.*,
       a.table_exists
       AND a.actual_select = a.want_select
       AND a.actual_insert = a.want_insert
       AND a.actual_update = a.want_update
       AND a.actual_delete = a.want_delete
       AND a.actual_truncate = a.want_truncate
       AND a.actual_references = a.want_references
       AND a.actual_trigger = a.want_trigger AS privileges_match
FROM actual AS a
ORDER BY a.table_name;
```

`privileges_match` is true only when the table exists and all seven checked privileges—SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, and TRIGGER—equal the approved expectation. The three additional privileges are explicitly expected to be false for every table. A missing table produces `table_exists = false` and `privileges_match = false`; any unexpected privilege also produces `false`.

Protected-table assertions must be retained explicitly:

```sql
SELECT
  has_table_privilege('cfms_app', 'public.complaint_sla_history', 'UPDATE') AS history_update,
  has_table_privilege('cfms_app', 'public.complaint_sla_history', 'DELETE') AS history_delete,
  has_table_privilege('cfms_app', 'public.audit_logs', 'UPDATE') AS audit_update,
  has_table_privilege('cfms_app', 'public.audit_logs', 'DELETE') AS audit_delete,
  has_table_privilege('cfms_app', 'public.complaint_status_history', 'UPDATE') AS status_history_update,
  has_table_privilege('cfms_app', 'public.complaint_status_history', 'DELETE') AS status_history_delete;
```

All six values must be `false`. `has_table_privilege` is preferred because it evaluates effective privileges rather than only direct ACL entries; membership and `PUBLIC` must still be reviewed separately.

### 15.4 Complete sequence verification

The following query covers all 29 catalog sequences and records whether runtime `USAGE` is justified:

```sql
WITH expected(sequence_name, table_name, needs_runtime_usage) AS (
  VALUES
    ('complainants_id_seq', 'complainants', true),
    ('complaint_attachments_id_seq', 'complaint_attachments', true),
    ('complaint_sla_history_id_seq', 'complaint_sla_history', true),
    ('complaint_status_history_id_seq', 'complaint_status_history', true),
    ('complaints_id_seq', 'complaints', true),
    ('audit_logs_id_seq', 'audit_logs', true),
    ('complaint_escalation_events_id_seq', 'complaint_escalation_events', true),
    ('notifications_id_seq', 'notifications', true),
    ('sla_rules_id_seq', 'sla_rules', true),
    ('countries_id_seq', 'countries', false),
    ('districts_id_seq', 'districts', false),
    ('governorates_id_seq', 'governorates', false),
    ('notification_outbox_id_seq', 'notification_outbox', true),
    ('org_unit_types_id_seq', 'org_unit_types', true),
    ('organizations_id_seq', 'organizations', true),
    ('password_reset_tokens_id_seq', 'password_reset_tokens', true),
    ('permissions_id_seq', 'permissions', false),
    ('platform_settings_id_seq', 'platform_settings', true),
    ('reference_list_items_id_seq', 'reference_list_items', true),
    ('reference_lists_id_seq', 'reference_lists', true),
    ('role_permissions_id_seq', 'role_permissions', true),
    ('roles_id_seq', 'roles', true),
    ('user_organizations_id_seq', 'user_organizations', true),
    ('user_platform_roles_id_seq', 'user_platform_roles', true),
    ('user_roles_id_seq', 'user_roles', true),
    ('users_id_seq', 'users', true),
    ('workflow_definitions_id_seq', 'workflow_definitions', false),
    ('workflow_states_id_seq', 'workflow_states', false),
    ('workflow_transitions_id_seq', 'workflow_transitions', false)
), sequence_objects AS (
  SELECT e.sequence_name,
         e.table_name,
         e.needs_runtime_usage,
         c.oid,
         c.relowner,
         d.refobjid AS owned_table_oid,
         d.refobjsubid AS owned_column_number,
         d.deptype AS dependency_type
  FROM expected AS e
  LEFT JOIN pg_class AS c
    ON c.relnamespace = 'public'::regnamespace
   AND c.relname = e.sequence_name
   AND c.relkind = 'S'
  LEFT JOIN pg_depend AS d
    ON d.classid = 'pg_class'::regclass
   AND d.objid = c.oid
   AND d.refclassid = 'pg_class'::regclass
   AND d.deptype IN ('a', 'i')
)
, sequence_actual AS (
  SELECT s.sequence_name,
         s.table_name,
         pg_get_userbyid(s.relowner) AS owner,
         format('%I.%I', s.table_name, 'id') AS expected_owned_by,
         CASE WHEN s.owned_table_oid IS NULL THEN NULL
              ELSE format('%I.%I', owned_table.relname, owned_column.attname) END AS owned_by,
         s.dependency_type,
         s.needs_runtime_usage,
         s.oid IS NOT NULL AS sequence_exists,
         CASE WHEN s.oid IS NULL THEN NULL
              ELSE has_sequence_privilege('cfms_app', format('public.%I', s.sequence_name), 'USAGE') END AS actual_usage,
         CASE WHEN s.oid IS NULL THEN NULL
              ELSE has_sequence_privilege('cfms_app', format('public.%I', s.sequence_name), 'SELECT') END AS actual_select,
         CASE WHEN s.oid IS NULL THEN NULL
              ELSE has_sequence_privilege('cfms_app', format('public.%I', s.sequence_name), 'UPDATE') END AS actual_update
  FROM sequence_objects AS s
  LEFT JOIN pg_class AS owned_table ON owned_table.oid = s.owned_table_oid
  LEFT JOIN pg_attribute AS owned_column
    ON owned_column.attrelid = s.owned_table_oid
   AND owned_column.attnum = s.owned_column_number
)
SELECT a.*,
       CASE
         WHEN NOT a.sequence_exists THEN false
         WHEN a.owned_by IS DISTINCT FROM a.expected_owned_by THEN false
         WHEN a.dependency_type NOT IN ('a', 'i') THEN false
         WHEN a.needs_runtime_usage
           THEN a.actual_usage AND NOT a.actual_select AND NOT a.actual_update
         ELSE NOT a.actual_usage AND NOT a.actual_select AND NOT a.actual_update
       END AS sequence_check_passed,
       CASE
         WHEN NOT a.sequence_exists THEN 'missing sequence'
         WHEN a.owned_by IS DISTINCT FROM a.expected_owned_by THEN 'wrong OWNED BY table or column'
         WHEN a.dependency_type NOT IN ('a', 'i') THEN 'missing or unsupported dependency type'
         WHEN a.needs_runtime_usage AND NOT a.actual_usage THEN 'missing runtime USAGE'
         WHEN a.actual_select THEN 'unexpected runtime SELECT'
         WHEN a.actual_update THEN 'unexpected runtime UPDATE'
         WHEN NOT a.needs_runtime_usage AND a.actual_usage THEN 'unexpected runtime USAGE on read-only-table sequence'
         ELSE NULL
       END AS failure_reason
FROM sequence_actual AS a
ORDER BY a.sequence_name;
```

Acceptance:

- Every row has an explicit `sequence_check_passed` result; any `false` row is a failure.
- The 22 `needs_runtime_usage = true` rows require `USAGE = true`, `SELECT = false`, and `UPDATE = false`.
- The seven read-only-table rows require `USAGE = false`, `SELECT = false`, and `UPDATE = false`.
- Every sequence must match the expected table and `id` column through `OWNED BY`.
- `dependency_type` is exposed and must be `a` (AUTO) or `i` (INTERNAL); no dependency type is assumed in advance.
- `failure_reason` must identify the first failed condition for each failed sequence.

### 15.5 Complete ownership verification

The following PostgreSQL verification query covers all 29 active tables, `_prisma_migrations`, all 29 sequences, and all five active enums. It uses a `LEFT JOIN` from the expected inventory so missing objects are returned as failures rather than silently omitted.

The four objects currently owned by `odoo`, and their sequences, require a separate dependency approval. The approval flags below are deliberately `false` placeholders and must not be changed without the independent approval record.

```sql
WITH expected(schema_name, object_type, object_name, expected_owner,
              special_review_required, special_review_approved) AS (
  VALUES
    ('public', 'table', 'complainants', 'cfms_schema_owner', false, true),
    ('public', 'table', 'complaint_attachments', 'cfms_schema_owner', false, true),
    ('public', 'table', 'complaint_status_history', 'cfms_schema_owner', false, true),
    ('public', 'table', 'sla_rules', 'cfms_schema_owner', true, false),
    ('public', 'table', 'complaint_escalation_events', 'cfms_schema_owner', true, false),
    ('public', 'table', 'complaint_sla_history', 'cfms_schema_owner', false, true),
    ('public', 'table', 'audit_logs', 'cfms_schema_owner', true, false),
    ('public', 'table', 'notifications', 'cfms_schema_owner', true, false),
    ('public', 'table', 'notification_outbox', 'cfms_schema_owner', false, true),
    ('public', 'table', 'complaints', 'cfms_schema_owner', false, true),
    ('public', 'table', 'countries', 'cfms_schema_owner', false, true),
    ('public', 'table', 'districts', 'cfms_schema_owner', false, true),
    ('public', 'table', 'governorates', 'cfms_schema_owner', false, true),
    ('public', 'table', 'org_unit_types', 'cfms_schema_owner', false, true),
    ('public', 'table', 'organizations', 'cfms_schema_owner', false, true),
    ('public', 'table', 'permissions', 'cfms_schema_owner', false, true),
    ('public', 'table', 'reference_list_items', 'cfms_schema_owner', false, true),
    ('public', 'table', 'reference_lists', 'cfms_schema_owner', false, true),
    ('public', 'table', 'role_permissions', 'cfms_schema_owner', false, true),
    ('public', 'table', 'roles', 'cfms_schema_owner', false, true),
    ('public', 'table', 'user_organizations', 'cfms_schema_owner', false, true),
    ('public', 'table', 'user_roles', 'cfms_schema_owner', false, true),
    ('public', 'table', 'user_platform_roles', 'cfms_schema_owner', false, true),
    ('public', 'table', 'platform_settings', 'cfms_schema_owner', false, true),
    ('public', 'table', 'password_reset_tokens', 'cfms_schema_owner', false, true),
    ('public', 'table', 'users', 'cfms_schema_owner', false, true),
    ('public', 'table', 'workflow_definitions', 'cfms_schema_owner', false, true),
    ('public', 'table', 'workflow_states', 'cfms_schema_owner', false, true),
    ('public', 'table', 'workflow_transitions', 'cfms_schema_owner', false, true),
    ('public', 'table', '_prisma_migrations', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'complainants_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'complaint_attachments_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'complaint_sla_history_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'complaint_status_history_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'complaints_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'audit_logs_id_seq', 'cfms_schema_owner', true, false),
    ('public', 'sequence', 'complaint_escalation_events_id_seq', 'cfms_schema_owner', true, false),
    ('public', 'sequence', 'notifications_id_seq', 'cfms_schema_owner', true, false),
    ('public', 'sequence', 'sla_rules_id_seq', 'cfms_schema_owner', true, false),
    ('public', 'sequence', 'countries_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'districts_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'governorates_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'notification_outbox_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'org_unit_types_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'organizations_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'password_reset_tokens_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'permissions_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'platform_settings_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'reference_list_items_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'reference_lists_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'role_permissions_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'roles_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'user_organizations_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'user_platform_roles_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'user_roles_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'users_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'workflow_definitions_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'workflow_states_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'sequence', 'workflow_transitions_id_seq', 'cfms_schema_owner', false, true),
    ('public', 'enum', 'enum_complaints_status', 'cfms_schema_owner', false, true),
    ('public', 'enum', 'enum_complaints_type', 'cfms_schema_owner', false, true),
    ('public', 'enum', 'enum_organizations_anonymous_complaints_policy', 'cfms_schema_owner', false, true),
    ('public', 'enum', 'enum_organizations_lifecycle_status', 'cfms_schema_owner', false, true),
    ('public', 'enum', 'enum_role_scope', 'cfms_schema_owner', false, true)
)
, actual AS (
  SELECT n.nspname AS schema_name,
         'table'::text AS object_type,
         c.relname AS object_name,
         pg_get_userbyid(c.relowner) AS actual_owner
  FROM pg_class AS c
  JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p')

  UNION ALL

  SELECT n.nspname,
         'sequence'::text,
         c.relname,
         pg_get_userbyid(c.relowner)
  FROM pg_class AS c
  JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'S'

  UNION ALL

  SELECT n.nspname,
         'enum'::text,
         t.typname,
         pg_get_userbyid(t.typowner)
  FROM pg_type AS t
  JOIN pg_namespace AS n ON n.oid = t.typnamespace
  WHERE n.nspname = 'public'
    AND t.typtype = 'e'
)
, results AS (
  SELECT e.schema_name,
         e.object_type,
         e.object_name,
         a.actual_owner,
         e.expected_owner,
         a.object_name IS NOT NULL AS object_exists,
         a.actual_owner = e.expected_owner AS owner_matches,
         e.special_review_required,
         e.special_review_approved
  FROM expected AS e
  LEFT JOIN actual AS a
    ON a.schema_name = e.schema_name
   AND a.object_type = e.object_type
   AND a.object_name = e.object_name
), summary AS (
  SELECT COALESCE(bool_and(
           object_exists
           AND owner_matches
           AND (NOT special_review_required OR special_review_approved)
         ), false) AS ownership_check_passed
  FROM results
)
SELECT r.schema_name,
       r.object_type,
       r.object_name,
       r.actual_owner,
       r.expected_owner,
       r.object_exists,
       r.owner_matches,
       r.special_review_required,
       r.special_review_approved,
       s.ownership_check_passed
FROM results AS r
CROSS JOIN summary AS s
ORDER BY r.object_type, r.object_name;
```

`ownership_check_passed` is false when any expected object is missing, has an unexpected owner, or requires special approval that has not been independently recorded. The result is therefore not an approval to transfer the four `odoo`-owned objects.

For sequences, this ownership query must be combined with Section 15.4: the owner can match while the sequence dependency still points to the wrong table or column. Both checks must pass.

### 15.6 Default-privilege verification

Default privileges must be inspected through `aclexplode`, not only by reading the raw ACL string:

```sql
WITH expanded AS (
  SELECT d.defaclrole::regrole::text AS owner_role,
         CASE WHEN d.defaclnamespace = 0 THEN '<all schemas>'
              ELSE d.defaclnamespace::regnamespace::text END AS target_schema,
         d.defaclobjtype AS object_type,
         CASE WHEN x.grantee = 0 THEN 'PUBLIC'
              ELSE pg_get_userbyid(x.grantee) END AS grantee,
         x.privilege_type,
         x.is_grantable
  FROM pg_default_acl AS d
  CROSS JOIN LATERAL aclexplode(d.defaclacl) AS x
  WHERE d.defaclrole = 'cfms_schema_owner'::regrole
)
SELECT *
FROM expanded
ORDER BY target_schema, object_type, grantee, privilege_type;
```

The verification must fail if:

- Any `cfms_schema_owner` table default grants `UPDATE` or `DELETE` to `cfms_app`.
- Any `cfms_schema_owner` sequence default grants any privilege to `cfms_app`; no blanket sequence default is approved.
- The target schema is not `public`.
- The default ACL is owned by a role other than `cfms_schema_owner`.

The following summary must also be true:

```sql
WITH expanded AS (
  SELECT d.defaclobjtype AS object_type,
         CASE WHEN x.grantee = 0 THEN 'PUBLIC'
              ELSE pg_get_userbyid(x.grantee) END AS grantee
  FROM pg_default_acl AS d
  CROSS JOIN LATERAL aclexplode(d.defaclacl) AS x
  WHERE d.defaclrole = 'cfms_schema_owner'::regrole
    AND d.defaclnamespace = 'public'::regnamespace
)
SELECT COALESCE(bool_and(
         NOT (object_type = 'S' AND grantee = 'cfms_app')
       ), true) AS sequence_default_privileges_check_passed
FROM expanded;
```

`sequence_default_privileges_check_passed` must be true. This checks the absence of any future sequence default privilege for the runtime role, including `USAGE`; approved future sequence access is granted explicitly in the reviewed migration instead.

Default privileges apply only to objects created later by the specified owner. They do not modify ACLs of existing tables or sequences; existing-object ACLs must be checked separately.

### 15.7 Migration identity enforcement

`SELECT current_user` is evidence only; it is not an enforcement mechanism. The migration pipeline must perform the identity check and stop before Prisma is invoked.

The minimum future wrapper behavior is:

```text
set -euo pipefail

MIGRATION_DATABASE_URL=<one secret injected by the deployment secret manager>
export DATABASE_URL="$MIGRATION_DATABASE_URL"

# The identity check and Prisma must use this same exported DATABASE_URL.
# Do not resolve a second secret, load a different .env file, or substitute
# CFMS_APP_DATABASE_URL between these two steps.
IDENTITY=$(connect using the exported DATABASE_URL and query:
  SELECT current_database() || '|' || current_user)

if IDENTITY is not exactly "cfms_db|cfms_schema_owner"; then
  print a generic failure message without the URL
  exit 1
fi

exec `prisma migrate deploy` inheriting the unchanged exported DATABASE_URL
```

The identity verification connection and the Prisma migration connection must therefore use the same approved connection configuration: the same environment variable value, the same secret resolution, and the same target-selection rules. The wrapper must treat connection failure, malformed identity, unexpected database, and unexpected role as fatal. It must not log the URL, reload environment files, or continue to Prisma after a failed check.

The repository's `npm run migrate` path invokes the implemented wrapper and is
the approved migration entry point, subject to successful identity verification.
Direct `npx prisma migrate deploy` remains unapproved because it can bypass the
wrapper; deployment tooling must prevent or prohibit that alternative path.

### 15.8 SQL and matrix audit result

The SQL in this document was reviewed against Phase 1D:

- `user_roles` appears once in the runtime table grant section.
- Runtime grants do not give `cfms_app` `CREATE` on `public`.
- The plan does not transfer ownership of `public`.
- The plan does not change `PUBLIC TEMPORARY`.
- The plan grants runtime sequence `USAGE` on 22 sequences only.
- No runtime sequence `SELECT` or `UPDATE` is planned.
- Protected history and audit tables receive no runtime `UPDATE` or `DELETE`.
- No real passwords, tokens, or connection strings are included.

## 16. Final documentation-only verification

After the original plan creation, this reconciliation update was made on
`feature/admin-ui-ux` at the current repository HEAD. The original plan
baseline above remains historical; the reconciliation task modified only the
three allowed documentation files:

- `CFMS-Phase-2A-Database-Role-Provisioning-Execution-Plan.md`
- `docs/DATABASE_ROLE_SETUP.md`
- `docs/DATABASE_CONVENTIONS.md`

- No database connection was made.
- No SQL was executed, including read-only SQL.
- No role, privilege, ownership, environment, source, migration, test, build, seed, startup, or Git operation was performed.
- Phase 2B was not started.
