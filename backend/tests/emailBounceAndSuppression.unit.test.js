'use strict';

const mockSendMail = jest.fn();
const mockCreateTransport = jest.fn(() => ({
  sendMail: mockSendMail,
  verify: jest.fn().mockResolvedValue(true),
}));

jest.mock('nodemailer', () => ({
  __esModule: true,
  default: { createTransport: mockCreateTransport },
  createTransport: mockCreateTransport,
}));

const mockPrisma = {
  user_organizations: { findFirst: jest.fn() },
  audit_logs: { create: jest.fn().mockResolvedValue({}) },
};

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: mockPrisma,
  prisma: mockPrisma,
}));

jest.mock('../src/services/platformSettingsService', () => ({
  getActiveSmtpCredentials: jest.fn(),
}));

const { getActiveSmtpCredentials } = require('../src/services/platformSettingsService');
const { resetInMemoryEmailRateLimits } = require('../src/services/emailPolicyService');
const { classifyOutboxError } = require('../src/services/emailOutboxTypes');
const { InMemoryEmailOutboxRepository } = require('../src/services/inMemoryEmailOutboxRepository');
const { enqueueOutboxEmail } = require('../src/services/emailOutboxService');
const { createEmailOutboxWorker } = require('../src/services/emailOutboxWorker');

describe('Phase 3A-2 Increment A: Suppression & Bounce Processing (Unit)', () => {
  const savedEnv = { ...process.env };
  let nowMs;
  const clock = { now: () => new Date(nowMs) };

  beforeEach(() => {
    jest.clearAllMocks();
    resetInMemoryEmailRateLimits();
    nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    process.env = {
      ...savedEnv,
      NODE_ENV: 'test',
      EMAIL_GLOBAL_KILL_SWITCH: 'false',
      DISABLE_ALL_EMAILS: 'false',
    };
    getActiveSmtpCredentials.mockResolvedValue({
      host: 'smtp.example.org',
      port: 587,
      secure: false,
      username: 'noreply@cfms.example.org',
      password: 'secret-smtp-password',
      senderEmail: 'noreply@cfms.example.org',
      senderName: 'CFMS Platform',
    });
    mockSendMail.mockResolvedValue({ messageId: '<ok@cfms.example.org>' });
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  it('classifies only 5.1.x recipient rejections as confirmed hard bounces (not generic 5xx)', () => {
    const confirmed511 = classifyOutboxError({
      code: 'EENVELOPE',
      responseCode: 550,
      response: '550 5.1.1 <user@example.org>: Recipient address rejected',
    });
    expect(confirmed511.classification).toBe('permanent');
    expect(confirmed511.isConfirmedHardBounce).toBe(true);
    expect(confirmed511.smtpEnhancedCode).toBe('5.1.1');

    const policy571 = classifyOutboxError({
      code: 'EENVELOPE',
      responseCode: 550,
      response: '550 5.7.1 Relaying denied / policy block',
    });
    expect(policy571.classification).toBe('permanent');
    expect(policy571.isConfirmedHardBounce).toBe(false);

    const quota522 = classifyOutboxError({
      responseCode: 552,
      response: '552 5.2.2 Mailbox full',
    });
    expect(quota522.classification).toBe('permanent');
    expect(quota522.isConfirmedHardBounce).toBe(false);

    const bare500 = classifyOutboxError({
      responseCode: 500,
      message: 'Syntax error',
    });
    expect(bare500.classification).toBe('permanent');
    expect(bare500.isConfirmedHardBounce).toBe(false);
  });

  it('does not suppress address on generic 5xx without 5.1.x, while 1st 5.1.x bounce suppresses future notification messages cleanly', async () => {
    const repo = new InMemoryEmailOutboxRepository();
    mockPrisma.user_organizations.findFirst.mockResolvedValue({ id: 1, organization_id: 10, user_id: 5 });

    // Non-5.1.x permanent 550 5.7.1 failure -> marks terminal without recording bounce suppression
    const { record: nonBounce } = await enqueueOutboxEmail(
      repo,
      {
        scope: 'platform',
        messageClass: 'notification',
        recipientEmail: 'policyblock@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'non-bounce-1',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock }
    );
    mockSendMail.mockRejectedValueOnce(
      Object.assign(new Error('550 5.7.1 Policy rejection'), { responseCode: 550, response: '550 5.7.1 Blocked' })
    );
    const worker = createEmailOutboxWorker({ repository: repo, clock });
    await worker.processOnce();
    expect((await repo.getById(nonBounce.id)).status).toBe('failed_terminal');

    // Follow-up notification to same address is still claimed and sent (not suppressed)
    const { record: followUpOk } = await enqueueOutboxEmail(
      repo,
      {
        scope: 'platform',
        messageClass: 'notification',
        recipientEmail: 'policyblock@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'non-bounce-followup-2',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock }
    );
    await worker.processOnce();
    expect((await repo.getById(followUpOk.id)).status).toBe('sent');

    // Confirmed 5.1.1 bounce on address B -> suppresses future notifications (never left pending)
    const { record: bounced1 } = await enqueueOutboxEmail(
      repo,
      {
        scope: 'platform',
        messageClass: 'notification',
        recipientEmail: 'bounced@example.org',
        eventType: 'mfa_notice',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock }
    );
    mockSendMail.mockRejectedValueOnce(
      Object.assign(new Error('550 5.1.1 User unknown'), {
        code: 'EENVELOPE',
        responseCode: 550,
        response: '550 5.1.1 User unknown',
      })
    );
    await worker.processOnce();
    expect((await repo.getById(bounced1.id)).status).toBe('failed_terminal');

    // Enqueue another notification (tenant) & a security email -> notification suppressed, security still sends (only 1 bounce)
    const { record: suppressedNotif } = await enqueueOutboxEmail(
      repo,
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: 10,
        category: 'complaint_assignment',
        recipientEmail: 'bounced@example.org',
        eventType: 'mfa_notice',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock }
    );
    const { record: secAllowed } = await enqueueOutboxEmail(
      repo,
      {
        scope: 'platform',
        messageClass: 'security',
        recipientEmail: 'bounced@example.org',
        eventType: 'mfa_notice',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'admin_reset' } },
      },
      { clock }
    );

    const summary = await worker.processOnce();
    expect(summary.sent).toBe(1);
    expect((await repo.getById(suppressedNotif.id)).status).toBe('suppressed');
    expect((await repo.getById(secAllowed.id)).status).toBe('sent');
  });

  it('deduplicates bounce evidence by sourceOutboxId and enforces 2-distinct-bounces-within-30-days threshold + tenant opt-out isolation', async () => {
    const repo = new InMemoryEmailOutboxRepository();
    const t0 = nowMs;

    const { record: msg1 } = await enqueueOutboxEmail(
      repo,
      {
        scope: 'platform',
        messageClass: 'security',
        recipientEmail: 'threshold@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'thresh-msg-1',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock }
    );
    const first = await repo.recordConfirmedHardBounce({
      outboxId: msg1.id,
      smtpCode: '5.1.1',
      reasonCode: 'HARD_BOUNCE_5_1_1',
      now: new Date(t0),
    });
    expect(first.recorded).toBe(true);
    expect(first.securitySuppressed).toBe(false);
    expect(first.bounceCount30d).toBe(1);

    // Duplicate evidence for SAME outboxId must not increment bounce count or trigger security suppression
    const dup = await repo.recordConfirmedHardBounce({
      outboxId: msg1.id,
      smtpCode: '5.1.1',
      reasonCode: 'HARD_BOUNCE_5_1_1',
      now: new Date(t0 + 1_000),
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.securitySuppressed).toBe(false);
    expect(dup.bounceCount30d).toBe(1);

    // 2nd distinct message at day 30 + 1 second (outside 30-day window) -> does NOT trigger security suppression
    const day30Plus1s = t0 + 30 * 24 * 60 * 60 * 1000 + 1000;
    const { record: msg2 } = await enqueueOutboxEmail(
      repo,
      {
        scope: 'platform',
        messageClass: 'security',
        recipientEmail: 'threshold@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'thresh-msg-2',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'disabled' } },
      },
      { clock: { now: () => new Date(day30Plus1s) } }
    );
    const outsideWindow = await repo.recordConfirmedHardBounce({
      outboxId: msg2.id,
      smtpCode: '5.1.2',
      reasonCode: 'HARD_BOUNCE_5_1_2',
      now: new Date(day30Plus1s),
    });
    expect(outsideWindow.bounceCount30d).toBe(1);
    expect(outsideWindow.securitySuppressed).toBe(false);

    // 3rd distinct message within 30 days of msg2 (exactly at 30 days boundary) -> triggers security suppression + adminAlert
    const exactBoundary30d = day30Plus1s + 30 * 24 * 60 * 60 * 1000;
    const { record: msg3 } = await enqueueOutboxEmail(
      repo,
      {
        scope: 'platform',
        messageClass: 'security',
        recipientEmail: 'threshold@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'thresh-msg-3',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'admin_reset' } },
      },
      { clock: { now: () => new Date(exactBoundary30d) } }
    );
    const withinWindow = await repo.recordConfirmedHardBounce({
      outboxId: msg3.id,
      smtpCode: '5.1.1',
      reasonCode: 'HARD_BOUNCE_5_1_1',
      now: new Date(exactBoundary30d),
    });
    expect(withinWindow.bounceCount30d).toBe(2);
    expect(withinWindow.securitySuppressed).toBe(true);
    expect(withinWindow.adminAlertTriggered).toBe(true);
    expect((await repo.getById(msg3.id)).adminAlert).toBe(true);

    // Tenant opt-out in Org 10 only affects Org 10 notification, not Org 20 or security
    mockPrisma.user_organizations.findFirst.mockResolvedValue({ id: 1, organization_id: 20, user_id: 8 });
    repo.addTenantOptOutSuppression({ organizationId: 10, recipientEmail: 'scoped@example.org' });
    const { record: org10Notif } = await enqueueOutboxEmail(
      repo,
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: 10,
        category: 'complaint_assignment',
        recipientEmail: 'scoped@example.org',
        eventType: 'mfa_notice',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock }
    );
    const { record: org20Notif } = await enqueueOutboxEmail(
      repo,
      {
        scope: 'tenant',
        messageClass: 'notification',
        organizationId: 20,
        category: 'complaint_assignment',
        recipientEmail: 'scoped@example.org',
        eventType: 'mfa_notice',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
      },
      { clock }
    );
    const { record: org10Sec } = await enqueueOutboxEmail(
      repo,
      {
        scope: 'tenant',
        messageClass: 'security',
        organizationId: 10,
        recipientEmail: 'scoped@example.org',
        eventType: 'mfa_notice',
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'admin_reset' } },
      },
      { clock }
    );

    const worker = createEmailOutboxWorker({ repository: repo, clock });
    await worker.processOnce();
    expect((await repo.getById(org10Notif.id)).status).toBe('suppressed');
    expect((await repo.getById(org20Notif.id)).status).toBe('sent');
    expect((await repo.getById(org10Sec.id)).status).toBe('sent');
  });
});
