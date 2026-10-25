'use strict';

require('./setup');

const request = require('supertest');
const { default: app } = require('../src/app');
const { createUserWithRole, createOrganization } = require('./setup');

describe('GET /api/reports/complaints — date validation via HTTP middleware', () => {
  let adminToken;

  beforeAll(async () => {
    const org = await createOrganization({ legalName: 'مؤسسة التقارير', slug: `report-date-org-${Date.now()}` });
    const { user: admin } = await createUserWithRole(
      { fullName: 'مدير التقارير', email: `report.date.admin.${Date.now()}@cfms.local`, roleCode: 'admin', organizationId: org.id },
      'Password123'
    );
    const login = await request(app).post('/api/auth/login').send({ email: admin.email, password: 'Password123' });
    adminToken = login.body.data.token;
  });

  // ── Invalid date format ──────────────────────────────────────────────────────

  it('returns 422 when from is a phantom calendar date (2026-02-30)', async () => {
    const res = await request(app)
      .get('/api/reports/complaints?from=2026-02-30')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(422);
  });

  it('returns 422 when from is a non-date string', async () => {
    const res = await request(app)
      .get('/api/reports/complaints?from=abc')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(422);
  });

  it('returns 422 when to is a phantom calendar date (2026-04-31)', async () => {
    const res = await request(app)
      .get('/api/reports/complaints?to=2026-04-31')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(422);
  });

  it('returns 422 when to is not in YYYY-MM-DD format', async () => {
    const res = await request(app)
      .get('/api/reports/complaints?to=31-10-2026')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(422);
  });

  // ── Invalid range ────────────────────────────────────────────────────────────

  it('returns 422 when from is after to (reversed range)', async () => {
    const res = await request(app)
      .get('/api/reports/complaints?from=2026-10-20&to=2026-10-19')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(422);
  });

  it('returns 422 when from equals to minus one day (strict greater-than)', async () => {
    // from > to: 2026-12-02 > 2026-12-01
    const res = await request(app)
      .get('/api/reports/complaints?from=2026-12-02&to=2026-12-01')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(422);
  });

  // ── Valid inputs ─────────────────────────────────────────────────────────────

  it('returns 200 with expected shape for a valid date range', async () => {
    const res = await request(app)
      .get('/api/reports/complaints?from=2026-01-01&to=2026-12-31')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({
      summary: expect.any(Object),
      byStatus: expect.any(Array),
      byCategory: expect.any(Array),
      byMonth: expect.any(Array),
    });
  });

  it('returns 200 when only from is supplied (to is optional)', async () => {
    const res = await request(app)
      .get('/api/reports/complaints?from=2026-01-01')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('returns 200 when only to is supplied (from is optional)', async () => {
    const res = await request(app)
      .get('/api/reports/complaints?to=2026-12-31')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('returns 200 with no date params (unfiltered summary)', async () => {
    const res = await request(app)
      .get('/api/reports/complaints')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('returns 200 when from equals to (single-day range is valid)', async () => {
    const res = await request(app)
      .get('/api/reports/complaints?from=2026-06-15&to=2026-06-15')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});
