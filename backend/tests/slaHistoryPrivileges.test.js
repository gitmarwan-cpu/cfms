const roleVerificationEnabled = process.env.CFMS_APP_ROLE_VERIFICATION === 'true';
const requiredConfiguration = ['CFMS_TEST_DATABASE_URL', 'CFMS_TEST_ADMIN_DATABASE_URL', 'CFMS_APP_DATABASE_URL'];
const missingConfiguration = requiredConfiguration.filter((name) => !process.env[name]);

if (!roleVerificationEnabled || missingConfiguration.length > 0) {
  describe('P0-1 complaint SLA history database role', () => {
    it('requires the explicit restricted-role verification workflow', () => {
      const missing = missingConfiguration.length > 0 ? ` Missing: ${missingConfiguration.join(', ')}.` : '';
      throw new Error(
        `Restricted-role verification is mandatory and was not configured. Set CFMS_APP_ROLE_VERIFICATION=true and provision the documented local test role.${missing}`
      );
    });
  });
} else {
  require('./setup');
  const { prisma, createUserWithRole, createOrganization, getSeedGovernorateId } = require('./setup');
  const {
    parseTestDatabaseUrl,
    assertSameTestDatabaseTarget,
    assertTestApplicationDatabaseTarget,
  } = require('../src/config/testDatabaseUrl.ts');
  const complaintService = require('../src/services/complaintService.ts');
  const { runWithRlsContext } = require('../src/utils/rlsContext.ts');
  const { verifyRuntimeDatabaseRoleForTest } = require('../src/prisma/runtimeRoleVerification.ts');

  const testTarget = parseTestDatabaseUrl(process.env.CFMS_TEST_DATABASE_URL, 'CFMS_TEST_DATABASE_URL');
  assertTestApplicationDatabaseTarget(testTarget);
  assertSameTestDatabaseTarget(
    testTarget,
    parseTestDatabaseUrl(process.env.CFMS_APP_DATABASE_URL, 'CFMS_APP_DATABASE_URL')
  );

  describe('P0-1 complaint SLA history database role', () => {
    let organization;
    let actor;
    let districtId;
    let complaint;

    const expectPermissionDenied = async (operation) => {
      try {
        await operation();
        throw new Error('Expected PostgreSQL permission denial');
      } catch (error) {
        expect(error).toMatchObject({ code: 'P2010' });
        expect(error.meta?.code).toBe('42501');
      }
    };

    beforeAll(async () => {
      organization = await createOrganization({ legalName: 'مؤسسة اختبار صلاحيات سجل SLA' });
      actor = await createUserWithRole({
        fullName: 'مراجع صلاحيات سجل SLA',
        email: `sla-history-role-${Date.now()}@test.local`,
        roleCode: 'admin',
        organizationId: organization.id,
      });
      districtId = (await prisma.districts.findFirst({ where: { governorate_id: getSeedGovernorateId() } })).id;

      const item = (key, code) => prisma.reference_list_items.findFirst({
        where: { code, reference_lists: { key, organization_id: null } },
      });
      const category = await item('complaint_category', 'service_quality');
      const targetCategory = await item('complaint_category', 'staff_behavior');
      const priority = await item('priority', 'medium');
      const channel = await item('channel', 'website');

      await runWithRlsContext({ mode: 'tenant', organizationId: organization.id }, async () => {
        await prisma.sla_rules.createMany({
          data: [
            {
              organization_id: organization.id,
              name: 'Role verification rule',
              complaint_type: 'complaint',
              category_item_id: category.id,
              priority_item_id: priority.id,
              first_response_hours: 2,
              resolution_hours: 8,
              escalation_interval_hours: 2,
              max_escalation_level: 3,
              is_active: true,
              create_date: new Date(),
              write_date: new Date(),
            },
            {
              organization_id: organization.id,
              name: 'Role verification target rule',
              complaint_type: 'complaint',
              category_item_id: targetCategory.id,
              priority_item_id: priority.id,
              first_response_hours: 1,
              resolution_hours: 4,
              escalation_interval_hours: 1,
              max_escalation_level: 3,
              is_active: true,
              create_date: new Date(),
              write_date: new Date(),
            },
          ],
        });

        const created = await complaintService.createComplaint(
          organization.id,
          {
            type: 'complaint',
            isAnonymous: true,
            governorateId: getSeedGovernorateId(),
            districtId,
            category: category.code,
            priority: priority.code,
            channel: channel.code,
            description: 'اختبار صلاحيات سجل SLA',
            consentGiven: true,
          },
          undefined,
          actor.user.id
        );
        complaint = created.complaint;

        await complaintService.reclassifyComplaint(
          organization.id,
          complaint.id,
          { category: targetCategory.code },
          actor.user.id,
          { userId: actor.user.id, tenantId: organization.id, grants: [{ code: 'complaints.reclassify', orgUnitId: null }] }
        );
      });
      await verifyRuntimeDatabaseRoleForTest(prisma, {
        expectedDatabase: testTarget.databaseName,
        expectedRole: new URL(testTarget.url).username,
      });
    });

    it('allows application history read and write through reclassification', async () => {
      const rows = await runWithRlsContext({ mode: 'tenant', organizationId: organization.id }, () =>
        prisma.complaint_sla_history.findMany({ where: { complaint_id: complaint.id } })
      );
      expect(rows).toHaveLength(1);
      expect(rows[0].new_sla_rule_id).toBeTruthy();
    });

    it('denies direct history update and delete as well as complaint deletion for cfms_app', async () => {
      await runWithRlsContext({ mode: 'tenant', organizationId: organization.id }, async () => {
        const history = await prisma.complaint_sla_history.findFirst({ where: { complaint_id: complaint.id } });
        await expectPermissionDenied(() => prisma.$executeRaw`
          UPDATE complaint_sla_history SET evidence_as_of = evidence_as_of WHERE id = ${history.id}
        `);

        await expectPermissionDenied(() => prisma.$executeRaw`
          DELETE FROM complaint_sla_history WHERE complaint_id = ${complaint.id}
        `);

        // Runtime role cfms_app intentionally has SELECT/INSERT/UPDATE only on complaints (never DELETE),
        // so deleting complaints to cascade-wipe history is also denied at the database privilege boundary.
        await expectPermissionDenied(() => prisma.$executeRaw`
          DELETE FROM complaints WHERE id = ${complaint.id}
        `);
        expect(await prisma.complaint_sla_history.count({ where: { complaint_id: complaint.id } })).toBe(1);
      });
    });

    it('uses an explicitly provisioned restricted role', () => {
      expect(process.env.CFMS_APP_DATABASE_URL).toBeTruthy();
      expect(process.env.CFMS_TEST_ADMIN_DATABASE_URL).toBeTruthy();
    });
  });
}
