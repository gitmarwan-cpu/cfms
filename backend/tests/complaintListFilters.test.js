'use strict';

require('./setup');
const request = require('supertest');
const { default: app } = require('../src/app');
const { createUserWithRole, createOrganization, prisma } = require('./setup');

describe('Complaint list operational filters', () => {
  let organization;
  let foreignOrganization;
  let admin;
  let token;
  let districtId;
  let complaintReference;
  let proposalReference;
  let foreignReference;

  beforeAll(async () => {
    organization = await createOrganization({ legalName: 'مؤسسة فلاتر الصندوق', slug: `list-filters-${Date.now()}` });
    foreignOrganization = await createOrganization({ legalName: 'مؤسسة أخرى للفلاتر', slug: `list-filters-foreign-${Date.now()}` });
    ({ user: admin } = await createUserWithRole({
      fullName: 'مدير فلاتر الصندوق',
      email: `list.filters.${Date.now()}@cfms.local`,
      roleCode: 'admin',
      organizationId: organization.id,
    }));
    const login = await request(app).post('/api/auth/login').send({ email: admin.email, password: 'Password123' });
    token = login.body.data.token;
    districtId = (await prisma.districts.findFirst({ where: { governorate_id: organization.governorate_id } })).id;

    const complaint = await request(app)
      .post(`/api/public/${organization.slug}/complaints`)
      .field('type', 'complaint')
      .field('isAnonymous', 'false')
      .field('fullName', 'مستفيد البحث الخادمي')
      .field('phone', '777000111')
      .field('governorateId', String(organization.governorate_id))
      .field('districtId', String(districtId))
      .field('category', 'service_quality')
      .field('priority', 'high')
      .field('description', 'نص فريد لاختبار البحث الخادمي في صندوق الشكاوى')
      .field('consentGiven', 'true');
    expect(complaint.status).toBe(201);
    complaintReference = complaint.body.data.referenceCode;

    const proposal = await request(app)
      .post(`/api/public/${organization.slug}/complaints`)
      .field('type', 'proposal')
      .field('isAnonymous', 'true')
      .field('governorateId', String(organization.governorate_id))
      .field('districtId', String(districtId))
      .field('category', 'suggestion')
      .field('priority', 'low')
      .field('description', 'اقتراح فريد لاختبار فلتر النوع والأولوية')
      .field('consentGiven', 'true');
    expect(proposal.status).toBe(201);
    proposalReference = proposal.body.data.referenceCode;

    const foreign = await request(app)
      .post(`/api/public/${foreignOrganization.slug}/complaints`)
      .field('type', 'complaint')
      .field('isAnonymous', 'true')
      .field('governorateId', String(foreignOrganization.governorate_id))
      .field('districtId', String(districtId))
      .field('category', 'service_quality')
      .field('description', 'سجل مؤسسة أخرى يجب ألا يظهر في صندوق المؤسسة الحالية')
      .field('consentGiven', 'true');
    expect(foreign.status).toBe(201);
    foreignReference = foreign.body.data.referenceCode;

    await prisma.complaints.update({
      where: { reference_code: complaintReference },
      data: {
        assigned_to_user_id: admin.id,
        sla_status: 'overdue',
        escalation_level: 1,
        write_date: new Date(),
      },
    });
  });

  it('يطبق البحث الخادمي على جميع النتائج لا على الصفحة الحالية فقط', async () => {
    const response = await request(app)
      .get('/api/complaints?search=البحث الخادمي')
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(response.body.data.map((item) => item.referenceCode)).toEqual([complaintReference]);
  });

  it('يطبق فلاتر النوع والأولوية وحالة SLA والتعيين معاً', async () => {
    const proposalResponse = await request(app)
      .get('/api/complaints?type=proposal&priority=low&assignment=unassigned')
      .set('Authorization', `Bearer ${token}`);
    expect(proposalResponse.status).toBe(200);
    expect(proposalResponse.body.data.map((item) => item.referenceCode)).toEqual([proposalReference]);

    const mineResponse = await request(app)
      .get('/api/complaints?slaStatus=overdue&assignment=mine')
      .set('Authorization', `Bearer ${token}`);
    expect(mineResponse.status).toBe(200);
    expect(mineResponse.body.data.map((item) => item.referenceCode)).toEqual([complaintReference]);
  });

  it('يرفض قيمة أولوية غير موجودة ويحافظ على نطاق المؤسسة', async () => {
    const invalid = await request(app)
      .get('/api/complaints?priority=not-a-real-priority')
      .set('Authorization', `Bearer ${token}`);
    expect(invalid.status).toBe(422);

    const list = await request(app)
      .get('/api/complaints')
      .set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    expect(list.body.data.map((item) => item.referenceCode)).not.toContain(foreignReference);
  });
});
