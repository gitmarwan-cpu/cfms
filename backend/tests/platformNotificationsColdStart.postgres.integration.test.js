'use strict';

/**
 * Real PostgreSQL Cold-Start + Warm Concurrency Integration Test for Platform Approval Notifications.
 *
 * Runs strictly against an isolated disposable clone (`cfms_test_run_*`) on port 55432
 * via `scripts/runIsolatedPostgresTests.ts` (`CFMS_TEST_ISOLATED_CLONE=true`).
 *
 * The custom test-template catalog seeds no `platform_settings` rows, so a fresh clone
 * starts truly cold: iteration 1 exercises the missing-row insert race, while the
 * remaining iterations reuse the same single row (warm) without deleting it. The
 * runtime test roles intentionally hold no DELETE on `platform_settings`.
 *
 * Never uses Jest mocks for Prisma or PostgreSQL locking.
 */

const { PrismaClient } = require('@prisma/client');
const {
  parseTestDatabaseUrl,
  assertTestApplicationDatabaseTarget,
  assertSameTestDatabaseTarget,
  assertSeparateTestDatabaseCredentials,
  getExpectedIsolatedPostgresPort,
  ISOLATED_TEST_RUN_DB_PATTERN,
  TEST_APPLICATION_ROLE,
  TEST_ADMIN_ROLE,
} = require('../src/config/testDatabaseUrl.ts');
const { runWithRlsContext } = require('../src/utils/rlsContext.ts');
const prisma = require('../src/prisma/client.ts').default;
const {
  listPlatformNotifications,
  notifyPendingApprovalReviewersInTx,
} = require('../src/services/platformNotificationService.ts');

const appTarget = parseTestDatabaseUrl(process.env.CFMS_TEST_DATABASE_URL, 'CFMS_TEST_DATABASE_URL');
assertTestApplicationDatabaseTarget(appTarget);
const adminTarget = parseTestDatabaseUrl(
  process.env.CFMS_TEST_ADMIN_DATABASE_URL,
  'CFMS_TEST_ADMIN_DATABASE_URL'
);
assertSameTestDatabaseTarget(appTarget, adminTarget);

const ITERATIONS = 5;

describe('Platform Approval Notifications — Real PostgreSQL Cold-Start and Warm Concurrency', () => {
  let adminClient;
  let sa1;
  let sa2;
  const createdApprovalIds = [];

  beforeAll(async () => {
    // Guard the disposable clone target before creating any data.
    expect(process.env.CFMS_TEST_ISOLATED_CLONE).toBe('true');
    expect(process.env.CFMS_TEST_ISOLATED_DB_NAME).toBe(appTarget.databaseName);

    expect(appTarget.databaseName).toBeDefined();
    expect(appTarget.databaseName).toMatch(ISOLATED_TEST_RUN_DB_PATTERN);
    expect(appTarget.port).toBe(getExpectedIsolatedPostgresPort());

    expect(adminTarget.databaseName).toBe(appTarget.databaseName);
    expect(adminTarget.hostname).toBe(appTarget.hostname);
    expect(adminTarget.port).toBe(appTarget.port);

    const appRole = decodeURIComponent(new URL(appTarget.url).username);
    const adminRole = decodeURIComponent(new URL(adminTarget.url).username);
    expect(appRole).toBe(TEST_APPLICATION_ROLE);
    expect(adminRole).not.toBe(TEST_APPLICATION_ROLE);
    assertSeparateTestDatabaseCredentials(appTarget, adminTarget);

    adminClient = new PrismaClient({ datasources: { db: { url: adminTarget.url } } });

    // Prove this session is the dedicated admin role and that it has no DELETE
    // on platform_settings, so the cold-start setup below can never mutate away rows.
    const [{ current_role: connectedAdminRole }] = await adminClient.$queryRaw`
      SELECT current_user::text AS current_role
    `;
    expect(connectedAdminRole).toBe(TEST_ADMIN_ROLE);

    const [{ canDelete }] = await adminClient.$queryRaw`
      SELECT has_table_privilege(current_user, 'public.platform_settings', 'DELETE') AS "canDelete"
    `;
    expect(canDelete).toBe(false);

    // A fresh isolated clone must start without any platform_notifications row.
    const [{ cnt: initialSettingsRows }] = await adminClient.$queryRaw`
      SELECT COUNT(*)::int AS cnt FROM platform_settings WHERE category = 'platform_notifications'
    `;
    expect(initialSettingsRows).toBe(0);

    await runWithRlsContext({ mode: 'platform_admin' }, async () => {
      const now = new Date();
      const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;

      sa1 = await prisma.users.create({
        data: {
          email: `notif_cold_sa1_${suffix}@cfms.test`,
          password_hash: 'hash',
          full_name: 'Cold Start SA 1',
          is_active: true,
          is_super_admin: true,
          mfa_enabled: true,
          create_date: now,
          write_date: now,
        },
      });

      sa2 = await prisma.users.create({
        data: {
          email: `notif_cold_sa2_${suffix}@cfms.test`,
          password_hash: 'hash',
          full_name: 'Cold Start SA 2',
          is_active: true,
          is_super_admin: true,
          mfa_enabled: true,
          create_date: now,
          write_date: now,
        },
      });
    });
  });

  afterAll(async () => {
    if (adminClient) {
      await adminClient.$disconnect();
    }
    await prisma.$disconnect();
  });

  it(`serializes one true cold start plus ${ITERATIONS - 1} warm concurrent iterations without deadlocks, duplicates, or lost updates`, async () => {
    for (let iter = 1; iter <= ITERATIONS; iter += 1) {
      // 1. Iteration 1 begins on the pristine clone (cold start); later iterations are
      //    warm and reuse the same persisted platform_notifications row. Nothing is deleted.
      const beforeRows = await adminClient.$queryRaw`
        SELECT COUNT(*)::int AS cnt FROM platform_settings WHERE category = 'platform_notifications'
      `;
      expect(beforeRows[0].cnt).toBe(iter === 1 ? 0 : 1);

      const expiresAt = new Date(Date.now() + 3600_000);
      const uniqueSuffix = `${iter}_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

      const [reqA, reqB] = await runWithRlsContext({ mode: 'platform_admin' }, async () => {
        const a = await prisma.approval_requests.create({
          data: {
            action: 'role_template.update',
            approval_mode: 'four_eyes',
            entity_type: 'role_template',
            entity_id: null,
            payload_hash: `cold_hash_a_${uniqueSuffix}`,
            payload_snapshot: { key: `tpl_a_${iter}`, nameAr: `قالب أ ${iter}`, permissionIds: [1] },
            dedupe_key: `role_template.update:cold_a:${uniqueSuffix}`,
            reason: 'اختبار تزامن التهيئة الأولى أ',
            requested_by_user_id: sa1.id,
            status: 'pending',
            expires_at: expiresAt,
            created_at: new Date(),
            updated_at: new Date(),
          },
        });
        const b = await prisma.approval_requests.create({
          data: {
            action: 'role_template.update',
            approval_mode: 'four_eyes',
            entity_type: 'role_template',
            entity_id: null,
            payload_hash: `cold_hash_b_${uniqueSuffix}`,
            payload_snapshot: { key: `tpl_b_${iter}`, nameAr: `قالب ب ${iter}`, permissionIds: [1] },
            dedupe_key: `role_template.update:cold_b:${uniqueSuffix}`,
            reason: 'اختبار تزامن التهيئة الأولى ب',
            requested_by_user_id: sa1.id,
            status: 'pending',
            expires_at: expiresAt,
            created_at: new Date(),
            updated_at: new Date(),
          },
        });
        return [a, b];
      });
      createdApprovalIds.push(reqA.id, reqB.id);

      // 2. Start two genuinely concurrent PostgreSQL transactions: iteration 1 races
      //    from an absent row (cold start), later iterations lock the existing row (warm).
      await runWithRlsContext({ mode: 'platform_admin' }, async () => {
        await Promise.all([
          prisma.$transaction((tx) => notifyPendingApprovalReviewersInTx(tx, reqA)),
          prisma.$transaction((tx) => notifyPendingApprovalReviewersInTx(tx, reqB)),
        ]);

        // 3. Verify exactly ONE platform_settings row exists for platform_notifications
        //    (created by the cold insert in iteration 1, reused by later iterations).
        const rowCount = await prisma.$queryRaw`
          SELECT COUNT(*)::int AS cnt FROM platform_settings WHERE category = 'platform_notifications'
        `;
        expect(rowCount[0].cnt).toBe(1);

        // 4. Verify BOTH notifications persisted with zero lost updates & zero duplicates
        const settingsRow = await prisma.platform_settings.findUnique({
          where: { category: 'platform_notifications' },
          select: { settings: true },
        });
        const items = settingsRow?.settings?.items ?? [];
        const sa2Items = items.filter((item) => item.userId === sa2.id);
        const sa2ReqA = sa2Items.filter((item) => item.entityId === reqA.id);
        const sa2ReqB = sa2Items.filter((item) => item.entityId === reqB.id);
        expect(sa2ReqA).toHaveLength(1);
        expect(sa2ReqB).toHaveLength(1);

        // 5. Verify listPlatformNotifications reconciliation works cleanly under concurrent calls too
        const [list1, list2] = await Promise.all([
          listPlatformNotifications(sa2.id),
          listPlatformNotifications(sa2.id),
        ]);
        // No rows are ever deleted, so unread notifications accumulate across iterations:
        // 2, 4, 6, 8, 10 for ITERATIONS = 5.
        const expectedTotal = createdApprovalIds.length;
        expect(expectedTotal).toBe(iter * 2);
        expect(list1.unreadCount).toBe(expectedTotal);
        expect(list2.unreadCount).toBe(expectedTotal);
        expect(list1.data.filter((n) => n.entityId === reqA.id)).toHaveLength(1);
        expect(list1.data.filter((n) => n.entityId === reqB.id)).toHaveLength(1);
      });
    }
  }, 30000);
});
