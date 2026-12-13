'use strict';

/**
 * RBAC-RLS-01 — PostgreSQL RLS & Transaction-Local GUC Integration Tests.
 *
 * Verifies against PostgreSQL (`cfms_test` under `cfms_app` with `NOBYPASSRLS`):
 * 1. Transaction-local GUC isolation across pooled connections (`set_config(..., true)`
 *    never leaks across consecutive queries or transactions).
 * 2. When RLS policies from migration `20261126110000_rbac_rls_01_policies` are
 *    applied (or when `CFMS_RLS_VERIFICATION=true` requires them), verifies:
 *    - Fail-closed behavior when `app.rls_mode` is unset (0 rows on Group A tables, writes denied).
 *    - Positive and negative cross-tenant isolation across two separate organizations.
 *    - `platform_admin` mode returns 0 rows and rejects writes on Group A complaint/complainant tables.
 *    - `cfms_user_has_other_active_org()` accurately reports multi-org memberships without
 *      leaking cross-tenant `user_organizations` rows.
 */

const { PrismaClient } = require('@prisma/client');
const { parseTestDatabaseUrl, assertTestApplicationDatabaseTarget } = require('../src/config/testDatabaseUrl.ts');
const { runWithRlsContext } = require('../src/utils/rlsContext.ts');
const { createRlsAwarePrismaClient } = require('../src/prisma/client.ts');
const { withExplicitRlsTransaction, readCurrentRlsGucs } = require('../src/prisma/rlsTransaction.ts');
const { createNotification } = require('../src/services/notificationService.ts');
const { recordAuditEvent } = require('../src/services/auditService.ts');

const appTarget = parseTestDatabaseUrl(process.env.CFMS_TEST_DATABASE_URL, 'CFMS_TEST_DATABASE_URL');
assertTestApplicationDatabaseTarget(appTarget);

describe('RBAC-RLS-01 PostgreSQL Integration Verification', () => {
  let baseClient;
  let rlsPrisma;
  let rlsEnabledOnComplaints = false;

  beforeAll(async () => {
    baseClient = new PrismaClient({ datasources: { db: { url: appTarget.url } } });
    rlsPrisma = createRlsAwarePrismaClient(baseClient);
    const rows = await baseClient.$queryRaw`
      SELECT relrowsecurity
      FROM pg_class
      WHERE relnamespace = 'public'::regnamespace
        AND relname = 'complaints'
    `;
    rlsEnabledOnComplaints = Boolean(rows[0]?.relrowsecurity);
    if (process.env.CFMS_RLS_VERIFICATION === 'true' && !rlsEnabledOnComplaints) {
      throw new Error(
        'CFMS_RLS_VERIFICATION=true requires migration 20261126110000_rbac_rls_01_policies to be applied on cfms_test'
      );
    }
  });

  afterAll(async () => {
    if (baseClient) await baseClient.$disconnect();
  });

  it('sets transaction-local GUCs via set_config(..., true) without leaking across pooled queries', async () => {
    const insideGucs = await withExplicitRlsTransaction(
      rlsPrisma,
      { mode: 'tenant', organizationId: 777 },
      async (tx) => readCurrentRlsGucs(tx)
    );
    expect(insideGucs).toEqual({
      mode: 'tenant',
      organizationId: '777',
      userId: '',
    });

    // Outside the transaction, pooled connection must NOT retain previous tenant GUCs
    const outsideRows = await rlsPrisma.$queryRaw`
      SELECT
        COALESCE(current_setting('app.rls_mode', true), '') AS mode,
        COALESCE(current_setting('app.current_organization_id', true), '') AS org_id,
        COALESCE(current_setting('app.current_user_id', true), '') AS user_id
    `;
    expect(outsideRows[0]).toEqual({
      mode: '',
      org_id: '',
      user_id: '',
    });
  });

  it('enforces RLS isolation on cfms_test when RLS migration is active', async () => {
    if (!rlsEnabledOnComplaints) {
      // Migration 20261126110000_rbac_rls_01_policies has not yet been applied to cfms_test.
      // Confirm cfms_app still has NOBYPASSRLS so it will obey RLS once applied.
      const roleRows = await baseClient.$queryRaw`
        SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user
      `;
      expect(roleRows[0]?.rolbypassrls).toBe(false);
      return;
    }

    // 1. Verify all 19 Group A-D tables have RLS enabled without FORCE, and Group E does not
    const rlsStatusRows = await baseClient.$queryRaw`
      SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace
        AND c.relkind = 'r'
    `;
    const rlsByTable = new Map(rlsStatusRows.map((row) => [row.relname, row]));
    const expectedRlsTables = [
      'complainants', 'complaints', 'complaint_attachments',
      'complaint_status_history', 'complaint_feedback',
      'complaint_communication_outcomes', 'sla_rules',
      'complaint_escalation_events', 'complaint_sla_history',
      'org_unit_types', 'notifications', 'notification_outbox',
      'user_organizations', 'user_roles', 'user_permission_overrides',
      'roles', 'reference_lists', 'reference_list_items', 'audit_logs',
    ];
    for (const table of expectedRlsTables) {
      const row = rlsByTable.get(table);
      expect(row?.relrowsecurity).toBe(true);
      expect(row?.relforcerowsecurity).toBe(false);
    }
    for (const groupETable of ['organizations', 'users', 'user_sessions', 'user_platform_roles', 'permissions', 'role_permissions']) {
      const row = rlsByTable.get(groupETable);
      if (row) expect(row.relrowsecurity).toBe(false);
    }

    // 2. Fail-closed without RLS context: 0 rows on SELECT and 42501 on INSERT
    expect(await rlsPrisma.complaints.findMany({ take: 5 })).toEqual([]);
    expect(await rlsPrisma.complainants.findMany({ take: 5 })).toEqual([]);
    expect(await rlsPrisma.audit_logs.findMany({ take: 5 })).toEqual([]);
    await expect(
      rlsPrisma.$executeRaw`
        INSERT INTO complainants (organization_id, full_name, phone, create_date, write_date)
        VALUES (1, 'Denied No Context', '770000001', NOW(), NOW())
      `
    ).rejects.toMatchObject({ meta: expect.objectContaining({ code: '42501' }) });

    // 3. platform_admin cannot read or mutate Group A complaints / complainants
    expect(await runWithRlsContext({ mode: 'platform_admin' }, () => rlsPrisma.complaints.findMany({ take: 5 }))).toEqual([]);
    expect(await runWithRlsContext({ mode: 'platform_admin' }, () => rlsPrisma.complainants.findMany({ take: 5 }))).toEqual([]);
    await expect(
      runWithRlsContext({ mode: 'platform_admin' }, () => rlsPrisma.$executeRaw`
        INSERT INTO complainants (organization_id, full_name, phone, create_date, write_date)
        VALUES (1, 'Denied Platform Admin', '770000002', NOW(), NOW())
      `)
    ).rejects.toMatchObject({ meta: expect.objectContaining({ code: '42501' }) });

    // 4. Cross-tenant SELECT / INSERT / UPDATE / DELETE isolation across two ephemeral orgs
    const now = new Date();
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const orgA = await baseClient.organizations.create({
      data: { legal_name: `RLS Org A ${suffix}`, slug: `rls-org-a-${suffix}`, is_active: true, create_date: now, write_date: now },
    });
    const orgB = await baseClient.organizations.create({
      data: { legal_name: `RLS Org B ${suffix}`, slug: `rls-org-b-${suffix}`, is_active: true, create_date: now, write_date: now },
    });
    const [gov, dist, cat, chan, prio, rel, userA, staffRole] = await Promise.all([
      baseClient.governorates.findFirst(),
      baseClient.districts.findFirst(),
      baseClient.reference_list_items.findFirst({ where: { code: 'service_quality' } }),
      baseClient.reference_list_items.findFirst({ where: { code: 'website' } }),
      baseClient.reference_list_items.findFirst({ where: { code: 'normal' } }),
      baseClient.reference_list_items.findFirst({ where: { code: 'beneficiary' } }),
      baseClient.users.create({
        data: { full_name: `RLS User ${suffix}`, email: `rls-user-${suffix}@cfms.local`, password_hash: 'x', is_active: true, default_organization_id: orgA.id, create_date: now, write_date: now },
      }),
      baseClient.roles.findFirst({ where: { code: 'staff', organization_id: null } }),
    ]);

    let compAId = null;
    let complaintAId = null;
    try {
      // Positive own-org INSERT + SELECT in Org A
      const createdComplainant = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        rlsPrisma.complainants.create({
          data: { organization_id: orgA.id, full_name: `Complainant A ${suffix}`, phone: '777111222', relationship_item_id: rel?.id ?? null, create_date: now, write_date: now },
        })
      );
      compAId = createdComplainant.id;

      const refSuffix = `${String(Date.now()).slice(-8)}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;
      const createdComplaint = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        rlsPrisma.complaints.create({
          data: {
            organization_id: orgA.id,
            type: 'complaint',
            reference_code: `RLS-A-${refSuffix}`,
            description: `RLS integration isolation check ${suffix}`,
            status: 'new',
            governorate_id: gov.id,
            district_id: dist.id,
            complainant_id: compAId,
            category_item_id: cat.id,
            channel_item_id: chan.id,
            priority_item_id: prio?.id ?? null,
            create_date: now,
            write_date: now,
          },
        })
      );
      complaintAId = createdComplaint.id;

      // Cross-tenant SELECT from Org B returns 0 rows
      const orgBRead = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
        rlsPrisma.complaints.findMany({ where: { id: complaintAId } })
      );
      expect(orgBRead).toEqual([]);

      // Cross-tenant INSERT targeting Org B from Org A context fails with 42501
      await expect(
        runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
          rlsPrisma.complainants.create({
            data: { organization_id: orgB.id, full_name: 'Cross Tenant Insert', phone: '777999000', create_date: now, write_date: now },
          })
        )
      ).rejects.toThrow(/(?=[\s\S]*42501)(?=[\s\S]*row-level security policy for table \\?"complainants\\?")/i);

      // Cross-tenant UPDATE from Org B affects 0 rows; Org A row unchanged
      const crossUpdate = await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
        rlsPrisma.complaints.updateMany({ where: { id: complaintAId }, data: { description: 'TAMPERED' } })
      );
      expect(crossUpdate.count).toBe(0);

      // Cross-tenant DELETE from Org B is denied with 42501; Org A row survives.
      // Note: this verifies the database privilege boundary (cfms_app has SELECT/INSERT/UPDATE
      // only on complaints, no table-level DELETE), not the row-level DELETE policy.
      await expect(
        runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
          rlsPrisma.complaints.deleteMany({ where: { id: complaintAId } })
        )
      ).rejects.toThrow(/(?=[\s\S]*42501)(?=[\s\S]*permission denied for table complaints)/i);

      const stillExists = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        rlsPrisma.complaints.findUnique({ where: { id: complaintAId } })
      );
      expect(stillExists?.description).toBe(`RLS integration isolation check ${suffix}`);

      // Own-tenant UPDATE succeeds on Org A complaint
      const ownUpdate = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        rlsPrisma.complaints.updateMany({ where: { id: complaintAId }, data: { description: `Updated own ${suffix}` } })
      );
      expect(ownUpdate.count).toBe(1);

      // Tenant audit_logs isolation (Org A sees Org A event, Org B sees [])
      await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        rlsPrisma.audit_logs.create({
          data: { organization_id: orgA.id, actor_user_id: userA.id, action: 'rls.test.org_a', entity_type: 'complaint', entity_id: complaintAId, created_at: now },
        })
      );
      expect(await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
        rlsPrisma.audit_logs.findMany({ where: { organization_id: orgA.id } })
      )).toEqual([]);

      // Write-only auth_user / auth_anonymous audit inserts succeed without RETURNING SELECT bypass
      await runWithRlsContext({ mode: 'auth_user', userId: userA.id }, () =>
        recordAuditEvent(rlsPrisma, {
          organizationId: orgA.id,
          actorUserId: userA.id,
          action: 'auth.login.succeeded',
          entityType: 'user',
          entityId: userA.id,
          metadata: { result: 'success', probe: suffix },
        })
      );
      expect(await runWithRlsContext({ mode: 'auth_user', userId: userA.id }, () =>
        rlsPrisma.audit_logs.findMany({ where: { actor_user_id: userA.id, action: 'auth.login.succeeded' } })
      )).toEqual([]);
      expect(await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        rlsPrisma.audit_logs.findMany({ where: { organization_id: orgA.id, actor_user_id: userA.id, action: 'auth.login.succeeded' } })
      )).toHaveLength(1);

      await runWithRlsContext({ mode: 'auth_anonymous' }, () =>
        recordAuditEvent(rlsPrisma, {
          organizationId: null,
          actorUserId: null,
          action: 'auth.login.failed',
          entityType: 'auth',
          entityId: null,
          metadata: { result: 'failure', reason: 'unknown_account', source: 'platform', probe: suffix },
        })
      );
      await expect(
        runWithRlsContext({ mode: 'auth_anonymous' }, () =>
          recordAuditEvent(rlsPrisma, {
            organizationId: null,
            actorUserId: null,
            action: 'complaint.created',
            entityType: 'auth',
            entityId: null,
          })
        )
      ).rejects.toThrow(/42501|row-level security policy for table "audit_logs"/i);

      // auth_user mode + cfms_user_has_other_active_org helper verification
      await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        rlsPrisma.user_organizations.create({
          data: { user_id: userA.id, organization_id: orgA.id, is_primary: true, is_active: true, create_date: now, write_date: now },
        })
      );
      if (staffRole) {
        await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
          rlsPrisma.user_roles.create({
            data: { user_id: userA.id, role_id: staffRole.id, organization_id: orgA.id, create_date: now, write_date: now },
          })
        );
      }

      const [hasOtherBefore] = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        rlsPrisma.$queryRaw`SELECT cfms_user_has_other_active_org(${userA.id}::int, ${orgA.id}::int) AS has_other`
      );
      expect(hasOtherBefore.has_other).toBe(false);

      await runWithRlsContext({ mode: 'tenant', organizationId: orgB.id }, () =>
        rlsPrisma.user_organizations.create({
          data: { user_id: userA.id, organization_id: orgB.id, is_primary: false, is_active: true, create_date: now, write_date: now },
        })
      );
      const [hasOtherAfter] = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        rlsPrisma.$queryRaw`SELECT cfms_user_has_other_active_org(${userA.id}::int, ${orgA.id}::int) AS has_other`
      );
      expect(hasOtherAfter.has_other).toBe(true);

      const authUserMemberships = await runWithRlsContext({ mode: 'auth_user', userId: userA.id }, () =>
        rlsPrisma.user_organizations.findMany({ where: { user_id: userA.id } })
      );
      expect(authUserMemberships).toHaveLength(2);

      // Platform-admin membership notification: write-only via createMany (no SELECT visibility)
      await runWithRlsContext({ mode: 'platform_admin' }, () =>
        createNotification(rlsPrisma, {
          organizationId: orgA.id,
          userId: userA.id,
          notificationType: 'membership.granted',
          title: 'إضافة عضوية',
          message: `RLS membership notification ${suffix}`,
          entityType: 'user_organization',
          entityId: 1,
        })
      );
      expect(await runWithRlsContext({ mode: 'platform_admin' }, () =>
        rlsPrisma.notifications.findMany({ where: { organization_id: orgA.id } })
      )).toEqual([]);
      const tenantNotifs = await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
        rlsPrisma.notifications.findMany({ where: { organization_id: orgA.id, user_id: userA.id, notification_type: 'membership.granted' } })
      );
      expect(tenantNotifs).toHaveLength(1);
      await expect(
        runWithRlsContext({ mode: 'platform_admin' }, () =>
          createNotification(rlsPrisma, {
            organizationId: orgA.id,
            userId: userA.id,
            notificationType: 'complaint.assigned',
            title: 'Denied',
            message: 'Should be rejected by notifications_insert RLS',
          })
        )
      ).rejects.toThrow(/42501|row-level security policy for table "notifications"/i);
    } finally {
      if (complaintAId) {
        await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
          rlsPrisma.complaints.deleteMany({ where: { id: complaintAId } })
        ).catch(() => {});
      }
      if (compAId) {
        await runWithRlsContext({ mode: 'tenant', organizationId: orgA.id }, () =>
          rlsPrisma.complainants.deleteMany({ where: { id: compAId } })
        ).catch(() => {});
      }
    }
  });
});
