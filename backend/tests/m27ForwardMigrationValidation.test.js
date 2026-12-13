'use strict';

if (process.env.CFMS_TEST_ISOLATED_CLONE !== 'true') {
  throw new Error('M27 forward-migration validation must run through the isolated clone runner');
}

/**
 * Narrowly scoped historical M27 + forward-migration validation suite.
 *
 * Intentionally avoids `tests/setup.js` and `tests/testDatabase.js` so normal HEAD
 * test fixtures remain untouched while still verifying:
 *   1. Isolated clone identity and least-privilege runtime role enforcement (`cfms_app`).
 *   2. Resulting schema state (M27 31-table baseline or post-forward-migration 38-table HEAD).
 *   3. Baseline catalog & post-M27 migration data consistency.
 *   4. Runtime role grants and CRUD/RLS isolation via raw SQL without HEAD Prisma model drift.
 */

const crypto = require('node:crypto');
const {
  validateM27ForwardMigrationTestEnvironment,
} = require('./validateTestEnvironment');
const { application: appTarget, admin: adminTarget } = validateM27ForwardMigrationTestEnvironment();
const { PrismaClient } = require('@prisma/client');
const { runWithRlsContext } = require('../src/utils/rlsContext.ts');
const { createRlsAwarePrismaClient } = require('../src/prisma/client.ts');
const { TEMPLATE_DEFAULT_WORKFLOW } = require('../prisma/templateCatalogSpec.ts');

describe('M27 baseline & forward-migrated disposable clone validation', () => {
  let baseAppClient;
  let rlsAppClient;
  let adminClient;

  beforeAll(async () => {
    baseAppClient = new PrismaClient({ datasources: { db: { url: appTarget.url } } });
    rlsAppClient = createRlsAwarePrismaClient(baseAppClient);
    if (adminTarget) {
      adminClient = new PrismaClient({ datasources: { db: { url: adminTarget.url } } });
    }
  });

  afterAll(async () => {
    if (baseAppClient) await baseAppClient.$disconnect();
    if (adminClient) await adminClient.$disconnect();
  });

  it('verifies isolated clone identity and least-privilege cfms_app attributes', async () => {
    const [identity] = await baseAppClient.$queryRaw`
      SELECT
        current_database() AS database_name,
        session_user AS session_user,
        current_user AS runtime_user,
        r.rolsuper AS is_superuser,
        r.rolcreatedb AS can_create_database,
        r.rolcreaterole AS can_create_role,
        r.rolbypassrls AS bypasses_rls,
        r.rolinherit AS inherits_roles,
        EXISTS (
          SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid
        ) AS has_role_membership
      FROM pg_roles r
      WHERE r.rolname = current_user
    `;

    expect(identity.database_name).toBe(appTarget.databaseName);
    expect(identity.database_name).toMatch(/^cfms_test_run_/);
    expect(identity.session_user).toBe('cfms_app');
    expect(identity.runtime_user).toBe('cfms_app');
    expect(identity.is_superuser).toBe(false);
    expect(identity.can_create_database).toBe(false);
    expect(identity.can_create_role).toBe(false);
    expect(identity.bypasses_rls).toBe(false);
    expect(identity.inherits_roles).toBe(false);
    expect(identity.has_role_membership).toBe(false);
  });

  it('verifies resulting schema tables, RLS state, and catalog consistency for the active migration level', async () => {
    const expectHead = process.env.CFMS_RLS_VERIFICATION === 'true';

    const tables = await baseAppClient.$queryRaw`
      SELECT
        c.relname AS table_name,
        pg_get_userbyid(c.relowner) AS owner_name,
        c.relrowsecurity AS rls_enabled,
        c.relforcerowsecurity AS force_rls,
        (
          SELECT COUNT(*)::int
          FROM pg_policies p
          WHERE p.schemaname = 'public' AND p.tablename = c.relname
        ) AS policy_count
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind = 'r'
        AND c.relname NOT IN ('_prisma_migrations', '_cfms_template_manifest')
      ORDER BY c.relname ASC
    `;

    const tableNames = tables.map((row) => row.table_name);
    for (const row of tables) {
      expect(row.owner_name).toBe('cfms_schema_owner');
      expect(row.force_rls).toBe(false);
    }

    if (expectHead) {
      expect(tableNames).toHaveLength(38);
      for (const postM27Table of [
        'user_permission_overrides',
        'user_sessions',
        'approval_requests',
        'impersonation_sessions',
        'email_outbox',
        'email_suppressions',
        'email_bounce_events',
      ]) {
        expect(tableNames).toContain(postM27Table);
      }
      const rlsTables = tables.filter((row) => row.rls_enabled);
      const totalPolicies = tables.reduce((sum, row) => sum + Number(row.policy_count), 0);
      expect(rlsTables).toHaveLength(24);
      expect(totalPolicies).toBe(88);

      const postM27Cols = await baseAppClient.$queryRaw`
        SELECT table_name, column_name
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND (
            (table_name = 'users' AND column_name IN ('is_super_admin', 'mfa_enabled'))
            OR (table_name = 'sla_rules' AND column_name IN ('escalation_target_user_id', 'escalation_target_organization_id'))
          )
      `;
      expect(postM27Cols).toHaveLength(4);

      const m28Perms = await baseAppClient.$queryRaw`
        SELECT code
        FROM public.permissions
        WHERE code IN ('users.create', 'sessions.view', 'permissions.assign')
      `;
      expect(m28Perms).toHaveLength(3);
    } else {
      expect(tableNames).toHaveLength(31);
      expect(tables.filter((row) => row.rls_enabled)).toHaveLength(0);
    }

    const [countryRow] = await baseAppClient.$queryRaw`
      SELECT id, iso2 FROM public.countries WHERE iso2 = 'YE'
    `;
    expect(countryRow?.iso2).toBe('YE');

    const [wfRow] = await baseAppClient.$queryRaw`
      SELECT id, code FROM public.workflow_definitions WHERE code = ${TEMPLATE_DEFAULT_WORKFLOW.code} AND organization_id IS NULL
    `;
    expect(wfRow?.code).toBe(TEMPLATE_DEFAULT_WORKFLOW.code);
  });

  it('preserves least-privilege table grants and supports isolated historical fixture CRUD', async () => {
    await expect(
      baseAppClient.$queryRaw`SELECT migration_name FROM public._prisma_migrations LIMIT 1`
    ).rejects.toMatchObject({ meta: expect.objectContaining({ code: '42501' }) });

    await expect(
      baseAppClient.$executeRaw`DELETE FROM public.audit_logs WHERE id = -1`
    ).rejects.toMatchObject({ meta: expect.objectContaining({ code: '42501' }) });

    await expect(
      baseAppClient.$executeRaw`DELETE FROM public.complaint_sla_history WHERE id = -1`
    ).rejects.toMatchObject({ meta: expect.objectContaining({ code: '42501' }) });

    if (adminClient) {
      await expect(
        adminClient.$queryRaw`SELECT migration_name FROM public._prisma_migrations LIMIT 1`
      ).rejects.toMatchObject({ meta: expect.objectContaining({ code: '42501' }) });
      await expect(
        adminClient.$queryRaw`SELECT id FROM public.audit_logs LIMIT 1`
      ).rejects.toMatchObject({ meta: expect.objectContaining({ code: '42501' }) });
    }

    // Historical raw-SQL fixture smoke test works identically on M27 and forward-migrated HEAD
    const suffix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const [gov] = await baseAppClient.$queryRaw`SELECT id FROM public.governorates ORDER BY id ASC LIMIT 1`;
    const [dist] = await baseAppClient.$queryRaw`SELECT id FROM public.districts WHERE governorate_id = ${gov.id} ORDER BY id ASC LIMIT 1`;
    const [cat] = await baseAppClient.$queryRaw`SELECT id FROM public.reference_list_items WHERE code = 'service_quality' ORDER BY id ASC LIMIT 1`;
    const [chan] = await baseAppClient.$queryRaw`SELECT id FROM public.reference_list_items WHERE code = 'website' ORDER BY id ASC LIMIT 1`;

    const [org] = await baseAppClient.$queryRaw`
      INSERT INTO public.organizations (
        legal_name, short_name, slug, country, governorate_id,
        default_language, timezone, date_format, anonymous_complaints_policy,
        notification_settings, create_date, write_date
      )
      VALUES (
        ${`Hist Org ${suffix}`}, 'Hist', ${`hist-org-${suffix}`}, 'Yemen', ${gov.id},
        'ar', 'Asia/Aden', 'DD/MM/YYYY', 'allowed'::public.enum_organizations_anonymous_complaints_policy,
        '{}'::jsonb, NOW(), NOW()
      )
      RETURNING id
    `;
    expect(org.id).toBeGreaterThan(0);

    const runTenant = (fn) =>
      process.env.CFMS_RLS_VERIFICATION === 'true'
        ? runWithRlsContext({ mode: 'tenant', organizationId: org.id }, fn)
        : fn();

    const createdComplaint = await runTenant(async () => {
      const [complainant] = await rlsAppClient.$queryRaw`
        INSERT INTO public.complainants (organization_id, full_name, phone, create_date, write_date)
        VALUES (${org.id}, ${`Hist Complainant ${suffix}`}, '777000111', NOW(), NOW())
        RETURNING id
      `;
      const [complaint] = await rlsAppClient.$queryRaw`
        INSERT INTO public.complaints (
          organization_id, type, reference_code, description, status,
          governorate_id, district_id, complainant_id, category_item_id, channel_item_id,
          create_date, write_date
        )
        VALUES (
          ${org.id}, 'complaint'::public.enum_complaints_type, ${`HIST-${suffix.slice(-8)}`},
          'Historical M27 fixture validation complaint', 'new'::public.enum_complaints_status,
          ${gov.id}, ${dist.id}, ${complainant.id}, ${cat.id}, ${chan.id},
          NOW(), NOW()
        )
        RETURNING id, reference_code
      `;
      return complaint;
    });

    expect(createdComplaint.id).toBeGreaterThan(0);
  });
});
