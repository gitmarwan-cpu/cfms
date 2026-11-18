'use strict';

const mockPrisma = {
  complaints: { findFirst: jest.fn() },
  complaint_feedback: { create: jest.fn(), findUnique: jest.fn() },
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/utils/pin', () => ({ verifyPin: jest.fn().mockResolvedValue(true) }));

const { Prisma } = require('@prisma/client');
const { submitPublicFeedback, getPublicFeedback } = require('../src/services/complaintFeedbackService.ts');
const { isComplaintReopening, assertReopeningReason } = require('../src/services/complaintService.ts');

describe('complaint feedback and reopening rules without a database', () => {
  beforeEach(() => {
    mockPrisma.complaints.findFirst.mockReset();
    mockPrisma.complaint_feedback.create.mockReset();
    mockPrisma.complaint_feedback.findUnique.mockReset();
    mockPrisma.complaints.findFirst.mockImplementation(async ({ where }) => (
      where.organization_id === 7 ? { id: 42, status: 'resolved', tracking_pin_hash: 'hash' } : null
    ));
    mockPrisma.complaint_feedback.create.mockResolvedValue({
      id: 3,
      rating: 2,
      comment: 'تحتاج المتابعة',
      submitted_at: new Date('2026-01-02T00:00:00Z'),
    });
    mockPrisma.complaint_feedback.findUnique.mockResolvedValue(null);
  });

  it('accepts one eligible PIN-protected rating with an optional comment', async () => {
    await expect(submitPublicFeedback(7, 'CFMS-42', '123456', 2, 'تحتاج المتابعة')).resolves.toMatchObject({ rating: 2 });
    expect(mockPrisma.complaint_feedback.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ organization_id: 7, complaint_id: 42, rating: 2, comment: 'تحتاج المتابعة' }),
    }));
  });

  it('rejects feedback before resolution and does not expose another tenant', async () => {
    mockPrisma.complaints.findFirst.mockImplementation(async ({ where }) => (
      where.organization_id === 7 ? { id: 42, status: 'in_review', tracking_pin_hash: 'hash' } : null
    ));
    await expect(submitPublicFeedback(7, 'CFMS-42', '123456', 5, null)).rejects.toMatchObject({ statusCode: 409 });
    await expect(getPublicFeedback(8, 'CFMS-42', '123456')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('turns the database unique constraint into a duplicate-submission response', async () => {
    const duplicate = new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: '6.19.3' });
    mockPrisma.complaint_feedback.create.mockRejectedValue(duplicate);
    await expect(submitPublicFeedback(7, 'CFMS-42', '123456', 4, null)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('allows reopening only from resolved or closed and requires a reason', () => {
    expect(isComplaintReopening('resolved', 'in_review')).toBe(true);
    expect(isComplaintReopening('closed', 'in_review')).toBe(true);
    expect(isComplaintReopening('new', 'in_review')).toBe(false);
    expect(() => assertReopeningReason('closed', 'in_review', '   ')).toThrow(/سبب إعادة الفتح/);
    expect(() => assertReopeningReason('closed', 'in_review', 'استلمنا معلومات جديدة')).not.toThrow();
  });
});
