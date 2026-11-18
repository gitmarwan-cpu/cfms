'use strict';

const mockPrisma = {
  complaints: { findFirst: jest.fn() },
  complaint_status_history: { findMany: jest.fn() },
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/utils/pin', () => ({
  generatePin: jest.fn(),
  hashPin: jest.fn(),
  verifyPin: jest.fn().mockResolvedValue(true),
}));

const { trackComplaint } = require('../src/services/complaintService.ts');

describe('public complaint tracking privacy without a database', () => {
  beforeEach(() => {
    mockPrisma.complaints.findFirst.mockReset();
    mockPrisma.complaint_status_history.findMany.mockReset();
    mockPrisma.complaints.findFirst.mockResolvedValue({
      id: 42,
      reference_code: 'CFMS-42',
      status: 'rejected',
      tracking_pin_hash: 'hash',
      create_date: new Date('2026-01-01T00:00:00Z'),
      write_date: new Date('2026-01-02T00:00:00Z'),
    });
    mockPrisma.complaint_status_history.findMany.mockResolvedValue([
      {
        from_status: 'in_review',
        to_status: 'rejected',
        created_at: new Date('2026-01-02T00:00:00Z'),
        note: 'معلومة داخلية لا يجب تسريبها',
      },
    ]);
  });

  it('returns status history without the internal rejection reason', async () => {
    const result = await trackComplaint(7, 'CFMS-42', '123456');

    expect(result.statusLabel).toBe('تم رفض الطلب');
    expect(result.statusHistory).toEqual([
      { fromStatus: 'in_review', toStatus: 'rejected', createdAt: new Date('2026-01-02T00:00:00Z') },
    ]);
    expect(result.statusHistory[0].note).toBeUndefined();
    expect(mockPrisma.complaint_status_history.findMany).toHaveBeenCalledWith(expect.objectContaining({
      select: { from_status: true, to_status: true, created_at: true },
    }));
  });
});
