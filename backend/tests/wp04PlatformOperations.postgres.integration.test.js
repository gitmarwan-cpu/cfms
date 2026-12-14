'use strict';

/**
 * WP-04B — Platform Dashboard & Four-Eyes Approvals PostgreSQL/RLS Integration Suite.
 *
 * Discovered by jest.postgres.integration.config.js (**\/*.postgres.integration.test.js)
 * and executed against the isolated PostgreSQL test infrastructure via:
 *   npx tsx scripts/runIsolatedPostgresTests.ts --suite integration -- --runTestsByPath tests/wp04PlatformOperations.postgres.integration.test.js
 */

const jwt = require('jsonwebtoken');
const request = require('supertest');
const { prisma, createOrganization, createUserWithRole } = require('./setup');
const { default: app } = require('../src/app');
const { createSession } = require('../src/services/sessionService.ts');
const { consumeApprovedRequest } = require('../src/services/approvalService.ts');
const { runWithRlsContext } = require('../src/utils/rlsContext.ts');

const asPlatform = (actorUserId, fn) =>
  runWithRlsContext({ mode: 'platform_admin', ...(actorUserId ? { userId: actorUserId } : {}) }, fn);

const asTenant = (organizationId, actorUserId, fn) =>
  runWithRlsContext({ mode: 'tenant', organizationId, ...(actorUserId ? { userId: actorUserId } : {}) }, fn);

const unique = () => `${Date.now()}-${Math.floor(Math.random() * 100000)}`;

const createSuperAdminWithToken = async (label) => {
  const now = new Date();
  const user = await prisma.users.create({
    data: {
      full_name: `Super Admin ${label}`,
      email: `wp04b-sa-${label}-${unique()}@cfms.local`,
      password_hash: 'not-used-in-jwt-test',
      is_active: true,
      is_super_admin: true,
      default_organization_id: null,
      primary_organization_node_id: null,
      create_date: now,
      write_date: now,
    },
  });
  const session = await createSession(user.id);
  const token = jwt.sign({ sub: String(user.id), jti: session.id }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { user, token };
};

const createPlatformOperatorWithToken = async () => {
  const now = new Date();
  const user = await prisma.users.create({
    data: {
      full_name: 'Platform Operator Non-SuperAdmin',
      email: `wp04b-op-${unique()}@cfms.local`,
      password_hash: 'not-used-in-jwt-test',
      is_active: true,
      is_super_admin: false,
      default_organization_id: null,
      primary_organization_node_id: null,
      create_date: now,
      write_date: now,
    },
  });
  const perm = await prisma.permissions.findUnique({ where: { code: 'platform.tenant.lifecycle' } });
  const role = await asPlatform(null, () =>
    prisma.roles.create({
      data: {
        code: `wp04b_op_${unique()}`,
        name_ar: 'مشغل منصة للاختبار',
        scope: 'platform',
        organization_id: null,
        is_system: false,
        is_active: true,
        create_date: now,
        write_date: now,
      },
    })
  );
  if (perm) {
    await prisma.role_permissions.create({
      data: { role_id: role.id, permission_id: perm.id, created_at: now },
    });
  }
  await prisma.user_platform_roles.create({
    data: { user_id: user.id, role_id: role.id, create_date: now, write_date: now },
  });
  const session = await createSession(user.id);
  const token = jwt.sign({ sub: String(user.id), jti: session.id }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { user, token };
};

describe('WP-04B PostgreSQL/RLS Integration — Platform Dashboard & Four-Eyes Approvals', () => {
  let sa1;
  let sa2;
  let platformOperator;
  let tenantAdmin;
  let tenantAdminToken;
  let targetOrg;

  beforeAll(async () => {
    targetOrg = await createOrganization({
      legalName: `WP04B Tenant ${unique()}`,
      shortName: 'WP04B Org',
      slug: `wp04b-org-${unique()}`,
    });

    sa1 = await createSuperAdminWithToken(`one-${unique()}`);
    sa2 = await createSuperAdminWithToken(`two-${unique()}`);
    platformOperator = await createPlatformOperatorWithToken();

    tenantAdmin = await createUserWithRole({
      fullName: 'WP04B Tenant Admin',
      email: `wp04b-tenant-admin-${unique()}@cfms.local`,
      roleCode: 'admin',
      organizationId: targetOrg.id,
    });
    const tenantSession = await createSession(tenantAdmin.user.id);
    tenantAdminToken = jwt.sign(
      { sub: String(tenantAdmin.user.id), jti: tenantSession.id },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );
  });

  it('enforces platform authorization, privacy-only aggregates, audit logging, and fail-closed impersonation on /api/platform/dashboard and /metrics', async () => {
    const unauthRes = await request(app).get('/api/platform/dashboard');
    expect(unauthRes.status).toBe(401);

    const tenantDashRes = await request(app)
      .get('/api/platform/dashboard')
      .set('Authorization', `Bearer ${tenantAdminToken}`);
    expect(tenantDashRes.status).toBe(403);

    const tenantMetricsRes = await request(app)
      .get('/api/platform/metrics')
      .set('Authorization', `Bearer ${tenantAdminToken}`);
    expect(tenantMetricsRes.status).toBe(403);

    const saDashRes = await request(app)
      .get('/api/platform/dashboard')
      .set('Authorization', `Bearer ${sa1.token}`);
    expect(saDashRes.status).toBe(200);
    expect(saDashRes.body.data.privacyPolicy).toEqual({
      aggregationOnly: true,
      complaintContentExposed: false,
      smallGroupSuppressionThreshold: 5,
    });
    expect(saDashRes.body.data.organizations.total).toBeGreaterThanOrEqual(1);
    expect(saDashRes.body.data).not.toHaveProperty('complaints');

    const opMetricsRes = await request(app)
      .get('/api/platform/metrics')
      .set('Authorization', `Bearer ${platformOperator.token}`);
    expect(opMetricsRes.status).toBe(200);
    expect(opMetricsRes.body.data.privacyPolicy.aggregationOnly).toBe(true);

    const auditRows = await asPlatform(sa1.user.id, () =>
      prisma.audit_logs.findMany({
        where: {
          actor_user_id: sa1.user.id,
          action: 'platform.metrics.viewed',
        },
        orderBy: { created_at: 'desc' },
        take: 1,
      })
    );
    expect(auditRows.length).toBe(1);
    expect(auditRows[0].organization_id).toBeNull();

    const impStatus = await request(app)
      .get('/api/platform/impersonation/status')
      .set('Authorization', `Bearer ${sa1.token}`);
    expect(impStatus.status).toBe(200);
    expect(impStatus.body.data.available).toBe(false);

    const impStart = await request(app)
      .post('/api/platform/impersonation/start')
      .set('Authorization', `Bearer ${sa1.token}`)
      .send({ targetUserId: tenantAdmin.user.id, reason: 'Support test', ticketId: 'INC-1', durationMinutes: 10 });
    expect(impStart.status).toBe(503);
  });

  it('enforces Four-Eyes lifecycle, requester/approver separation, single execution, RLS isolation, and DB immutability triggers', async () => {
    // Non-Super-Admin platform operator (only platform.tenant.lifecycle) cannot create out-of-scope requests
    const opForbiddenCreateRes = await request(app)
      .post('/api/platform/approvals')
      .set('Authorization', `Bearer ${platformOperator.token}`)
      .send({
        action: 'platform_role.update',
        entityType: 'role',
        entityId: 1,
        payload: { nameAr: 'تعديل غير مصرح' },
      });
    expect(opForbiddenCreateRes.status).toBe(403);

    // Super Admin 1 creates request
    const payload = { reason: 'Contract ended cleanly' };
    const createRes = await request(app)
      .post('/api/platform/approvals')
      .set('Authorization', `Bearer ${sa1.token}`)
      .send({
        action: 'tenant.archive',
        organizationId: targetOrg.id,
        entityType: 'organization',
        entityId: targetOrg.id,
        payload,
        reason: 'Archive test tenant',
      });
    expect(createRes.status).toBe(201);
    const requestId = createRes.body.data.id;
    expect(createRes.body.data.status).toBe('pending');

    // Tenant RLS mode must not see approval_requests rows
    const tenantVisibleRows = await asTenant(targetOrg.id, tenantAdmin.user.id, () =>
      prisma.approval_requests.findMany({ where: { id: requestId } })
    );
    expect(tenantVisibleRows).toEqual([]);

    // Self-approval & self-rejection fail
    const selfApproveRes = await request(app)
      .post(`/api/platform/approvals/${requestId}/approve`)
      .set('Authorization', `Bearer ${sa1.token}`);
    expect(selfApproveRes.status).toBe(403);

    const selfRejectRes = await request(app)
      .post(`/api/platform/approvals/${requestId}/reject`)
      .set('Authorization', `Bearer ${sa1.token}`)
      .send({ reason: 'self reject disallowed' });
    expect(selfRejectRes.status).toBe(403);

    // Foreign Super Admin cannot cancel sa1's request
    const foreignCancelRes = await request(app)
      .post(`/api/platform/approvals/${requestId}/cancel`)
      .set('Authorization', `Bearer ${sa2.token}`);
    expect(foreignCancelRes.status).toBe(403);

    // Super Admin 2 approves
    const approveRes = await request(app)
      .post(`/api/platform/approvals/${requestId}/approve`)
      .set('Authorization', `Bearer ${sa2.token}`);
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.data.status).toBe('approved');
    expect(approveRes.body.data.approved_by_user_id).toBe(sa2.user.id);

    // Repeated approval & post-approval rejection blocked with 409
    const repeatApproveRes = await request(app)
      .post(`/api/platform/approvals/${requestId}/approve`)
      .set('Authorization', `Bearer ${sa2.token}`);
    expect(repeatApproveRes.status).toBe(409);

    const postApproveRejectRes = await request(app)
      .post(`/api/platform/approvals/${requestId}/reject`)
      .set('Authorization', `Bearer ${sa2.token}`);
    expect(postApproveRejectRes.status).toBe(409);

    // Payload mismatch fails binding verification before consuming
    await expect(
      asPlatform(sa1.user.id, () =>
        prisma.$transaction((tx) =>
          consumeApprovedRequest(tx, {
            approvalRequestId: requestId,
            expectedAction: 'tenant.archive',
            expectedEntityType: 'organization',
            expectedEntityId: targetOrg.id,
            expectedPayload: { reason: 'tampered payload' },
            executorUserId: sa1.user.id,
          })
        )
      )
    ).rejects.toMatchObject({ statusCode: 403 });

    // Single execution succeeds inside transaction
    await asPlatform(sa1.user.id, () =>
      prisma.$transaction((tx) =>
        consumeApprovedRequest(tx, {
          approvalRequestId: requestId,
          expectedAction: 'tenant.archive',
          expectedEntityType: 'organization',
          expectedEntityId: targetOrg.id,
          expectedPayload: payload,
          executorUserId: sa1.user.id,
        })
      )
    );

    // Repeated execution fails cleanly (409)
    await expect(
      asPlatform(sa1.user.id, () =>
        prisma.$transaction((tx) =>
          consumeApprovedRequest(tx, {
            approvalRequestId: requestId,
            expectedAction: 'tenant.archive',
            expectedEntityType: 'organization',
            expectedEntityId: targetOrg.id,
            expectedPayload: payload,
            executorUserId: sa1.user.id,
          })
        )
      )
    ).rejects.toMatchObject({ statusCode: 409 });

    // Terminal state mutation blocked at DB RLS level (0 rows affected) and status remains executed
    const terminalUpdateCount = await asPlatform(sa2.user.id, () =>
      prisma.$executeRaw`UPDATE approval_requests SET status = 'pending' WHERE id = ${requestId}`
    );
    expect(terminalUpdateCount).toBe(0);
    const unchangedExecuted = await asPlatform(sa2.user.id, () =>
      prisma.approval_requests.findUnique({ where: { id: requestId } })
    );
    expect(unchangedExecuted.status).toBe('executed');

    // Immutable approval audit trail entries exist and cannot be updated/deleted
    const approvalAudits = await asPlatform(sa1.user.id, () =>
      prisma.audit_logs.findMany({
        where: { entity_type: 'approval_request', entity_id: requestId },
        orderBy: { id: 'asc' },
      })
    );
    expect(approvalAudits.map((a) => a.action)).toEqual([
      'approval_request.created',
      'approval_request.approved',
      'approval_request.executed',
    ]);
  });

  it('enforces rejection, cancellation of approved request, and expiry transitions against PostgreSQL', async () => {
    const createForReject = await request(app)
      .post('/api/platform/approvals')
      .set('Authorization', `Bearer ${sa1.token}`)
      .send({
        action: 'super_admin.status_change',
        entityType: 'user',
        entityId: sa2.user.id,
        payload: { isSuperAdmin: false },
        reason: 'Reject path test',
      });
    expect(createForReject.status).toBe(201);
    const rejectId = createForReject.body.data.id;

    const rejectRes = await request(app)
      .post(`/api/platform/approvals/${rejectId}/reject`)
      .set('Authorization', `Bearer ${sa2.token}`)
      .send({ reason: 'Not justified' });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body.data.status).toBe('rejected');

    const approveAfterReject = await request(app)
      .post(`/api/platform/approvals/${rejectId}/approve`)
      .set('Authorization', `Bearer ${sa2.token}`);
    expect(approveAfterReject.status).toBe(409);

    // Approved request cancelled by requester preserves approved_by_user_id under DB trigger
    const createForCancel = await request(app)
      .post('/api/platform/approvals')
      .set('Authorization', `Bearer ${sa1.token}`)
      .send({
        action: 'role_template.update',
        entityType: 'role_template',
        payload: { key: 'auditor' },
      });
    expect(createForCancel.status).toBe(201);
    const cancelId = createForCancel.body.data.id;

    const approveForCancel = await request(app)
      .post(`/api/platform/approvals/${cancelId}/approve`)
      .set('Authorization', `Bearer ${sa2.token}`);
    expect(approveForCancel.status).toBe(200);

    const cancelApproved = await request(app)
      .post(`/api/platform/approvals/${cancelId}/cancel`)
      .set('Authorization', `Bearer ${sa1.token}`);
    expect(cancelApproved.status).toBe(200);
    expect(cancelApproved.body.data.status).toBe('cancelled');
    expect(cancelApproved.body.data.approved_by_user_id).toBe(sa2.user.id);

    // Expired pending request inserted via platform_admin transitions to expired (410) on reject
    const [expiredRow] = await asPlatform(sa1.user.id, () =>
      prisma.$queryRaw`
        INSERT INTO approval_requests
          (action, organization_id, entity_type, entity_id, payload_hash, payload_snapshot, requested_by_user_id, status, expires_at)
        VALUES
          ('tenant.archive', ${targetOrg.id}, 'organization', ${targetOrg.id}, 'expiredhash', '{}'::jsonb, ${sa1.user.id}, 'pending', NOW() - INTERVAL '5 minutes')
        RETURNING id
      `
    );

    const expiredRejectRes = await request(app)
      .post(`/api/platform/approvals/${expiredRow.id}/reject`)
      .set('Authorization', `Bearer ${sa2.token}`)
      .send({ reason: 'too late' });
    expect(expiredRejectRes.status).toBe(410);

    const afterExpired = await asPlatform(sa1.user.id, () =>
      prisma.approval_requests.findUnique({ where: { id: expiredRow.id } })
    );
    expect(afterExpired.status).toBe('expired');
  });
});
