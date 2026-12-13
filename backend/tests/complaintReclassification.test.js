'use strict';

require('./setup');
const complaintService = require('../src/services/complaintService.ts');
const slaService = require('../src/services/slaService.ts');
const { runWithRlsContext } = require('../src/utils/rlsContext.ts');
const { prisma, createUserWithRole, createOrganization, getSeedGovernorateId } = require('./setup');
const request = require('supertest');
const { default: app } = require('../src/app');

describe('Complaint reclassification (P0-1 C)', () => {
  let organization;
  let actor;
  let districtId;
  let categoryServiceQuality;
  let categoryStaffBehavior;
  let categoryCorruption;
  let priorityMedium;
  let priorityHigh;
  let channelWebsite;
  let apiToken;

  const asTenant = (fn) => runWithRlsContext(
    { mode: 'tenant', organizationId: organization.id },
    fn
  );

  const actorScope = () => ({
    userId: actor.user.id,
    tenantId: organization.id,
    grants: [{ code: 'complaints.reclassify', orgUnitId: null }],
  });

  const assignmentScope = () => ({
    userId: actor.user.id,
    tenantId: organization.id,
    grants: [{ code: 'complaints.assign', orgUnitId: null }],
  });

  const escalationScope = () => ({
    userId: actor.user.id,
    tenantId: organization.id,
    grants: [{ code: 'complaints.escalate', orgUnitId: null }],
  });

  const makeComplaint = async (overrides = {}) => asTenant(async () => {
    const created = await complaintService.createComplaint(
      organization.id,
      {
        type: 'complaint',
        isAnonymous: true,
        governorateId: getSeedGovernorateId(),
        districtId,
        category: 'service_quality',
        priority: 'medium',
        channel: 'website',
        description: 'وصف تجريبي كافٍ لاختبار إعادة تصنيف الشكوى',
        consentGiven: true,
        ...overrides,
      },
      undefined,
      actor.user.id
    );
    return prisma.complaints.findUnique({ where: { id: created.complaint.id } });
  });

  beforeAll(async () => {
    organization = await createOrganization({ legalName: 'مؤسسة اختبار إعادة التصنيف' });
    actor = await createUserWithRole({
      fullName: 'مراجع إعادة التصنيف',
      email: `reclassification-${Date.now()}@test.local`,
      roleCode: 'admin',
      organizationId: organization.id,
    });
    const login = await request(app).post('/api/auth/login').send({ email: actor.user.email, password: 'Password123' });
    apiToken = login.body.data.token;
    const district = await prisma.districts.findFirst({ where: { governorate_id: getSeedGovernorateId() } });
    districtId = district.id;
    const item = async (key, code) => prisma.reference_list_items.findFirst({
      where: { code, reference_lists: { key, organization_id: null } },
    });
    categoryServiceQuality = await item('complaint_category', 'service_quality');
    categoryStaffBehavior = await item('complaint_category', 'staff_behavior');
    categoryCorruption = await item('complaint_category', 'corruption_fraud');
    priorityMedium = await item('priority', 'medium');
    priorityHigh = await item('priority', 'high');
    channelWebsite = await item('channel', 'website');

    await asTenant(() => prisma.sla_rules.createMany({
      data: [
        {
          organization_id: organization.id,
          name: 'Service quality medium',
          complaint_type: 'complaint',
          category_item_id: categoryServiceQuality.id,
          priority_item_id: priorityMedium.id,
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
          name: 'Staff behavior medium',
          complaint_type: 'complaint',
          category_item_id: categoryStaffBehavior.id,
          priority_item_id: priorityMedium.id,
          first_response_hours: 1,
          resolution_hours: 4,
          escalation_interval_hours: 1,
          max_escalation_level: 3,
          is_active: true,
          create_date: new Date(),
          write_date: new Date(),
        },
        {
          organization_id: organization.id,
          name: 'Service quality without priority',
          complaint_type: 'complaint',
          category_item_id: categoryServiceQuality.id,
          priority_item_id: null,
          first_response_hours: 3,
          resolution_hours: 12,
          escalation_interval_hours: 3,
          max_escalation_level: 3,
          is_active: true,
          create_date: new Date(),
          write_date: new Date(),
        },
      ],
    }));
  });

  it('reclassifies atomically, recalculates from create_date, preserves evidence, and writes one audit/history row', async () => asTenant(async () => {
    const complaint = await makeComplaint();
    const firstRespondedAt = new Date(Date.now() - 60 * 60 * 1000);
    const lastEscalatedAt = new Date(Date.now() - 30 * 60 * 1000);
    await prisma.complaints.update({
      where: { id: complaint.id },
      data: {
        sla_first_responded_at: firstRespondedAt,
        escalation_level: 2,
        last_escalated_at: lastEscalatedAt,
        write_date: new Date(),
      },
    });
    const beforeAudit = await prisma.audit_logs.count({ where: { entity_type: 'complaint', entity_id: complaint.id, action: 'complaint.reclassified' } });

    const result = await complaintService.reclassifyComplaint(
      organization.id,
      complaint.id,
      { category: 'staff_behavior' },
      actor.user.id,
      actorScope()
    );
    const updated = await prisma.complaints.findUnique({ where: { id: complaint.id } });
    const history = await prisma.complaint_sla_history.findMany({ where: { complaint_id: complaint.id } });
    const afterAudit = await prisma.audit_logs.count({ where: { entity_type: 'complaint', entity_id: complaint.id, action: 'complaint.reclassified' } });

    expect(result.category).toBe('staff_behavior');
    expect(updated.priority_item_id).toBe(priorityMedium.id);
    expect(updated.sla_rule_id).not.toBe(complaint.sla_rule_id);
    expect(updated.sla_first_responded_at.getTime()).toBe(firstRespondedAt.getTime());
    expect(updated.escalation_level).toBe(2);
    expect(updated.last_escalated_at.getTime()).toBe(lastEscalatedAt.getTime());
    expect(updated.sla_due_at.getTime()).toBe(complaint.create_date.getTime() + 4 * 60 * 60 * 1000);
    expect(history).toHaveLength(1);
    expect(history[0].previous_category_code).toBe('service_quality');
    expect(history[0].new_category_code).toBe('staff_behavior');
    expect(history[0].actual_first_response_at.getTime()).toBe(firstRespondedAt.getTime());
    expect(history[0].previous_first_response_outcome).toBe('met');
    expect(history[0].new_first_response_outcome).toBe('not_recomputed');
    expect(history[0].previous_resolution_outcome).toBe('pending');
    expect(history[0].new_resolution_outcome).toBe('pending');
    expect(afterAudit - beforeAudit).toBe(1);
  }));

  it('stores pending and breached outcomes from the same original cycle without fabricating timestamps', async () => asTenant(async () => {
    const complaint = await makeComplaint();
    const cycleStart = new Date(Date.now() - 6 * 60 * 60 * 1000);
    await prisma.complaints.update({
      where: { id: complaint.id },
      data: {
        create_date: cycleStart,
        sla_first_response_due_at: new Date(cycleStart.getTime() + 8 * 60 * 60 * 1000),
        sla_due_at: new Date(cycleStart.getTime() + 10 * 60 * 60 * 1000),
        write_date: new Date(),
      },
    });

    await complaintService.reclassifyComplaint(
      organization.id,
      complaint.id,
      { category: 'staff_behavior' },
      actor.user.id,
      actorScope()
    );
    const history = await prisma.complaint_sla_history.findFirst({ where: { complaint_id: complaint.id } });

    expect(history.previous_first_response_outcome).toBe('pending');
    expect(history.new_first_response_outcome).toBe('breached');
    expect(history.previous_resolution_outcome).toBe('pending');
    expect(history.new_resolution_outcome).toBe('breached');
    expect(history.actual_first_response_at).toBeNull();
    expect(history.actual_resolution_at).toBeNull();
  }));

  it('rejects a no-rule classification and final complaints without writing history', async () => asTenant(async () => {
    const complaint = await makeComplaint();
    await expect(
      complaintService.reclassifyComplaint(organization.id, complaint.id, { category: 'corruption_fraud' }, actor.user.id, actorScope())
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(await prisma.complaint_sla_history.count({ where: { complaint_id: complaint.id } })).toBe(0);

    await prisma.complaints.update({ where: { id: complaint.id }, data: { status: 'closed', write_date: new Date() } });
    await expect(
      complaintService.reclassifyComplaint(organization.id, complaint.id, { category: 'staff_behavior' }, actor.user.id, actorScope())
    ).rejects.toMatchObject({ statusCode: 409 });
  }));

  it('allows explicit priority clearing only when the final classification has an active SLA rule', async () => asTenant(async () => {
    const complaint = await makeComplaint();
    const result = await complaintService.reclassifyComplaint(
      organization.id,
      complaint.id,
      { priority: null },
      actor.user.id,
      actorScope()
    );
    const updated = await prisma.complaints.findUnique({ where: { id: complaint.id } });
    expect(result.priority).toBeNull();
    expect(updated.priority_item_id).toBeNull();
    expect(updated.sla_due_at.getTime()).toBe(complaint.create_date.getTime() + 12 * 60 * 60 * 1000);
  }));

  it('evaluates a resolved complaint against its actual resolved timestamp', async () => asTenant(async () => {
    const complaint = await makeComplaint();
    const cycleStart = new Date(Date.now() - 10 * 60 * 60 * 1000);
    const resolvedAt = new Date(Date.now() - 9 * 60 * 60 * 1000);
    await prisma.complaints.update({
      where: { id: complaint.id },
      data: { create_date: cycleStart, status: 'resolved', write_date: new Date() },
    });
    await prisma.complaint_status_history.create({
      data: { complaint_id: complaint.id, from_status: 'in_review', to_status: 'resolved', note: 'حل', created_at: resolvedAt },
    });
    const result = await complaintService.reclassifyComplaint(
      organization.id,
      complaint.id,
      { category: 'staff_behavior' },
      actor.user.id,
      actorScope()
    );
    expect(result.slaStatus).toBe('met');
    const history = await prisma.complaint_sla_history.findFirst({ where: { complaint_id: complaint.id } });
    expect(history.new_resolution_outcome).toBe('met');
    expect(history.actual_resolution_at.getTime()).toBe(resolvedAt.getTime());
  }));

  it('uses the earliest valid resolution timestamp when multiple resolution records exist', async () => asTenant(async () => {
    const complaint = await makeComplaint();
    const cycleStart = new Date(Date.now() - 10 * 60 * 60 * 1000);
    const earliestResolvedAt = new Date(Date.now() - 9 * 60 * 60 * 1000);
    const laterResolvedAt = new Date(Date.now() - 5 * 60 * 60 * 1000);

    await prisma.complaints.update({
      where: { id: complaint.id },
      data: { create_date: cycleStart, status: 'resolved', write_date: new Date() },
    });
    await prisma.complaint_status_history.createMany({
      data: [
        { complaint_id: complaint.id, from_status: 'in_review', to_status: 'resolved', note: 'الحل الأول', created_at: earliestResolvedAt },
        { complaint_id: complaint.id, from_status: 'in_review', to_status: 'resolved', note: 'الحل اللاحق', created_at: laterResolvedAt },
      ],
    });

    const result = await complaintService.reclassifyComplaint(
      organization.id,
      complaint.id,
      { category: 'staff_behavior' },
      actor.user.id,
      actorScope()
    );
    const history = await prisma.complaint_sla_history.findFirst({
      where: { complaint_id: complaint.id },
      orderBy: { recorded_at: 'desc' },
    });

    expect(result.slaStatus).toBe('met');
    expect(history.actual_resolution_at.getTime()).toBe(earliestResolvedAt.getTime());
    expect(history.actual_resolution_at.getTime()).not.toBe(laterResolvedAt.getTime());
    expect(history.new_resolution_outcome).toBe('met');
  }));

  it('rolls back the complaint update when SLA snapshot creation fails', async () => asTenant(async () => {
    const complaint = await makeComplaint();
    const before = await prisma.complaints.findUnique({ where: { id: complaint.id } });
    const beforeAudit = await prisma.audit_logs.count({
      where: { entity_type: 'complaint', entity_id: complaint.id, action: 'complaint.reclassified' },
    });
    const beforeHistory = await prisma.complaint_sla_history.count({ where: { complaint_id: complaint.id } });
    const originalTransaction = prisma.$transaction.bind(prisma);
    const transactionSpy = jest.spyOn(prisma, '$transaction').mockImplementationOnce(async (callback) => (
      originalTransaction((tx) => {
        const historyDelegate = tx.complaint_sla_history;
        const failingHistoryDelegate = new Proxy(historyDelegate, {
          get(target, property, receiver) {
            if (property === 'create') return async () => { throw new Error('synthetic SLA snapshot failure'); };
            return Reflect.get(target, property, receiver);
          },
        });
        const transactionProxy = new Proxy(tx, {
          get(target, property, receiver) {
            if (property === 'complaint_sla_history') return failingHistoryDelegate;
            return Reflect.get(target, property, receiver);
          },
        });
        return callback(transactionProxy);
      })
    ));

    try {
      await expect(
        complaintService.reclassifyComplaint(organization.id, complaint.id, { category: 'staff_behavior' }, actor.user.id, actorScope())
      ).rejects.toThrow('synthetic SLA snapshot failure');
    } finally {
      transactionSpy.mockRestore();
    }

    const after = await prisma.complaints.findUnique({ where: { id: complaint.id } });
    expect(after.category_item_id).toBe(before.category_item_id);
    expect(after.sla_rule_id).toBe(before.sla_rule_id);
    expect(after.write_date.getTime()).toBe(before.write_date.getTime());
    expect(await prisma.complaint_sla_history.count({ where: { complaint_id: complaint.id } })).toBe(beforeHistory);
    expect(await prisma.audit_logs.count({
      where: { entity_type: 'complaint', entity_id: complaint.id, action: 'complaint.reclassified' },
    })).toBe(beforeAudit);
  }));

  it('rejects physical deletion of a referenced SLA rule while allowing deactivation', async () => asTenant(async () => {
    const complaint = await makeComplaint();
    await complaintService.reclassifyComplaint(
      organization.id,
      complaint.id,
      { category: 'staff_behavior' },
      actor.user.id,
      actorScope()
    );
    const updated = await prisma.complaints.findUnique({ where: { id: complaint.id }, select: { sla_rule_id: true } });
    const referencedRuleId = updated.sla_rule_id;

    await prisma.complaints.update({
      where: { id: complaint.id },
      data: { sla_rule_id: null, write_date: new Date() },
    });

    await expect(prisma.sla_rules.delete({ where: { id: referencedRuleId } })).rejects.toThrow(
      /(?=[\s\S]*42501)(?=[\s\S]*permission denied for table sla_rules)/i
    );

    const deactivated = await prisma.sla_rules.update({
      where: { id: referencedRuleId },
      data: { is_active: false, write_date: new Date() },
    });
    expect(deactivated.is_active).toBe(false);
    await prisma.sla_rules.update({
      where: { id: referencedRuleId },
      data: { is_active: true, write_date: new Date() },
    });
  }));

  it('rejects a resolved complaint without resolution evidence without writing state, history, or audit', async () => asTenant(async () => {
    const complaint = await makeComplaint();
    await prisma.complaints.update({
      where: { id: complaint.id },
      data: { status: 'resolved', write_date: new Date() },
    });
    const beforeAudit = await prisma.audit_logs.count({
      where: { entity_type: 'complaint', entity_id: complaint.id, action: 'complaint.reclassified' },
    });

    await expect(
      complaintService.reclassifyComplaint(
        organization.id,
        complaint.id,
        { category: 'staff_behavior' },
        actor.user.id,
        actorScope()
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    const unchanged = await prisma.complaints.findUnique({ where: { id: complaint.id } });
    expect(unchanged.category_item_id).toBe(complaint.category_item_id);
    expect(await prisma.complaint_sla_history.count({ where: { complaint_id: complaint.id } })).toBe(0);
    expect(await prisma.audit_logs.count({
      where: { entity_type: 'complaint', entity_id: complaint.id, action: 'complaint.reclassified' },
    })).toBe(beforeAudit);
  }));

  it('enforces the dedicated permission and exact node scope', async () => {
    const complaint = await makeComplaint();
    await asTenant(() => expect(
      complaintService.reclassifyComplaint(organization.id, complaint.id, { priority: 'high' }, actor.user.id, {
        userId: actor.user.id,
        tenantId: organization.id,
        grants: [{ code: 'complaints.assign', orgUnitId: null }],
      })
    ).rejects.toMatchObject({ statusCode: 404 }));

    const node = await createOrganization({ legalName: 'عقدة اختبار التصنيف', parent_id: organization.id });
    await asTenant(async () => {
      await prisma.complaints.update({ where: { id: complaint.id }, data: { assigned_to_organization_id: node.id, write_date: new Date() } });
      await expect(
        complaintService.reclassifyComplaint(organization.id, complaint.id, { priority: 'high' }, actor.user.id, {
          userId: actor.user.id,
          tenantId: organization.id,
          grants: [{ code: 'complaints.reclassify', orgUnitId: node.id + 1 }],
        })
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  it('exposes the scoped HTTP contract and rejects unknown fields before mutation', async () => {
    const complaint = await makeComplaint();
    const invalid = await request(app)
      .patch(`/api/complaints/${complaint.id}/reclassification`)
      .set('Authorization', `Bearer ${apiToken}`)
      .set('X-Organization-Id', String(organization.id))
      .send({ category: 'staff_behavior', note: 'must not be accepted' });
    expect(invalid.status).toBe(422);

    const success = await request(app)
      .patch(`/api/complaints/${complaint.id}/reclassification`)
      .set('Authorization', `Bearer ${apiToken}`)
      .set('X-Organization-Id', String(organization.id))
      .send({ category: 'staff_behavior' });
    expect(success.status).toBe(200);
    expect(success.body.data.category).toBe('staff_behavior');
  });

  it('rejects a stale concurrent reclassification with 409 and one history row', async () => asTenant(async () => {
    const complaint = await makeComplaint();
    const attempts = await Promise.allSettled([
      complaintService.reclassifyComplaint(organization.id, complaint.id, { category: 'staff_behavior' }, actor.user.id, actorScope()),
      complaintService.reclassifyComplaint(organization.id, complaint.id, { category: 'staff_behavior' }, actor.user.id, actorScope()),
    ]);
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    const rejected = attempts.find((attempt) => attempt.status === 'rejected');
    expect(rejected.reason.statusCode).toBe(409);
    expect(await prisma.complaint_sla_history.count({ where: { complaint_id: complaint.id } })).toBe(1);
  }));

  it('prevents a stale manual escalation from writing after reclassification', async () => asTenant(async () => {
    const complaint = await makeComplaint();
    const attempts = await Promise.allSettled([
      complaintService.reclassifyComplaint(organization.id, complaint.id, { category: 'staff_behavior' }, actor.user.id, actorScope()),
      slaService.escalateComplaint(organization.id, complaint.id, {}, actor.user.id, escalationScope()),
    ]);

    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    const updated = await prisma.complaints.findUnique({ where: { id: complaint.id } });
    const historyCount = await prisma.complaint_sla_history.count({ where: { complaint_id: complaint.id } });
    const escalationCount = await prisma.complaint_escalation_events.count({ where: { complaint_id: complaint.id } });
    if (attempts[0].status === 'fulfilled') {
      expect(updated.category_item_id).toBe(categoryStaffBehavior.id);
      expect(historyCount).toBe(1);
      expect(escalationCount).toBe(0);
    } else {
      expect(updated.category_item_id).toBe(categoryServiceQuality.id);
      expect(historyCount).toBe(0);
      expect(escalationCount).toBe(1);
    }
  }));

  it('prevents a stale organization SLA evaluation from writing after reclassification', async () => asTenant(async () => {
    const complaint = await makeComplaint();
    const now = new Date();
    await prisma.complaints.update({
      where: { id: complaint.id },
      data: {
        sla_due_at: new Date(now.getTime() - 4 * 60 * 60 * 1000),
        write_date: new Date(),
      },
    });
    const attempts = await Promise.allSettled([
      complaintService.reclassifyComplaint(organization.id, complaint.id, { category: 'staff_behavior' }, actor.user.id, actorScope()),
      slaService.evaluateOrganizationSla(organization.id, { now, actorUserId: actor.user.id }),
    ]);

    const updated = await prisma.complaints.findUnique({ where: { id: complaint.id } });
    const historyCount = await prisma.complaint_sla_history.count({ where: { complaint_id: complaint.id } });
    const escalationCount = await prisma.complaint_escalation_events.count({ where: { complaint_id: complaint.id } });
    if (updated.category_item_id === categoryStaffBehavior.id) {
      expect(updated.category_item_id).toBe(categoryStaffBehavior.id);
      expect(historyCount).toBe(1);
      expect(escalationCount).toBe(0);
    } else {
      expect(updated.category_item_id).toBe(categoryServiceQuality.id);
      expect(historyCount).toBe(0);
      expect(escalationCount).toBe(1);
      expect(updated.sla_rule_id).toBe(complaint.sla_rule_id);
    }
  }));

  it('prevents a stale status transition from invalidating reclassification SLA state', async () => asTenant(async () => {
    const complaint = await makeComplaint();
    const attempts = await Promise.allSettled([
      complaintService.reclassifyComplaint(organization.id, complaint.id, { category: 'staff_behavior' }, actor.user.id, actorScope()),
      complaintService.updateComplaintStatus(organization.id, complaint.id, 'in_review', null, actor.user.id, assignmentScope()),
    ]);

    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    const updated = await prisma.complaints.findUnique({ where: { id: complaint.id } });
    const historyCount = await prisma.complaint_sla_history.count({ where: { complaint_id: complaint.id } });
    if (attempts[0].status === 'fulfilled') {
      expect(updated.category_item_id).toBe(categoryStaffBehavior.id);
      expect(updated.status).toBe('new');
      expect(historyCount).toBe(1);
    } else {
      expect(updated.category_item_id).toBe(categoryServiceQuality.id);
      expect(updated.status).toBe('in_review');
      expect(historyCount).toBe(0);
    }
  }));
});
