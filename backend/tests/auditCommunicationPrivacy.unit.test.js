'use strict';

const mockPrisma = {
  audit_logs: {
    findMany: jest.fn(),
    count: jest.fn(),
  },
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const { listAuditLogs } = require('../src/services/auditService.ts');

describe('generic audit feed communication privacy', () => {
  beforeEach(() => {
    mockPrisma.audit_logs.findMany.mockReset();
    mockPrisma.audit_logs.count.mockReset();
    mockPrisma.audit_logs.findMany.mockResolvedValue([
      {
        id: 1,
        organization_id: 7,
        actor_user_id: 20,
        action: 'complaint.internal_note_added',
        entity_type: 'complaint',
        entity_id: 42,
        metadata: { note: 'معلومة حساسة', idempotencyKey: 'note-1' },
        created_at: new Date('2026-01-01T00:00:00Z'),
        users: { id: 20, full_name: 'موظف', email: 'staff@example.test' },
      },
    ]);
    mockPrisma.audit_logs.count.mockResolvedValue(1);
  });

  it('redacts communication content while preserving the audit event context', async () => {
    const result = await listAuditLogs(7, { entityType: 'complaint', entityId: 42 });
    expect(result.data[0]).toMatchObject({
      action: 'complaint.internal_note_added',
      metadata: { idempotencyKey: 'note-1' },
    });
    expect(result.data[0].metadata.note).toBeUndefined();
  });
});
