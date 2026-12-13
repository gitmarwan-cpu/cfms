# CFMS Runtime Database Role

The application runtime must use `CFMS_APP_DATABASE_URL` and a dedicated
non-owner PostgreSQL role. Passwords are injected by the deployment system or
entered interactively; they are never committed to source, migrations, or
environment examples.

The deployment DBA must provision two roles:

- a dedicated login, `NOINHERIT` schema-owner role used only by the migration
  wrapper and Prisma DDL;
- a dedicated login, `NOINHERIT` runtime role used by the CFMS application.

The current migration implementation connects directly as `cfms_schema_owner`.
It does not use a separate login role or `SET ROLE`. Therefore
`cfms_schema_owner` must be login-capable. Neither role may be a superuser,
database-creation role, role-creation role, replication role, or RLS-bypass
role. `cfms_app` must not own application objects or have membership in
`cfms_schema_owner` or another privileged role.

The runtime role keeps the existing privileges required by the application on
the operational tables. For `complaint_sla_history`, its direct privileges are
limited to `SELECT` and `INSERT`:

```sql
CREATE ROLE cfms_schema_owner LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOREPLICATION NOBYPASSRLS;
CREATE ROLE cfms_app LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOREPLICATION NOBYPASSRLS;
-- Set the password through the DBA's secret-management process.

ALTER TABLE complaint_sla_history OWNER TO cfms_schema_owner;
GRANT USAGE ON SCHEMA public TO cfms_app;
GRANT SELECT, INSERT ON complaint_sla_history TO cfms_app;
REVOKE UPDATE, DELETE ON complaint_sla_history FROM cfms_app;
GRANT USAGE ON SEQUENCE complaint_sla_history_id_seq TO cfms_app;
```

The core runtime table grant matrix is the following; email-specific runtime privileges are defined separately in the email grant scripts and are not listed here. `S/I/U/D` mean
`SELECT/INSERT/UPDATE/DELETE`. No runtime `TRUNCATE`, `REFERENCES`, or
`TRIGGER` privilege is approved on any table. The runtime role receives no
access to `_prisma_migrations`.

| Table | Runtime privileges |
|---|---|
| `complainants` | S, I |
| `complaint_attachments` | S, I |
| `complaint_communication_outcomes` | S, I |
| `complaint_feedback` | S, I |
| `complaint_status_history` | S, I |
| `sla_rules` | S, I, U |
| `complaint_escalation_events` | S, I |
| `complaint_sla_history` | S, I |
| `audit_logs` | S, I |
| `notifications` | S, I, U |
| `notification_outbox` | S, I, U |
| `complaints` | S, I, U |
| `countries` | S |
| `districts` | S |
| `governorates` | S |
| `org_unit_types` | S, I, U |
| `organizations` | S, I, U |
| `permissions` | S |
| `reference_list_items` | S, I, U |
| `reference_lists` | S, I |
| `role_permissions` | S, I, D |
| `roles` | S, I, U, D |
| `user_organizations` | S, I, U |
| `user_permission_overrides` | S, I, U |
| `user_roles` | S, I, U, D |
| `user_sessions` | S, I, U |
| `user_platform_roles` | S, I, D |
| `platform_settings` | S, I, U |
| `password_reset_tokens` | S, I, U |
| `users` | S, I, U |
| `workflow_definitions` | S |
| `workflow_states` | S |
| `workflow_transitions` | S |

`complaint_sla_history`, `audit_logs`, `complaint_status_history`, `complaint_feedback`, and
`complaint_communication_outcomes` are append-only for `cfms_app`: no `UPDATE` or `DELETE` is permitted.
`user_permission_overrides` and `user_sessions` are soft-revoked (`UPDATE`),
never deleted (`DELETE` is denied). The same matrix is maintained in the Phase 2A
execution plan and must be verified with effective PostgreSQL privileges before
provisioning is accepted.

Runtime `USAGE` is approved only on these 25 sequences:

```text
audit_logs_id_seq, complainants_id_seq, complaint_attachments_id_seq,
complaint_communication_outcomes_id_seq, complaint_escalation_events_id_seq,
complaint_feedback_id_seq, complaint_sla_history_id_seq,
complaint_status_history_id_seq, complaints_id_seq, notification_outbox_id_seq,
notifications_id_seq, org_unit_types_id_seq, organizations_id_seq,
password_reset_tokens_id_seq, platform_settings_id_seq,
reference_list_items_id_seq, reference_lists_id_seq, role_permissions_id_seq,
roles_id_seq, sla_rules_id_seq, user_organizations_id_seq,
user_permission_overrides_id_seq, user_platform_roles_id_seq,
user_roles_id_seq, users_id_seq
```

### Required DBA grants after migration `20261126100000_rbac_audit_01_hardening` (RBAC-AUDIT-01)

After applying migration `20261126100000_rbac_audit_01_hardening`, execute the standalone,
transactional, idempotent script
`backend/prisma/grants/post-rbac-audit-01-runtime-grants.sql` as `cfms_schema_owner` or
`postgres` against `cfms_db` (or `cfms_test`) to enforce `SELECT`/`INSERT` only on
`public.audit_logs` and verify the `audit_logs_append_only_trg` trigger:

```powershell
psql --host=localhost --port=5432 --username=cfms_schema_owner --dbname=cfms_db `
  --set=ON_ERROR_STOP=1 --file=backend/prisma/grants/post-rbac-audit-01-runtime-grants.sql
```

Startup verification in `backend/src/server.ts` enforces both
`verifyRuntimeDatabaseRole(prisma)` and `verifyAuditLogDatabaseRole(prisma)` outside test
mode and fails closed if `cfms_app` (directly or via any reachable role) holds `UPDATE`,
`DELETE`, or ownership on `audit_logs`.

### Required DBA grants after migration `20261125100000_add_tenant_permission_overrides_and_sessions`

Because `cfms_app` has no blanket default privileges on future objects, the DBA
must apply the standalone, transactional, idempotent script
`backend/prisma/grants/post-20261125100000-runtime-grants.sql` immediately after
running WP-02 migrations (`20261125100000_add_tenant_permission_overrides_and_sessions`
and `20261125120000_explicit_super_admin_invariant`) and **before** starting the
updated backend application.

Execution requirements:
- Execute via `psql` with `ON_ERROR_STOP=1` as an authorized DBA
  (`cfms_schema_owner` or `postgres`) targeting `cfms_db` or `cfms_test` only —
  **never** as `cfms_app` and never committing secrets/credentials:
  ```powershell
  psql --host=localhost --port=5432 --username=cfms_schema_owner --dbname=cfms_db `
    --set=ON_ERROR_STOP=1 --file=backend/prisma/grants/post-20261125100000-runtime-grants.sql
  ```
  (Substitute `--dbname=cfms_test` for the isolated test database; supply the
  password interactively or through your secret-management/PGPASS mechanism.)
- The script enforces fail-closed preflight and postcondition checks on role
  attributes, object ownership (`cfms_schema_owner`), `SECURITY INVOKER`
  trigger functions, effective privileges, `PUBLIC` ACL absence, and zero role
  memberships for `cfms_app`.
- `REVOKE ... FROM cfms_app` removes direct grants only and does not remove
  privileges inherited via `PUBLIC` or role memberships; the script verifies
  effective privileges to fail closed if any inherited grant exists.
- Status distinction: `backend/prisma/grants/post-20261125100000-runtime-grants.sql`
  **defines** the required privileges in source control; it does not imply that
  the grants have been **applied** to or **verified** in any live `cfms_db` or
  `cfms_test` database.

Core grant/revocation statements in that script:

```sql
GRANT SELECT, INSERT, UPDATE ON TABLE public.user_permission_overrides TO cfms_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.user_permission_overrides FROM cfms_app;
GRANT USAGE ON SEQUENCE public.user_permission_overrides_id_seq TO cfms_app;
REVOKE SELECT, UPDATE ON SEQUENCE public.user_permission_overrides_id_seq FROM cfms_app;

GRANT SELECT, INSERT, UPDATE ON TABLE public.user_sessions TO cfms_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.user_sessions FROM cfms_app;
```

Deployment note: Existing stateless JWTs issued prior to this migration carry
no `jti` / `user_sessions` record and are rejected fail-closed with HTTP 401.
Deploy via a coordinated cutover (migration + DBA grants -> replace all backend
instances together) rather than mixed-version rolling nodes; all active users
must re-authenticate.

The seven sequences `countries_id_seq`, `districts_id_seq`,
`governorates_id_seq`, `permissions_id_seq`, `workflow_definitions_id_seq`,
`workflow_states_id_seq`, and `workflow_transitions_id_seq` receive no runtime
privilege. Runtime sequence `SELECT` and `UPDATE` are not approved.

Future tables and sequences do not receive blanket runtime `INSERT` or
sequence privileges. Each future object must receive explicit, reviewed
privileges in its migration; default privileges must not broaden the matrix.

The complaint-to-history foreign key remains `ON DELETE CASCADE`, so deleting
a complaint follows the approved retention policy. The SLA-rule-to-history
foreign key is `ON DELETE RESTRICT`; referenced SLA rules must be deactivated
with `is_active = false` instead of physically deleted.

Every non-test runtime, including development, must use
`CFMS_APP_DATABASE_URL`; `DATABASE_URL` is reserved for migrations. Before
workers or HTTP startup, runtime verification must confirm `current_database()`
is `cfms_db`, both `session_user` and `current_user` are `cfms_app`, and the
effective history-table privileges are `SELECT`/`INSERT` only. A missing or
incorrect runtime URL fails closed.

## Local restricted-role verification

The P0-1 privilege test is a controlled integration check, not a unit-test
mock. The following procedure is for a disposable local `cfms_test` database
only. Never substitute `cfms_db`, a shared database, or a production URL.
Passwords are supplied interactively or through an external secret mechanism;
they are never placed in this document, a script, or a committed environment
file.

Use a local schema-owner/admin session to provision a temporary role. Replace
`cfms_wp_c_test` with a unique temporary identifier; do not paste a password
into the SQL below:

```sql
-- Connected to the isolated local database cfms_test.
CREATE ROLE cfms_wp_c_test LOGIN NOSUPERUSER NOBYPASSRLS INHERIT;
-- Set the password interactively with: \password cfms_wp_c_test

GRANT CONNECT ON DATABASE cfms_test TO cfms_wp_c_test;
GRANT USAGE ON SCHEMA public TO cfms_wp_c_test;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO cfms_wp_c_test;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO cfms_wp_c_test;
REVOKE UPDATE, DELETE ON TABLE public.complaint_sla_history FROM cfms_wp_c_test;

-- Do not grant membership in the schema-owner role or any privileged role.
-- If the optional schema-owner role exists, remove any pre-existing membership:
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cfms_schema_owner')
     AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cfms_wp_c_test') THEN
    EXECUTE 'REVOKE cfms_schema_owner FROM cfms_wp_c_test';
  END IF;
END $$;
```

The broad local grants above are test-environment grants required by the
existing setup fixture. The history-table `UPDATE` and `DELETE` revocations
are the security boundary under test. The temporary role must not own any
application table and must not be granted membership in a role that can be
assumed with `SET ROLE`.

The test process receives all of the following values explicitly:

- `CFMS_APP_ROLE_VERIFICATION=true`
- `CFMS_TEST_DATABASE_URL` — restricted application connection
- `CFMS_APP_DATABASE_URL` — the same restricted connection for runtime-role
  verification
- `CFMS_TEST_ADMIN_DATABASE_URL` — separate privileged connection for test
  reset/cleanup only

All three URLs must resolve to the same local host, port, and `cfms_test`
database. The test harness rejects remote targets and refuses to use the
application connection for reset when restricted-role verification is enabled.

Before the test, verify the effective role and every membership path from the
same local admin session:

```sql
SELECT current_database(), current_user;

SELECT rolname, rolsuper, rolbypassrls, rolinherit
FROM pg_roles
WHERE rolname = 'cfms_wp_c_test';

SELECT pg_get_userbyid(c.relowner) AS table_owner,
       has_table_privilege('cfms_wp_c_test', 'public.complaint_sla_history', 'SELECT') AS can_select,
       has_table_privilege('cfms_wp_c_test', 'public.complaint_sla_history', 'INSERT') AS can_insert,
       has_table_privilege('cfms_wp_c_test', 'public.complaint_sla_history', 'UPDATE') AS can_update,
       has_table_privilege('cfms_wp_c_test', 'public.complaint_sla_history', 'DELETE') AS can_delete
FROM pg_class c
WHERE c.oid = 'public.complaint_sla_history'::regclass;

SELECT member.rolname AS member_role,
       parent.rolname AS granted_role,
       m.inherit_option,
       m.set_option,
       m.admin_option
FROM pg_auth_members m
JOIN pg_roles member ON member.oid = m.member
JOIN pg_roles parent ON parent.oid = m.roleid
WHERE member.rolname = 'cfms_wp_c_test';
```

The expected result is `rolsuper = false`, `rolbypassrls = false`, a table
owner different from the temporary role, `SELECT/INSERT = true`,
`UPDATE/DELETE = false`, and no membership path to a privileged or owner role.
The application startup verifier performs the recursive membership check for
`INHERIT`, `SET`, and `ADMIN` membership paths as well.

Run the suite through an operator wrapper that drops the temporary role in a
`finally` block, including after a failed test. Example PowerShell wrapper
(all URL values are injected into the process environment and are not stored):

```powershell
$env:CFMS_APP_ROLE_VERIFICATION = 'true'
$env:CFMS_TEST_DATABASE_URL = $env:LOCAL_CFMS_RESTRICTED_URL
$env:CFMS_APP_DATABASE_URL = $env:LOCAL_CFMS_RESTRICTED_URL
$env:CFMS_TEST_ADMIN_DATABASE_URL = $env:LOCAL_CFMS_ADMIN_URL

try {
  npm test -- --runTestsByPath tests/runtimeRoleVerification.test.js tests/complaintReclassification.test.js tests/slaHistoryPrivileges.test.js --runInBand
} finally {
  psql --dbname $env:LOCAL_CFMS_ADMIN_URL --set ON_ERROR_STOP=1 --command `
    "DROP OWNED BY cfms_wp_c_test; DROP ROLE cfms_wp_c_test;"
}
```

The cleanup command must target the same disposable local `cfms_test`
database and must not be run against production or `cfms_db`.

If the suite is run without this explicit configuration, it fails with a
configuration error instead of reporting a skipped or passing privilege test.
