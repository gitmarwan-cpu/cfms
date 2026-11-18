'use strict';

const mockPrisma = {
  $transaction: jest.fn(),
};

const deliveryError = Object.assign(
  new Error('إعادة توليد رمز المتابعة غير متاحة حاليًا؛ لم يتغير رمز المتابعة الحالي.'),
  { statusCode: 503 },
);

const assertTrackingPinDeliveryAvailable = jest.fn(() => {
  throw deliveryError;
});

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/whatsappService', () => ({
  assertTrackingPinDeliveryAvailable,
  sendComplaintReceipt: jest.fn(),
}));

const { regenerateTrackingPin } = require('../src/services/complaintService.ts');

describe('tracking PIN regeneration safety', () => {
  beforeEach(() => {
    mockPrisma.$transaction.mockReset();
    assertTrackingPinDeliveryAvailable.mockClear();
  });

  it('rejects before any complaint mutation when delivery is unavailable', async () => {
    await expect(regenerateTrackingPin(
      7,
      42,
      11,
      { userId: 11, tenantId: 7, grants: [{ code: 'complaints.assign', orgUnitId: null }] },
    )).rejects.toMatchObject({ statusCode: 503 });

    expect(assertTrackingPinDeliveryAvailable).toHaveBeenCalledTimes(1);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(deliveryError.message).not.toMatch(/\d{6}/);
  });
});
