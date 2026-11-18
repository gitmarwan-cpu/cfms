'use strict';

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: {} }));

const { notifyEscalation } = require('../src/services/slaService.ts');

const makeClient = ({
  eligibleUserIds = [],
  policyRecipients = [],
  policyValue,
} = {}) => {
  const outbox = new Map();
  const audits = [];
  const client = {
    users: {
      findFirst: jest.fn(async ({ where }) => (
        eligibleUserIds.includes(where.id) ? { id: where.id } : null
      )),
    },
    organizations: {
      findUnique: jest.fn().mockResolvedValue({
        notification_settings: policyValue === undefined
          ? {}
          : { slaEscalation: policyValue },
      }),
    },
    user_roles: {
      findMany: jest.fn().mockResolvedValue(policyRecipients.map(({ userId, permissions }) => ({
        user_id: userId,
        roles: {
          role_permissions: permissions.map((code) => ({ permissions: { code } })),
        },
      }))),
    },
    audit_logs: {
      create: jest.fn(async ({ data }) => {
        audits.push(data);
        return { id: audits.length };
      }),
    },
    notification_outbox: {
      upsert: jest.fn(async ({ where, create }) => {
        if (!outbox.has(where.idempotency_key)) outbox.set(where.idempotency_key, create);
        return {};
      }),
    },
  };
  return { client, outbox, audits };
};

const complaint = (assignedUserId = 10) => ({
  id: 42,
  assigned_to_user_id: assignedUserId,
  assigned_to_organization_id: null,
});

describe('SLA escalation recipient identity', () => {
  it('notifies distinct eligible assigned employee and escalation actor once each', async () => {
    const { client, outbox, audits } = makeClient({ eligibleUserIds: [10, 20] });

    await notifyEscalation(client, 7, complaint(10), 1, 'manual', 20);

    expect([...outbox.values()].map((row) => row.recipient_user_id)).toEqual([10, 20]);
    expect([...outbox.values()].map((row) => row.metadata.recipientRole)).toEqual([
      'assigned_employee',
      'escalation_actor',
    ]);
    expect(audits).toHaveLength(0);
  });

  it('deduplicates one user holding both assigned and actor responsibilities', async () => {
    const { client, outbox } = makeClient({ eligibleUserIds: [10] });

    await notifyEscalation(client, 7, complaint(10), 1, 'manual', 10);

    expect(outbox.size).toBe(1);
    expect([...outbox.values()][0]).toMatchObject({
      recipient_user_id: 10,
      metadata: { recipientRole: 'assigned_and_escalation_actor' },
    });
  });

  it.each([
    ['inactive actor', 20],
    ['outside-tenant actor', 30],
    ['actor without complaints.escalate', 40],
  ])('excludes an %s and records the issue', async (_label, actorId) => {
    const { client, outbox, audits } = makeClient({ eligibleUserIds: [10] });

    await notifyEscalation(client, 7, complaint(10), 1, 'manual', actorId);

    expect([...outbox.values()].map((row) => row.recipient_user_id)).toEqual([10]);
    expect(audits[0].metadata).toMatchObject({
      unresolvedReason: 'escalation_actor_ineligible',
      recipientIssues: { escalationActor: 'escalation_actor_ineligible' },
    });
    const actorQuery = client.users.findFirst.mock.calls
      .map(([args]) => args)
      .find((args) => args.where.id === actorId);
    expect(actorQuery.where.user_organizations.some).toEqual({ organization_id: 7, is_active: true });
    expect(actorQuery.where.user_roles.some.organization_id).toBe(7);
    expect(actorQuery.where.user_roles.some.roles.role_permissions.some.permissions.code)
      .toBe('complaints.escalate');
  });

  it('preserves an eligible actor when the assigned employee is ineligible', async () => {
    const { client, outbox, audits } = makeClient({ eligibleUserIds: [20] });

    await notifyEscalation(client, 7, complaint(10), 1, 'manual', 20);

    expect([...outbox.values()].map((row) => row.recipient_user_id)).toEqual([20]);
    expect(audits[0].metadata.recipientIssues.assignedEmployee).toBe('assigned_user_ineligible');
  });

  it('does not fabricate an actor during automated escalation and retains policy fallback', async () => {
    const { client, outbox, audits } = makeClient({
      policyValue: { enabled: true, permissionCodes: ['complaints.view_all'], matchMode: 'any' },
      policyRecipients: [{ userId: 30, permissions: ['complaints.view_all'] }],
    });

    await notifyEscalation(client, 7, complaint(null), 1, 'overdue', null);

    expect([...outbox.values()].map((row) => row.recipient_user_id)).toEqual([30]);
    expect([...outbox.values()][0].metadata.recipientRole).toBe('escalation_policy_recipient');
    expect(audits[0].metadata).toMatchObject({
      recipientIssues: { escalationActor: 'escalation_actor_missing' },
    });
  });

  it('keeps the same outbox row when the same escalation is processed again', async () => {
    const { client, outbox } = makeClient({ eligibleUserIds: [10, 20] });

    await notifyEscalation(client, 7, complaint(10), 1, 'manual', 20);
    await notifyEscalation(client, 7, complaint(10), 1, 'manual', 20);

    expect(outbox.size).toBe(2);
    expect(client.notification_outbox.upsert).toHaveBeenCalledTimes(4);
  });
});
