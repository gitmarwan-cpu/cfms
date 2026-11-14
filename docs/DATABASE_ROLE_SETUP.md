# CFMS Runtime Database Role

The application runtime must use `CFMS_APP_DATABASE_URL` and a dedicated
non-owner PostgreSQL role. Passwords are injected by the deployment system or
entered interactively; they are never committed to source, migrations, or
environment examples.

The deployment DBA must provision two roles:

- a non-login schema-owner role used for migrations and DDL;
- a login runtime role used by the CFMS application.

The runtime role keeps the existing privileges required by the application on
the operational tables. For `complaint_sla_history`, its direct privileges are
limited to `SELECT` and `INSERT`:

```sql
CREATE ROLE cfms_schema_owner NOLOGIN;
CREATE ROLE cfms_app LOGIN;
-- Set the password through the DBA's secret-management process.

ALTER TABLE complaint_sla_history OWNER TO cfms_schema_owner;
GRANT USAGE ON SCHEMA public TO cfms_app;
GRANT SELECT, INSERT ON complaint_sla_history TO cfms_app;
REVOKE UPDATE, DELETE ON complaint_sla_history FROM cfms_app;
GRANT USAGE, SELECT ON SEQUENCE complaint_sla_history_id_seq TO cfms_app;
```

The existing application grants on other tables must remain available to
`cfms_app`; this document does not grant unrelated privileges. The runtime
role must not be a superuser, a bypass-RLS role, or the owner of the history
table.

The complaint-to-history foreign key remains `ON DELETE CASCADE`, so deleting
a complaint follows the approved retention policy. The SLA-rule-to-history
foreign key is `ON DELETE RESTRICT`; referenced SLA rules must be deactivated
with `is_active = false` instead of physically deleted.

The deployment must verify the effective database name and role before starting
the application. Production startup rejects a missing `CFMS_APP_DATABASE_URL`.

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
