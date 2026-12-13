'use strict';

// PostgreSQL-only integration coverage for WP-4.1.1.
// This file intentionally requires the normal database setup and must not be
// included in read-only/unit verification runs.
const {
  prisma,
  createUserWithRole,
  createOrganization,
  getSeedGovernorateId,
} = require('./setup');
const complaintService = require('../src/services/complaintService.ts');
const auditService = require('../src/services/auditService.ts');
const communicationService = require('../src/services/complaintCommunicationService.ts');
const { runWithRlsContext } = require('../src/utils/rlsContext.ts');

const asTenant = (organizationId, userId, fn) => runWithRlsContext(
  { mode: 'tenant', organizationId, ...(userId ? { userId } : {}) },
  fn
);

const scopeFor = (userId, tenantId) => ({
  userId,
  tenantId,
  grants: [{ code: 'complaints.assign', orgUnitId: null }],
});

const makeFixture = async (suffix, organization = null) => {
  const targetOrganization = organization || await createOrganization({
    legalName: `Communication integration ${suffix}`,
    shortName: 'Communication IT',
  });
  const user = await createUserWithRole({
    fullName: `Communication tester ${suffix}`,
    email: `communication-${suffix}-${Date.now()}@cfms.local`,
    organizationId: targetOrganization.id,
  });
  const governorateId = getSeedGovernorateId();
  const district = await prisma.districts.findFirst({ where: { governorate_id: governorateId } });
  const { complaint } = await asTenant(targetOrganization.id, user.user.id, () => complaintService.createComplaint(
    targetOrganization.id,
    {
      type: 'complaint',
      isAnonymous: true,
      governorateId,
      districtId: district.id,
      category: 'service_quality',
      channel: 'website',
      priority: 'normal',
      description: `Integration complaint ${suffix} with enough detail`,
      consentGiven: true,
    },
    [],
    user.user.id,
  ));
  return { organization: targetOrganization, user, complaint };
};

const auditRowsFor = (organizationId, complaintId) => asTenant(organizationId, null, () => prisma.audit_logs.findMany({
  where: {
    organization_id: organizationId,
    entity_type: 'complaint',
    entity_id: complaintId,
    action: communicationService.COMMUNICATION_OUTCOME_AUDIT_ACTION,
  },
  orderBy: { id: 'asc' },
}));

describe('communication outcome idempotency on PostgreSQL', () => {
  it('collapses concurrent same-key same-payload requests to one outcome and one audit event', async () => {
    const fixture = await makeFixture(`same-${Date.now()}`);
    const key = `pg-same-${fixture.complaint.id}`;
    const scope = scopeFor(fixture.user.user.id, fixture.organization.id);

    const results = await asTenant(fixture.organization.id, fixture.user.user.id, () => Promise.all([
      communicationService.createCommunicationOutcome(fixture.organization.id, fixture.complaint.id, 'phone', 'no_answer', 'لم يجب', scope, key),
      communicationService.createCommunicationOutcome(fixture.organization.id, fixture.complaint.id, 'phone', 'no_answer', 'لم يجب', scope, key),
    ]));

    expect(results.filter((result) => result.duplicate === false)).toHaveLength(1);
    expect(results.filter((result) => result.duplicate === true)).toHaveLength(1);
    expect(await asTenant(fixture.organization.id, null, () => prisma.complaint_communication_outcomes.count({ where: { organization_id: fixture.organization.id, complaint_id: fixture.complaint.id, idempotency_key: key } }))).toBe(1);
    expect(await auditRowsFor(fixture.organization.id, fixture.complaint.id)).toHaveLength(1);
  });

  it('rejects concurrent same-key different-payload requests without a second audit event', async () => {
    const fixture = await makeFixture(`different-${Date.now()}`);
    const key = `pg-different-${fixture.complaint.id}`;
    const scope = scopeFor(fixture.user.user.id, fixture.organization.id);

    const results = await asTenant(fixture.organization.id, fixture.user.user.id, () => Promise.allSettled([
      communicationService.createCommunicationOutcome(fixture.organization.id, fixture.complaint.id, 'phone', 'no_answer', 'لم يجب', scope, key),
      communicationService.createCommunicationOutcome(fixture.organization.id, fixture.complaint.id, 'email', 'contact_successful', 'تم الرد', scope, key),
    ]));

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected' && result.reason?.statusCode === 409)).toHaveLength(1);
    expect(await asTenant(fixture.organization.id, null, () => prisma.complaint_communication_outcomes.count({ where: { organization_id: fixture.organization.id, complaint_id: fixture.complaint.id, idempotency_key: key } }))).toBe(1);
    expect(await auditRowsFor(fixture.organization.id, fixture.complaint.id)).toHaveLength(1);
  });

  it('scopes the same key independently by actor and organization', async () => {
    const fixture = await makeFixture(`actor-${Date.now()}`);
    const secondUser = await createUserWithRole({
      fullName: `Communication second actor ${Date.now()}`,
      email: `communication-second-${Date.now()}@cfms.local`,
      organizationId: fixture.organization.id,
    });
    const key = `pg-scope-${fixture.complaint.id}`;

    await asTenant(fixture.organization.id, fixture.user.user.id, () =>
      communicationService.createCommunicationOutcome(fixture.organization.id, fixture.complaint.id, 'phone', 'no_answer', null, scopeFor(fixture.user.user.id, fixture.organization.id), key)
    );
    await asTenant(fixture.organization.id, secondUser.user.id, () =>
      communicationService.createCommunicationOutcome(fixture.organization.id, fixture.complaint.id, 'email', 'no_answer', null, scopeFor(secondUser.user.id, fixture.organization.id), key)
    );

    const secondOrganization = await createOrganization({ legalName: `Communication second org ${Date.now()}` });
    const secondFixture = await makeFixture(`org-${Date.now()}`, secondOrganization);
    await asTenant(secondOrganization.id, secondFixture.user.user.id, () =>
      communicationService.createCommunicationOutcome(secondOrganization.id, secondFixture.complaint.id, 'phone', 'no_answer', null, scopeFor(secondFixture.user.user.id, secondOrganization.id), key)
    );

    expect(await asTenant(fixture.organization.id, null, () => prisma.complaint_communication_outcomes.count({ where: { complaint_id: fixture.complaint.id, idempotency_key: key } }))).toBe(2);
    expect(await asTenant(secondOrganization.id, null, () => prisma.complaint_communication_outcomes.count({ where: { complaint_id: secondFixture.complaint.id, idempotency_key: key } }))).toBe(1);
  });

  it('rolls back the outcome when audit creation fails', async () => {
    const fixture = await makeFixture(`rollback-${Date.now()}`);
    const key = `pg-rollback-${fixture.complaint.id}`;
    const scope = scopeFor(fixture.user.user.id, fixture.organization.id);
    const auditSpy = jest.spyOn(auditService, 'recordAuditEvent').mockRejectedValueOnce(new Error('forced audit failure'));

    try {
      await expect(asTenant(fixture.organization.id, fixture.user.user.id, () =>
        communicationService.createCommunicationOutcome(fixture.organization.id, fixture.complaint.id, 'phone', 'no_answer', null, scope, key)
      )).rejects.toThrow('forced audit failure');
    } finally {
      auditSpy.mockRestore();
    }

    expect(await asTenant(fixture.organization.id, null, () => prisma.complaint_communication_outcomes.count({ where: { organization_id: fixture.organization.id, complaint_id: fixture.complaint.id, idempotency_key: key } }))).toBe(0);
    expect(await auditRowsFor(fixture.organization.id, fixture.complaint.id)).toHaveLength(0);
  });

  it('returns the original record and does not create a second audit event after success', async () => {
    const fixture = await makeFixture(`retry-${Date.now()}`);
    const key = `pg-retry-${fixture.complaint.id}`;
    const scope = scopeFor(fixture.user.user.id, fixture.organization.id);

    const first = await asTenant(fixture.organization.id, fixture.user.user.id, () =>
      communicationService.createCommunicationOutcome(fixture.organization.id, fixture.complaint.id, 'whatsapp', 'follow_up_required', 'تسجيل محاولة فقط', scope, key)
    );
    const retry = await asTenant(fixture.organization.id, fixture.user.user.id, () =>
      communicationService.createCommunicationOutcome(fixture.organization.id, fixture.complaint.id, 'whatsapp', 'follow_up_required', 'تسجيل محاولة فقط', scope, key)
    );

    expect(retry).toMatchObject({ id: first.id, duplicate: true });
    expect(await auditRowsFor(fixture.organization.id, fixture.complaint.id)).toHaveLength(1);
  });
});

describe('communication outcome migration compatibility on PostgreSQL', () => {
  it('preserves legacy rows with null channel and idempotency key and exposes the new constraints', async () => {
    const fixture = await makeFixture(`legacy-${Date.now()}`);
    await asTenant(fixture.organization.id, fixture.user.user.id, async () => {
      await prisma.$executeRaw`
        INSERT INTO "complaint_communication_outcomes"
          ("organization_id", "complaint_id", "recorded_by_user_id", "outcome", "note", "recorded_at")
        VALUES
          (${fixture.organization.id}, ${fixture.complaint.id}, ${fixture.user.user.id}, 'other', 'legacy row', NOW())
      `;

      const legacy = await prisma.complaint_communication_outcomes.findFirst({
        where: { organization_id: fixture.organization.id, complaint_id: fixture.complaint.id, idempotency_key: null },
        orderBy: { id: 'desc' },
      });
      expect(legacy).toMatchObject({ channel: null, idempotency_key: null, outcome: 'other' });
    });

    const indexes = await prisma.$queryRaw`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename = 'complaint_communication_outcomes'
    `;
    expect(indexes.map((row) => row.indexname)).toContain('complaint_communication_outcomes_idempotency_unique');

    const constraints = await prisma.$queryRaw`
      SELECT pg_get_constraintdef(oid) AS definition
      FROM pg_constraint
      WHERE conname = 'complaint_communication_outcomes_channel_check'
    `;
    expect(constraints[0]?.definition).toContain('whatsapp');
  });
});
