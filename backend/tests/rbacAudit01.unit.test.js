'use strict';

const mockPrisma = {
  users: { findUnique: jest.fn() },
  user_sessions: { create: jest.fn(), updateMany: jest.fn() },
  user_roles: { findMany: jest.fn() },
  user_platform_roles: { findMany: jest.fn() },
  audit_logs: {
    create: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
  },
  $transaction: jest.fn(),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const bcrypt = require('bcryptjs');
const {
  evaluateAuditLogRoleRows,
  verifyAuditLogDatabaseRole,
} = require('../src/prisma/runtimeRoleVerification.ts');
const { extractClientIp } = require('../src/utils/requestIp.ts');
const { runWithRequestContext } = require('../src/utils/requestContext.ts');
const {
  recordAuditEvent,
  listAuditLogs,
  listPlatformAuditLogs,
} = require('../src/services/auditService.ts');
const { runWithRlsContext } = require('../src/utils/rlsContext.ts');
const authService = require('../src/services/authService.ts');

const baseAuditRow = (overrides = {}) => ({
  database_name: 'cfms_db',
  session_user: 'cfms_app',
  runtime_user: 'cfms_app',
  is_superuser: false,
  can_create_database: false,
  can_create_role: false,
  is_replication: false,
  bypasses_rls: false,
  table_owner: 'cfms_schema_owner',
  reachable_role: 'cfms_app',
  is_runtime_role: true,
  reachable_via_inherit: false,
  reachable_via_set: false,
  reachable_via_admin: false,
  all_membership_edges_allow_inherit: true,
  all_membership_edges_allow_set: true,
  has_admin_option: false,
  can_select: true,
  can_insert: true,
  can_update: false,
  can_delete: false,
  ...overrides,
});

describe('RBAC-AUDIT-01: audit_logs runtime verification', () => {
  it('accepts cfms_app on cfms_db with SELECT/INSERT only on audit_logs', () => {
    expect(evaluateAuditLogRoleRows([baseAuditRow()])).toEqual([]);
  });

  it.each([
    ['direct UPDATE on audit_logs', { can_update: true }, /UPDATE on audit_logs/],
    ['direct DELETE on audit_logs', { can_delete: true }, /DELETE on audit_logs/],
    ['missing SELECT on audit_logs', { can_select: false }, /lacks SELECT on audit_logs/],
    ['missing INSERT on audit_logs', { can_insert: false }, /lacks INSERT on audit_logs/],
    ['runtime ownership of audit_logs', { table_owner: 'cfms_app' }, /runtime role owns audit_logs/],
    ['bypassrls attribute', { bypasses_rls: true }, /bypasses row-level security/],
  ])('rejects %s', (_label, overrides, pattern) => {
    const problems = evaluateAuditLogRoleRows([baseAuditRow(overrides)]);
    expect(problems.join(' ')).toMatch(pattern);
  });

  it('rejects reachable role with UPDATE or DELETE on audit_logs via INHERIT or SET ROLE', () => {
    const inheritedWriter = baseAuditRow({
      reachable_role: 'audit_mutator',
      is_runtime_role: false,
      can_delete: true,
      reachable_via_inherit: true,
      all_membership_edges_allow_inherit: true,
    });
    expect(evaluateAuditLogRoleRows([baseAuditRow(), inheritedWriter]).join(' ')).toMatch(/DELETE on audit_logs/);
  });

  it('fails closed in verifyAuditLogDatabaseRole when cfms_app has DELETE on audit_logs', async () => {
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([baseAuditRow({ can_delete: true })]),
    };
    await expect(verifyAuditLogDatabaseRole(client)).rejects.toThrow(/Audit log database role verification failed/);
  });
});

describe('RBAC-AUDIT-01: IP extraction & audit context attribution', () => {
  beforeEach(() => jest.clearAllMocks());

  it('ignores spoofed X-Forwarded-For when trust proxy is disabled', () => {
    const req = {
      app: { get: () => false },
      headers: { 'x-forwarded-for': '203.0.113.99' },
      ip: '198.51.100.10',
      socket: { remoteAddress: '127.0.0.1' },
    };
    expect(extractClientIp(req)).toBe('198.51.100.10');
  });

  it('uses first X-Forwarded-For hop when trust proxy is enabled and truncates to 64 chars', () => {
    const longIp = `198.51.100.${'1'.repeat(70)}`;
    const req = {
      app: { get: () => true },
      headers: { 'x-forwarded-for': `${longIp}, 10.0.0.1` },
      ip: '10.0.0.1',
    };
    const ip = extractClientIp(req);
    expect(ip).toHaveLength(64);
    expect(ip.startsWith('198.51.100.')).toBe(true);
  });

  it('automatically records request-context ip_address and allows explicit override', async () => {
    mockPrisma.audit_logs.create.mockResolvedValue({ id: 501 });

    await runWithRequestContext({ ipAddress: '192.0.2.55' }, async () => {
      await recordAuditEvent(mockPrisma, {
        organizationId: 12,
        actorUserId: 7,
        action: 'complaint.created',
        entityType: 'complaint',
        entityId: 99,
      });
    });

    expect(mockPrisma.audit_logs.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organization_id: 12,
        actor_user_id: 7,
        ip_address: '192.0.2.55',
      }),
    });

    mockPrisma.audit_logs.create.mockClear();
    await recordAuditEvent(mockPrisma, {
      organizationId: null,
      actorUserId: 1,
      action: 'auth.login.succeeded',
      entityType: 'user',
      entityId: 1,
      ipAddress: '203.0.113.8',
    });

    expect(mockPrisma.audit_logs.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        ip_address: '203.0.113.8',
      }),
    });
  });

  it('exposes ipAddress in tenant and platform audit log listings', async () => {
    const now = new Date('2026-11-26T10:00:00.000Z');
    mockPrisma.audit_logs.findMany.mockResolvedValue([
      {
        id: 1,
        organization_id: 5,
        actor_user_id: 9,
        action: 'auth.login.failed',
        entity_type: 'user',
        entity_id: 9,
        ip_address: '198.51.100.77',
        metadata: { result: 'failure', reason: 'invalid_credentials', secretLeak: 'nope' },
        created_at: now,
        users: null,
      },
    ]);
    mockPrisma.audit_logs.count.mockResolvedValue(1);

    const tenantFeed = await listAuditLogs(5);
    expect(tenantFeed.data[0].ipAddress).toBe('198.51.100.77');

    const platformFeed = await listPlatformAuditLogs();
    expect(platformFeed.data[0].ipAddress).toBe('198.51.100.77');
    expect(platformFeed.data[0].metadata).toEqual({ result: 'failure', reason: 'invalid_credentials' });
  });
});

describe('RBAC-AUDIT-01: failed login auditing without credential or existence leaks', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.audit_logs.create.mockResolvedValue({ id: 700 });
  });

  it('audits unknown account login failures at platform scope without storing email or password', async () => {
    mockPrisma.users.findUnique.mockResolvedValue(null);

    await expect(
      authService.login('missing@example.com', 'WrongPass123', { ipAddress: '198.51.100.12' })
    ).rejects.toMatchObject({ statusCode: 401 });

    expect(mockPrisma.audit_logs.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organization_id: null,
        actor_user_id: null,
        action: 'auth.login.failed',
        entity_type: 'auth',
        entity_id: null,
        ip_address: '198.51.100.12',
        metadata: { result: 'failure', reason: 'unknown_account', source: 'platform' },
      }),
    });
    const serialized = JSON.stringify(mockPrisma.audit_logs.create.mock.calls[0][0]);
    expect(serialized).not.toContain('WrongPass123');
    expect(serialized).not.toContain('missing@example.com');
  });

  it('audits invalid password for active tenant user under user default organization', async () => {
    const passwordHash = await bcrypt.hash('CorrectPass1', 4);
    mockPrisma.users.findUnique.mockResolvedValue({
      id: 42,
      full_name: 'Tenant User',
      email: 'user@tenant.local',
      password_hash: passwordHash,
      is_active: true,
      is_super_admin: false,
      default_organization_id: 19,
      primary_organization_node_id: null,
      create_date: new Date(),
      write_date: new Date(),
    });

    await expect(
      authService.login('user@tenant.local', 'BadPass999', { ipAddress: '192.0.2.88' })
    ).rejects.toMatchObject({ statusCode: 401 });

    expect(mockPrisma.audit_logs.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organization_id: 19,
        actor_user_id: null,
        action: 'auth.login.failed',
        entity_type: 'user',
        entity_id: 42,
        ip_address: '192.0.2.88',
        metadata: { result: 'failure', reason: 'invalid_credentials' },
      }),
    });
  });

  it('audits inactive Super Admin login failure under platform scope and preserves 401 if audit DB fails', async () => {
    mockPrisma.users.findUnique.mockResolvedValue({
      id: 2,
      full_name: 'Root SA',
      email: 'sa@platform.local',
      password_hash: 'hash',
      is_active: false,
      is_super_admin: true,
      default_organization_id: null,
      primary_organization_node_id: null,
      create_date: new Date(),
      write_date: new Date(),
    });
    mockPrisma.audit_logs.create.mockRejectedValueOnce(new Error('audit unavailable'));

    await expect(
      authService.login('sa@platform.local', 'Anything1', { ipAddress: '203.0.113.44' })
    ).rejects.toMatchObject({ statusCode: 401 });

    expect(mockPrisma.audit_logs.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organization_id: null,
        actor_user_id: null,
        action: 'auth.login.failed',
        entity_type: 'user',
        entity_id: 2,
        ip_address: '203.0.113.44',
        metadata: { result: 'failure', reason: 'inactive_account', source: 'platform' },
      }),
    });
  });

  it.each([
    ['auth_user', { mode: 'auth_user', userId: 7 }, { organizationId: 5, actorUserId: 7, action: 'auth.login.succeeded' }],
    ['auth_anonymous', { mode: 'auth_anonymous' }, { organizationId: null, actorUserId: null, action: 'auth.login.failed' }],
    ['worker_outbox', { mode: 'worker_outbox' }, { organizationId: 5, actorUserId: null, action: 'notification.dispatched' }],
    ['platform_admin (non-platform tenant event)', { mode: 'platform_admin' }, { organizationId: 5, actorUserId: 1, action: 'tenant.note' }],
  ])('uses createMany without RETURNING in write-only RLS mode %s when createMany exists', async (_label, rlsCtx, evt) => {
    const client = {
      audit_logs: {
        create: jest.fn(),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    const result = await runWithRlsContext(rlsCtx, () =>
      recordAuditEvent(client, {
        ...evt,
        entityType: 'user',
        entityId: 7,
      })
    );

    expect(result).toBeNull();
    expect(client.audit_logs.createMany).toHaveBeenCalledTimes(1);
    expect(client.audit_logs.create).not.toHaveBeenCalled();
  });

  it('uses create and returns id when RLS SELECT policy allows returning row (tenant & platform-marked)', async () => {
    const client = {
      audit_logs: {
        create: jest.fn().mockResolvedValue({ id: 901 }),
        createMany: jest.fn(),
      },
    };

    const tenantId = await runWithRlsContext({ mode: 'tenant', organizationId: 5 }, () =>
      recordAuditEvent(client, {
        organizationId: 5,
        actorUserId: 7,
        action: 'complaint.created',
        entityType: 'complaint',
        entityId: 11,
      })
    );
    expect(tenantId).toBe(901);

    const platformId = await runWithRlsContext({ mode: 'platform_admin' }, () =>
      recordAuditEvent(client, {
        organizationId: 5,
        actorUserId: 1,
        action: 'membership.granted',
        entityType: 'user_organization',
        entityId: 12,
        metadata: { source: 'platform' },
      })
    );
    expect(platformId).toBe(901);
    expect(client.audit_logs.create).toHaveBeenCalledTimes(2);
    expect(client.audit_logs.createMany).not.toHaveBeenCalled();
  });
});
