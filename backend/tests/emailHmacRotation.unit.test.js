'use strict';

const fs = require('node:fs');
const path = require('node:path');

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
const {
  computeRecipientEmailHashesForLookup,
  computeRecipientEmailHmac,
  resolveEmailHashKeyConfig,
} = require('../src/utils/emailRecipientHash');
const { runInsideRlsTransaction, runWithRlsContext } = require('../src/utils/rlsContext');
const { InMemoryEmailOutboxRepository } = require('../src/services/inMemoryEmailOutboxRepository');
const { PostgresEmailOutboxRepository } = require('../src/services/postgresEmailOutboxRepository');
const { enqueueOutboxEmail } = require('../src/services/emailOutboxService');
const { createEmailOutboxWorker } = require('../src/services/emailOutboxWorker');

const PEPPER_V1 = 'pepper-version-1-secret-material-alpha';
const PEPPER_V2 = 'pepper-version-2-secret-material-bravo';
const SETTINGS_KEY = 'settings-encryption-key-must-never-be-reused';

describe('Phase 3A-2 Increment B & Security Closure (Unit & Static SQL)', () => {
  const savedEnv = { ...process.env };
  let nowMs;
  const clock = { now: () => new Date(nowMs) };

  beforeEach(() => {
    jest.clearAllMocks();
    resetInMemoryEmailRateLimits();
    nowMs = Date.UTC(2026, 11, 2, 10, 0, 0);
    process.env = {
      ...savedEnv,
      NODE_ENV: 'test',
      EMAIL_GLOBAL_KILL_SWITCH: 'false',
      DISABLE_ALL_EMAILS: 'false',
      SETTINGS_ENCRYPTION_KEY: SETTINGS_KEY,
      EMAIL_HASH_KEY_VERSION: '1',
      EMAIL_HASH_PEPPER: PEPPER_V1,
    };
    delete process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION;
    delete process.env.EMAIL_HASH_PREVIOUS_PEPPER;

    mockPrisma.user_organizations.findFirst.mockResolvedValue({
      id: 1,
      organization_id: 10,
      user_id: 5,
    });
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

  describe('Check A & Check B Static SQL Hardening', () => {
    const migrationPath = path.resolve(
      __dirname,
      '../prisma/migrations/20261207140000_email_hmac_rotation_and_security_hardening/migration.sql'
    );
    const grantsPath = path.resolve(
      __dirname,
      '../prisma/grants/post-20261207140000-email-hmac-grants.sql'
    );

    const migrationSql = fs.readFileSync(migrationPath, 'utf8');
    const grantsSql = fs.readFileSync(grantsPath, 'utf8');

    it('Check A: serializes cfms_record_email_bounce per recipient identity with deterministic advisory locks', () => {
      const fnStart = migrationSql.indexOf(
        'CREATE OR REPLACE FUNCTION public.cfms_record_email_bounce('
      );
      const fnEnd = migrationSql.indexOf('REVOKE ALL ON FUNCTION public.cfms_record_email_bounce');
      expect(fnStart).toBeGreaterThan(-1);
      expect(fnEnd).toBeGreaterThan(fnStart);
      const body = migrationSql.slice(fnStart, fnEnd);

      expect(body).toContain('pg_catalog.pg_advisory_xact_lock(');
      expect(body).toContain('pg_catalog.hashtextextended(');
      expect(body).toContain('v_lock_first');
      expect(body).toContain('v_lock_second');
      expect(body).toContain('v_outbox.recipient_email_hash < p_alt_recipient_hash');
    });

    it('Check B: binds admin_alert authorization to schema-owner DB role and revokes column grant from worker', () => {
      const triggerStart = migrationSql.indexOf(
        'CREATE OR REPLACE FUNCTION public.cfms_guard_email_outbox_lifecycle()'
      );
      const triggerEnd = migrationSql.indexOf(
        'CREATE OR REPLACE FUNCTION public.cfms_record_email_bounce('
      );
      expect(triggerStart).toBeGreaterThan(-1);
      expect(triggerEnd).toBeGreaterThan(triggerStart);
      const triggerBody = migrationSql.slice(triggerStart, triggerEnd);

      expect(triggerBody).toContain("v_owner_context BOOLEAN := (current_user IN ('cfms_schema_owner', 'postgres'))");
      expect(triggerBody).toContain('IF v_owner_context\n       AND v_alert_active');
      expect(triggerBody).toContain('IF NOT v_owner_context AND NEW.admin_alert IS DISTINCT FROM OLD.admin_alert THEN');

      expect(grantsSql).toContain('REVOKE UPDATE ON TABLE public.email_outbox FROM cfms_email_worker');
      expect(grantsSql).toContain('REVOKE ALL ON FUNCTION public.cfms_check_and_migrate_email_suppression');
      expect(grantsSql).toContain(
        'GRANT EXECUTE ON FUNCTION public.cfms_check_and_migrate_email_suppression(TEXT, INTEGER, TEXT, CHAR(64), INTEGER, CHAR(64), INTEGER, TIMESTAMPTZ) TO cfms_email_worker'
      );

      const grantLineMatch = grantsSql.match(
        /GRANT UPDATE \(([^)]+)\) ON TABLE public\.email_outbox TO cfms_email_worker/i
      );
      expect(grantLineMatch).not.toBeNull();
      expect(grantLineMatch[1]).not.toMatch(/\badmin_alert\b/i);
    });

    it('hardens cfms_check_and_migrate_email_suppression caller identity and stores zero peppers in SQL', () => {
      const fnStart = migrationSql.indexOf(
        'CREATE OR REPLACE FUNCTION public.cfms_check_and_migrate_email_suppression('
      );
      const fnEnd = migrationSql.indexOf(
        'REVOKE ALL ON FUNCTION public.cfms_check_and_migrate_email_suppression('
      );
      expect(fnStart).toBeGreaterThan(-1);
      expect(fnEnd).toBeGreaterThan(fnStart);
      const body = migrationSql.slice(fnStart, fnEnd);

      expect(body).toContain('SECURITY DEFINER');
      expect(body).toContain('SET search_path = pg_catalog, public');
      expect(body).toContain("session_user NOT IN ('cfms_email_worker')");
      expect(body).toContain("public.cfms_rls_mode() <> 'worker_email_outbox'");
      expect(body).toContain('ON CONFLICT (scope, scope_org_key, message_class, recipient_email_hash, hash_key_version)');

      expect(migrationSql).not.toMatch(/EMAIL_HASH_PEPPER|SETTINGS_ENCRYPTION_KEY/i);
      expect(grantsSql).not.toMatch(/EMAIL_HASH_PEPPER|SETTINGS_ENCRYPTION_KEY/i);
    });
  });

  describe('EMAIL_HASH_PEPPER configuration validation & fail-closed behavior', () => {
    it('fails closed on missing, short, invalid-version, reused, or half-configured rotation env vars without leaking secrets', () => {
      const assertThrowsWithoutSecrets = (envOverride, expectedMsgPattern, secretToCheck) => {
        try {
          resolveEmailHashKeyConfig(envOverride);
          throw new Error('Expected resolveEmailHashKeyConfig to throw');
        } catch (err) {
          expect(err.statusCode).toBe(500);
          expect(err.message).toMatch(expectedMsgPattern);
          if (secretToCheck) {
            expect(JSON.stringify(err)).not.toContain(secretToCheck);
            expect(err.message).not.toContain(secretToCheck);
          }
        }
      };

      assertThrowsWithoutSecrets({}, /EMAIL_HASH_PEPPER غير مهيأ/);
      assertThrowsWithoutSecrets({ EMAIL_HASH_PEPPER: 'too-short' }, /أقصر من الحد الأدنى الآمن/, 'too-short');
      assertThrowsWithoutSecrets(
        { EMAIL_HASH_PEPPER: SETTINGS_KEY, SETTINGS_ENCRYPTION_KEY: SETTINGS_KEY },
        /فصل EMAIL_HASH_PEPPER عن SETTINGS_ENCRYPTION_KEY/,
        SETTINGS_KEY
      );
      assertThrowsWithoutSecrets(
        { EMAIL_HASH_PEPPER: PEPPER_V1, EMAIL_HASH_KEY_VERSION: '0' },
        /نسخة مفتاح تجزئة البريد/
      );
      assertThrowsWithoutSecrets(
        { EMAIL_HASH_PEPPER: PEPPER_V1, EMAIL_HASH_KEY_VERSION: '1.5' },
        /نسخة مفتاح تجزئة البريد/
      );
      assertThrowsWithoutSecrets(
        { EMAIL_HASH_PEPPER: PEPPER_V2, EMAIL_HASH_KEY_VERSION: '2', EMAIL_HASH_PREVIOUS_PEPPER: PEPPER_V1 },
        /غير مكتملة/,
        PEPPER_V1
      );
      assertThrowsWithoutSecrets(
        { EMAIL_HASH_PEPPER: PEPPER_V2, EMAIL_HASH_KEY_VERSION: '2', EMAIL_HASH_PREVIOUS_KEY_VERSION: '1' },
        /غير مكتملة/
      );
      assertThrowsWithoutSecrets(
        {
          EMAIL_HASH_PEPPER: PEPPER_V2,
          EMAIL_HASH_KEY_VERSION: '2',
          EMAIL_HASH_PREVIOUS_KEY_VERSION: '2',
          EMAIL_HASH_PREVIOUS_PEPPER: PEPPER_V1,
        },
        /تختلف نسخة EMAIL_HASH_PREVIOUS_KEY_VERSION/,
        PEPPER_V1
      );
      assertThrowsWithoutSecrets(
        {
          EMAIL_HASH_PEPPER: PEPPER_V1,
          EMAIL_HASH_KEY_VERSION: '2',
          EMAIL_HASH_PREVIOUS_KEY_VERSION: '1',
          EMAIL_HASH_PREVIOUS_PEPPER: PEPPER_V1,
        },
        /يختلف EMAIL_HASH_PREVIOUS_PEPPER/,
        PEPPER_V1
      );
      assertThrowsWithoutSecrets(
        {
          EMAIL_HASH_PEPPER: PEPPER_V2,
          EMAIL_HASH_KEY_VERSION: '2',
          EMAIL_HASH_PREVIOUS_KEY_VERSION: '1',
          EMAIL_HASH_PREVIOUS_PEPPER: SETTINGS_KEY,
          SETTINGS_ENCRYPTION_KEY: SETTINGS_KEY,
        },
        /فصل EMAIL_HASH_PREVIOUS_PEPPER عن SETTINGS_ENCRYPTION_KEY/,
        SETTINGS_KEY
      );
    });

    it('produces deterministic normalized 64-hex HMACs distinct per version pepper and supports clean retirement', () => {
      const cfg = resolveEmailHashKeyConfig({
        EMAIL_HASH_PEPPER: PEPPER_V2,
        EMAIL_HASH_KEY_VERSION: '2',
        EMAIL_HASH_PREVIOUS_PEPPER: PEPPER_V1,
        EMAIL_HASH_PREVIOUS_KEY_VERSION: '1',
        SETTINGS_ENCRYPTION_KEY: SETTINGS_KEY,
      });
      expect(cfg).toEqual({
        currentVersion: 2,
        currentPepper: PEPPER_V2,
        previousVersion: 1,
        previousPepper: PEPPER_V1,
      });

      const pairA = computeRecipientEmailHashesForLookup('  User.Name@Example.ORG ', cfg);
      const pairB = computeRecipientEmailHashesForLookup('user.name@example.org', cfg);
      expect(pairA).toEqual(pairB);
      expect(pairA.current.version).toBe(2);
      expect(pairA.current.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(pairA.previous.version).toBe(1);
      expect(pairA.previous.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(pairA.current.hash).not.toBe(pairA.previous.hash);
      expect(pairA.current.hash).toBe(computeRecipientEmailHmac('user.name@example.org', PEPPER_V2));

      const retiredCfg = resolveEmailHashKeyConfig({
        EMAIL_HASH_PEPPER: PEPPER_V2,
        EMAIL_HASH_KEY_VERSION: '2',
        SETTINGS_ENCRYPTION_KEY: SETTINGS_KEY,
      });
      expect(retiredCfg.previousVersion).toBeUndefined();
      expect(retiredCfg.previousPepper).toBeUndefined();
      const retiredLookup = computeRecipientEmailHashesForLookup('user.name@example.org', retiredCfg);
      expect(retiredLookup.previous).toBeUndefined();
    });
  });

  describe('Rotation lifecycle, atomic lazy migration, mixed-version threshold, and retirement', () => {
    it('maintains suppressions across rotation, lazily migrates once without duplicates, enforces cross-version 30d threshold, and cleanly retires v1', async () => {
      const repo = new InMemoryEmailOutboxRepository();
      const worker = createEmailOutboxWorker({ repository: repo, clock });
      const targetEmail = 'Rotate.Victim@example.org';
      const unmigratedEmail = 'legacy-only-optout@example.org';

      // Step 1 (v1): first confirmed 5.1.1 bounce records v1 suppression; unmigratedEmail receives v1 opt-out
      repo.addTenantOptOutSuppression({
        organizationId: 10,
        recipientEmail: unmigratedEmail,
        now: new Date(nowMs),
      });

      await enqueueOutboxEmail(
        repo,
        {
          scope: 'platform',
          messageClass: 'notification',
          recipientEmail: targetEmail,
          eventType: 'mfa_notice',
          idempotencyKey: 'rot-bounced-v1',
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
        },
        { clock }
      );
      mockSendMail.mockRejectedValueOnce(
        Object.assign(new Error('550 5.1.1 Unknown user'), {
          code: 'EENVELOPE',
          responseCode: 550,
          response: '550 5.1.1 Unknown user',
        })
      );
      await worker.processOnce();
      expect(repo.getActiveSuppressionCount()).toBe(2); // 1 opt-out v1 + 1 bounce v1

      // Step 2: Rotate to v2 keeping v1 as previous
      process.env.EMAIL_HASH_KEY_VERSION = '2';
      process.env.EMAIL_HASH_PEPPER = PEPPER_V2;
      process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION = '1';
      process.env.EMAIL_HASH_PREVIOUS_PEPPER = PEPPER_V1;

      nowMs += 60_000;
      const { record: rotatedNotif } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'platform',
          messageClass: 'notification',
          recipientEmail: targetEmail,
          eventType: 'mfa_notice',
          idempotencyKey: 'rot-notif-v2',
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
        },
        { clock }
      );
      await worker.processOnce();
      expect(mockSendMail).toHaveBeenCalledTimes(1); // Not called again
      const notifState = await repo.getById(rotatedNotif.id);
      expect(notifState.status).toBe('suppressed');
      expect(notifState.reasonCode).toBe('HARD_BOUNCE_5_1_1');

      // Concurrent lazy migration lookups must produce at most 1 current-version row (total 3 active)
      const concurrentResults = await Promise.all([
        repo.lookupAndMigrateSuppression({
          scope: 'platform',
          organizationId: null,
          messageClass: 'notification',
          recipientEmail: targetEmail,
          now: new Date(nowMs),
        }),
        repo.lookupAndMigrateSuppression({
          scope: 'platform',
          organizationId: null,
          messageClass: 'notification',
          recipientEmail: targetEmail,
          now: new Date(nowMs),
        }),
      ]);
      expect(concurrentResults.every((r) => r.suppressed)).toBe(true);
      expect(repo.getActiveSuppressionCount()).toBe(3);

      // Step 3: Security message sent under v2 hits a second 5.1.1 bounce -> crosses 30d threshold across v1+v2
      nowMs += 60_000;
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const { record: sec1 } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: targetEmail,
          eventType: 'mfa_notice',
          idempotencyKey: 'rot-sec-v2-1',
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
        },
        { clock }
      );
      mockSendMail.mockRejectedValueOnce(
        Object.assign(new Error('550 5.1.1 Unknown user'), {
          code: 'EENVELOPE',
          responseCode: 550,
          response: '550 5.1.1 Unknown user',
        })
      );
      await worker.processOnce();
      const sec1State = await repo.getById(sec1.id);
      expect(sec1State.status).toBe('failed_terminal');
      expect(sec1State.adminAlert).toBe(true);
      const alertLogCall = warnSpy.mock.calls.find((c) =>
        String(c[0]).includes('Security bounce threshold reached (admin alert)')
      );
      expect(alertLogCall).toBeDefined();
      const serializedWarn = JSON.stringify(warnSpy.mock.calls);
      expect(serializedWarn).not.toContain(targetEmail);
      expect(serializedWarn).not.toContain(PEPPER_V1);
      expect(serializedWarn).not.toContain(PEPPER_V2);
      warnSpy.mockRestore();

      // Follow-up security email is blocked immediately under v2
      nowMs += 5_000;
      const { record: blockedSec } = await enqueueOutboxEmail(
        repo,
        {
          scope: 'platform',
          messageClass: 'security',
          recipientEmail: targetEmail,
          eventType: 'mfa_notice',
          idempotencyKey: 'rot-sec-v2-2',
          payload: { templateKey: 'security.mfa_notice', variables: { event: 'disabled' } },
        },
        { clock }
      );
      await worker.processOnce();
      expect((await repo.getById(blockedSec.id)).status).toBe('suppressed');

      // Step 4: Retire v1 completely -> migrated address stays suppressed, unmigrated v1-only row stops matching
      delete process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION;
      delete process.env.EMAIL_HASH_PREVIOUS_PEPPER;

      const stillSuppressed = await repo.lookupAndMigrateSuppression({
        scope: 'platform',
        organizationId: null,
        messageClass: 'security',
        recipientEmail: targetEmail,
        now: new Date(nowMs + 1000),
      });
      expect(stillSuppressed.suppressed).toBe(true);
      expect(stillSuppressed.matchedVersion).toBe(2);

      const retiredLookup = await repo.lookupAndMigrateSuppression({
        scope: 'tenant',
        organizationId: 10,
        messageClass: 'notification',
        recipientEmail: unmigratedEmail,
        now: new Date(nowMs + 1000),
      });
      expect(retiredLookup.suppressed).toBe(false);
    });

    it('PostgresEmailOutboxRepository passes current and previous HMAC hashes to SQL functions', async () => {
      process.env.EMAIL_HASH_KEY_VERSION = '2';
      process.env.EMAIL_HASH_PEPPER = PEPPER_V2;
      process.env.EMAIL_HASH_PREVIOUS_KEY_VERSION = '1';
      process.env.EMAIL_HASH_PREVIOUS_PEPPER = PEPPER_V1;

      const queryCalls = [];
      const mockClient = {
        $queryRaw: jest.fn(async (strings, ...values) => {
          queryCalls.push({ sql: strings.join('?'), values });
          if (strings.join('').includes('cfms_check_and_migrate_email_suppression')) {
            return [
              {
                suppressed: true,
                reason_code: 'HARD_BOUNCE_5_1_1',
                admin_alert: false,
                matched_version: 1,
                migrated_to_current: true,
              },
            ];
          }
          return [
            {
              recorded: true,
              duplicate: false,
              notification_suppressed: true,
              security_suppressed: false,
              admin_alert_triggered: false,
              bounce_count_30d: 1,
            },
          ];
        }),
      };

      const repo = new PostgresEmailOutboxRepository(mockClient);
      const email = 'pg-adapter@example.org';
      const now = new Date('2026-12-02T12:00:00.000Z');

      await runWithRlsContext({ mode: 'worker_email_outbox' }, () =>
        runInsideRlsTransaction(async () => {
          const res = await repo.lookupAndMigrateSuppression({
            scope: 'platform',
            organizationId: null,
            messageClass: 'notification',
            recipientEmail: email,
            now,
          });
          expect(res).toEqual({
            suppressed: true,
            reasonCode: 'HARD_BOUNCE_5_1_1',
            adminAlert: false,
            matchedVersion: 1,
            migratedToCurrent: true,
          });

          await repo.recordConfirmedHardBounce({
            outboxId: '00000000-0000-4000-8000-000000000001',
            recipientEmail: email,
            smtpCode: '5.1.1',
            reasonCode: 'HARD_BOUNCE_5_1_1',
            now,
          });
        })
      );

      const expectedV2 = computeRecipientEmailHmac(email, PEPPER_V2);
      const expectedV1 = computeRecipientEmailHmac(email, PEPPER_V1);

      expect(queryCalls[0].sql).toContain('cfms_check_and_migrate_email_suppression');
      expect(queryCalls[0].values).toContain(expectedV2);
      expect(queryCalls[0].values).toContain(2);
      expect(queryCalls[0].values).toContain(expectedV1);
      expect(queryCalls[0].values).toContain(1);

      expect(queryCalls[1].sql).toContain('cfms_record_email_bounce');
      expect(queryCalls[1].values).toContain(expectedV1);
      expect(queryCalls[1].values).toContain(1);
    });
  });
});
