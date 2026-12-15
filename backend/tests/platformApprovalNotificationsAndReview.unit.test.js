'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const SESSION_ID = '66666666-6666-4666-8666-666666666666';

const mockTx = {
  $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
  $executeRaw: jest.fn().mockResolvedValue(1),
  organizations: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
  },
  users: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
  },
  roles: {
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  permissions: {
    findMany: jest.fn(),
    count: jest.fn(),
  },
  role_permissions: {
    findMany: jest.fn(),
    deleteMany: jest.fn(),
    createMany: jest.fn(),
  },
  user_organizations: {
    count: jest.fn(),
  },
  user_roles: {
    count: jest.fn(),
  },
  user_platform_roles: {
    findMany: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    delete: jest.fn(),
  },
  user_sessions: {
    findFirst: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  approval_requests: {
    create: jest.fn(),
    findMany: jest.fn(),
    findUnique: jest.fn(),
    updateMany: jest.fn(),
  },
  platform_settings: {
    findUnique: jest.fn(),
    upsert: jest.fn(),
  },
  audit_logs: {
    create: jest.fn().mockResolvedValue({ id: 9101 }),
  },
};

const mockPrisma = {
  users: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    aggregate: jest.fn(),
  },
  organizations: {
    findUnique: jest.fn(),
    groupBy: jest.fn(),
    count: jest.fn(),
  },
  user_organizations: {
    count: jest.fn(),
    findFirst: jest.fn(),
  },
  user_roles: {
    findMany: jest.fn(),
  },
  user_platform_roles: {
    findMany: jest.fn(),
  },
  user_permission_overrides: {
    findMany: jest.fn(),
  },
  roles: {
    count: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
  },
  permissions: {
    findMany: jest.fn(),
    count: jest.fn(),
  },
  user_sessions: {
    findFirst: jest.fn(),
    update: jest.fn(),
    count: jest.fn(),
  },
  approval_requests: {
    count: jest.fn(),
    findMany: jest.fn(),
    findUnique: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  audit_logs: {
    count: jest.fn(),
    findMany: jest.fn(),
    create: jest.fn().mockResolvedValue({ id: 9102 }),
  },
  platform_settings: {
    findUnique: jest.fn(),
    upsert: jest.fn(),
  },
  $transaction: jest.fn((cb) => cb(mockTx)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));

const platformDashboardRoutes = require('../src/routes/platformDashboardRoutes').default;
const { computeApprovalPayloadHash } = require('../src/services/approvalService.ts');
const { errorHandler } = require('../src/middlewares/errorHandler');

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/platform', platformDashboardRoutes);
  app.use(errorHandler);
  return app;
};

const signToken = (userId) =>
  jwt.sign({ sub: String(userId), jti: SESSION_ID }, process.env.JWT_SECRET, { expiresIn: '1h' });

const mockActor = ({ id, isSuperAdmin = false, platformPerms = [], tenantPerms = [] }) => {
  const actorRow = {
    id,
    full_name: `User ${id}`,
    email: `user${id}@cfms.local`,
    is_active: true,
    is_super_admin: isSuperAdmin,
    create_date: new Date(),
    write_date: new Date(),
    create_uid: null,
    write_uid: null,
    primary_organization_node_id: null,
    default_organization_id: isSuperAdmin ? null : 1,
  };
  const platformRoleRows = platformPerms.length > 0
    ? [
        {
          roles: {
            code: 'platform_operator',
            scope: 'platform',
            role_permissions: platformPerms.map((code) => ({ permissions: { code, module: 'platform' } })),
          },
        },
      ]
    : [];

  mockPrisma.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.user_sessions.update.mockResolvedValue({ id: SESSION_ID });
  mockPrisma.users.findUnique.mockResolvedValue(actorRow);
  mockTx.users.findUnique.mockResolvedValue(actorRow);
  mockPrisma.user_roles.findMany.mockResolvedValue(
    tenantPerms.length > 0
      ? [
          {
            organization_id: 1,
            organization_node_id: null,
            roles: {
              code: 'admin',
              scope: 'tenant',
              role_permissions: tenantPerms.map((code) => ({ permissions: { code, module: 'complaints' } })),
            },
          },
        ]
      : []
  );
  mockPrisma.user_permission_overrides.findMany.mockResolvedValue([]);
  mockPrisma.user_platform_roles.findMany.mockResolvedValue(platformRoleRows);
  mockTx.user_platform_roles.findMany.mockResolvedValue(platformRoleRows);
  mockTx.permissions.findMany.mockResolvedValue(platformPerms.map((code) => ({ code })));
};

const createPlatformSettingsStore = () => {
  const store = new Map();
  const findUnique = jest.fn(async ({ where }) => {
    const key = where?.category;
    if (!key || !store.has(key)) return null;
    return { category: key, settings: JSON.parse(JSON.stringify(store.get(key))) };
  });
  const upsert = jest.fn(async ({ where, create, update }) => {
    const key = where?.category ?? create?.category;
    const nextSettings = store.has(key) ? update.settings : create.settings;
    store.set(key, JSON.parse(JSON.stringify(nextSettings)));
    return { category: key, settings: JSON.parse(JSON.stringify(nextSettings)) };
  });
  return { store, findUnique, upsert };
};

describe('Platform Approval Notifications & Structured Four-Eyes Review', () => {
  let settingsStore;

  beforeEach(() => {
    jest.clearAllMocks();
    settingsStore = createPlatformSettingsStore();

    mockPrisma.$transaction.mockImplementation((cb) => cb(mockTx));
    mockPrisma.platform_settings.findUnique.mockImplementation(settingsStore.findUnique);
    mockPrisma.platform_settings.upsert.mockImplementation(settingsStore.upsert);
    mockTx.platform_settings.findUnique.mockImplementation(settingsStore.findUnique);
    mockTx.platform_settings.upsert.mockImplementation(settingsStore.upsert);

    mockTx.$queryRaw.mockResolvedValue([{ id: 1 }]);
    mockTx.$executeRaw.mockResolvedValue(1);
    mockPrisma.permissions.findMany.mockResolvedValue([]);
    mockTx.permissions.findMany.mockResolvedValue([]);
    mockTx.approval_requests.findMany.mockResolvedValue([]);
    mockTx.user_sessions.updateMany.mockResolvedValue({ count: 0 });
    mockTx.audit_logs.create.mockResolvedValue({ id: 9101 });
  });

  describe('Platform internal notifications for Four-Eyes approvals', () => {
    it('notifies only other active super admins, avoids duplicates, marks read individually, and resolves on decision', async () => {
      const app = buildApp();
      const approvalsDb = new Map();
      let nextApprovalId = 410;

      // Active Super Admins: 1 (requester), 2 (reviewer A), 3 (reviewer B).
      // Non-super-admin operator (4) and inactive super admin (5) are filtered out by query.
      mockTx.users.findMany.mockImplementation(async ({ where }) => {
        const excluded = new Set(where?.id?.notIn || []);
        return [
          { id: 1, is_active: true, is_super_admin: true },
          { id: 2, is_active: true, is_super_admin: true },
          { id: 3, is_active: true, is_super_admin: true },
        ].filter((u) => u.is_active && u.is_super_admin && !excluded.has(u.id));
      });

      mockTx.approval_requests.create.mockImplementation(async ({ data }) => {
        const row = {
          id: nextApprovalId++,
          organization_id: data.organization_id ?? null,
          action: data.action,
          entity_type: data.entity_type,
          entity_id: data.entity_id ?? null,
          requested_by_user_id: data.requested_by_user_id,
          approved_by_user_id: null,
          status: 'pending',
          payload_snapshot: data.payload_snapshot,
          payload_hash: data.payload_hash,
          reason: data.reason ?? null,
          decision_notes: null,
          expires_at: data.expires_at,
          decided_at: null,
          created_at: new Date('2026-12-14T00:10:00.000Z'),
          updated_at: new Date('2026-12-14T00:10:00.000Z'),
        };
        approvalsDb.set(row.id, row);
        return row;
      });

      mockTx.approval_requests.findMany.mockImplementation(async () =>
        Array.from(approvalsDb.values()).filter((r) => r.status === 'pending')
      );

      mockTx.approval_requests.findUnique.mockImplementation(async ({ where }) => {
        const row = approvalsDb.get(where.id);
        if (!row) return null;
        return {
          ...row,
          requested_by: { id: row.requested_by_user_id, full_name: `User ${row.requested_by_user_id}`, email: `user${row.requested_by_user_id}@cfms.local` },
          approved_by: row.approved_by_user_id
            ? { id: row.approved_by_user_id, full_name: `User ${row.approved_by_user_id}`, email: `user${row.approved_by_user_id}@cfms.local` }
            : null,
        };
      });

      mockTx.approval_requests.updateMany.mockImplementation(async ({ where, data }) => {
        const row = approvalsDb.get(where.id);
        const statusMatches = !where.status
          ? true
          : typeof where.status === 'string'
            ? row?.status === where.status
            : Array.isArray(where.status.in)
              ? where.status.in.includes(row?.status)
              : true;
        if (!row || !statusMatches) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      });

      // Step 1: Super Admin 1 creates a Four-Eyes approval request.
      mockActor({ id: 1, isSuperAdmin: true });
      mockTx.organizations.findUnique.mockResolvedValue({ id: 7, deleted_at: null });
      const createRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'tenant.archive',
          entityType: 'organization',
          entityId: 7,
          organizationId: 7,
          payload: { reason: 'إغلاق المؤسسة بعد انتهاء التعاقد' },
          reason: 'إغلاق المؤسسة بعد انتهاء التعاقد',
        });

      expect(createRes.status).toBe(201);
      const approvalId = createRes.body.data.id;

      // Requester (user 1) must NOT receive any notification for their own request.
      const requesterNotifs = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(requesterNotifs.status).toBe(200);
      expect(requesterNotifs.body.data).toHaveLength(0);
      expect(requesterNotifs.body.unreadCount).toBe(0);

      // Reviewer 2 receives 1 unread notification with direct ?approvalId link.
      mockActor({ id: 2, isSuperAdmin: true });
      const rev2List1 = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(rev2List1.status).toBe(200);
      expect(rev2List1.body.unreadCount).toBe(1);
      expect(rev2List1.body.data).toHaveLength(1);
      expect(rev2List1.body.data[0].entityType).toBe('approval_request');
      expect(rev2List1.body.data[0].entityId).toBe(approvalId);
      expect(rev2List1.body.data[0].metadata.actionUrl).toBe(`/admin/platform?approvalId=${approvalId}#approvals`);
      expect(rev2List1.body.data[0].readAt).toBeNull();

      // Re-fetching / reconciling does NOT create duplicates.
      const rev2List2 = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(rev2List2.status).toBe(200);
      expect(rev2List2.body.data).toHaveLength(1);
      expect(rev2List2.body.unreadCount).toBe(1);

      // Reviewer 3 cannot mark Reviewer 2's notification as read (404 isolation).
      const rev2NotifId = rev2List1.body.data[0].id;
      mockActor({ id: 3, isSuperAdmin: true });
      const crossUserMark = await request(app)
        .patch(`/api/platform/notifications/${rev2NotifId}/read`)
        .set('Authorization', `Bearer ${signToken(3)}`);
      expect(crossUserMark.status).toBe(404);

      // Reviewer 3 sees their own unread notification; marking it read only updates Reviewer 3.
      const rev3List1 = await request(app)
        .get('/api/platform/notifications?unreadOnly=true')
        .set('Authorization', `Bearer ${signToken(3)}`);
      expect(rev3List1.status).toBe(200);
      expect(rev3List1.body.data).toHaveLength(1);
      const rev3NotifId = rev3List1.body.data[0].id;

      const rev3Read = await request(app)
        .patch(`/api/platform/notifications/${rev3NotifId}/read`)
        .set('Authorization', `Bearer ${signToken(3)}`);
      expect(rev3Read.status).toBe(200);

      const rev3ListAfterRead = await request(app)
        .get('/api/platform/notifications?unreadOnly=true')
        .set('Authorization', `Bearer ${signToken(3)}`);
      expect(rev3ListAfterRead.body.unreadCount).toBe(0);
      expect(rev3ListAfterRead.body.data).toHaveLength(0);

      // Reviewer 2 still has unreadCount = 1 until approval is resolved.
      mockActor({ id: 2, isSuperAdmin: true });
      const rev2BeforeDecision = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(rev2BeforeDecision.body.unreadCount).toBe(1);

      // Reviewer 2 rejects the approval -> pending notification for Reviewer 2 auto-resolves as read.
      const rejectRes = await request(app)
        .post(`/api/platform/approvals/${approvalId}/reject`)
        .set('Authorization', `Bearer ${signToken(2)}`)
        .send({ decisionNotes: 'تمديد العقد قيد المراجعة' });
      expect(rejectRes.status).toBe(200);
      expect(rejectRes.body.data.status).toBe('rejected');

      const rev2AfterDecision = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(rev2AfterDecision.status).toBe(200);
      expect(rev2AfterDecision.body.unreadCount).toBe(0);
      expect(rev2AfterDecision.body.data[0].readAt).not.toBeNull();
    });

    it('excludes target user of user.mfa_reset from eligible reviewers and notifications', async () => {
      const app = buildApp();

      mockTx.users.findMany.mockImplementation(async ({ where }) => {
        const excluded = new Set(where?.id?.notIn || []);
        return [
          { id: 1, is_active: true, is_super_admin: true },
          { id: 2, is_active: true, is_super_admin: true },
          { id: 3, is_active: true, is_super_admin: true },
        ].filter((u) => !excluded.has(u.id));
      });
      mockTx.users.findUnique.mockImplementation(async ({ where }) => ({
        id: where.id,
        full_name: `User ${where.id}`,
        email: `user${where.id}@cfms.local`,
        is_active: true,
        is_super_admin: true,
      }));
      mockTx.approval_requests.create.mockResolvedValue({
        id: 512,
        organization_id: null,
        action: 'user.mfa_reset',
        entity_type: 'user',
        entity_id: 2,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        status: 'pending',
        payload_snapshot: { reason: 'فقدان جهاز المصادقة' },
        payload_hash: computeApprovalPayloadHash({ reason: 'فقدان جهاز المصادقة' }),
        reason: 'فقدان جهاز المصادقة',
        decision_notes: null,
        expires_at: new Date(Date.now() + 3600000),
        decided_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      });

      mockActor({ id: 1, isSuperAdmin: true });
      const createRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'user.mfa_reset',
          entityType: 'user',
          entityId: 2,
          payload: { reason: 'فقدان جهاز المصادقة' },
          reason: 'فقدان جهاز المصادقة',
        });
      expect(createRes.status).toBe(201);

      // User 2 is target of MFA reset => must NOT receive pending review notification
      mockActor({ id: 2, isSuperAdmin: true });
      const targetUserNotifs = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(targetUserNotifs.status).toBe(200);
      expect(targetUserNotifs.body.data).toHaveLength(0);

      // User 3 is independent Super Admin => receives notification
      mockActor({ id: 3, isSuperAdmin: true });
      const rev3Notifs = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(3)}`);
      expect(rev3Notifs.status).toBe(200);
      expect(rev3Notifs.body.data).toHaveLength(1);
      expect(rev3Notifs.body.data[0].entityId).toBe(512);
    });

    it('enforces RBAC: rejects unauthenticated, non-super-admin operators, and tenant users', async () => {
      const app = buildApp();

      const unauthRes = await request(app).get('/api/platform/notifications');
      expect(unauthRes.status).toBe(401);

      // Ordinary platform operator without is_super_admin
      mockActor({ id: 4, isSuperAdmin: false, platformPerms: ['platform.dashboard.read'] });
      const operatorListRes = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(4)}`);
      expect(operatorListRes.status).toBe(403);

      const operatorReadRes = await request(app)
        .patch('/api/platform/notifications/1/read')
        .set('Authorization', `Bearer ${signToken(4)}`);
      expect(operatorReadRes.status).toBe(403);

      // Tenant user
      mockActor({ id: 15, isSuperAdmin: false, tenantPerms: ['users.read'] });
      const tenantListRes = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(15)}`);
      expect(tenantListRes.status).toBe(403);
    });
  });

  describe('Structured Approval Review Details & RBAC Redaction', () => {
    it('blocks non-super-admin platform operators from viewing another user request they are unauthorized to review', async () => {
      const app = buildApp();
      mockActor({ id: 4, isSuperAdmin: false, platformPerms: ['platform.tenant.lifecycle'] });

      mockPrisma.approval_requests.findUnique.mockResolvedValue({
        id: 801,
        organization_id: null,
        action: 'platform_role.update',
        entity_type: 'role',
        entity_id: 2,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        status: 'pending',
        payload_snapshot: { nameAr: 'مدير عمليات محدث', permissionIds: [10, 11] },
        payload_hash: 'hash',
        reason: 'تعديل حساس',
        decision_notes: null,
        expires_at: new Date(Date.now() + 3600000),
        decided_at: null,
        created_at: new Date(),
        updated_at: new Date(),
        requested_by: { id: 1, full_name: 'Admin 1', email: 'a1@cfms.local' },
        approved_by: null,
      });

      const res = await request(app)
        .get('/api/platform/approvals/801')
        .set('Authorization', `Bearer ${signToken(4)}`);

      expect(res.status).toBe(403);
      expect(res.body.details?.code).toBe('APPROVAL_VIEW_FORBIDDEN');
    });

    it('resolves real permission codes, field diffs, and omitted optional fields for platform_role.update', async () => {
      const app = buildApp();
      mockActor({ id: 2, isSuperAdmin: true });

      mockPrisma.approval_requests.findUnique.mockResolvedValue({
        id: 802,
        organization_id: null,
        action: 'platform_role.update',
        entity_type: 'role',
        entity_id: 3,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        status: 'pending',
        payload_snapshot: {
          nameAr: 'مشغل المنصة المحدث',
          description: '',
          isActive: true,
          permissionIds: [10, 12],
          // nameEn omitted intentionally
        },
        payload_hash: 'hash',
        reason: 'تحديث صلاحيات المشغل',
        decision_notes: null,
        expires_at: new Date(Date.now() + 3600000),
        decided_at: null,
        created_at: new Date(),
        updated_at: new Date(),
        requested_by: { id: 1, full_name: 'Admin 1', email: 'a1@cfms.local' },
        approved_by: null,
      });

      mockPrisma.roles.findUnique.mockResolvedValue({
        id: 3,
        code: 'platform_operator',
        name_ar: 'مشغل المنصة',
        name_en: 'Platform Operator',
        description: 'إدارة حسابات المنصة',
        is_active: true,
        is_system: false,
        role_permissions: [
          {
            permissions: {
              id: 10,
              code: 'platform.dashboard.read',
              module: 'platform',
              description_ar: 'عرض لوحة تحكم المنصة',
            },
          },
          {
            permissions: {
              id: 11,
              code: 'platform.audit.read',
              module: 'platform',
              description_ar: 'عرض سجل التدقيق',
            },
          },
        ],
      });

      mockPrisma.permissions.findMany.mockResolvedValue([
        {
          id: 10,
          code: 'platform.dashboard.read',
          module: 'platform',
          description_ar: 'عرض لوحة تحكم المنصة',
        },
        {
          id: 12,
          code: 'platform.tenants.read',
          module: 'platform',
          description_ar: 'عرض بيانات المؤسسات',
        },
      ]);

      const res = await request(app)
        .get('/api/platform/approvals/802')
        .set('Authorization', `Bearer ${signToken(2)}`);

      expect(res.status).toBe(200);
      const summary = res.body.data.reviewSummary;
      expect(summary).toBeTruthy();
      expect(summary.operationMode).toBe('update');

      // Permission diff uses real permission codes, never just numeric IDs
      expect(summary.permissionDiff.omitted).toBe(false);
      expect(summary.permissionDiff.added.map((p) => p.code)).toEqual(['platform.tenants.read']);
      expect(summary.permissionDiff.removed.map((p) => p.code)).toEqual(['platform.audit.read']);
      expect(summary.permissionDiff.unchanged.map((p) => p.code)).toEqual(['platform.dashboard.read']);
      expect(summary.permissionDiff.added[0].descriptionAr).toBe('عرض بيانات المؤسسات');

      // Field diffs include previous vs new and explicit 'omitted' marker for unsubmitted fields
      const nameArField = summary.fieldChanges.find((f) => f.key === 'nameAr');
      expect(nameArField.previousValue).toBe('مشغل المنصة');
      expect(nameArField.newValue).toBe('مشغل المنصة المحدث');
      expect(nameArField.status).toBe('changed');

      const nameEnField = summary.fieldChanges.find((f) => f.key === 'nameEn');
      expect(nameEnField.status).toBe('omitted');
      expect(nameEnField.previousValue).toBe('Platform Operator');
      expect(nameEnField.newValue).toBeNull();

      const descField = summary.fieldChanges.find((f) => f.key === 'description');
      expect(descField.status).toBe('changed');
      expect(descField.newValue).toBeNull();
      expect(descField.isEmptyCleared).toBe(true);

      expect(summary.decisionSummaryAr).toContain('مشغل المنصة');
      expect(summary.decisionSummaryEn).toContain('Platform Operator');
    });

    it('explains role template policies, scopes, permission diffs, and omitted policy fields for role_template.update', async () => {
      const app = buildApp();
      mockActor({ id: 2, isSuperAdmin: true });

      // Existing custom template stored in platform_settings
      settingsStore.store.set('tenant_role_templates', {
        templates: [
          {
            key: 'tenant_supervisor',
            nameAr: 'مشرف الجهة',
            nameEn: 'Tenant Supervisor',
            description: 'إشراف الوحدات',
            category: 'supervision',
            recommendedScope: 'department',
            updatePolicy: 'manual_opt_in',
            status: 'published',
            publishedScope: 'all_tenants',
            targetOrganizationIds: [],
            isBuiltIn: false,
            syncedGlobalRoleId: null,
            version: 1,
            publishedAt: null,
            publishedByUserId: null,
            versionHistory: [],
            updatedAt: new Date().toISOString(),
            updatedByUserId: 1,
            permissionCodes: ['complaints.read', 'complaints.assign'],
          },
        ],
      });

      mockPrisma.permissions.findMany.mockImplementation(async ({ where }) => {
        const allPerms = [
          { id: 21, code: 'complaints.read', module: 'complaints', description_ar: 'قراءة الشكاوى' },
          { id: 22, code: 'complaints.assign', module: 'complaints', description_ar: 'إسناد الشكاوى' },
          { id: 23, code: 'complaints.escalate', module: 'complaints', description_ar: 'تصعيد الشكاوى' },
        ];
        if (where?.code?.in) {
          return allPerms.filter((p) => where.code.in.includes(p.code));
        }
        if (where?.id?.in) {
          return allPerms.filter((p) => where.id.in.includes(p.id));
        }
        return allPerms;
      });

      mockPrisma.approval_requests.findUnique.mockResolvedValue({
        id: 803,
        organization_id: null,
        action: 'role_template.update',
        entity_type: 'role_template',
        entity_id: null,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        status: 'pending',
        payload_snapshot: {
          key: 'tenant_supervisor',
          nameAr: 'مشرف الجهة المعتمد',
          updatePolicy: 'sync_system_role',
          permissionIds: [21, 23],
          // recommendedScope and category omitted intentionally
        },
        payload_hash: 'hash',
        reason: 'مواءمة صلاحيات المشرف',
        decision_notes: null,
        expires_at: new Date(Date.now() + 3600000),
        decided_at: null,
        created_at: new Date(),
        updated_at: new Date(),
        requested_by: { id: 1, full_name: 'Admin 1', email: 'a1@cfms.local' },
        approved_by: null,
      });

      const res = await request(app)
        .get('/api/platform/approvals/803')
        .set('Authorization', `Bearer ${signToken(2)}`);

      expect(res.status).toBe(200);
      const summary = res.body.data.reviewSummary;
      expect(summary.action).toBe('role_template.update');
      expect(summary.permissionDiff.added.map((p) => p.code)).toEqual(['complaints.escalate']);
      expect(summary.permissionDiff.removed.map((p) => p.code)).toEqual(['complaints.assign']);
      expect(summary.permissionDiff.unchanged.map((p) => p.code)).toEqual(['complaints.read']);

      const updatePolicy = summary.policyChanges.find((p) => p.key === 'updatePolicy');
      expect(updatePolicy.changed).toBe(true);
      expect(updatePolicy.omitted).toBe(false);
      expect(updatePolicy.previousCode).toBe('manual_opt_in');
      expect(updatePolicy.newCode).toBe('sync_system_role');
      expect(updatePolicy.explanationAr).toContain('الدور النظامي');

      const scopePolicy = summary.policyChanges.find((p) => p.key === 'recommendedScope');
      expect(scopePolicy.omitted).toBe(true);
      expect(scopePolicy.changed).toBe(false);
      expect(scopePolicy.previousCode).toBe('department');
      expect(scopePolicy.explanationAr).toContain('وحدة تنظيمية');
    });

    it('builds structured review summaries for super_admin.status_change, tenant.archive, and user.mfa_reset', async () => {
      const app = buildApp();
      mockActor({ id: 2, isSuperAdmin: true });

      // 1) super_admin.status_change
      mockPrisma.users.findUnique.mockImplementation(async ({ where }) => {
        if (where.id === 9) {
          return {
            id: 9,
            full_name: 'Nadia Platform',
            email: 'nadia@cfms.local',
            is_active: true,
            is_super_admin: false,
          };
        }
        return {
          id: 2,
          full_name: 'Reviewer 2',
          email: 'user2@cfms.local',
          is_active: true,
          is_super_admin: true,
          default_organization_id: null,
        };
      });

      mockPrisma.approval_requests.findUnique.mockResolvedValueOnce({
        id: 804,
        organization_id: null,
        action: 'super_admin.status_change',
        entity_type: 'user',
        entity_id: 9,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        status: 'pending',
        payload_snapshot: { isSuperAdmin: true },
        payload_hash: 'hash',
        reason: 'ترقية مدير أعلى',
        decision_notes: null,
        expires_at: new Date(Date.now() + 3600000),
        decided_at: null,
        created_at: new Date(),
        updated_at: new Date(),
        requested_by: { id: 1, full_name: 'Admin 1', email: 'a1@cfms.local' },
        approved_by: null,
      });

      const saRes = await request(app)
        .get('/api/platform/approvals/804')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(saRes.status).toBe(200);
      expect(saRes.body.data.reviewSummary.operationMode).toBe('state_change');
      expect(saRes.body.data.reviewSummary.decisionSummaryAr).toContain('Nadia Platform');
      expect(saRes.body.data.reviewSummary.decisionSummaryEn).toContain('Nadia Platform');
      const saField = saRes.body.data.reviewSummary.fieldChanges.find((f) => f.key === 'isSuperAdmin');
      expect(saField.status).toBe('changed');
      expect(saField.previousValueAr).toBe('حساب منصة عادي');
      expect(saField.newValueAr).toBe('مدير أعلى للمنصة');
      expect(saField.previousValueEn).toBe('Standard Account');
      expect(saField.newValueEn).toBe('Platform Super Admin');

      // 2) tenant.archive
      mockPrisma.organizations.findUnique.mockResolvedValueOnce({
        id: 7,
        legal_name: 'Alpha Org',
        short_name: 'Alpha',
        slug: 'ALPHA',
        lifecycle_status: 'active',
        is_active: true,
      });
      mockPrisma.approval_requests.findUnique.mockResolvedValueOnce({
        id: 805,
        organization_id: 7,
        action: 'tenant.archive',
        entity_type: 'organization',
        entity_id: 7,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        status: 'pending',
        payload_snapshot: { reason: 'أرشفة نهاية العام' },
        payload_hash: 'hash',
        reason: 'أرشفة نهاية العام',
        decision_notes: null,
        expires_at: new Date(Date.now() + 3600000),
        decided_at: null,
        created_at: new Date(),
        updated_at: new Date(),
        requested_by: { id: 1, full_name: 'Admin 1', email: 'a1@cfms.local' },
        approved_by: null,
      });

      const archiveRes = await request(app)
        .get('/api/platform/approvals/805')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(archiveRes.status).toBe(200);
      expect(archiveRes.body.data.reviewSummary.targetSummary.titleAr).toContain('ALPHA');
      expect(archiveRes.body.data.reviewSummary.decisionSummaryAr).toContain('الأرشفة');
      expect(archiveRes.body.data.reviewSummary.decisionSummaryEn).toContain('archived');

      // 3) user.mfa_reset
      mockPrisma.users.findUnique.mockImplementation(async ({ where }) => {
        if (where.id === 9) {
          return {
            id: 9,
            full_name: 'Nadia Platform',
            email: 'nadia@cfms.local',
            mfa_enabled: true,
            mfa_enrolled_at: new Date(),
          };
        }
        return {
          id: 2,
          full_name: 'Reviewer 2',
          email: 'user2@cfms.local',
          is_active: true,
          is_super_admin: true,
          default_organization_id: null,
        };
      });
      mockPrisma.approval_requests.findUnique.mockResolvedValueOnce({
        id: 806,
        organization_id: null,
        action: 'user.mfa_reset',
        entity_type: 'user',
        entity_id: 9,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        status: 'pending',
        payload_snapshot: { reason: 'فقدان الهاتف' },
        payload_hash: 'hash',
        reason: 'فقدان الهاتف',
        decision_notes: null,
        expires_at: new Date(Date.now() + 3600000),
        decided_at: null,
        created_at: new Date(),
        updated_at: new Date(),
        requested_by: { id: 1, full_name: 'Admin 1', email: 'a1@cfms.local' },
        approved_by: null,
      });

      const mfaRes = await request(app)
        .get('/api/platform/approvals/806')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(mfaRes.status).toBe(200);
      expect(mfaRes.body.data.reviewSummary.action).toBe('user.mfa_reset');
      const mfaField = mfaRes.body.data.reviewSummary.fieldChanges.find((f) => f.key === 'mfaEnabled');
      expect(mfaField.previousValueAr).toBe('مفعّلة');
      expect(mfaField.previousValueEn).toBe('Enabled');
      expect(mfaRes.body.data.reviewSummary.fieldChanges.some((f) => f.key === 'reason')).toBe(true);

      // 4) platform_user.role_change
      mockPrisma.roles.findUnique.mockResolvedValueOnce({
        id: 15,
        code: 'platform_auditor',
        name_ar: 'مدقق المنصة',
        name_en: 'Platform Auditor',
        is_active: true,
        role_permissions: [
          { permissions: { id: 31, code: 'platform.audit.view', module: 'platform', description_ar: 'عرض سجلات التدقيق' } },
        ],
      });
      mockPrisma.approval_requests.findUnique.mockResolvedValueOnce({
        id: 807,
        organization_id: null,
        action: 'platform_user.role_change',
        entity_type: 'user',
        entity_id: 9,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        status: 'pending',
        payload_snapshot: { operation: 'assign', roleId: 15 },
        payload_hash: 'hash',
        reason: 'تكليف مراجعة ربع سنوية',
        decision_notes: null,
        expires_at: new Date(Date.now() + 3600000),
        decided_at: null,
        created_at: new Date(),
        updated_at: new Date(),
        requested_by: { id: 1, full_name: 'Admin 1', email: 'a1@cfms.local' },
        approved_by: null,
      });

      const roleChangeRes = await request(app)
        .get('/api/platform/approvals/807')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(roleChangeRes.status).toBe(200);
      expect(roleChangeRes.body.data.reviewSummary.decisionSummaryAr).toContain('مدقق المنصة');
      expect(roleChangeRes.body.data.reviewSummary.decisionSummaryEn).toContain('Platform Auditor');
      expect(roleChangeRes.body.data.reviewSummary.permissionDiff.added.map((p) => p.code)).toEqual(['platform.audit.view']);

      // 5) tenant.delete
      mockPrisma.organizations.findUnique.mockResolvedValueOnce({
        id: 7,
        legal_name: 'Alpha Org',
        short_name: 'Alpha',
        slug: 'ALPHA',
        lifecycle_status: 'suspended',
        deleted_at: null,
      });
      mockPrisma.approval_requests.findUnique.mockResolvedValueOnce({
        id: 808,
        organization_id: 7,
        action: 'tenant.delete',
        entity_type: 'organization',
        entity_id: 7,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        status: 'pending',
        payload_snapshot: { reason: 'انتهاء فترة الاحتفاظ' },
        payload_hash: 'hash',
        reason: 'انتهاء فترة الاحتفاظ',
        decision_notes: null,
        expires_at: new Date(Date.now() + 3600000),
        decided_at: null,
        created_at: new Date(),
        updated_at: new Date(),
        requested_by: { id: 1, full_name: 'Admin 1', email: 'a1@cfms.local' },
        approved_by: null,
      });

      const deleteRes = await request(app)
        .get('/api/platform/approvals/808')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(deleteRes.status).toBe(200);
      expect(deleteRes.body.data.reviewSummary.actionTitleAr).toContain('حذف مؤسسة');
      expect(deleteRes.body.data.reviewSummary.actionTitleEn).toBe('Delete Organization');
      const deletionField = deleteRes.body.data.reviewSummary.fieldChanges.find((f) => f.key === 'deletionState');
      expect(deletionField.status).toBe('removed');
      expect(deletionField.newValueEn).toBe('Deleted');

      // 6) tenant.data_export
      mockPrisma.organizations.findUnique.mockResolvedValueOnce({
        id: 7,
        legal_name: 'Alpha Org',
        short_name: 'Alpha',
        slug: 'ALPHA',
        lifecycle_status: 'active',
      });
      mockPrisma.approval_requests.findUnique.mockResolvedValueOnce({
        id: 809,
        organization_id: 7,
        action: 'tenant.data_export',
        entity_type: 'organization',
        entity_id: 7,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        status: 'pending',
        payload_snapshot: { format: 'csv', scope: 'audit', reason: 'تدقيق خارجي' },
        payload_hash: 'hash',
        reason: 'تدقيق خارجي',
        decision_notes: null,
        expires_at: new Date(Date.now() + 3600000),
        decided_at: null,
        created_at: new Date(),
        updated_at: new Date(),
        requested_by: { id: 1, full_name: 'Admin 1', email: 'a1@cfms.local' },
        approved_by: null,
      });

      const exportRes = await request(app)
        .get('/api/platform/approvals/809')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(exportRes.status).toBe(200);
      expect(exportRes.body.data.reviewSummary.actionTitleAr).toContain('تصدير بيانات');
      expect(exportRes.body.data.reviewSummary.actionTitleEn).toBe('Export Tenant Data');
      const scopeField = exportRes.body.data.reviewSummary.fieldChanges.find((f) => f.key === 'scope');
      expect(scopeField.newValueAr).toBe('سجلات التدقيق');
      expect(scopeField.newValueEn).toBe('Audit Logs');
      const formatField = exportRes.body.data.reviewSummary.fieldChanges.find((f) => f.key === 'format');
      expect(formatField.newValue).toBe('CSV');
    });
  });

  describe('Frontend review & notifications integration contract', () => {
    it('replaces raw JSON.stringify payload rendering, supports AR/EN decision UI, and wires action controls + notifications', () => {
      const dashboardPath = path.resolve(__dirname, '../../frontend/src/pages/admin/PlatformDashboardPage.tsx');
      const reviewDetailsPath = path.resolve(__dirname, '../../frontend/src/components/admin/platform/ApprovalReviewDetails.tsx');
      const notificationCenterPath = path.resolve(__dirname, '../../frontend/src/components/admin/NotificationCenter.tsx');
      const headerPath = path.resolve(__dirname, '../../frontend/src/components/shell/Header.tsx');

      const dashboardSource = fs.readFileSync(dashboardPath, 'utf8');
      const reviewDetailsSource = fs.readFileSync(reviewDetailsPath, 'utf8');
      const notificationCenterSource = fs.readFileSync(notificationCenterPath, 'utf8');
      const headerSource = fs.readFileSync(headerPath, 'utf8');

      expect(dashboardSource).not.toContain('JSON.stringify');
      expect(reviewDetailsSource).not.toContain('JSON.stringify');
      expect(dashboardSource).toContain('<ApprovalReviewDetails');
      expect(dashboardSource).toContain('requesterReason={reviewItem.reason}');
      expect(dashboardSource).toContain('locale={uiLocale}');
      expect(dashboardSource).toContain('PLATFORM_NOTIFICATIONS_REFRESH_EVENT');

      // Verify decision action guards & sticky footer in PlatformDashboardPage
      expect(dashboardSource).toContain('resolveReviewActionState');
      expect(dashboardSource).toContain('canApproveOrReject');
      expect(dashboardSource).toContain('canCancel');
      expect(dashboardSource).toContain('canExecute');
      expect(dashboardSource).toContain('!isTerminal');
      expect(dashboardSource).toContain('if (!reviewItem || reviewBusy) return');
      expect(dashboardSource).toContain('reviewConfirmAction');
      expect(dashboardSource).toContain("position: 'sticky'");
      expect(dashboardSource).toContain('bottom: 0');
      expect(dashboardSource).toContain('approvePlatformApproval');
      expect(dashboardSource).toContain('rejectPlatformApproval');
      expect(dashboardSource).toContain('cancelPlatformApproval');
      expect(dashboardSource).toContain('executePlatformApproval');

      // Verify ApprovalReviewDetails supports AR & EN locales, collapsible unchanged items, and cleared vs omitted distinction
      expect(reviewDetailsSource).toContain('detectReviewLocale');
      expect(reviewDetailsSource).toContain("dir={locale === 'en' ? 'ltr' : 'rtl'}");
      expect(reviewDetailsSource).toContain('secondaryOpen');
      expect(reviewDetailsSource).toContain('secondaryFields');
      expect(reviewDetailsSource).toContain('unchangedPermissions');
      expect(reviewDetailsSource).toContain('isEmptyCleared');
      expect(reviewDetailsSource).toContain('decisionSummary');

      expect(notificationCenterSource).toContain("scope?: 'tenant' | 'platform'");
      expect(notificationCenterSource).toContain('fetchPlatformNotifications');
      expect(notificationCenterSource).toContain('markPlatformNotificationRead');
      expect(notificationCenterSource).toContain('/admin/platform?approvalId=');
      expect(notificationCenterSource).toContain('PLATFORM_NOTIFICATIONS_REFRESH_EVENT');

      expect(headerSource).toContain("scope={isPlatformRoute ? 'platform' : 'tenant'}");
    });

    it('resolves UI action visibility strictly by role, requester identity, MFA target, and request state', () => {
      const { resolveReviewActionState } = require('../../frontend/src/components/admin/platform/approvalReviewActions.ts');

      const pendingTemplateReq = {
        action: 'role_template.update',
        status: 'pending',
        entityId: null,
        requestedByUserId: 1,
      };

      // 1) Independent active Super Admin reviewer sees Approve + Reject, not Cancel/Execute
      expect(
        resolveReviewActionState({
          isSuperAdmin: true,
          isActive: true,
          currentUserId: 2,
          request: pendingTemplateReq,
        })
      ).toMatchObject({
        isOwn: false,
        isTerminal: false,
        canApprove: true,
        canReject: true,
        canCancel: false,
        canExecute: false,
      });

      // 2) Requester (even active Super Admin) sees Cancel only on own pending request — NEVER Approve or Reject
      expect(
        resolveReviewActionState({
          isSuperAdmin: true,
          isActive: true,
          currentUserId: 1,
          request: pendingTemplateReq,
        })
      ).toMatchObject({
        isOwn: true,
        isTerminal: false,
        canApprove: false,
        canReject: false,
        canCancel: true,
        canExecute: false,
      });

      // 2b) Exceptional self_administrative request allows sole requester Super Admin to Approve + Cancel (not Reject)
      expect(
        resolveReviewActionState({
          isSuperAdmin: true,
          isActive: true,
          currentUserId: 1,
          request: { ...pendingTemplateReq, approvalMode: 'self_administrative' },
        })
      ).toMatchObject({
        isOwn: true,
        isTerminal: false,
        canApprove: true,
        canReject: false,
        canCancel: true,
        canExecute: false,
      });

      // 3) Non-Super-Admin platform operator & inactive Super Admin see ZERO actions
      for (const actor of [
        { isSuperAdmin: false, isActive: true, currentUserId: 4 },
        { isSuperAdmin: true, isActive: false, currentUserId: 5 },
      ]) {
        expect(
          resolveReviewActionState({
            ...actor,
            request: pendingTemplateReq,
          })
        ).toMatchObject({
          canApprove: false,
          canReject: false,
          canCancel: false,
          canExecute: false,
        });
      }

      // 4) Approved executable request: Super Admin sees Execute; requester also retains Cancel
      expect(
        resolveReviewActionState({
          isSuperAdmin: true,
          isActive: true,
          currentUserId: 2,
          request: { ...pendingTemplateReq, status: 'approved' },
        })
      ).toMatchObject({
        canApprove: false,
        canReject: false,
        canCancel: false,
        canExecute: true,
      });
      expect(
        resolveReviewActionState({
          isSuperAdmin: true,
          isActive: true,
          currentUserId: 1,
          request: { ...pendingTemplateReq, status: 'approved' },
        })
      ).toMatchObject({
        canApprove: false,
        canReject: false,
        canCancel: true,
        canExecute: true,
      });

      // 5) Approved request without separate execution stage (tenant.delete / tenant.data_export) hides Execute
      for (const action of ['tenant.delete', 'tenant.data_export']) {
        expect(
          resolveReviewActionState({
            isSuperAdmin: true,
            isActive: true,
            currentUserId: 2,
            request: { action, status: 'approved', entityId: 7, requestedByUserId: 1 },
          })
        ).toMatchObject({
          hasSeparateExecutor: false,
          canExecute: false,
          canApprove: false,
          canReject: false,
        });
      }

      // 6) Target of user.mfa_reset cannot Approve, Reject, or Execute even as active Super Admin
      expect(
        resolveReviewActionState({
          isSuperAdmin: true,
          isActive: true,
          currentUserId: 9,
          request: { action: 'user.mfa_reset', status: 'pending', entityId: 9, requestedByUserId: 1 },
        })
      ).toMatchObject({
        isSelfMfaTarget: true,
        canApprove: false,
        canReject: false,
        canExecute: false,
      });
      expect(
        resolveReviewActionState({
          isSuperAdmin: true,
          isActive: true,
          currentUserId: 9,
          request: { action: 'user.mfa_reset', status: 'approved', entityId: 9, requestedByUserId: 1 },
        })
      ).toMatchObject({
        isSelfMfaTarget: true,
        canExecute: false,
      });

      // 7) Terminal statuses hide all action buttons for both requester and reviewer
      for (const status of ['executed', 'rejected', 'cancelled', 'expired']) {
        for (const currentUserId of [1, 2]) {
          expect(
            resolveReviewActionState({
              isSuperAdmin: true,
              isActive: true,
              currentUserId,
              request: { ...pendingTemplateReq, status },
            })
          ).toMatchObject({
            isTerminal: true,
            canApprove: false,
            canReject: false,
            canCancel: false,
            canExecute: false,
          });
        }
      }
    });

    it('enforces Four-Eyes decision and cancel RBAC rules on the server across roles and request states', async () => {
      const app = buildApp();
      const requestRow = {
        id: 950,
        organization_id: 7,
        action: 'tenant.archive',
        entity_type: 'organization',
        entity_id: 7,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        status: 'pending',
        payload_snapshot: { reason: 'اختبار ضوابط الموافقة' },
        payload_hash: computeApprovalPayloadHash({ reason: 'اختبار ضوابط الموافقة' }),
        reason: 'اختبار ضوابط الموافقة',
        decision_notes: null,
        expires_at: new Date(Date.now() + 3600000),
        decided_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      };

      mockTx.approval_requests.findUnique.mockImplementation(async ({ where }) =>
        where.id === requestRow.id ? { ...requestRow } : null
      );
      mockTx.approval_requests.updateMany.mockImplementation(async ({ where, data }) => {
        if (where.id !== requestRow.id) {
          return { count: 0 };
        }
        if (typeof where.status === 'string' && requestRow.status !== where.status) {
          return { count: 0 };
        }
        if (Array.isArray(where.status?.in) && !where.status.in.includes(requestRow.status)) {
          return { count: 0 };
        }
        if (where.requested_by_user_id?.not && requestRow.requested_by_user_id === where.requested_by_user_id.not) {
          return { count: 0 };
        }
        Object.assign(requestRow, data);
        return { count: 1 };
      });

      // 1) Non-Super-Admin platform operator cannot approve/reject/cancel/execute (403)
      mockActor({ id: 4, isSuperAdmin: false, platformPerms: ['platform.tenant.lifecycle'] });
      for (const actionPath of ['approve', 'reject', 'cancel', 'execute']) {
        const res = await request(app)
          .post(`/api/platform/approvals/950/${actionPath}`)
          .set('Authorization', `Bearer ${signToken(4)}`)
          .send({});
        expect(res.status).toBe(403);
      }

      // 2) Requester (Super Admin 1) cannot self-approve or self-reject (403)
      mockActor({ id: 1, isSuperAdmin: true });
      const selfApproveRes = await request(app)
        .post('/api/platform/approvals/950/approve')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(selfApproveRes.status).toBe(403);

      const selfRejectRes = await request(app)
        .post('/api/platform/approvals/950/reject')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({ reason: 'محاولة رفض ذاتي' });
      expect(selfRejectRes.status).toBe(403);

      // 3) Independent reviewer (Super Admin 2) cannot cancel requester's request (403)
      mockActor({ id: 2, isSuperAdmin: true });
      const reviewerCancelRes = await request(app)
        .post('/api/platform/approvals/950/cancel')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(reviewerCancelRes.status).toBe(403);

      // 4) Independent reviewer approves (200), then requester cancels approved request (200)
      const approveRes = await request(app)
        .post('/api/platform/approvals/950/approve')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(approveRes.status).toBe(200);
      expect(requestRow.status).toBe('approved');

      mockActor({ id: 1, isSuperAdmin: true });
      const cancelRes = await request(app)
        .post('/api/platform/approvals/950/cancel')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(cancelRes.status).toBe(200);
      expect(requestRow.status).toBe('cancelled');

      // 5) Terminal cancelled state blocks further approve / reject / cancel with 409
      mockActor({ id: 2, isSuperAdmin: true });
      const postCancelApprove = await request(app)
        .post('/api/platform/approvals/950/approve')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(postCancelApprove.status).toBe(409);

      // 6) MFA reset target user cannot self-approve (403 SELF_MFA_RESET_FORBIDDEN)
      const mfaReq = {
        id: 951,
        organization_id: null,
        action: 'user.mfa_reset',
        entity_type: 'user',
        entity_id: 9,
        requested_by_user_id: 1,
        approved_by_user_id: null,
        status: 'pending',
        payload_snapshot: { reason: 'فقدان الهاتف' },
        payload_hash: computeApprovalPayloadHash({ reason: 'فقدان الهاتف' }),
        reason: 'فقدان الهاتف',
        decision_notes: null,
        expires_at: new Date(Date.now() + 3600000),
        decided_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      };
      mockTx.approval_requests.findUnique.mockResolvedValueOnce(mfaReq);
      mockActor({ id: 9, isSuperAdmin: true });
      const targetApproveRes = await request(app)
        .post('/api/platform/approvals/951/approve')
        .set('Authorization', `Bearer ${signToken(9)}`);
      expect(targetApproveRes.status).toBe(403);
    });
  });

  describe('Role Template Update Notifications — Four-Eyes vs self_administrative', () => {
    it('routes Four-Eyes role_template.update notices to independent reviewers, updates unread count, and excludes resolved requests', async () => {
      const app = buildApp();
      const approvalsDb = new Map();
      let nextApprovalId = 980;

      mockTx.users.count.mockResolvedValue(2);
      mockTx.users.findMany.mockImplementation(async ({ where }) => {
        const excluded = new Set(where?.id?.notIn || []);
        return [
          { id: 1, is_active: true, is_super_admin: true },
          { id: 2, is_active: true, is_super_admin: true },
        ].filter((u) => u.is_active && u.is_super_admin && !excluded.has(u.id));
      });
      mockTx.approval_requests.create.mockImplementation(async ({ data }) => {
        const row = {
          id: nextApprovalId++,
          action: data.action,
          approval_mode: data.approval_mode ?? 'four_eyes',
          organization_id: data.organization_id ?? null,
          entity_type: data.entity_type,
          entity_id: data.entity_id ?? null,
          payload_snapshot: data.payload_snapshot,
          payload_hash: data.payload_hash,
          reason: data.reason ?? null,
          requested_by_user_id: data.requested_by_user_id,
          approved_by_user_id: null,
          rejected_by_user_id: null,
          status: 'pending',
          expires_at: data.expires_at,
          created_at: new Date('2026-12-15T00:00:00.000Z'),
          updated_at: new Date('2026-12-15T00:00:00.000Z'),
        };
        approvalsDb.set(row.id, row);
        return row;
      });
      mockTx.approval_requests.findMany.mockImplementation(async () =>
        Array.from(approvalsDb.values()).filter((r) => r.status === 'pending')
      );
      mockTx.approval_requests.findUnique.mockImplementation(async ({ where }) => approvalsDb.get(where.id) || null);
      mockTx.approval_requests.updateMany.mockImplementation(async ({ where, data }) => {
        const row = approvalsDb.get(where.id);
        const statusMatches = !where.status
          ? true
          : typeof where.status === 'string'
            ? row?.status === where.status
            : Array.isArray(where.status.in)
              ? where.status.in.includes(row?.status)
              : true;
        if (!row || !statusMatches) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      });

      const templatePayload = {
        key: 'auditor',
        nameAr: 'مدقق محدث',
        permissionIds: [10, 11],
      };

      // Requester (Super Admin 1) submits Four-Eyes role_template.update
      mockActor({ id: 1, isSuperAdmin: true });
      const createRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'role_template.update',
          approvalMode: 'four_eyes',
          entityType: 'role_template',
          payload: templatePayload,
          reason: 'تحديث صلاحيات المدقق عبر مراجع مستقل',
        });
      expect(createRes.status).toBe(201);
      const approvalId = createRes.body.data.id;

      // Requester does NOT see Four-Eyes notice for own request
      const reqNotifs = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(reqNotifs.status).toBe(200);
      expect(reqNotifs.body.unreadCount).toBe(0);
      expect(reqNotifs.body.data).toHaveLength(0);

      // Independent reviewer (Super Admin 2) sees pending Four-Eyes notice & accurate unreadCount
      mockActor({ id: 2, isSuperAdmin: true });
      const revNotifs = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(revNotifs.status).toBe(200);
      expect(revNotifs.body.unreadCount).toBe(1);
      expect(revNotifs.body.data).toHaveLength(1);
      expect(revNotifs.body.data[0]).toMatchObject({
        type: 'approval_request.pending',
        entityType: 'approval_request',
        entityId: approvalId,
        metadata: expect.objectContaining({
          action: 'role_template.update',
          approvalMode: 'four_eyes',
          approvalStatus: 'pending',
        }),
      });

      // Reviewer approves -> resolved request is no longer pending and unreadCount resets to 0
      const approveRes = await request(app)
        .post(`/api/platform/approvals/${approvalId}/approve`)
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(approveRes.status).toBe(200);

      const afterApprove = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(afterApprove.status).toBe(200);
      expect(afterApprove.body.unreadCount).toBe(0);
      expect(afterApprove.body.data[0].metadata.approvalStatus).toBe('resolved');

      const unreadOnlyAfterApprove = await request(app)
        .get('/api/platform/notifications?unreadOnly=true')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(unreadOnlyAfterApprove.body.data).toHaveLength(0);
    });

    it('routes self_administrative role_template.update notices to sole Super Admin, blocks unauthorized users, and clears on cancel', async () => {
      const app = buildApp();
      const approvalsDb = new Map();
      const recentMfa = new Date(Date.now() - 60_000);
      let nextApprovalId = 990;

      mockTx.users.count.mockResolvedValue(1);
      mockTx.users.findMany.mockImplementation(async ({ where }) => {
        if (where?.id && typeof where.id === 'number') {
          return where.id === 1 ? [{ id: 1, is_active: true, is_super_admin: true }] : [];
        }
        return [];
      });
      mockTx.user_sessions.findFirst.mockResolvedValue({ id: SESSION_ID, mfa_verified_at: recentMfa });

      mockTx.approval_requests.create.mockImplementation(async ({ data }) => {
        const row = {
          id: nextApprovalId++,
          action: data.action,
          approval_mode: data.approval_mode,
          organization_id: data.organization_id ?? null,
          entity_type: data.entity_type,
          entity_id: data.entity_id ?? null,
          payload_snapshot: data.payload_snapshot,
          payload_hash: data.payload_hash,
          reason: data.reason ?? null,
          requested_by_user_id: data.requested_by_user_id,
          approved_by_user_id: null,
          rejected_by_user_id: null,
          status: 'pending',
          expires_at: data.expires_at,
          created_at: new Date('2026-12-15T00:05:00.000Z'),
          updated_at: new Date('2026-12-15T00:05:00.000Z'),
        };
        approvalsDb.set(row.id, row);
        return row;
      });
      mockTx.approval_requests.findMany.mockImplementation(async () =>
        Array.from(approvalsDb.values()).filter((r) => r.status === 'pending')
      );
      mockTx.approval_requests.findUnique.mockImplementation(async ({ where }) => approvalsDb.get(where.id) || null);
      mockTx.approval_requests.updateMany.mockImplementation(async ({ where, data }) => {
        const row = approvalsDb.get(where.id);
        const statusMatches = !where.status
          ? true
          : typeof where.status === 'string'
            ? row?.status === where.status
            : Array.isArray(where.status.in)
              ? where.status.in.includes(row?.status)
              : true;
        if (!row || !statusMatches) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      });

      mockActor({ id: 1, isSuperAdmin: true });
      mockTx.users.findUnique.mockResolvedValue({
        id: 1,
        full_name: 'User 1',
        email: 'user1@cfms.local',
        is_active: true,
        is_super_admin: true,
        mfa_enabled: true,
      });

      const createRes = await request(app)
        .post('/api/platform/approvals')
        .set('Authorization', `Bearer ${signToken(1)}`)
        .send({
          action: 'role_template.update',
          approvalMode: 'self_administrative',
          entityType: 'role_template',
          payload: { key: 'auditor', nameAr: 'مدقق معياري', permissionIds: [10] },
          reason: 'تعديل قالب الدور كمدير أعلى وحيد نشط مع MFA حديث',
        });
      expect(createRes.status).toBe(201);
      const approvalId = createRes.body.data.id;

      // Sole Super Admin requester sees pending notice under self_administrative mode
      const saNotifs = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(saNotifs.status).toBe(200);
      expect(saNotifs.body.unreadCount).toBe(1);
      expect(saNotifs.body.data).toHaveLength(1);
      expect(saNotifs.body.data[0]).toMatchObject({
        type: 'approval_request.self_administrative_pending',
        entityType: 'approval_request',
        entityId: approvalId,
        metadata: expect.objectContaining({
          action: 'role_template.update',
          approvalMode: 'self_administrative',
          approvalStatus: 'pending',
          actionUrl: `/admin/platform?approvalId=${approvalId}#approvals`,
        }),
      });

      // Another Super Admin (not requester) does NOT receive self_administrative notice
      mockActor({ id: 2, isSuperAdmin: true });
      const otherSaNotifs = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(otherSaNotifs.status).toBe(200);
      expect(otherSaNotifs.body.unreadCount).toBe(0);
      expect(otherSaNotifs.body.data).toHaveLength(0);

      // Non-Super-Admin platform operator is denied (403)
      mockActor({ id: 4, isSuperAdmin: false, platformPerms: ['platform.roles.manage'] });
      const operatorNotifs = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(4)}`);
      expect(operatorNotifs.status).toBe(403);

      // Cancelling the self_administrative request resolves its pending notification
      mockActor({ id: 1, isSuperAdmin: true });
      const cancelRes = await request(app)
        .post(`/api/platform/approvals/${approvalId}/cancel`)
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(cancelRes.status).toBe(200);

      const saAfterCancel = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(saAfterCancel.status).toBe(200);
      expect(saAfterCancel.body.unreadCount).toBe(0);
      expect(saAfterCancel.body.data[0].metadata.approvalStatus).toBe('resolved');
    });

    it('hides self_administrative notice when sole-Super-Admin eligibility is lost, restores it without duplicates when restored, and deduplicates repeated reconciliations', async () => {
      const app = buildApp();
      let activeSuperAdminCount = 1;
      const pendingSelfRow = {
        id: 995,
        action: 'role_template.update',
        approval_mode: 'self_administrative',
        organization_id: null,
        entity_type: 'role_template',
        entity_id: null,
        payload_snapshot: { key: 'auditor', nameAr: 'مدقق', permissionIds: [10] },
        reason: 'مبرر إداري ذاتي واضح يتجاوز عشرة أحرف',
        requested_by_user_id: 1,
        approved_by_user_id: null,
        rejected_by_user_id: null,
        status: 'pending',
        expires_at: new Date(Date.now() + 3600_000),
        created_at: new Date('2026-12-15T00:10:00.000Z'),
        updated_at: new Date('2026-12-15T00:10:00.000Z'),
      };

      mockActor({ id: 1, isSuperAdmin: true });
      mockTx.users.count.mockImplementation(async () => activeSuperAdminCount);
      mockTx.approval_requests.findMany.mockImplementation(async ({ where }) => {
        if (where?.id?.gt !== undefined && pendingSelfRow.id <= where.id.gt) return [];
        return [pendingSelfRow];
      });

      // 1) Eligible (sole active Super Admin = 1) -> notice created & visible
      const first = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(first.status).toBe(200);
      expect(first.body.unreadCount).toBe(1);
      expect(first.body.data).toHaveLength(1);
      expect(first.body.data[0].metadata.approvalStatus).toBe('pending');
      const originalNotifId = first.body.data[0].id;

      // 2) Eligibility lost (second Super Admin activated -> count = 2) -> hidden / marked resolved
      activeSuperAdminCount = 2;
      const whileIneligible = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(whileIneligible.status).toBe(200);
      expect(whileIneligible.body.unreadCount).toBe(0);
      expect(whileIneligible.body.data).toHaveLength(1);
      expect(whileIneligible.body.data[0].metadata.approvalStatus).toBe('resolved');

      // 3) Eligibility restored (second Super Admin deactivated -> count = 1) -> restored with same ID, no duplicate
      activeSuperAdminCount = 1;
      const restored = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(restored.status).toBe(200);
      expect(restored.body.unreadCount).toBe(1);
      expect(restored.body.data).toHaveLength(1);
      expect(restored.body.data[0].id).toBe(originalNotifId);
      expect(restored.body.data[0].readAt).toBeNull();
      expect(restored.body.data[0].metadata.approvalStatus).toBe('pending');

      // 4) Repeated reconciliations never duplicate
      const repeat1 = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(1)}`);
      const repeat2 = await request(app)
        .get('/api/platform/notifications')
        .set('Authorization', `Bearer ${signToken(1)}`);
      expect(repeat1.body.data).toHaveLength(1);
      expect(repeat2.body.data).toHaveLength(1);
      expect(repeat2.body.unreadCount).toBe(1);
    });

    it('serializes concurrent cold-start initialization without losing notifications when platform_notifications row is absent', async () => {
      const { notifyPendingApprovalReviewersInTx } = require('../src/services/platformNotificationService');

      // Empty cold-start store + PostgreSQL advisory-lock + ON CONFLICT DO NOTHING simulation
      let locked = false;
      const waiters = [];
      const acquireLock = () =>
        new Promise((resolve) => {
          if (!locked) {
            locked = true;
            resolve();
          } else {
            waiters.push(resolve);
          }
        });
      const releaseLock = () => {
        const next = waiters.shift();
        if (next) next();
        else locked = false;
      };

      const coldStore = new Map();
      const sqlLog = [];
      const makeTx = () => ({
        $queryRaw: jest.fn(async (strings) => {
          const sql = strings.join('?');
          sqlLog.push(sql);
          if (sql.includes('pg_advisory_xact_lock')) {
            await acquireLock();
          }
          return [{ id: 1 }];
        }),
        $executeRaw: jest.fn(async (strings, category, initialJson) => {
          const sql = strings.join('?');
          sqlLog.push(sql);
          if (sql.includes('ON CONFLICT') && !coldStore.has(category)) {
            coldStore.set(category, JSON.parse(initialJson));
          }
          return 1;
        }),
        users: {
          findMany: jest.fn(async () => [{ id: 2, is_active: true, is_super_admin: true }]),
        },
        platform_settings: {
          findUnique: jest.fn(async ({ where }) => {
            await new Promise((r) => setTimeout(r, 10));
            return coldStore.has(where.category)
              ? { settings: JSON.parse(JSON.stringify(coldStore.get(where.category))) }
              : null;
          }),
          upsert: jest.fn(async ({ where, create, update }) => {
            const payload = coldStore.has(where.category) ? update.settings : create.settings;
            coldStore.set(where.category, JSON.parse(JSON.stringify(payload)));
            return { settings: payload };
          }),
        },
      });

      const runConcurrent = async (approvalId) => {
        const tx = makeTx();
        try {
          await notifyPendingApprovalReviewersInTx(tx, {
            id: approvalId,
            action: 'role_template.update',
            approval_mode: 'four_eyes',
            entity_type: 'role_template',
            entity_id: null,
            requested_by_user_id: 1,
            expires_at: new Date(Date.now() + 3600_000),
            created_at: new Date(),
          });
        } finally {
          releaseLock();
        }
      };

      await Promise.all([runConcurrent(1201), runConcurrent(1202)]);

      expect(sqlLog.some((s) => s.includes('pg_advisory_xact_lock'))).toBe(true);
      expect(sqlLog.some((s) => s.includes('ON CONFLICT ("category") DO NOTHING'))).toBe(true);
      const finalState = coldStore.get('platform_notifications');
      expect(finalState).toBeDefined();
      expect(finalState.items).toHaveLength(2);
      expect(finalState.items.map((i) => i.entityId).sort((a, b) => a - b)).toEqual([1201, 1202]);
    });

    it('reconciles more than 100 pending approvals without falsely resolving items #101+ or creating duplicates', async () => {
      const app = buildApp();
      const manyPending = Array.from({ length: 105 }, (_, index) => ({
        id: 1001 + index,
        action: 'role_template.update',
        approval_mode: 'four_eyes',
        organization_id: null,
        entity_type: 'role_template',
        entity_id: null,
        payload_snapshot: { key: `tpl_${index}`, nameAr: `قالب ${index}`, permissionIds: [10] },
        reason: 'تحديث قالب دوري',
        requested_by_user_id: 1,
        expires_at: new Date(Date.now() + 3600_000),
        created_at: new Date(Date.UTC(2026, 11, 15, 0, 0, index)),
      }));

      mockActor({ id: 2, isSuperAdmin: true });
      mockTx.approval_requests.findMany.mockImplementation(async ({ where, take }) => {
        let rows = [...manyPending];
        if (where?.id?.gt !== undefined) {
          rows = rows.filter((r) => r.id > where.id.gt);
        }
        if (Array.isArray(where?.id?.in)) {
          const allowed = new Set(where.id.in);
          rows = rows.filter((r) => allowed.has(r.id));
        }
        rows.sort((a, b) => a.id - b.id);
        return typeof take === 'number' ? rows.slice(0, take) : rows;
      });

      const page1 = await request(app)
        .get('/api/platform/notifications?page=1&limit=100')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(page1.status).toBe(200);
      expect(page1.body.unreadCount).toBe(105);
      expect(page1.body.pagination.total).toBe(105);
      expect(page1.body.data).toHaveLength(100);

      // Reconcile again & fetch page 2 (items #101..#105 in chronological order): still pending, not resolved, no duplicates
      const page2 = await request(app)
        .get('/api/platform/notifications?page=2&limit=100')
        .set('Authorization', `Bearer ${signToken(2)}`);
      expect(page2.status).toBe(200);
      expect(page2.body.unreadCount).toBe(105);
      expect(page2.body.pagination.total).toBe(105);
      expect(page2.body.data).toHaveLength(5);
      for (const item of page2.body.data) {
        expect(item.readAt).toBeNull();
        expect(item.metadata.approvalStatus).toBe('pending');
      }
      // Verify #1105 (105th item) is present across the combined pages and remains pending
      const allIds = new Set([...page1.body.data, ...page2.body.data].map((n) => n.entityId));
      expect(allIds.size).toBe(105);
      expect(allIds.has(1105)).toBe(true);
      expect(allIds.has(1101)).toBe(true);
    });
  });
});
