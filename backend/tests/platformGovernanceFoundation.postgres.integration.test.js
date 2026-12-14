'use strict';

/**
 * Platform Governance Foundation — PostgreSQL Constraints, Triggers, Partial Unique Index,
 * Dual-Mode (`four_eyes` vs `self_administrative`) & RLS Integration Tests.
 *
 * Executed inside the isolated PostgreSQL test infrastructure (`cfms_app` NOBYPASSRLS)
 * with rollback sentinel so no test fixtures persist.
 */

const { PrismaClient } = require('@prisma/client');
const { parseTestDatabaseUrl, assertTestApplicationDatabaseTarget } = require('../src/config/testDatabaseUrl.ts');
const { applyRlsGucsToTransaction } = require('../src/prisma/rlsTransaction.ts');

const appTarget = parseTestDatabaseUrl(process.env.CFMS_TEST_DATABASE_URL, 'CFMS_TEST_DATABASE_URL');
assertTestApplicationDatabaseTarget(appTarget);

class RollbackSentinel extends Error {
  constructor() {
    super('PLATFORM_GOVERNANCE_TEST_ROLLBACK');
    this.name = 'RollbackSentinel';
  }
}

describe('Platform Governance Foundation PostgreSQL & RLS Enforcement', () => {
  let baseClient;
  let governanceActive = false;

  beforeAll(async () => {
    baseClient = new PrismaClient({ datasources: { db: { url: appTarget.url } } });

    const cols = await baseClient.$queryRaw`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'approval_requests'
        AND column_name IN ('approval_mode', 'mfa_verified_at', 'dedupe_key')
    `;
    governanceActive = Array.isArray(cols) && cols.length === 3;
    if (process.env.CFMS_RLS_VERIFICATION === 'true' && !governanceActive) {
      throw new Error('CFMS_RLS_VERIFICATION=true requires migration 20261214100000_platform_governance_foundation');
    }
  });

  afterAll(async () => {
    if (baseClient) await baseClient.$disconnect();
  });

  it('enforces self_administrative DB constraints, triggers, approved->expired, and active dedupe unique index', async () => {
    if (!governanceActive) return;

    let spCounter = 0;
    const expectTxError = async (tx, fn, pattern) => {
      const sp = `gov_sp_${++spCounter}`;
      await tx.$executeRawUnsafe(`SAVEPOINT ${sp}`);
      let caughtError = null;
      try {
        await fn();
      } catch (err) {
        caughtError = err;
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${sp}`);
      }
      await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${sp}`);
      expect(caughtError).not.toBeNull();
      if (pattern) {
        expect(caughtError.message).toMatch(pattern);
      }
    };

    const withMode = async (tx, context, fn) => {
      await applyRlsGucsToTransaction(tx, context);
      return fn();
    };

    try {
      await baseClient.$transaction(async (tx) => {
        const now = new Date();
        const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;

        const soleSa = await tx.users.create({
          data: {
            email: `gov_sa1_${suffix}@cfms.test`,
            password_hash: 'hash',
            full_name: 'Sole Super Admin',
            is_active: true,
            is_super_admin: true,
            mfa_enabled: true,
            create_date: now,
            write_date: now,
          },
        });
        // Ensure soleSa is the ONLY active Super Admin inside this rolled-back transaction
        // even if earlier suites in the same disposable clone created Super Admin fixtures.
        await tx.users.updateMany({
          where: { is_super_admin: true, is_active: true, id: { not: soleSa.id } },
          data: { is_active: false },
        });
        const operator = await tx.users.create({
          data: {
            email: `gov_op_${suffix}@cfms.test`,
            password_hash: 'hash',
            full_name: 'Platform Operator',
            is_active: true,
            is_super_admin: false,
            create_date: now,
            write_date: now,
          },
        });

        // 1. High-risk self_administrative blocked by DB CHECK / RLS even via raw SQL
        await expectTxError(
          tx,
          () =>
            withMode(tx, { mode: 'platform_admin' }, () =>
              tx.$executeRaw`
                INSERT INTO approval_requests
                  (action, approval_mode, entity_type, entity_id, payload_hash, payload_snapshot, reason, mfa_verified_at, requested_by_user_id, status, expires_at)
                VALUES
                  ('user.mfa_reset', 'self_administrative', 'user', ${operator.id}, 'h1', '{"reason":"bypass"}'::jsonb, 'Valid length reason here', NOW(), ${soleSa.id}, 'pending', NOW() + INTERVAL '1 hour')
              `
            ),
          /approval_requests_self_admin_rules_chk|42501/i
        );

        // 2. Unimplemented executor (tenant.delete) blocked by BEFORE INSERT trigger
        await expectTxError(
          tx,
          () =>
            withMode(tx, { mode: 'platform_admin' }, () =>
              tx.$executeRaw`
                INSERT INTO approval_requests
                  (action, approval_mode, entity_type, entity_id, payload_hash, requested_by_user_id, status, expires_at)
                VALUES
                  ('tenant.delete', 'four_eyes', 'organization', 999, 'h2', ${soleSa.id}, 'pending', NOW() + INTERVAL '1 hour')
              `
            ),
          /GOVERNANCE_EXECUTOR_UNAVAILABLE/
        );

        // 3. Valid sole-SA self_administrative role_template.update succeeds through approval
        const [selfReq] = await withMode(tx, { mode: 'platform_admin' }, () =>
          tx.$queryRaw`
            INSERT INTO approval_requests
              (action, approval_mode, entity_type, entity_id, payload_hash, payload_snapshot, dedupe_key, reason, mfa_verified_at, requested_by_user_id, status, expires_at)
            VALUES
              ('role_template.update', 'self_administrative', 'role_template', NULL, 'h3', '{"key":"auditor"}'::jsonb, ${`role_template.update:role_template:auditor_${suffix}`}, 'Valid sole super admin template update reason', NOW(), ${soleSa.id}, 'pending', NOW() + INTERVAL '1 hour')
            RETURNING id
          `
        );

        // Duplicate active request blocked by partial unique index
        await expectTxError(
          tx,
          () =>
            withMode(tx, { mode: 'platform_admin' }, () =>
              tx.$executeRaw`
                INSERT INTO approval_requests
                  (action, approval_mode, entity_type, entity_id, payload_hash, payload_snapshot, dedupe_key, reason, mfa_verified_at, requested_by_user_id, status, expires_at)
                VALUES
                  ('role_template.update', 'self_administrative', 'role_template', NULL, 'h3b', '{"key":"auditor"}'::jsonb, ${`role_template.update:role_template:auditor_${suffix}`}, 'Duplicate active template update attempt', NOW(), ${soleSa.id}, 'pending', NOW() + INTERVAL '1 hour')
              `
            ),
          /23505|approval_requests_active_dedupe_uidx/i
        );

        await withMode(tx, { mode: 'platform_admin' }, () =>
          tx.$executeRaw`
            UPDATE approval_requests
            SET status = 'approved', approved_by_user_id = ${soleSa.id}, resolved_at = NOW()
            WHERE id = ${selfReq.id}
          `
        );

        // 4. Adding a second active Super Admin blocks executing self_administrative request
        await tx.users.create({
          data: {
            email: `gov_sa2_${suffix}@cfms.test`,
            password_hash: 'hash',
            full_name: 'Second Super Admin',
            is_active: true,
            is_super_admin: true,
            create_date: now,
            write_date: now,
          },
        });

        await expectTxError(
          tx,
          () =>
            withMode(tx, { mode: 'platform_admin' }, () =>
              tx.$executeRaw`
                UPDATE approval_requests
                SET status = 'executed', executed_at = NOW()
                WHERE id = ${selfReq.id}
              `
            ),
          /SELF_ADMIN_EXECUTION_BLOCKED/
        );

        // 5. Elapsed approved request can transition to expired while preserving approved_by_user_id
        const [elapsedApproved] = await withMode(tx, { mode: 'platform_admin' }, () =>
          tx.$queryRaw`
            INSERT INTO approval_requests
              (action, approval_mode, entity_type, entity_id, payload_hash, dedupe_key, requested_by_user_id, status, expires_at)
            VALUES
              ('tenant.archive', 'four_eyes', 'organization', 1, 'h4', ${`tenant.archive:org:${suffix}`}, ${operator.id}, 'pending', NOW() + INTERVAL '1 hour')
            RETURNING id
          `
        );
        await withMode(tx, { mode: 'platform_admin' }, () =>
          tx.$executeRaw`
            UPDATE approval_requests
            SET status = 'approved', approved_by_user_id = ${soleSa.id}, resolved_at = NOW()
            WHERE id = ${elapsedApproved.id}
          `
        );
        // Non-expired approved cannot be marked expired in SQL
        await expectTxError(
          tx,
          () =>
            withMode(tx, { mode: 'platform_admin' }, () =>
              tx.$executeRaw`
                UPDATE approval_requests SET status = 'expired' WHERE id = ${elapsedApproved.id}
              `
            ),
          /APPROVAL_REQUEST_NOT_EXPIRED/
        );

        // Truly elapsed approved request transitions approved -> expired while preserving approver and freeing dedupe_key
        const shortDedupe = `tenant.archive:org2:${suffix}`;
        const [shortApproved] = await withMode(tx, { mode: 'platform_admin' }, () =>
          tx.$queryRaw`
            INSERT INTO approval_requests
              (action, approval_mode, entity_type, entity_id, payload_hash, dedupe_key, requested_by_user_id, status, expires_at)
            VALUES
              ('tenant.archive', 'four_eyes', 'organization', 2, 'h5', ${shortDedupe}, ${operator.id}, 'pending', pg_catalog.clock_timestamp() + INTERVAL '60 milliseconds')
            RETURNING id
          `
        );
        await withMode(tx, { mode: 'platform_admin' }, () =>
          tx.$executeRaw`
            UPDATE approval_requests
            SET status = 'approved', approved_by_user_id = ${soleSa.id}, resolved_at = pg_catalog.clock_timestamp()
            WHERE id = ${shortApproved.id}
          `
        );
        await tx.$executeRaw`SELECT pg_catalog.pg_sleep(0.09)`;
        await withMode(tx, { mode: 'platform_admin' }, () =>
          tx.$executeRaw`
            UPDATE approval_requests SET status = 'expired' WHERE id = ${shortApproved.id}
          `
        );
        const expiredRow = await withMode(tx, { mode: 'platform_admin' }, () =>
          tx.approval_requests.findUnique({ where: { id: shortApproved.id } })
        );
        expect(expiredRow?.status).toBe('expired');
        expect(expiredRow?.approved_by_user_id).toBe(soleSa.id);

        // Once expired, a new active request with the same dedupe_key is permitted
        const [recreatedReq] = await withMode(tx, { mode: 'platform_admin' }, () =>
          tx.$queryRaw`
            INSERT INTO approval_requests
              (action, approval_mode, entity_type, entity_id, payload_hash, dedupe_key, requested_by_user_id, status, expires_at)
            VALUES
              ('tenant.archive', 'four_eyes', 'organization', 2, 'h5', ${shortDedupe}, ${operator.id}, 'pending', NOW() + INTERVAL '1 hour')
            RETURNING id
          `
        );
        expect(recreatedReq?.id).toBeGreaterThan(0);

        throw new RollbackSentinel();
      }, { timeout: 15000 });
    } catch (err) {
      if (!(err instanceof RollbackSentinel)) {
        throw err;
      }
    }
  });
});
