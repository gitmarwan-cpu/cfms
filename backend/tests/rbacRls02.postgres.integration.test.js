'use strict';

/**
 * RBAC-RLS-02 — PostgreSQL RLS, Immutability & Four-Eyes Integration Tests
 * for `approval_requests` and `impersonation_sessions`.
 *
 * Runs all fixture setup and assertions inside a single interactive `cfms_app`
 * (`NOBYPASSRLS`) transaction with `applyRlsGucsToTransaction(tx, context)`,
 * `SAVEPOINT` / `ROLLBACK TO SAVEPOINT` isolation for expected rejections, and
 * an unconditional rollback sentinel so no test fixtures or immutable rows
 * persist in `cfms_test`.
 */

const { PrismaClient } = require('@prisma/client');
const { parseTestDatabaseUrl, assertTestApplicationDatabaseTarget } = require('../src/config/testDatabaseUrl.ts');
const { applyRlsGucsToTransaction } = require('../src/prisma/rlsTransaction.ts');

const appTarget = parseTestDatabaseUrl(process.env.CFMS_TEST_DATABASE_URL, 'CFMS_TEST_DATABASE_URL');
assertTestApplicationDatabaseTarget(appTarget);

class RollbackSentinel extends Error {
  constructor() {
    super('RBAC_RLS_02_TEST_ROLLBACK');
    this.name = 'RollbackSentinel';
  }
}

describe('RBAC-RLS-02 PostgreSQL Integration Verification', () => {
  let baseClient;
  let rls02Active = false;

  beforeAll(async () => {
    baseClient = new PrismaClient({ datasources: { db: { url: appTarget.url } } });

    const rows = await baseClient.$queryRaw`
      SELECT c.relname, c.relrowsecurity
      FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace
        AND c.relname IN ('approval_requests', 'impersonation_sessions')
    `;
    const byName = new Map(rows.map((r) => [r.relname, Boolean(r.relrowsecurity)]));
    rls02Active = Boolean(byName.get('approval_requests') && byName.get('impersonation_sessions'));

    if (process.env.CFMS_RLS_VERIFICATION === 'true' && !rls02Active) {
      throw new Error(
        'CFMS_RLS_VERIFICATION=true requires migration 20261126140000_rbac_rls_02_approvals_impersonation to be applied on cfms_test'
      );
    }
  });

  afterAll(async () => {
    if (baseClient) await baseClient.$disconnect();
  });

  it('verifies cfms_app NOBYPASSRLS and skips live RLS assertions only if 20261126140000 is not yet applied', async () => {
    const roleRows = await baseClient.$queryRaw`
      SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user
    `;
    expect(roleRows[0]?.rolbypassrls).toBe(false);
    if (!rls02Active) {
      return;
    }
    expect(rls02Active).toBe(true);
  });

  it('enforces approval_requests & impersonation_sessions RLS, immutability, and negative cases when active', async () => {
    if (!rls02Active) return;

    let spCounter = 0;
    const expectTxError = async (tx, fn, pattern) => {
      const sp = `sp_${++spCounter}`;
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
      await baseClient.$transaction(
        async (tx) => {
          const now = new Date();
          const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
          const org = await tx.organizations.create({
            data: {
              legal_name: `Test Org ${suffix}`,
              slug: `rls02-test-org-${suffix}`.replace(/_/g, '-'),
              code: `RLS02_${suffix}`,
              is_active: true,
              create_date: now,
              write_date: now,
            },
          });
          const requester = await tx.users.create({
            data: {
              email: `req_${suffix}@cfms.test`,
              password_hash: 'hash',
              full_name: 'Requester',
              is_active: true,
              is_super_admin: false,
              create_date: now,
              write_date: now,
            },
          });
          const approver = await tx.users.create({
            data: {
              email: `app_${suffix}@cfms.test`,
              password_hash: 'hash',
              full_name: 'Approver',
              is_active: true,
              is_super_admin: false,
              create_date: now,
              write_date: now,
            },
          });
          const superAdmin = await tx.users.create({
            data: {
              email: `sa_${suffix}@cfms.test`,
              password_hash: 'hash',
              full_name: 'Super Admin',
              is_active: true,
              is_super_admin: true,
              create_date: now,
              write_date: now,
            },
          });

          // 1. Fail-closed when app.rls_mode is unset or tenant mode
          expect(
            await withMode(tx, null, () => tx.approval_requests.findMany({ take: 5 }))
          ).toEqual([]);
          expect(
            await withMode(tx, null, () => tx.impersonation_sessions.findMany({ take: 5 }))
          ).toEqual([]);
          expect(
            await withMode(tx, { mode: 'tenant', organizationId: org.id }, () =>
              tx.approval_requests.findMany({ take: 5 })
            )
          ).toEqual([]);
          expect(
            await withMode(tx, { mode: 'tenant', organizationId: org.id }, () =>
              tx.impersonation_sessions.findMany({ take: 5 })
            )
          ).toEqual([]);

          // 2. Reject pre-approved INSERT under platform_admin
          await expectTxError(
            tx,
            () =>
              withMode(tx, { mode: 'platform_admin' }, () =>
                tx.$executeRaw`
                  INSERT INTO approval_requests
                    (action, organization_id, entity_type, entity_id, payload_hash, requested_by_user_id, approved_by_user_id, status, resolved_at, expires_at)
                  VALUES
                    ('tenant.archive', ${org.id}, 'organization', ${org.id}, 'abc', ${requester.id}, ${approver.id}, 'approved', NOW(), NOW() + INTERVAL '1 hour')
                `
              ),
            /42501|row-level security policy/i
          );

          // 3. Valid pending INSERT under platform_admin
          const [req1] = await withMode(tx, { mode: 'platform_admin' }, () =>
            tx.$queryRaw`
              INSERT INTO approval_requests
                (action, organization_id, entity_type, entity_id, payload_hash, requested_by_user_id, status, expires_at)
              VALUES
                ('tenant.archive', ${org.id}, 'organization', ${org.id}, 'hash1', ${requester.id}, 'pending', NOW() + INTERVAL '1 hour')
              RETURNING id
            `
          );

          // 4. Negative: field tampering rejected
          await expectTxError(
            tx,
            () =>
              withMode(tx, { mode: 'platform_admin' }, () =>
                tx.$executeRaw`
                  UPDATE approval_requests SET payload_hash = 'tampered' WHERE id = ${req1.id}
                `
              ),
            /APPROVAL_REQUEST_IMMUTABLE_FIELD/
          );

          // 5. Negative: self-approval & self-rejection rejected
          await expectTxError(
            tx,
            () =>
              withMode(tx, { mode: 'platform_admin' }, () =>
                tx.$executeRaw`
                  UPDATE approval_requests
                  SET status = 'approved', approved_by_user_id = ${requester.id}, resolved_at = NOW()
                  WHERE id = ${req1.id}
                `
              ),
            /FOUR_EYES_VIOLATION|approval_requests_different_approver|42501/i
          );

          await expectTxError(
            tx,
            () =>
              withMode(tx, { mode: 'platform_admin' }, () =>
                tx.$executeRaw`
                  UPDATE approval_requests
                  SET status = 'rejected', rejected_by_user_id = ${requester.id}, resolved_at = NOW()
                  WHERE id = ${req1.id}
                `
              ),
            /FOUR_EYES_VIOLATION|approval_requests_different_rejecter|42501/i
          );

          // 6. Negative: executed_at before approval / invalid state transition
          await expectTxError(
            tx,
            () =>
              withMode(tx, { mode: 'platform_admin' }, () =>
                tx.$executeRaw`
                  UPDATE approval_requests
                  SET status = 'executed', approved_by_user_id = ${approver.id}, resolved_at = NOW(), executed_at = NOW()
                  WHERE id = ${req1.id}
                `
              ),
            /APPROVAL_REQUEST_INVALID_TRANSITION/
          );

          // 7. Negative: pending -> cancelled with fabricated approver rejected
          await expectTxError(
            tx,
            () =>
              withMode(tx, { mode: 'platform_admin' }, () =>
                tx.$executeRaw`
                  UPDATE approval_requests
                  SET status = 'cancelled', approved_by_user_id = ${approver.id}, resolved_at = NOW()
                  WHERE id = ${req1.id}
                `
              ),
            /APPROVAL_REQUEST_FABRICATED_APPROVER/
          );

          // 8. Positive: approve -> cancel preserves original approver, then terminal lock blocks reopening
          await withMode(tx, { mode: 'platform_admin' }, () =>
            tx.$executeRaw`
              UPDATE approval_requests
              SET status = 'approved', approved_by_user_id = ${approver.id}, resolved_at = NOW()
              WHERE id = ${req1.id}
            `
          );

          await expectTxError(
            tx,
            () =>
              withMode(tx, { mode: 'platform_admin' }, () =>
                tx.$executeRaw`
                  UPDATE approval_requests
                  SET status = 'cancelled', approved_by_user_id = NULL
                  WHERE id = ${req1.id}
                `
              ),
            /APPROVAL_REQUEST_IMMUTABLE_APPROVER/
          );

          await withMode(tx, { mode: 'platform_admin' }, () =>
            tx.$executeRaw`
              UPDATE approval_requests SET status = 'cancelled' WHERE id = ${req1.id}
            `
          );

          // Terminal state: RLS USING hides cancelled rows from UPDATE (0 rows affected)
          const reopenCount = await withMode(tx, { mode: 'platform_admin' }, () =>
            tx.$executeRaw`
              UPDATE approval_requests SET status = 'pending' WHERE id = ${req1.id}
            `
          );
          expect(reopenCount).toBe(0);

          // DELETE denied (database privilege boundary on approval_requests)
          await expectTxError(
            tx,
            () =>
              withMode(tx, { mode: 'platform_admin' }, () =>
                tx.$executeRaw`DELETE FROM approval_requests WHERE id = ${req1.id}`
              ),
            /42501[\s\S]*permission denied for table approval_requests/i
          );

          // 9. Impersonation: Super Admin actor blocked by RLS INSERT WITH CHECK
          await expectTxError(
            tx,
            () =>
              withMode(tx, { mode: 'platform_admin' }, () =>
                tx.$executeRaw`
                  INSERT INTO impersonation_sessions
                    (actor_user_id, target_user_id, organization_id, reason, ticket_id, mfa_verified_at, started_at, expires_at)
                  VALUES
                    (${superAdmin.id}, ${requester.id}, ${org.id}, 'Valid support ticket reason', 'SUP-100', NOW(), NOW(), NOW() + INTERVAL '15 minutes')
                `
              ),
            /42501|row-level security policy/i
          );

          // 10. Impersonation: valid INSERT, restricted auth_user SELECT, close & immutability
          const [sess] = await withMode(tx, { mode: 'platform_admin' }, () =>
            tx.$queryRaw`
              INSERT INTO impersonation_sessions
                (actor_user_id, target_user_id, organization_id, reason, ticket_id, mfa_verified_at, started_at, expires_at)
              VALUES
                (${approver.id}, ${requester.id}, ${org.id}, 'Valid support ticket reason', 'SUP-101', NOW(), NOW(), NOW() + INTERVAL '15 minutes')
              RETURNING id
            `
          );

          const targetVisible = await withMode(tx, { mode: 'auth_user', userId: requester.id }, () =>
            tx.impersonation_sessions.findMany({ where: { id: sess.id } })
          );
          expect(targetVisible).toHaveLength(1);

          const unrelatedVisible = await withMode(tx, { mode: 'auth_user', userId: superAdmin.id }, () =>
            tx.impersonation_sessions.findMany({ where: { id: sess.id } })
          );
          expect(unrelatedVisible).toEqual([]);

          // Active session (ended_at IS NULL): tampering with immutable fields must be rejected by trigger
          await expectTxError(
            tx,
            () =>
              withMode(tx, { mode: 'platform_admin' }, () =>
                tx.$executeRaw`
                  UPDATE impersonation_sessions SET ticket_id = 'TAMPERED-999' WHERE id = ${sess.id}
                `
              ),
            /IMPERSONATION_SESSION_IMMUTABLE_FIELD/
          );

          await withMode(tx, { mode: 'platform_admin' }, () =>
            tx.$executeRaw`
              UPDATE impersonation_sessions SET ended_at = NOW() WHERE id = ${sess.id}
            `
          );

          // Ended session cannot be updated (0 rows via RLS USING)
          const endedUpdateCount = await withMode(tx, { mode: 'platform_admin' }, () =>
            tx.$executeRaw`
              UPDATE impersonation_sessions SET ended_at = NOW() WHERE id = ${sess.id}
            `
          );
          expect(endedUpdateCount).toBe(0);

          // DELETE denied (database privilege boundary on impersonation_sessions)
          await expectTxError(
            tx,
            () =>
              withMode(tx, { mode: 'platform_admin' }, () =>
                tx.$executeRaw`DELETE FROM impersonation_sessions WHERE id = ${sess.id}`
              ),
            /42501[\s\S]*permission denied for table impersonation_sessions/i
          );

          throw new RollbackSentinel();
        },
        { timeout: 15000 }
      );
    } catch (err) {
      if (!(err instanceof RollbackSentinel)) {
        throw err;
      }
    }
  });
});
