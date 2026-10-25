'use strict';

require('./setup');

const request = require('supertest');
const { default: app } = require('../src/app');
const { createUserWithRole, createOrganization, getSeedGovernorateId, prisma } = require('./setup');

describe('GET /api/complaints/:id/assignable-users', () => {
  let organization;
  let adminToken;
  let staffToken;   // complaints.view_own only — no assign/transfer
  let complaintId;
  let governorateId;
  let districtId;

  beforeAll(async () => {
    organization = await createOrganization({ legalName: 'مؤسسة المهام', slug: `assignable-org-${Date.now()}` });

    const { user: admin } = await createUserWithRole(
      { fullName: 'مدير المهام', email: `assignable.admin.${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: organization.id },
      'Password123'
    );
    const { user: staff } = await createUserWithRole(
      { fullName: 'موظف المهام', email: `assignable.staff.${Date.now()}@cfms.local`, roleCode: 'staff', organizationId: organization.id },
      'Password123'
    );

    const loginAdmin = await request(app).post('/api/auth/login').send({ email: admin.email, password: 'Password123' });
    adminToken = loginAdmin.body.data.token;

    const loginStaff = await request(app).post('/api/auth/login').send({ email: staff.email, password: 'Password123' });
    staffToken = loginStaff.body.data.token;

    governorateId = getSeedGovernorateId();
    const district = await prisma.districts.findFirst({ where: { governorate_id: governorateId, name_en: 'Yarim' } });
    districtId = district.id;

    // Create a complaint via public API to obtain a real complaint ID.
    const res = await request(app)
      .post(`/api/public/${organization.slug}/complaints`)
      .field('type', 'complaint')
      .field('governorateId', String(governorateId))
      .field('districtId', String(districtId))
      .field('category', 'service_quality')
      .field('description', 'وصف شكوى اختبار قائمة المعيّنين المؤهّلين')
      .field('consentGiven', 'true');
    expect(res.status).toBe(201);
    complaintId = res.body.data.id;
  });

  // ── Authorization ───────────────────────────────────────────────────────────

  it('returns 401 for an unauthenticated request', async () => {
    const res = await request(app).get(`/api/complaints/${complaintId}/assignable-users`);
    expect(res.status).toBe(401);
  });

  it('returns 403 when the actor has only complaints.view_own (no assign/transfer)', async () => {
    // staffToken carries complaints.view_own only.
    const res = await request(app)
      .get(`/api/complaints/${complaintId}/assignable-users`)
      .set('Authorization', `Bearer ${staffToken}`);
    expect(res.status).toBe(403);
  });

  // ── Tenant scope ─────────────────────────────────────────────────────────────

  it('returns 404 when complaint ID belongs to a different organization', async () => {
    // Create a complaint in a separate org and try to access it using adminToken from the original org.
    const otherOrg = await createOrganization({ legalName: 'مؤسسة أخرى', slug: `assignable-other-${Date.now()}` });
    const otherRes = await request(app)
      .post(`/api/public/${otherOrg.slug}/complaints`)
      .field('type', 'complaint')
      .field('governorateId', String(governorateId))
      .field('districtId', String(districtId))
      .field('category', 'service_quality')
      .field('description', 'وصف شكوى مؤسسة أخرى لاختبار العزل')
      .field('consentGiven', 'true');
    expect(otherRes.status).toBe(201);
    const otherComplaintId = otherRes.body.data.id;

    // adminToken is scoped to `organization`; accessing the other org's complaint must fail.
    const res = await request(app)
      .get(`/api/complaints/${otherComplaintId}/assignable-users`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(404);
  });

  // ── Input validation ─────────────────────────────────────────────────────────

  it('returns 422 when organizationNodeId is not a positive integer', async () => {
    const res = await request(app)
      .get(`/api/complaints/${complaintId}/assignable-users?organizationNodeId=abc`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(422);
  });

  it('returns 422 when the complaint id param is not a positive integer', async () => {
    const res = await request(app)
      .get('/api/complaints/not-an-id/assignable-users')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(422);
  });

  // ── Successful response ──────────────────────────────────────────────────────

  it('returns 200 with paginated user list for an authorized admin', async () => {
    const res = await request(app)
      .get(`/api/complaints/${complaintId}/assignable-users`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.pagination).toMatchObject({
      page: expect.any(Number),
      limit: expect.any(Number),
      total: expect.any(Number),
      totalPages: expect.any(Number),
    });
    expect(res.body.pagination.total).toBeGreaterThanOrEqual(1);
    // Every returned user must have the expected shape.
    for (const user of res.body.data) {
      expect(user).toMatchObject({ id: expect.any(Number), fullName: expect.any(String), email: expect.any(String) });
    }
  });

  it('narrows results when search is provided', async () => {
    // Create a user with a distinctive name so search can be verified.
    await createUserWithRole(
      { fullName: 'مستخدم_مميز_للبحث', email: `search.target.${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: organization.id },
      'Password123'
    );

    const res = await request(app)
      .get(`/api/complaints/${complaintId}/assignable-users?search=مميز_للبحث`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThanOrEqual(1);
    expect(res.body.data.some((u) => u.fullName.includes('مميز_للبحث'))).toBe(true);
  });

  it('respects limit and page pagination parameters', async () => {
    const res = await request(app)
      .get(`/api/complaints/${complaintId}/assignable-users?limit=1&page=1`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeLessThanOrEqual(1);
    expect(res.body.pagination.limit).toBe(1);
    expect(res.body.pagination.page).toBe(1);
  });
});
