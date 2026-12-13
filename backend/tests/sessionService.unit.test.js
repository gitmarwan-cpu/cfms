'use strict';

const mockPrisma = {
  user_sessions: {
    create: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  user_organizations: { findFirst: jest.fn() },
  $transaction: jest.fn(),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const { validateSession, revokeAllSessionsForUser } = require('../src/services/sessionService.ts');

describe('server-side session enforcement', () => {
  beforeEach(() => jest.clearAllMocks());

  it('rejects a JWT session id that is absent, revoked, or expired server-side', async () => {
    mockPrisma.user_sessions.findFirst.mockResolvedValue(null);
    await expect(validateSession('6c020d9d-92cc-4a10-a024-e21fdd0e6af5', 22))
      .rejects.toMatchObject({ statusCode: 401 });
    expect(mockPrisma.user_sessions.update).not.toHaveBeenCalled();
  });

  it('touches last activity only for a current, unrevoked server-side session', async () => {
    mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: '6c020d9d-92cc-4a10-a024-e21fdd0e6af5' });
    await expect(validateSession('6c020d9d-92cc-4a10-a024-e21fdd0e6af5', 22)).resolves.toBeUndefined();
    expect(mockPrisma.user_sessions.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: '6c020d9d-92cc-4a10-a024-e21fdd0e6af5' },
      data: expect.objectContaining({ last_activity_at: expect.any(Date) }),
    }));
  });

  it('marks all live sessions revoked with a server-side reason', async () => {
    mockPrisma.user_sessions.updateMany.mockResolvedValue({ count: 3 });
    await expect(revokeAllSessionsForUser(mockPrisma, 22, 7, 'account_deactivated')).resolves.toBe(3);
    expect(mockPrisma.user_sessions.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { user_id: 22, revoked_at: null },
      data: expect.objectContaining({ revoked_by_user_id: 7, revocation_reason: 'account_deactivated' }),
    }));
  });
});
