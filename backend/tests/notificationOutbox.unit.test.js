'use strict';

const mockPrisma = {
  notification_outbox: {
    findMany: jest.fn(),
    count: jest.fn(),
    groupBy: jest.fn(),
  },
};

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: mockPrisma,
}));

const {
  createNotification,
  enqueueNotificationOutbox,
  OUTBOX_MAX_ATTEMPTS,
  retryDelayMs,
} = require('../src/services/notificationService.ts');

describe('notification outbox unit contracts', () => {
  it('uses the stable idempotency key for notification creation', async () => {
    const client = {
      notifications: {
        upsert: jest.fn().mockResolvedValue({}),
        create: jest.fn(),
      },
    };

    await createNotification(client, {
      organizationId: 7,
      userId: 11,
      notificationType: 'complaint.assigned',
      title: 'Assigned',
      message: 'Assigned',
      idempotencyKey: 'assignment-event-1',
    });

    expect(client.notifications.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { idempotency_key: 'assignment-event-1' },
      update: {},
    }));
    expect(client.notifications.create).not.toHaveBeenCalled();
  });

  it('queues a pending event with zero attempts and the same idempotency key', async () => {
    const client = { notification_outbox: { upsert: jest.fn().mockResolvedValue({}) } };

    await enqueueNotificationOutbox(client, {
      organizationId: 7,
      userId: 11,
      complaintId: 42,
      idempotencyKey: 'assignment-event-1',
      notificationType: 'complaint.assigned',
      title: 'Assigned',
      message: 'Assigned',
    });

    expect(client.notification_outbox.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { idempotency_key: 'assignment-event-1' },
      create: expect.objectContaining({
        status: 'pending',
        attempt_count: 0,
        organization_id: 7,
        complaint_id: 42,
        recipient_user_id: 11,
      }),
      update: {},
    }));
  });

  it('keeps retry backoff bounded and attempts finite', () => {
    expect(OUTBOX_MAX_ATTEMPTS).toBe(5);
    expect(retryDelayMs(1)).toBe(1000);
    expect(retryDelayMs(5)).toBe(16000);
    expect(retryDelayMs(99)).toBe(60 * 60 * 1000);
  });

  it('lists only the requested tenant and redacts sensitive failure details', async () => {
    mockPrisma.notification_outbox.findMany.mockResolvedValueOnce([
      {
        id: 9,
        organization_id: 7,
        complaint_id: 42,
        recipient_user_id: 11,
        notification_type: 'complaint.assigned',
        status: 'failed',
        attempt_count: 5,
        next_attempt_at: new Date('2026-11-15T00:00:00.000Z'),
        locked_until: null,
        last_error: 'postgresql://secret:password@localhost/cfms password=hidden',
        created_at: new Date('2026-11-14T00:00:00.000Z'),
        updated_at: new Date('2026-11-15T00:00:00.000Z'),
        delivered_at: null,
      },
    ]);
    mockPrisma.notification_outbox.count.mockResolvedValueOnce(1);
    mockPrisma.notification_outbox.groupBy.mockResolvedValueOnce([
      { status: 'failed', _count: { _all: 1 } },
    ]);

    const { listNotificationOutbox } = require('../src/services/notificationService.ts');
    const result = await listNotificationOutbox(7, { status: 'failed' });

    expect(mockPrisma.notification_outbox.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { organization_id: 7, status: 'failed' },
    }));
    expect(mockPrisma.notification_outbox.count).toHaveBeenCalledWith({ where: { organization_id: 7, status: 'failed' } });
    expect(mockPrisma.notification_outbox.groupBy).toHaveBeenCalledWith(expect.objectContaining({ where: { organization_id: 7 } }));
    expect(result.data[0].lastError).toBe('[redacted-url] password=[redacted]');
    expect(result.summary.failed).toBe(1);
    mockPrisma.notification_outbox.findMany.mockReset();
    mockPrisma.notification_outbox.count.mockReset();
    mockPrisma.notification_outbox.groupBy.mockReset();
  });

  it('uses createMany (no RETURNING) under platform_admin RLS context to respect write-only membership notification policy', async () => {
    const { runWithRlsContext } = require('../src/utils/rlsContext.ts');
    const client = {
      notifications: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn(),
        upsert: jest.fn(),
      },
    };

    await runWithRlsContext({ mode: 'platform_admin' }, () =>
      createNotification(client, {
        organizationId: 7,
        userId: 11,
        notificationType: 'membership.granted',
        title: 'إضافة عضوية',
        message: 'تمت إضافتك كعضو',
        entityType: 'user_organization',
        entityId: 99,
      })
    );

    expect(client.notifications.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          organization_id: 7,
          user_id: 11,
          notification_type: 'membership.granted',
        }),
      ],
    });
    expect(client.notifications.create).not.toHaveBeenCalled();
    expect(client.notifications.upsert).not.toHaveBeenCalled();
  });
});
