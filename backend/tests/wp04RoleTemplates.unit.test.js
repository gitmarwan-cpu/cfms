'use strict';

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const SESSION_ID = '66666666-6666-4666-8666-666666666666';
const now = new Date('2026-11-29T10:00:00.000Z');

let storedCatalog = null;

const TENANT_PERMISSIONS = [
  { id: 10, code: 'organization.view', module: 'organization', description_ar: 'عرض المؤسسة', create_date: now, write_date: now, create_uid: null, write_uid: null },
  { id: 11, code: 'complaints.view_all', module: 'complaints', description_ar: 'عرض كل الشكاوى', create_date: now, write_date: now, create_uid: null, write_uid: null },
  { id: 12, code: 'complaints.escalation.manage', module: 'complaints', description_ar: 'إدارة التصعيد', create_date: now, write_date: now, create_uid: null, write_uid: null },
  { id: 99, code: 'platform.users.manage', module: 'platform', description_ar: 'إدارة المنصة', create_date: now, write_date: now, create_uid: null, write_uid: null },
];

const mockTx = {
  $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
  $executeRaw: jest.fn().mockResolvedValue(1),
  users: {
    findUnique: jest.fn(async ({ where }) => ({
      id: where.id,
      is_active: true,
      is_super_admin: where.id === 1 || where.id === 2,
    })),
  },
  approval_requests: {
    findUnique: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  platform_settings: {
    findUnique: jest.fn(async () => (storedCatalog ? { settings: { templates: storedCatalog } } : null)),
    upsert: jest.fn(async ({ create, update }) => {
      const payload = (update?.settings || create?.settings);
      storedCatalog = payload.templates;
      return { category: 'tenant_role_templates', settings: payload };
    }),
  },
  permissions: {
    findMany: jest.fn(async ({ where }) => {
      if (where?.id?.in) {
        return TENANT_PERMISSIONS.filter((p) => where.id.in.includes(p.id));
      }
      return TENANT_PERMISSIONS.filter((p) => !p.code.startsWith('platform.'));
    }),
    count: jest.fn(async ({ where }) => {
      if (where?.id?.in && where?.module === 'platform') {
        return TENANT_PERMISSIONS.filter((p) => where.id.in.includes(p.id) && p.code.startsWith('platform.')).length;
      }
      return 0;
    }),
  },
  organizations: {
    count: jest.fn(async ({ where }) => (where?.id?.in ? where.id.in.length : 1)),
    findFirst: jest.fn().mockResolvedValue({ id: 1, lifecycle_status: 'active' }),
    findUnique: jest.fn().mockResolvedValue({ id: 1, lifecycle_status: 'active' }),
  },
  roles: {
    findFirst: jest.fn().mockResolvedValue(null),
    findUnique: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue({ id: 501, code: 'compliance_officer_custom', scope: 'tenant', is_system: false }),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  role_permissions: {
    deleteMany: jest.fn(),
    createMany: jest.fn(),
  },
  user_roles: {
    findMany: jest.fn().mockResolvedValue([]),
  },
  user_sessions: {
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  audit_logs: {
    create: jest.fn().mockResolvedValue({ id: 7001 }),
  },
};

const mockPrisma = {
  users: { findUnique: jest.fn() },
  user_sessions: { findFirst: jest.fn(), update: jest.fn() },
  user_roles: { findMany: jest.fn() },
  user_organizations: { findFirst: jest.fn() },
  organizations: {
    findUnique: jest.fn(),
    findMany: jest.fn().mockResolvedValue([
      { id: 1, legal_name: 'Org One', slug: 'org-one', lifecycle_status: 'active' },
      { id: 2, legal_name: 'Org Two', slug: 'org-two', lifecycle_status: 'active' },
    ]),
  },
  user_permission_overrides: { findMany: jest.fn() },
  user_platform_roles: { findMany: jest.fn() },
  platform_settings: {
    findUnique: jest.fn(async () => (storedCatalog ? { settings: { templates: storedCatalog } } : null)),
  },
  permissions: {
    findMany: jest.fn(async () => TENANT_PERMISSIONS.filter((p) => !p.code.startsWith('platform.'))),
  },
  roles: {
    findFirst: jest.fn(),
  },
  $transaction: jest.fn((cb) => cb(mockTx)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const fs = require('fs');
const path = require('path');
const platformRoleTemplateRoutes = require('../src/routes/platformRoleTemplateRoutes').default;
const platformDashboardRoutes = require('../src/routes/platformDashboardRoutes').default;
const roleRoutes = require('../src/routes/roleRoutes').default;
const tenantRoleTemplateService = require('../src/services/tenantRoleTemplateService');
const { computeApprovalPayloadHash } = require('../src/services/approvalService');
const { errorHandler } = require('../src/middlewares/errorHandler');

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/platform/role-templates', platformRoleTemplateRoutes);
  app.use('/api/platform', platformDashboardRoutes);
  app.use('/api/roles', roleRoutes);
  app.use(errorHandler);
  return app;
};

const signToken = (userId) =>
  jwt.sign({ sub: String(userId), jti: SESSION_ID }, process.env.JWT_SECRET, { expiresIn: '1h' });

const mockActor = ({ id, isSuperAdmin }) => {
  mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.users.findUnique.mockResolvedValue({
    id,
    full_name: isSuperAdmin ? 'Super Admin' : 'Platform Admin',
    email: `sa${id}@cfms.local`,
    is_active: true,
    is_super_admin: isSuperAdmin,
    create_date: now,
    write_date: now,
    create_uid: null,
    write_uid: null,
    primary_organization_node_id: null,
    default_organization_id: null,
  });
  mockPrisma.user_roles.findMany.mockResolvedValue([]);
  mockPrisma.user_permission_overrides.findMany.mockResolvedValue([]);
  mockPrisma.user_platform_roles.findMany.mockResolvedValue([
    {
      roles: {
        code: 'platform_admin',
        scope: 'platform',
        role_permissions: [{ permissions: { code: 'platform.roles.manage', module: 'platform' } }],
      },
    },
  ]);
};

describe('WP-04C — Standard Tenant Role Templates Management', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    storedCatalog = null;
    mockPrisma.$transaction.mockImplementation((cb) => cb(mockTx));
  });

  it('blocks non-Super-Admin platform users from managing role templates (403)', async () => {
    mockActor({ id: 2, isSuperAdmin: false });

    const res = await request(buildApp())
      .get('/api/platform/role-templates')
      .set('Authorization', `Bearer ${signToken(2)}`);

    expect(res.status).toBe(403);
  });

  it('rejects platform.* permissions and reserved keys when creating a tenant role template', async () => {
    mockActor({ id: 1, isSuperAdmin: true });

    const reservedRes = await request(buildApp())
      .post('/api/platform/role-templates')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        key: 'platform_admin',
        nameAr: 'قالب محجوز',
        permissionIds: [10],
      });
    expect(reservedRes.status).toBe(422);

    const platformPermRes = await request(buildApp())
      .post('/api/platform/role-templates')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        key: 'compliance_officer',
        nameAr: 'مسؤول الامتثال',
        permissionIds: [10, 99],
      });
    expect(platformPermRes.status).toBe(403);
  });

  it('creates, updates with version bump, scopes to selected tenants, and archives a template with audit logging', async () => {
    mockActor({ id: 1, isSuperAdmin: true });

    const createRes = await request(buildApp())
      .post('/api/platform/role-templates')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        key: 'compliance_officer',
        nameAr: 'مسؤول الامتثال',
        nameEn: 'Compliance Officer',
        category: 'oversight',
        recommendedScope: 'all',
        updatePolicy: 'manual_opt_in',
        permissionIds: [10, 11],
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.status).toBe('draft');
    expect(createRes.body.data.version).toBe(1);

    // Publish only to organization 1
    const publishRes = await request(buildApp())
      .post('/api/platform/role-templates/compliance_officer/publish')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        publishedScope: 'selected_tenants',
        targetOrganizationIds: [1],
        changeNote: 'Initial rollout for Org 1',
      });
    expect(publishRes.status).toBe(200);
    expect(publishRes.body.data.status).toBe('published');
    expect(publishRes.body.data.targetOrganizationIds).toEqual([1]);

    // Visible to Org 1, hidden from Org 2
    const org1Templates = await tenantRoleTemplateService.listPublishedTemplatesForTenant(1);
    const org2Templates = await tenantRoleTemplateService.listPublishedTemplatesForTenant(2);
    expect(org1Templates.some((t) => t.key === 'compliance_officer')).toBe(true);
    expect(org2Templates.some((t) => t.key === 'compliance_officer')).toBe(false);

    const app = buildApp();

    // Direct update without Four-Eyes approvalRequestId must be rejected (no direct API bypass)
    const bypassRes = await request(app)
      .put('/api/platform/role-templates/compliance_officer')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        nameAr: 'مسؤول الامتثال والتصعيد',
        permissionIds: [10, 11, 12],
        changeNote: 'Bypass attempt',
      });
    expect(bypassRes.status).toBe(403);
    expect(bypassRes.body.details?.code).toBe('FOUR_EYES_APPROVAL_REQUIRED');

    // Updating a published template via bound Four-Eyes approvalRequestId bumps version and stores history snapshot
    const updateBody = {
      nameAr: 'مسؤول الامتثال والتصعيد',
      permissionIds: [10, 11, 12],
      changeNote: 'Added escalation management',
    };
    const expectedApprovalPayload = tenantRoleTemplateService.buildRoleTemplateUpdateApprovalPayload(
      'compliance_officer',
      updateBody
    );
    mockTx.approval_requests.findUnique.mockResolvedValueOnce({
      id: 901,
      action: 'role_template.update',
      organization_id: null,
      entity_type: 'role_template',
      entity_id: null,
      payload_hash: computeApprovalPayloadHash(expectedApprovalPayload),
      payload_snapshot: expectedApprovalPayload,
      requested_by_user_id: 2,
      approved_by_user_id: 1,
      status: 'approved',
      expires_at: new Date(Date.now() + 60_000),
    });

    const updateRes = await request(app)
      .put('/api/platform/role-templates/compliance_officer')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ ...updateBody, approvalRequestId: 901 });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.data.version).toBe(2);
    expect(updateRes.body.data.versionHistory).toHaveLength(1);
    expect(updateRes.body.data.versionHistory[0].version).toBe(1);

    // Archive hides it from tenant template discovery and blocks updates while archived
    const archiveRes = await request(app)
      .post('/api/platform/role-templates/compliance_officer/archive')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.body.data.status).toBe('archived');

    const org1AfterArchive = await tenantRoleTemplateService.listPublishedTemplatesForTenant(1);
    expect(org1AfterArchive.some((t) => t.key === 'compliance_officer')).toBe(false);

    const archivedApprovalPayload = tenantRoleTemplateService.buildRoleTemplateUpdateApprovalPayload(
      'compliance_officer',
      { nameAr: 'تعديل على مؤرشف' }
    );
    mockTx.approval_requests.findUnique.mockResolvedValueOnce({
      id: 902,
      action: 'role_template.update',
      organization_id: null,
      entity_type: 'role_template',
      entity_id: null,
      payload_hash: computeApprovalPayloadHash(archivedApprovalPayload),
      payload_snapshot: archivedApprovalPayload,
      requested_by_user_id: 2,
      approved_by_user_id: 1,
      status: 'approved',
      expires_at: new Date(Date.now() + 60_000),
    });
    const archivedUpdateRes = await request(app)
      .put('/api/platform/role-templates/compliance_officer')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ nameAr: 'تعديل على مؤرشف', approvalRequestId: 902 });
    expect(archivedUpdateRes.status).toBe(409);

    const auditedActions = mockTx.audit_logs.create.mock.calls.map((c) => c[0].data.action);
    expect(auditedActions).toEqual(
      expect.arrayContaining([
        'role_template.created',
        'role_template.published',
        'role_template.updated',
        'role_template.archived',
      ])
    );
  });

  it('executes role_template.update through POST /api/platform/approvals/:id/execute and enforces binding', async () => {
    mockActor({ id: 1, isSuperAdmin: true });
    const app = buildApp();

    await request(app)
      .post('/api/platform/role-templates')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({
        key: 'escalation_lead',
        nameAr: 'قائد التصعيد',
        permissionIds: [10, 11],
      });

    await request(app)
      .post('/api/platform/role-templates/escalation_lead/publish')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ publishedScope: 'all_tenants' });

    const execPayload = {
      key: 'escalation_lead',
      nameAr: 'قائد التصعيد المعتمد',
      nameEn: 'Escalation Lead',
      permissionIds: [10, 11, 12],
      updatePolicy: 'sync_system_role',
      changeNote: 'Approved via Four-Eyes execution',
    };
    const approvedRecord = {
      id: 950,
      action: 'role_template.update',
      organization_id: null,
      entity_type: 'role_template',
      entity_id: null,
      payload_hash: computeApprovalPayloadHash(execPayload),
      payload_snapshot: execPayload,
      requested_by_user_id: 2,
      approved_by_user_id: 1,
      status: 'approved',
      expires_at: new Date(Date.now() + 60_000),
    };
    mockTx.approval_requests.findUnique
      .mockResolvedValueOnce(approvedRecord)
      .mockResolvedValueOnce(approvedRecord)
      .mockResolvedValueOnce({ id: 950, status: 'executed', action: 'role_template.update' });

    const execRes = await request(app)
      .post('/api/platform/approvals/950/execute')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(execRes.status).toBe(200);
    expect(execRes.body.data.status).toBe('executed');

    const orgTemplates = await tenantRoleTemplateService.listPublishedTemplatesForTenant(1);
    const updatedTpl = orgTemplates.find((t) => t.key === 'escalation_lead');
    expect(updatedTpl.version).toBe(2);
    expect(updatedTpl.nameAr).toBe('قائد التصعيد المعتمد');
    expect(updatedTpl.permissionCodes).toEqual(expect.arrayContaining(['organization.view', 'complaints.view_all', 'complaints.escalation.manage']));
    expect(mockTx.roles.create).toHaveBeenCalled();

    // Tampered snapshot rejects with 403 FOUR_EYES_BINDING_MISMATCH
    mockTx.approval_requests.updateMany.mockClear();
    const tamperedRecord = {
      ...approvedRecord,
      id: 951,
      payload_hash: computeApprovalPayloadHash({ ...execPayload, nameAr: 'اسم مختلف' }),
    };
    mockTx.approval_requests.findUnique
      .mockResolvedValueOnce(tamperedRecord)
      .mockResolvedValueOnce(tamperedRecord);
    const tamperedRes = await request(app)
      .post('/api/platform/approvals/951/execute')
      .set('Authorization', `Bearer ${signToken(1)}`);
    expect(tamperedRes.status).toBe(403);
    expect(tamperedRes.body.details?.code).toBe('FOUR_EYES_BINDING_MISMATCH');
    expect(mockTx.approval_requests.updateMany).not.toHaveBeenCalled();
  });

  it('enforces tenant isolation and permission subset when applying a published template via POST /api/roles/templates/:key/apply', async () => {
    mockActor({ id: 1, isSuperAdmin: true });
    const app = buildApp();

    const createRes = await request(app)
      .post('/api/platform/role-templates')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ key: 'org_specialist', nameAr: 'أخصائي المؤسسة', permissionIds: [10, 11] });
    expect(createRes.status).toBe(201);

    const pubRes = await request(app)
      .post('/api/platform/role-templates/org_specialist/publish')
      .set('Authorization', `Bearer ${signToken(1)}`)
      .send({ publishedScope: 'selected_tenants', targetOrganizationIds: [1] });
    expect(pubRes.status).toBe(200);

    const mockTenantActor = ({ orgId, permissionCodes }) => {
      mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
      mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
      mockPrisma.users.findUnique.mockResolvedValue({
        id: 20,
        full_name: 'Tenant Admin',
        email: 'ta@org.local',
        is_active: true,
        is_super_admin: false,
        default_organization_id: orgId,
        primary_organization_node_id: null,
        create_date: now,
        write_date: now,
        create_uid: null,
        write_uid: null,
      });
      mockPrisma.user_organizations.findFirst.mockResolvedValue({
        organization_id: orgId,
        is_active: true,
      });
      mockPrisma.organizations.findUnique.mockResolvedValue({
        id: orgId,
        is_active: true,
        lifecycle_status: 'active',
        parent_id: null,
        root_organization_id: null,
      });
      mockPrisma.user_platform_roles.findMany.mockResolvedValue([]);
      mockPrisma.user_permission_overrides.findMany.mockResolvedValue([]);
      mockPrisma.user_roles.findMany.mockResolvedValue([
        {
          organization_id: orgId,
          organization_node_id: null,
          roles: {
            code: 'admin',
            scope: 'tenant',
            is_system: true,
            role_permissions: permissionCodes.map((code) => ({
              permissions: { code, module: code.split('.')[0] },
            })),
          },
        },
      ]);
    };

    // Org 2 cannot apply a template published only to Org 1 (tenant isolation)
    mockTenantActor({ orgId: 2, permissionCodes: ['roles.view', 'roles.create', 'organization.view', 'complaints.view_all'] });
    const org2Res = await request(app)
      .post('/api/roles/templates/org_specialist/apply')
      .set('Authorization', `Bearer ${signToken(20)}`)
      .set('x-organization-id', '2')
      .send({ code: 'org2_specialist' });
    expect(org2Res.status).toBe(404);
    expect(org2Res.body.message).toContain('غير منشور أو غير متاح');

    // Org 1 admin holding only organization.view cannot explicitly inject complaints.view_all (403)
    mockTenantActor({ orgId: 1, permissionCodes: ['roles.view', 'roles.create', 'organization.view'] });
    const escalateRes = await request(app)
      .post('/api/roles/templates/org_specialist/apply')
      .set('Authorization', `Bearer ${signToken(20)}`)
      .set('x-organization-id', '1')
      .send({ code: 'org1_escalate', permissionIds: [10, 11] });
    expect(escalateRes.status).toBe(403);

    // Org 1 admin holding template permissions creates custom tenant role scoped strictly to Org 1
    mockTenantActor({ orgId: 1, permissionCodes: ['roles.view', 'roles.create', 'organization.view', 'complaints.view_all'] });
    mockPrisma.roles.findFirst.mockResolvedValueOnce({
      id: 501,
      code: 'org1_specialist',
      name_ar: 'أخصائي المؤسسة (مخصص)',
      name_en: 'Org Specialist Custom',
      description: null,
      is_system: false,
      is_active: true,
      scope: 'tenant',
      organization_id: 1,
      create_date: now,
      write_date: now,
      create_uid: 20,
      write_uid: 20,
      role_permissions: [
        { permissions: TENANT_PERMISSIONS[0] },
        { permissions: TENANT_PERMISSIONS[1] },
      ],
    });

    const org1Res = await request(app)
      .post('/api/roles/templates/org_specialist/apply')
      .set('Authorization', `Bearer ${signToken(20)}`)
      .set('x-organization-id', '1')
      .send({ code: 'org1_specialist' });
    expect(org1Res.status).toBe(201);
    expect(org1Res.body.data.organizationId).toBe(1);
    expect(org1Res.body.data.isSystem).toBe(false);
    expect(mockTx.audit_logs.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organization_id: 1,
          action: 'role.created',
          metadata: expect.objectContaining({ templateKey: 'org_specialist', templateVersion: 1 }),
        }),
      })
    );
  });

  it('wires PlatformRoleTemplatesPanel, RolesPage, and PlatformDashboardPage cleanly for Four-Eyes template governance', () => {
    const panelSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/components/admin/platform/PlatformRoleTemplatesPanel.tsx'),
      'utf8'
    );
    const rolesPageSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/admin/RolesPage.tsx'),
      'utf8'
    );
    const dashboardSrc = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/pages/admin/PlatformDashboardPage.tsx'),
      'utf8'
    );

    expect(panelSrc).toContain("action: 'role_template.update'");
    expect(panelSrc).toContain('createPlatformApproval');
    expect(panelSrc).not.toContain('updatePlatformRoleTemplate(');
    expect(panelSrc).toContain('/admin/platform#approvals');
    expect(rolesPageSrc).toContain('applyRoleTemplate(');
    expect(dashboardSrc).toContain("item.action === 'role_template.update'");
  });
});
