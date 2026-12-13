'use strict';

const roleVerificationEnabled = process.env.CFMS_APP_ROLE_VERIFICATION === 'true';
const requiredConfiguration = ['CFMS_TEST_DATABASE_URL', 'CFMS_TEST_ADMIN_DATABASE_URL', 'CFMS_APP_DATABASE_URL'];
const missingConfiguration = requiredConfiguration.filter((name) => !process.env[name]);

if (!roleVerificationEnabled || missingConfiguration.length > 0) {
  describe('RBAC-AUDIT-01 audit_logs PostgreSQL privilege & immutability enforcement', () => {
    it('requires explicit restricted-role verification configuration', () => {
      const missing = missingConfiguration.length > 0 ? ` Missing: ${missingConfiguration.join(', ')}.` : '';
      throw new Error(
        `Restricted-role audit verification is mandatory when running integration suite. Set CFMS_APP_ROLE_VERIFICATION=true.${missing}`
      );
    });
  });
} else {
  const { PrismaClient } = require('@prisma/client');
  const {
    parseTestDatabaseUrl,
    assertSameTestDatabaseTarget,
    assertSeparateTestDatabaseCredentials,
  } = require('../src/config/testDatabaseUrl.ts');
  const { verifyAuditLogDatabaseRoleForTest } = require('../src/prisma/runtimeRoleVerification.ts');

  const appTarget = parseTestDatabaseUrl(process.env.CFMS_TEST_DATABASE_URL, 'CFMS_TEST_DATABASE_URL');
  const runtimeTarget = parseTestDatabaseUrl(process.env.CFMS_APP_DATABASE_URL, 'CFMS_APP_DATABASE_URL');
  const adminTarget = parseTestDatabaseUrl(process.env.CFMS_TEST_ADMIN_DATABASE_URL, 'CFMS_TEST_ADMIN_DATABASE_URL');
  assertSameTestDatabaseTarget(appTarget, runtimeTarget);
  assertSameTestDatabaseTarget(appTarget, adminTarget);
  assertSeparateTestDatabaseCredentials(appTarget, adminTarget);

  describe('RBAC-AUDIT-01 audit_logs PostgreSQL privilege & immutability enforcement', () => {
    let appClient;
    let adminClient;
    let insertedAuditId;

    const expectPermissionDenied = async (operation) => {
      try {
        await operation();
        throw new Error('Expected PostgreSQL permission denial or trigger rejection');
      } catch (error) {
        expect(['P2010', '42501']).toContain(error.code);
      }
    };

    beforeAll(async () => {
      appClient = new PrismaClient({ datasources: { db: { url: appTarget.url } } });
      adminClient = new PrismaClient({ datasources: { db: { url: adminTarget.url } } });
      const rows = await appClient.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.rls_mode', 'platform_admin', true)`;
        return tx.$queryRaw`
          INSERT INTO audit_logs (organization_id, actor_user_id, action, entity_type, entity_id, metadata, created_at)
          VALUES (NULL, NULL, 'rbac.audit_01.probe', 'audit_log', NULL, '{"probe":true}'::jsonb, CURRENT_TIMESTAMP)
          RETURNING id
        `;
      });
      insertedAuditId = rows[0].id;
    });

    afterAll(async () => {
      if (adminClient && insertedAuditId) {
        await adminClient.$executeRaw`DELETE FROM audit_logs WHERE id = ${insertedAuditId}`.catch(() => {});
      }
      if (appClient) await appClient.$disconnect();
      if (adminClient) await adminClient.$disconnect();
    });

    it('passes verifyAuditLogDatabaseRoleForTest under cfms_app on cfms_test', async () => {
      await expect(
        verifyAuditLogDatabaseRoleForTest(appClient, {
          expectedDatabase: appTarget.databaseName,
          expectedRole: new URL(appTarget.url).username,
        })
      ).resolves.toBeUndefined();
    });

    it('denies UPDATE and DELETE on audit_logs for cfms_app', async () => {
      await expectPermissionDenied(() => appClient.$executeRaw`
        UPDATE audit_logs SET action = 'tampered' WHERE id = ${insertedAuditId}
      `);
      await expectPermissionDenied(() => appClient.$executeRaw`
        DELETE FROM audit_logs WHERE id = ${insertedAuditId}
      `);
    });
  });
}
