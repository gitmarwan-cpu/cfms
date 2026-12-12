'use strict';

const {
  PostgresEmailOutboxRepository,
} = require('../src/services/postgresEmailOutboxRepository');
const {
  validateOutboxPayload,
} = require('../src/services/emailOutboxTypes');
const {
  resolveEmailHashKeyConfig,
  computeRecipientEmailHmac,
  computeRecipientEmailHashesForLookup,
} = require('../src/utils/emailRecipientHash');
const { runWithRlsContext, runInsideRlsTransaction } = require('../src/utils/rlsContext');
const { deriveSchemaAndRlsInventory } = require('../src/prisma/rlsInventory');

describe('Phase 3A-1: PostgreSQL Email Outbox Adapter, Validation & Inventory (Unit)', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env = {
      ...savedEnv,
      EMAIL_HASH_PEPPER: 'unit-test-pepper-at-least-16-chars',
      EMAIL_HASH_KEY_VERSION: '2',
      EMAIL_HASH_PREVIOUS_PEPPER: 'unit-test-old-pepper-16-chars',
      EMAIL_HASH_PREVIOUS_KEY_VERSION: '1',
      SETTINGS_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    };
  });

  afterAll(() => {
    process.env = savedEnv;
  });

  describe('Active RLS transaction guard on enqueue', () => {
    it('refuses enqueue outside an active rlsTransaction without opening a transaction', async () => {
      const mockTx = {
        $queryRaw: jest.fn(),
      };
      const repo = new PostgresEmailOutboxRepository(mockTx);

      const sampleInput = {
        scope: 'platform',
        messageClass: 'security',
        organizationId: null,
        recipientEmail: 'user@example.org',
        eventType: 'mfa_notice',
        idempotencyKey: 'evt-1',
        payloadFingerprint: 'a'.repeat(64),
        payload: { templateKey: 'security.mfa_notice', variables: { event: 'enrolled' } },
        maxAttempts: 5,
        expiresAt: new Date(Date.now() + 60_000),
      };

      // Outside any RLS context / transaction
      await expect(repo.enqueue(sampleInput, new Date())).rejects.toMatchObject({
        statusCode: 500,
        details: { code: 'OUTBOX_REQUIRES_ACTIVE_RLS_TRANSACTION' },
      });

      // Inside RLS context but NOT inside an active rlsTransaction
      await expect(
        runWithRlsContext({ mode: 'platform_admin' }, () => repo.enqueue(sampleInput, new Date()))
      ).rejects.toMatchObject({
        statusCode: 500,
        details: { code: 'OUTBOX_REQUIRES_ACTIVE_RLS_TRANSACTION' },
      });

      // Root PrismaClient (with $transaction) rejected even inside rlsTransaction
      const rootClientLike = {
        $transaction: jest.fn(),
        $queryRaw: jest.fn(),
      };
      const rootRepo = new PostgresEmailOutboxRepository(rootClientLike);
      await expect(
        runWithRlsContext({ mode: 'platform_admin' }, () =>
          runInsideRlsTransaction(() => rootRepo.enqueue(sampleInput, new Date()))
        )
      ).rejects.toMatchObject({
        statusCode: 500,
        details: { code: 'OUTBOX_REQUIRES_TX_CLIENT' },
      });

      expect(mockTx.$queryRaw).not.toHaveBeenCalled();
      expect(rootClientLike.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('Per-template allowlist & recursive payload validation', () => {
    it('rejects unknown templates, unallowlisted variables, password_reset, and nested forbidden keys', () => {
      expect(() =>
        validateOutboxPayload({
          templateKey: 'security.password_reset',
          variables: { event: 'reset' },
        })
      ).toThrow();

      expect(() =>
        validateOutboxPayload({
          templateKey: 'security.mfa_notice',
          variables: { event: 'enrolled', extraField: 'nope' },
        })
      ).toThrow();

      expect(() =>
        validateOutboxPayload({
          templateKey: 'security.mfa_notice',
          variables: { event: 'enrolled', nested: { token: 'secret' } },
        })
      ).toThrow();

      const valid = validateOutboxPayload({
        templateKey: 'security.mfa_notice',
        variables: { event: 'enrolled', occurredAt: '2026-12-07T00:00:00Z' },
        language: 'ar',
      });
      expect(valid.variables).toEqual({ event: 'enrolled', occurredAt: '2026-12-07T00:00:00Z' });
    });
  });

  describe('Recipient HMAC-SHA256 pepper isolation & dual-version lookup', () => {
    it('rejects missing pepper or reusing SETTINGS_ENCRYPTION_KEY', () => {
      delete process.env.EMAIL_HASH_PEPPER;
      expect(() => resolveEmailHashKeyConfig()).toThrow(/EMAIL_HASH_PEPPER/);

      process.env.EMAIL_HASH_PEPPER = process.env.SETTINGS_ENCRYPTION_KEY;
      expect(() => resolveEmailHashKeyConfig()).toThrow(/SETTINGS_ENCRYPTION_KEY/);
    });

    it('normalizes address deterministically and computes dual-version hashes during rotation', () => {
      const h1 = computeRecipientEmailHmac('  Alice@Example.ORG ', 'pepper-secret-123456');
      const h2 = computeRecipientEmailHmac('alice@example.org', 'pepper-secret-123456');
      expect(h1).toBe(h2);
      expect(h1).toMatch(/^[a-f0-9]{64}$/);

      const lookup = computeRecipientEmailHashesForLookup('Alice@Example.ORG');
      expect(lookup.current.version).toBe(2);
      expect(lookup.previous.version).toBe(1);
      expect(lookup.current.hash).not.toBe(lookup.previous.hash);
    });
  });

  describe('Prisma, RLS inventory & SECURITY DEFINER SQL hardening checks', () => {
    it('derives email_outbox, email_suppressions, and email_bounce_events with RLS policies', () => {
      const inventory = deriveSchemaAndRlsInventory();
      expect(inventory.rlsTables).toEqual(
        expect.arrayContaining(['email_outbox', 'email_suppressions', 'email_bounce_events'])
      );
      const outboxPolicies = inventory.policies.filter((p) => p.tableName === 'email_outbox');
      expect(outboxPolicies.map((p) => p.command).sort()).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    });

    it('authenticates SECURITY DEFINER callers via pg_catalog.session_user (never current_user) and revokes PUBLIC EXECUTE', () => {
      const fs = require('node:fs');
      const path = require('node:path');
      const migrationSql = fs.readFileSync(
        path.resolve(__dirname, '../prisma/migrations/20261207100000_add_email_outbox_foundation/migration.sql'),
        'utf8'
      );

      const workerFunctions = [
        'cfms_claim_email_outbox_batch',
        'cfms_recover_expired_email_outbox_leases',
        'cfms_sweep_expired_email_outbox',
        'cfms_complete_email_outbox',
        'cfms_get_worker_email_smtp_settings',
      ];

      for (const fn of workerFunctions) {
        const fnMatch = migrationSql.match(
          new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\b[\\s\\S]*?\\$\\$;`)
        );
        expect(fnMatch).not.toBeNull();
        const fnBody = fnMatch[0];

        expect(fnBody).toMatch(/\bSECURITY DEFINER\b/);
        expect(fnBody).toContain('SET search_path = pg_catalog, public, pg_temp');
        expect(fnBody).toMatch(/\bsession_user\s+NOT IN\s*\('cfms_email_worker'\)/);
        expect(fnBody).not.toMatch(/\bpg_catalog\.session_user\b/);
        expect(fnBody).toMatch(/public\.cfms_rls_mode\(\)\s*<>\s*'worker_email_outbox'/);
        expect(fnBody).not.toMatch(/\bcurrent_user\b/i);
        expect(migrationSql).toContain(`REVOKE ALL ON FUNCTION public.${fn}(`);
      }
    });
  });
});
