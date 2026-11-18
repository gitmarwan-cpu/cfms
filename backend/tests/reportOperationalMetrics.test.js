'use strict';

require('./setup');

const request = require('supertest');
const { default: app } = require('../src/app');
const { createUserWithRole, createOrganization, prisma } = require('./setup');

describe('GET /api/reports/complaints — operational metrics', () => {
  let organization;
  let admin;
  let adminToken;
  let districtId;
  let complaintId;
  let proposalId;
  let openComplaintId;

  const createComplaint = async ({ type, priority, description }) => {
    const response = await request(app)
      .post(`/api/public/${organization.slug}/complaints`)
      .field('type', type)
      .field('isAnonymous', 'true')
      .field('governorateId', String(organization.governorate_id))
      .field('districtId', String(districtId))
      .field('category', type === 'proposal' ? 'suggestion' : 'service_quality')
      .field('priority', priority)
      .field('description', description)
      .field('consentGiven', 'true');
    expect(response.status).toBe(201);
    return response.body.data.id;
  };

  beforeAll(async () => {
    organization = await createOrganization({ legalName: 'مؤسسة مؤشرات التقارير', slug: `report-metrics-${Date.now()}` });
    ({ user: admin } = await createUserWithRole({
      fullName: 'مدير مؤشرات التقارير',
      email: `report.metrics.${Date.now()}@cfms.local`,
      roleCode: 'admin',
      organizationId: organization.id,
    }));
    const login = await request(app).post('/api/auth/login').send({ email: admin.email, password: 'Password123' });
    adminToken = login.body.data.token;
    districtId = (await prisma.districts.findFirst({ where: { governorate_id: organization.governorate_id } })).id;

    complaintId = await createComplaint({
      type: 'complaint',
      priority: 'high',
      description: 'شكوى لاختبار مؤشرات التأخر والتصعيد والاستجابة الأولى',
    });
    proposalId = await createComplaint({
      type: 'proposal',
      priority: 'low',
      description: 'مقترح لاختبار زمن الحل والالتزام بمهلة SLA',
    });
    openComplaintId = await createComplaint({
      type: 'complaint',
      priority: 'medium',
      description: 'شكوى مفتوحة بلا استجابة لاختبار القيم غير المقاسة',
    });

    const complaintCreatedAt = new Date('2026-11-01T00:00:00.000Z');
    const proposalCreatedAt = new Date('2026-11-02T00:00:00.000Z');
    const openCreatedAt = new Date('2026-11-03T00:00:00.000Z');
    await prisma.complaints.update({
      where: { id: complaintId },
      data: {
        create_date: complaintCreatedAt,
        write_date: new Date('2026-11-01T02:00:00.000Z'),
        status: 'in_review',
        sla_first_responded_at: new Date('2026-11-01T02:00:00.000Z'),
        sla_due_at: new Date('2026-11-01T01:00:00.000Z'),
        sla_status: 'overdue',
        escalation_level: 1,
      },
    });
    await prisma.complaints.update({
      where: { id: proposalId },
      data: {
        create_date: proposalCreatedAt,
        write_date: new Date('2026-11-02T01:00:00.000Z'),
        status: 'resolved',
        sla_first_responded_at: new Date('2026-11-02T00:30:00.000Z'),
        sla_due_at: new Date('2026-11-02T03:00:00.000Z'),
        sla_status: 'met',
      },
    });
    await prisma.complaints.update({
      where: { id: openComplaintId },
      data: {
        create_date: openCreatedAt,
        write_date: openCreatedAt,
        status: 'new',
        sla_status: 'on_track',
      },
    });

    await prisma.complaint_status_history.createMany({
      data: [
        {
          complaint_id: complaintId,
          from_status: 'new',
          to_status: 'in_review',
          note: 'بدء المراجعة للاختبار',
          changed_by_user_id: admin.id,
          created_at: new Date('2026-11-01T02:00:00.000Z'),
        },
        {
          complaint_id: proposalId,
          from_status: 'new',
          to_status: 'resolved',
          note: 'تم الحل للاختبار',
          changed_by_user_id: admin.id,
          created_at: new Date('2026-11-02T01:00:00.000Z'),
        },
      ],
    });
  });

  it('يحسب مؤشرات التشغيل من السجلات الفعلية ويُرجع التفصيلات', async () => {
    const response = await request(app)
      .get('/api/reports/complaints?from=2026-11-01&to=2026-11-30')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(response.status).toBe(200);
    expect(response.body.data.summary).toMatchObject({
      total: 3,
      open: 2,
      overdue: 1,
      escalated: 1,
      averageFirstResponseMinutes: 75,
      averageResolutionMinutes: 60,
      firstResponseMeasured: 2,
      resolutionMeasured: 1,
      slaEvaluated: 1,
      slaMet: 1,
      slaComplianceRate: 100,
    });
    expect(response.body.data.byType).toEqual(expect.arrayContaining([
      { type: 'complaint', total: 2 },
      { type: 'proposal', total: 1 },
    ]));
    expect(response.body.data.byPriority).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'high', total: 1 }),
      expect.objectContaining({ code: 'low', total: 1 }),
    ]));
  });

  it('يطبق مرشح الوحدة التنظيمية ضمن المؤسسة الحالية فقط', async () => {
    const typeResponse = await request(app)
      .post('/api/org-structure/unit-types')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ code: `report_node_${Date.now()}`, nameAr: 'وحدة التقارير', hierarchyLevel: 1 });
    expect(typeResponse.status).toBe(201);
    const nodeResponse = await request(app)
      .post('/api/organization/nodes')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'وحدة التقارير التشغيلية', orgUnitTypeId: typeResponse.body.data.id });
    expect(nodeResponse.status).toBe(201);
    const nodeId = nodeResponse.body.data.id;

    await prisma.complaints.update({
      where: { id: complaintId },
      data: { assigned_to_organization_id: nodeId },
    });

    const response = await request(app)
      .get(`/api/reports/complaints?organizationNodeId=${nodeId}`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(response.status).toBe(200);
    expect(response.body.data.period.organizationNodeId).toBe(nodeId);
    expect(response.body.data.summary.total).toBe(1);
    expect(response.body.data.summary.overdue).toBe(1);
  });
});
