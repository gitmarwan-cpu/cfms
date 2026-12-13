'use strict';

const mockPrisma = {
  audit_logs: { findMany: jest.fn(), count: jest.fn() },
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const { listAuditLogs } = require('../src/services/auditService.ts');

describe('tenant audit log isolation', () => {
  beforeEach(() => jest.clearAllMocks());

  it('queries only the trusted active tenant and applies pagination/filtering server-side', async () => {
    mockPrisma.audit_logs.findMany.mockResolvedValue([]);
    mockPrisma.audit_logs.count.mockResolvedValue(0);

    await expect(listAuditLogs(7, { page: '2', limit: '25', entityType: 'user', entityId: '41' }))
      .resolves.toMatchObject({ data: [], pagination: { page: 2, limit: 25, total: 0 } });

    expect(mockPrisma.audit_logs.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { organization_id: 7, entity_type: 'user', entity_id: 41 },
      skip: 25,
      take: 25,
      orderBy: { created_at: 'desc' },
    }));
    expect(mockPrisma.audit_logs.count).toHaveBeenCalledWith({
      where: { organization_id: 7, entity_type: 'user', entity_id: 41 },
    });
  });

  it('never uses a request-provided organization id to widen a tenant audit feed', async () => {
    mockPrisma.audit_logs.findMany.mockResolvedValue([]);
    mockPrisma.audit_logs.count.mockResolvedValue(0);

    await listAuditLogs(7, { organizationId: '999', limit: '1' });

    expect(mockPrisma.audit_logs.findMany.mock.calls[0][0].where).toEqual({ organization_id: 7 });
  });
});
