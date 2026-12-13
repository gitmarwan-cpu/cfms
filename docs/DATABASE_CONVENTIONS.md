# Database Conventions

## Current test-database rule

The application and Jest tests use PostgreSQL. Application integration tests must receive `CFMS_TEST_DATABASE_URL` targeting exactly `cfms_test` through the restricted `cfms_app` role; `postgres` and `cfms_schema_owner` are rejected for application operations. The test guard rejects missing or non-PostgreSQL URLs and verifies `current_database() = 'cfms_test'` before any database helper runs. `CFMS_TEST_ADMIN_DATABASE_URL` is optional at generic environment validation, but any destructive reset requires a separate local cleanup identity targeting the same host, port, and database; it must not reuse the application role or migration role. Tests must never derive their URL from the development `DATABASE_URL` or `DB_NAME=cfms_db` values. The SQLite/`sequelize.sync()` guidance below is historical and does not describe the current test harness.

## Run-scoped fixture cleanup contract

The PostgreSQL fixture harness is intentionally fail-closed. It may delete only
explicitly registered primary keys, after checking the registered scalar fields
and foreign-key values against the persisted row. The conditional `deleteMany`
must include those same values so a row changed after the read is not deleted;
a zero-row result is a concurrency or verification failure.

The harness resolves omitted Prisma `onDelete` actions using PostgreSQL Prisma
defaults: `Restrict` for required relations and `SetNull` for optional
relations. Any incoming `Cascade` or `SetNull` action blocks cleanup because
the harness cannot prove that unregistered rows are absent without a
database-backed dependent-row check under an appropriate lock. `Restrict` and
`NoAction` do not prove that cleanup will succeed; PostgreSQL may reject the
transaction, which must then roll back and remain retryable.

The registered fixture graph is used only for ordering and relationship
verification. It is not evidence that no unregistered dependents exist. A
run ID and caller-supplied record ID do not prove fixture provenance; durable
provenance would require an explicit database-backed design. Mocked unit tests
verify control flow only and do not prove PostgreSQL cascade, locking, or
rollback behavior.

Unit-test Jest runs use a database-free setup and must not load a Prisma client.
PostgreSQL integration runs use the separate integration Jest configuration;
they require `CFMS_TEST_DATABASE_URL` for `cfms_app` and a distinct
`CFMS_TEST_ADMIN_DATABASE_URL` cleanup identity targeting the same local
`cfms_test` endpoint. Integration setup creates one application client, one
explicit cleanup client, and one run-scoped fixture harness. It never falls
back to `postgres` or `cfms_schema_owner`, and it does not invoke global
`TRUNCATE`, `RESTART IDENTITY`, or broad deletion. Cleanup is limited to
fixtures explicitly registered with that run's harness and any cleanup failure
is surfaced. The current repository is not authorized for integration
execution until the external cleanup identity is provisioned.

### Local test commands and CI status

Run from `backend/`:

- **Unit tests (database-free):** `npm test` — runs `cross-env NODE_ENV=test jest --runInBand --detectOpenHandles` against `backend/jest.config.js` (no database connection or Prisma client).
- **Direct local PostgreSQL integration command (not isolated):** `npm run test:integration` runs `cross-env NODE_ENV=test jest --config jest.postgres.integration.config.js --runInBand --detectOpenHandles` against `CFMS_TEST_DATABASE_URL` (static `cfms_test` in the documented non-clone configuration); it does not itself validate/create a template clone or guarantee disposable-clone teardown. Do not use it for the container-isolated test lane. Use `npx tsx scripts/runIsolatedPostgresTests.ts --suite integration` instead (see [`ISOLATED_POSTGRES_TESTING.md`](./ISOLATED_POSTGRES_TESTING.md)).
- **Direct local restricted-role verification command (not isolated):** `npm run test:role-verification` invokes Jest directly against `CFMS_TEST_DATABASE_URL` (static `cfms_test` in the documented non-clone configuration); it does not create or tear down a disposable clone. Do not use it for the container-isolated test lane. Use `npx tsx scripts/runIsolatedPostgresTests.ts --suite role-verification` instead (see [`ISOLATED_POSTGRES_TESTING.md`](./ISOLATED_POSTGRES_TESTING.md)).
- **Local test-fixture bootstrap:** `npm run bootstrap:test` — runs `tsx prisma/bootstrapTestDb.ts` (data-only fixture seeding for `cfms_test`; does not run migrations). Requires `CFMS_TEST_BOOTSTRAP_DATABASE_URL` targeting local `cfms_test` via a dedicated least-privilege bootstrap role (`NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOREPLICATION`, `NOBYPASSRLS`, zero privileged memberships; `postgres`, `cfms_schema_owner`, and `cfms_app` are rejected). `CFMS_TEST_ADMIN_DATABASE_URL` remains separate for `runtimeRoleVerification.test.js` role-creation checks and integration cleanup.

**No CI workflow currently exists in this repository.** Adding `test:integration`
and `test:role-verification` to `backend/package.json` provides explicit local
operator commands only and does **not** establish automated CI execution.

For the **container-isolated, disposable PostgreSQL clone** lifecycle (per-run `cfms_test_run_*` databases cloned from a versioned template on port `55432`, without touching `cfms_db`, static `cfms_test`, or Odoo), see [`ISOLATED_POSTGRES_TESTING.md`](./ISOLATED_POSTGRES_TESTING.md).

## Migrations

- الهجرات التشغيلية الحالية موجودة في `backend/prisma/migrations` وتُطبَّق
  عبر `npm run migrate`، الذي يشغّل فحص هوية الاتصال قبل `prisma migrate deploy`.
  لا يُعد تشغيل `npx prisma migrate deploy` مباشرة مسارًا معتمدًا؛ فهو قد يتجاوز
  غلاف التحقق إذا شغّله مشغّل أو خط نشر خارج المسار المعتمد.
- هجرات Prisma forward-only؛ لا يوجد أمر عام مكافئ لـ
  `sequelize-cli db:migrate:undo:all`. تُعالَج التصحيحات بهجرة Prisma جديدة
  ومراجَعة.
- قبل تطبيق الهجرات على قاعدة موجودة، تحقّق من حالة `_prisma_migrations`
  وخطة baseline المعتمدة.

## Runtime database role

Every non-test application runtime, including development, must use a dedicated
runtime role through `CFMS_APP_DATABASE_URL`. `DATABASE_URL` is reserved for
the migration wrapper and must never be a runtime fallback. The runtime role
must not own the schema, application objects, or `complaint_sla_history`.
Runtime startup verifies `current_database() = 'cfms_db'`,
`session_user = 'cfms_app'`, and `current_user = 'cfms_app'` before workers or
HTTP startup.

The complete 33-table runtime privilege matrix and the approved 25-sequence
`USAGE` list are maintained in
`docs/DATABASE_ROLE_SETUP.md` (superseding the historical 29-table / 22-sequence baseline in `CFMS-Phase-2A-Database-Role-Provisioning-Execution-Plan.md`).
The runtime receives only the matrix entries:
no `TRUNCATE`, `REFERENCES`, or `TRIGGER` privileges, no sequence `SELECT` or
`UPDATE`, and no access to `_prisma_migrations`. In particular,
`complaint_sla_history`, `audit_logs`, `complaint_status_history`, `complaint_feedback`, and `complaint_communication_outcomes` allow
runtime `SELECT`/`INSERT` only, never runtime `UPDATE`/`DELETE`; `user_permission_overrides` and `user_sessions` allow runtime `SELECT`/`INSERT`/`UPDATE` (soft-revoked only, never `DELETE`), as defined in `backend/prisma/grants/post-20261125100000-runtime-grants.sql` (DBA-applied after WP-02 migrations; defining the script does not establish that grants have been applied to or verified in any live database).

Role creation, password injection, ownership transfer, and grants are
deployment operations and must not be encoded with credentials in source,
migrations, or committed environment files. The schema-owner role must remain
separate from the runtime role. The migration implementation connects directly
as the login-capable `cfms_schema_owner`; it does not use a separate migration
login or `SET ROLE`. Both roles are `NOINHERIT` and must have no unapproved
membership or privilege path.

Default privileges must not grant `INSERT` to every future table. Future table
and sequence privileges require explicit review in the creating migration, and
future runtime `USAGE` is granted only for an approved sequence whose table
requires runtime inserts. Default privileges are owner-specific and do not
retroactively change existing objects.

The Work Package C migration makes `complaint_sla_history.new_sla_rule_id`
non-null and changes its SLA-rule foreign key to `ON DELETE RESTRICT`.
SLA rules must be deactivated (`is_active = false`) rather than physically
deleted when historical rows reference them. Complaint-owned SLA history
continues to follow the approved complaint cascade policy.

## Work Package C migration recovery

The hardening migration must not fabricate or discard historical SLA
snapshots. Its `NOT NULL` change is intentionally preceded by a preflight
check for existing `NULL` values; a non-empty result must fail the migration
before the schema change is applied. The foreign-key replacement must also
fail rather than silently deleting rows when referenced SLA rules exist.

Prisma migrations are forward-only. If deployment reports a failed migration,
stop the deployment, preserve the database and migration error, inspect
`_prisma_migrations`, and take the approved backup before any recovery. A DBA
must resolve the underlying data or constraint condition and then apply a
reviewed forward migration or the documented Prisma recovery procedure. Do
not manually delete history, invent an SLA rule reference, edit an applied
migration, or run an unreviewed `DROP ... CASCADE` as rollback. Local/test
recovery must target an explicitly allowlisted `cfms_test*` database only.

## Restricted-role verification workflow

The restricted-role privilege suite is mandatory when invoked. It requires
`CFMS_APP_ROLE_VERIFICATION=true`, `CFMS_TEST_DATABASE_URL`,
`CFMS_TEST_ADMIN_DATABASE_URL`, and `CFMS_APP_DATABASE_URL`. The application
and admin URLs must point to the same local PostgreSQL host, port, and
`cfms_test` database. Remote hosts, test URLs with another database name, and
implicit fallback to `DATABASE_URL` are rejected. Destructive cleanup always
requires a separate admin URL and rejects identical application/admin
credentials.

Provision the temporary non-owner role externally using the DBA/local
operator procedure, inject its password only through the process environment,
run the restricted-role Jest suites, and remove the temporary role in a
`finally` cleanup path. The admin URL is used only for schema verification and
test reset; application queries run through the restricted URL. The workflow
must verify that the role is not a superuser, does not bypass RLS, is not the
history-table owner, can `SELECT`/`INSERT`, and is denied `UPDATE`/`DELETE` by
PostgreSQL itself. The runtime verifier also rejects reachable owner,
superuser, RLS-bypass, or writable roles through PostgreSQL 16 `INHERIT`,
`SET`, and `ADMIN` membership paths. The membership test may create
disposable local roles with generated in-memory passwords, but it must never
create production roles or persist credentials.

The supported production startup command is `npm start`, whose `prestart`
lifecycle runs the backend production build before `dist/server.js` starts.
This path requires the backend development dependencies, including the
TypeScript compiler, because `typescript` is currently a dev dependency. A
runtime image installed with `npm ci --omit=dev` must not invoke `npm start`.
Its deployment pipeline must instead run `npm ci` and `npm run build` in a
build stage, verify the generated artifact, then copy that artifact into the
runtime image and start `dist/server.js`. The repository contains no Docker or
CI deployment definition, so this build-stage requirement is an external
deployment prerequisite; a stale ignored `dist` directory must never be
promoted.

## Prisma seed

يُشغَّل الـ seed الرسمي عبر `prisma db seed`، وهو الأمر المستخدم من
`npm run seed`. يفرض `backend/prisma/seed.ts` متطلبات قاعدة seed الآمنة ولا
يقبل `cfms_db`.

## Historical Sequelize migrations/seeders

الملفات تحت `backend/src/migrations` و`backend/src/seeders` محفوظة كسجل
تاريخي فقط في هذه المرحلة. لا تستخدمها لتشغيل الهجرات أو seed في التشغيل
الحالي. القاعدة التاريخية التالية تخص هذه الملفات فقط:

### Historical Sequelize migration rules

كانت الهجرات التاريخية تستخدم تسمية `YYYYMMDDHHmmss-verb-noun.js`، وكانت
الأعمدة تُدار بصيغة `snake_case` عبر إعداد `underscored: true`. عند إضافة عمود
إلزامي إلى جدول يحتوي بيانات، كان يُضاف nullable أولاً، ثم يُجرى backfill، ثم
يُحوَّل إلى `allowNull: false`. وكان backfill الذي يحتاج بيانات مرجعية ينشئها
داخل الهجرة نفسها وبشكل idempotent، بدلاً من الاعتماد على seeder منفصل.

**`sequelize-cli` لا يتتبّع الـ seeders المُنفَّذة افتراضياً.** `db:seed:all`
كان يعيد تشغيل كل ملف من الصفر في كل استدعاء. كل seeder تاريخي جديد كان
يتطلب حارس idempotency صريحاً:

```js
const [[{ count }]] = await queryInterface.sequelize.query(
  `SELECT COUNT(*)::int FROM <table> WHERE <شرط دقيق يخص هذا الـ seeder تحديداً>;`
);
if (count > 0) return;
```

## قبل اعتماد أي migration/seeder: تحقّق حقيقي، لا افتراض

الاختبارات الحالية تستخدم PostgreSQL المعزول `cfms_test` عبر Prisma، مع تحقق
صريح من هوية قاعدة البيانات قبل إعادة ضبط جداول الاختبار. أما اختبارات
المخطط وسلسلة Prisma فتستخدم `cfms_seed_validation` disposable فقط؛ ولا يجوز
استخدام `cfms_db` لهذه العمليات.

## Tenant Ownership

أي جدول "مملوك" لمؤسسة يجب أن يحمل `organization_id` (إلزامياً أو
Template+Override nullable). راجع [`TENANT_ISOLATION.md`](./TENANT_ISOLATION.md).
