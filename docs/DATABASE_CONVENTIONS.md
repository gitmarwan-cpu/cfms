# Database Conventions

## Current test-database rule

The application and Jest tests use PostgreSQL. Jest must receive `CFMS_TEST_DATABASE_URL`; the test guard rejects missing or non-PostgreSQL URLs and verifies `current_database() = 'cfms_test'` before the allowlisted test reset. Tests must never derive their URL from the development `DATABASE_URL` or `DB_NAME=cfms_db` values. The SQLite/`sequelize.sync()` guidance below is historical and does not describe the current test harness.

## Migrations

- الهجرات التشغيلية الحالية موجودة في `backend/prisma/migrations` وتُطبَّق
  عبر `prisma migrate deploy`.
- هجرات Prisma forward-only؛ لا يوجد أمر عام مكافئ لـ
  `sequelize-cli db:migrate:undo:all`. تُعالَج التصحيحات بهجرة Prisma جديدة
  ومراجَعة.
- قبل تطبيق الهجرات على قاعدة موجودة، تحقّق من حالة `_prisma_migrations`
  وخطة baseline المعتمدة.

## Runtime database role

The deployed application must use a dedicated runtime role through
`CFMS_APP_DATABASE_URL`. The role must not own the schema or
`complaint_sla_history`; it requires the existing application privileges on
the operational tables, plus only `SELECT` and `INSERT` on
`complaint_sla_history`. It must not have ordinary `UPDATE` or `DELETE`
privileges on that history table.

Role creation, password injection, ownership transfer, and grants are
deployment operations and must not be encoded with credentials in source,
migrations, or committed environment files. The schema-owner role must remain
separate from the runtime role. The application connection must use
`CFMS_APP_DATABASE_URL`; `DATABASE_URL` remains a development fallback for
non-production local setups.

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
