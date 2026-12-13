'use strict';

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: {} }));
jest.mock('../src/utils/pin', () => ({ verifyPin: jest.fn().mockResolvedValue(true) }));

const { createInternalNote, createComplainantMessage, createInformationRequest, createCommunicationOutcome, listComplaintTimeline, listPublicCommunication, respondToInformationRequest, COMMUNICATION_OUTCOME_AUDIT_ACTION } = require('../src/services/complaintCommunicationService.ts');

const makeClient = ({ organizationId = 7, complaintExists = true } = {}) => {
  const audits = [];
  const outcomes = [];
  const committedConcurrentOutcomes = [];
  let forceOutcomeConflict = false;
  let forceNullTargetOutcomeConflict = false;
  let forceNullTargetUnrelatedConflict = false;
  let forceOtherConflict = false;
  let failAuditCreate = false;
  const client = {
    complaints: {
      findFirst: jest.fn(async ({ where }) => {
        if (!complaintExists || where.organization_id !== organizationId) return null;
        return { id: 42, organization_id: organizationId, assigned_to_organization_id: null, reference_code: 'CFMS-42', tracking_pin_hash: 'hash' };
      }),
    },
    audit_logs: {
      findFirst: jest.fn(async ({ where }) => {
        const row = audits.find((audit) => audit.organization_id === where.organization_id
          && audit.entity_id === where.entity_id
          && audit.action === where.action
          && (where.id === undefined || audit.id === where.id));
        if (!row) return null;
        if (where.metadata?.path) {
          const key = where.metadata.path[0];
          if (row.metadata?.[key] !== where.metadata.equals) return null;
        }
        return { id: row.id, metadata: row.metadata, created_at: row.created_at };
      }),
      findMany: jest.fn(async () => audits.map((audit) => ({
        id: audit.id,
        action: audit.action,
        metadata: audit.metadata,
        actor_user_id: audit.actor_user_id,
        created_at: audit.created_at,
        users: audit.actor_user_id ? { id: audit.actor_user_id, full_name: 'موظف', email: 'staff@example.test' } : null,
      }))),
      create: jest.fn(async ({ data }) => {
        if (failAuditCreate) {
          failAuditCreate = false;
          throw new Error('audit insert failed');
        }
        const row = { id: audits.length + 1, ...data };
        audits.push(row);
        return { id: row.id };
      }),
    },
    complaint_status_history: {
      findMany: jest.fn().mockResolvedValue([{ id: 9, from_status: 'new', to_status: 'in_review', note: null, changed_by_user_id: 20, created_at: new Date('2026-01-01T00:00:00Z'), users: { id: 20, full_name: 'مراجع', email: 'reviewer@example.test' } }]),
    },
    complaint_communication_outcomes: {
      findFirst: jest.fn(async ({ where }) => {
        const entry = [...outcomes, ...committedConcurrentOutcomes].find((candidate) => candidate.organization_id === where.organization_id
          && candidate.complaint_id === where.complaint_id
          && candidate.recorded_by_user_id === where.recorded_by_user_id
          && candidate.idempotency_key === where.idempotency_key);
        return entry ? { ...entry } : null;
      }),
      findMany: jest.fn(async () => [...outcomes, ...committedConcurrentOutcomes].map((entry) => ({ ...entry, recorded_by_user: { id: 20, full_name: 'موظف', email: 'staff@example.test' } }))),
      create: jest.fn(async ({ data }) => {
        if (forceOtherConflict) {
          forceOtherConflict = false;
          const error = new Error('different unique constraint');
          error.code = 'P2002';
          error.meta = { target: ['different_constraint'] };
          throw error;
        }
        if (forceOutcomeConflict) {
          forceOutcomeConflict = false;
          committedConcurrentOutcomes.push({ id: outcomes.length + committedConcurrentOutcomes.length + 1, ...data });
          const error = new Error('concurrent unique constraint');
          error.code = 'P2002';
          error.meta = { target: ['organization_id', 'complaint_id', 'recorded_by_user_id', 'idempotency_key'] };
          throw error;
        }
        if (forceNullTargetOutcomeConflict) {
          forceNullTargetOutcomeConflict = false;
          committedConcurrentOutcomes.push({ id: outcomes.length + committedConcurrentOutcomes.length + 1, ...data });
          const error = new Error('Unique constraint failed on the (not available)');
          error.code = 'P2002';
          error.meta = { modelName: 'complaint_communication_outcomes', target: null };
          throw error;
        }
        if (forceNullTargetUnrelatedConflict) {
          forceNullTargetUnrelatedConflict = false;
          const error = new Error('Unique constraint failed on the (not available)');
          error.code = 'P2002';
          error.meta = { modelName: 'complaint_communication_outcomes', target: null };
          throw error;
        }
        const existing = outcomes.find((entry) => entry.organization_id === data.organization_id
          && entry.complaint_id === data.complaint_id
          && entry.recorded_by_user_id === data.recorded_by_user_id
          && entry.idempotency_key === data.idempotency_key);
        if (existing) {
          const error = new Error('unique constraint');
          error.code = 'P2002';
          error.meta = { target: ['organization_id', 'complaint_id', 'recorded_by_user_id', 'idempotency_key'] };
          throw error;
        }
        const entry = { id: outcomes.length + 1, ...data };
        outcomes.push(entry);
        return { id: entry.id, channel: entry.channel, outcome: entry.outcome, note: entry.note, recorded_at: entry.recorded_at };
      }),
    },
    complaint_feedback: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
  };
  client.$transaction = jest.fn(async (callback) => {
    const auditCount = audits.length;
    const outcomeCount = outcomes.length;
    try {
      return await callback(client);
    } catch (error) {
      audits.splice(auditCount);
      outcomes.splice(outcomeCount);
      throw error;
    }
  });
  return {
    client,
    audits,
    outcomes,
    committedConcurrentOutcomes,
    simulateOutcomeConflict: () => { forceOutcomeConflict = true; },
    simulateNullTargetOutcomeConflict: () => { forceNullTargetOutcomeConflict = true; },
    simulateNullTargetUnrelatedConflict: () => { forceNullTargetUnrelatedConflict = true; },
    simulateOtherConflict: () => { forceOtherConflict = true; },
    simulateAuditFailure: () => { failAuditCreate = true; },
  };
};

const scope = (userId = 20, grants = ['complaints.assign']) => ({
  userId,
  tenantId: 7,
  grants: grants.map((code) => ({ code, orgUnitId: null })),
});

describe('complaint communication lifecycle without a database', () => {
  let client;
  let audits;
  let outcomes;
  let committedConcurrentOutcomes;
  let simulateOutcomeConflict;
  let simulateNullTargetOutcomeConflict;
  let simulateNullTargetUnrelatedConflict;
  let simulateOtherConflict;
  let simulateAuditFailure;

  beforeEach(() => {
    ({
      client,
      audits,
      outcomes,
      committedConcurrentOutcomes,
      simulateOutcomeConflict,
      simulateNullTargetOutcomeConflict,
      simulateNullTargetUnrelatedConflict,
      simulateOtherConflict,
      simulateAuditFailure,
    } = makeClient());
    const prisma = require('../src/prisma/client.ts').default;
    Object.assign(prisma, client);
  });

  it('allows authorized staff to append internal notes and rejects unauthorized staff', async () => {
    await expect(createInternalNote(7, 42, 'ملاحظة داخلية', scope())).resolves.toMatchObject({ duplicate: false });
    expect(audits[0]).toMatchObject({ organization_id: 7, actor_user_id: 20, action: 'complaint.internal_note_added', entity_id: 42, metadata: { note: 'ملاحظة داخلية' } });
    await expect(createInternalNote(7, 42, 'غير مصرح', scope(21, ['complaints.view_own']))).rejects.toMatchObject({ statusCode: 404 });
    await expect(listComplaintTimeline(7, 42, { viewAll: false, viewOwn: false, allowedNodeIds: [], viewerUserId: 21 })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('does not expose internal notes through public communication and keeps messages idempotent', async () => {
    await createInternalNote(7, 42, 'سري', scope(), 'note-1');
    await createComplainantMessage(7, 42, 'رسالة للمشتكي', scope(), 'message-1');
    const duplicate = await createComplainantMessage(7, 42, 'رسالة للمشتكي', scope(), 'message-1');
    expect(duplicate.duplicate).toBe(true);
    const publicRows = await listPublicCommunication(7, 'CFMS-42', '123456');
    expect(publicRows).toHaveLength(1);
    expect(publicRows[0]).toMatchObject({ type: 'complainant_message', content: 'رسالة للمشتكي' });
    expect(JSON.stringify(publicRows)).not.toContain('سري');
  });

  it('records information requests, safe complainant responses, and distinguishes the timeline', async () => {
    await createComplainantMessage(7, 42, 'تحديث خارجي', scope(), 'message-actor');
    const request = await createInformationRequest(7, 42, 'أرسل مستنداً', new Date(Date.now() + 86400000).toISOString(), scope(), 'request-1');
    await respondToInformationRequest(7, 'CFMS-42', '123456', request.id, 'تم إرفاق المستند');
    const timeline = await listComplaintTimeline(7, 42, { viewAll: true, viewOwn: false, allowedNodeIds: [], viewerUserId: 20 });
    expect(timeline.map((entry) => entry.type)).toEqual(['status_change', 'complainant_message', 'information_request', 'information_response']);
    expect(timeline[1]).toMatchObject({ visibility: 'external', author: { id: 20, fullName: 'موظف' } });
    expect(timeline[2]).toMatchObject({ visibility: 'external', status: 'responded', author: { id: 20, fullName: 'موظف' } });
    expect(timeline[3]).toMatchObject({ visibility: 'external', requestId: request.id, author: null });

    const publicRows = await listPublicCommunication(7, 'CFMS-42', '123456');
    expect(publicRows.every((entry) => !Object.prototype.hasOwnProperty.call(entry, 'author'))).toBe(true);
    expect(JSON.stringify(publicRows)).not.toContain('idempotencyKey');
  });

  it('records communication outcomes as internal operational events', async () => {
    await expect(createCommunicationOutcome(7, 42, 'phone', 'follow_up_required', 'يحتاج اتصالاً لاحقاً', scope(), 'outcome-1')).resolves.toMatchObject({ channel: 'phone', outcome: 'follow_up_required', duplicate: false });
    const timeline = await listComplaintTimeline(7, 42, { viewAll: true, viewOwn: false, allowedNodeIds: [], viewerUserId: 20 });
    expect(timeline.some((entry) => entry.type === 'communication_outcome' && entry.visibility === 'internal' && entry.channel === 'phone')).toBe(true);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: COMMUNICATION_OUTCOME_AUDIT_ACTION,
      organization_id: 7,
      actor_user_id: 20,
      entity_id: 42,
      metadata: { complaintId: 42, channel: 'phone', outcome: 'follow_up_required' },
    });
    expect(audits[0].metadata).not.toHaveProperty('note');
  });

  it('validates channels, preserves historical null channels, and makes outcome retries idempotent', async () => {
    await expect(createCommunicationOutcome(7, 42, 'carrier_pigeon', 'no_answer', null, scope(), 'invalid-channel'))
      .rejects.toMatchObject({ statusCode: 422 });
    await expect(createCommunicationOutcome(7, 42, 'email', 'no_answer', null, scope()))
      .rejects.toMatchObject({ statusCode: 422 });

    outcomes.push({
      id: 77,
      organization_id: 7,
      complaint_id: 42,
      recorded_by_user_id: 20,
      channel: null,
      outcome: 'other',
      note: null,
      idempotency_key: null,
      recorded_at: new Date('2026-01-02T00:00:00Z'),
    });
    const historicalTimeline = await listComplaintTimeline(7, 42, { viewAll: true, viewOwn: false, allowedNodeIds: [], viewerUserId: 20 });
    expect(historicalTimeline).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'communication_outcome', id: 'communication-outcome-77', channel: null }),
    ]));

    const first = await createCommunicationOutcome(7, 42, 'email', 'contact_successful', 'تم الرد', scope(), 'retry-1');
    const duplicate = await createCommunicationOutcome(7, 42, 'email', 'contact_successful', 'تم الرد', scope(), 'retry-1');
    expect(duplicate).toMatchObject({ id: first.id, duplicate: true });
    expect(outcomes.filter((entry) => entry.idempotency_key === 'retry-1')).toHaveLength(1);
    expect(audits.filter((entry) => entry.action === COMMUNICATION_OUTCOME_AUDIT_ACTION)).toHaveLength(1);
    await expect(createCommunicationOutcome(7, 42, 'phone', 'contact_successful', 'تم الرد', scope(), 'retry-1'))
      .rejects.toMatchObject({ statusCode: 409 });

    simulateOutcomeConflict();
    const concurrentRetry = await createCommunicationOutcome(7, 42, 'email', 'no_answer', null, scope(), 'race-1');
    expect(concurrentRetry).toMatchObject({ duplicate: true, channel: 'email', outcome: 'no_answer' });
    expect(committedConcurrentOutcomes.filter((entry) => entry.idempotency_key === 'race-1')).toHaveLength(1);
  });

  it('rolls back the outcome when the audit event fails', async () => {
    simulateAuditFailure();
    await expect(createCommunicationOutcome(7, 42, 'phone', 'no_answer', 'لم يجب', scope(), 'rollback-1'))
      .rejects.toThrow('audit insert failed');
    expect(outcomes).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('does not reinterpret unrelated P2002 errors as idempotency conflicts', async () => {
    simulateOtherConflict();
    await expect(createCommunicationOutcome(7, 42, 'phone', 'no_answer', null, scope(), 'other-conflict'))
      .rejects.toMatchObject({ code: 'P2002', meta: { target: ['different_constraint'] } });
    expect(outcomes).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('resolves concurrent P2002 when Prisma omits meta.target only if the idempotency key actually exists', async () => {
    simulateNullTargetOutcomeConflict();
    const concurrentRetry = await createCommunicationOutcome(7, 42, 'phone', 'no_answer', null, scope(), 'null-target-race');
    expect(concurrentRetry).toMatchObject({ duplicate: true, channel: 'phone', outcome: 'no_answer' });

    simulateNullTargetUnrelatedConflict();
    await expect(createCommunicationOutcome(7, 42, 'phone', 'no_answer', null, scope(), 'null-target-missing'))
      .rejects.toMatchObject({ code: 'P2002', meta: { modelName: 'complaint_communication_outcomes', target: null } });
  });

  it('keeps assignment and reclassification audit events in the staff timeline only', async () => {
    audits.push(
      {
        id: 90,
        organization_id: 7,
        entity_id: 42,
        action: 'complaint.reassigned',
        actor_user_id: 20,
        metadata: { previousAssigneeId: 3, assigneeUserId: 4, reason: 'توزيع على الفريق المختص' },
        created_at: new Date('2026-01-02T00:00:00Z'),
      },
      {
        id: 91,
        organization_id: 7,
        entity_id: 42,
        action: 'complaint.reclassified',
        actor_user_id: 20,
        metadata: { previousCategoryCode: 'service', newCategoryCode: 'access', previousPriorityCode: 'normal', newPriorityCode: 'high' },
        created_at: new Date('2026-01-03T00:00:00Z'),
      },
    );
    const timeline = await listComplaintTimeline(7, 42, { viewAll: true, viewOwn: false, allowedNodeIds: [], viewerUserId: 20 });
    expect(timeline).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'assignment_change', visibility: 'internal', author: expect.objectContaining({ id: 20 }) }),
      expect.objectContaining({ type: 'reclassification', visibility: 'internal', content: expect.stringContaining('access') }),
    ]));
    const publicRows = await listPublicCommunication(7, 'CFMS-42', '123456');
    expect(publicRows).toEqual([]);
  });

  it('rejects cross-tenant access for internal and public operations', async () => {
    const foreign = makeClient({ complaintExists: false });
    Object.assign(require('../src/prisma/client.ts').default, foreign.client);
    await expect(createInternalNote(8, 42, 'محاولة', { ...scope(), tenantId: 8 })).rejects.toMatchObject({ statusCode: 404 });
    await expect(createCommunicationOutcome(8, 42, 'phone', 'no_answer', null, { ...scope(), tenantId: 8 }, 'foreign-tenant'))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(listPublicCommunication(8, 'CFMS-42', '123456')).rejects.toMatchObject({ statusCode: 404 });
  });
});
