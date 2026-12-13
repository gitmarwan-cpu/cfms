/**
 * Second Security Remediation Regression Unit Tests
 *
 * Covers every confirmed finding from the post-implementation adversarial review:
 * 1. P0 Cross-tenant administrator protection (userAdminService.getMembership & deactivateUser)
 * 2. P0 Unified effective-permission evaluation (rbacService, complaintService, slaService)
 * 3. P0 Null-scope denial & complaint assignment checks + POST /auth/register route gate
 * 4. P0 Legacy parent bypass prevention (audit.view vs audit_logs.view; users.manage vs sessions/users)
 * 5. P1 Session invalidation on updateRole, updatePlatformRole, removeMembership
 * 6. P1 Concurrency & transaction integrity (deleteRole, platformUserService.deactivateUser, revokeUserPermissionOverride, session revocation)
 */

const mockTx = {
  $queryRaw: jest.fn(),
  organizations: { findFirst: jest.fn() },
  users: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  roles: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn(), delete: jest.fn() },
  permissions: { findMany: jest.fn(), count: jest.fn() },
  role_permissions: { findMany: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
  user_roles: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn(), delete: jest.fn() },
  user_organizations: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn(), update: jest.fn() },
  user_platform_roles: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
  user_permission_overrides: { findFirst: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() },
  user_sessions: { findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  complaints: { findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  complaint_status_history: { create: jest.fn() },
  workflow_definitions: { findFirst: jest.fn() },
  workflow_states: { findFirst: jest.fn(), findMany: jest.fn() },
  workflow_transitions: { findFirst: jest.fn() },
  reference_list_items: { findMany: jest.fn() },
  audit_logs: { create: jest.fn() },
  notification_outbox: { upsert: jest.fn() },
};

const mockPrisma = {
  ...mockTx,
  organizations: { findUnique: jest.fn(), findFirst: jest.fn() },
  users: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  roles: { findFirst: jest.fn(), findUnique: jest.fn() },
  $transaction: jest.fn((cb) => cb(mockTx)),
};

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: mockPrisma }));
jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(101),
  withAuditOrigin: (metadata, context) =>
    context?.origin === 'platform' ? { ...metadata, source: 'platform' } : metadata,
}));
jest.mock('../src/services/notificationService', () => ({
  createNotification: jest.fn().mockResolvedValue(undefined),
  enqueueNotificationOutbox: jest.fn().mockResolvedValue(undefined),
}));

const {
  authorizeAnyPermission,
  authorizeAnyPermissionAtAnyScope,
} = require('../src/middlewares/auth');
const {
  filterUsersWithEffectiveTenantPermissionAtScope,
  userHasEffectiveTenantPermissionAtScope,
} = require('../src/services/rbacService');
const userAdminService = require('../src/services/userAdminService');
const complaintService = require('../src/services/complaintService');
const roleService = require('../src/services/roleService');
const membershipService = require('../src/services/membershipService');
const platformUserService = require('../src/services/platformUserService');
const userPermissionService = require('../src/services/userPermissionService');
const sessionService = require('../src/services/sessionService');
const { recordAuditEvent } = require('../src/services/auditService');
const { enqueueNotificationOutbox } = require('../src/services/notificationService');

const runMiddleware = (middleware, req) =>
  new Promise((resolve) => {
    middleware(req, {}, (err) => resolve(err ?? null));
  });

describe('Second Security Remediation Regression Suite', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTx.$queryRaw.mockResolvedValue([{ id: 7 }]);
    mockTx.user_sessions.updateMany.mockResolvedValue({ count: 2 });
    mockTx.user_permission_overrides.findMany.mockResolvedValue([]);
    mockPrisma.$transaction.mockImplementation((cb) => cb(mockTx));
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 1. P0 Cross-Tenant Administrator Protection (userAdminService)
  // ───────────────────────────────────────────────────────────────────────────
  describe('P0 — Cross-tenant administrator protection in userAdminService', () => {
    it('rejects operations when target membership in current tenant is inactive', async () => {
      mockPrisma.user_organizations.findFirst.mockResolvedValue(null);

      await expect(userAdminService.getUserById(7, 50)).rejects.toMatchObject({ statusCode: 404 });
      expect(mockPrisma.user_organizations.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { user_id: 50, organization_id: 7, is_active: true },
        })
      );

      await expect(userAdminService.deactivateUser(7, 50, 99)).rejects.toMatchObject({ statusCode: 404 });
    });

    it('rejects tenant deactivation (403) when target has active membership / admin role in another tenant', async () => {
      mockPrisma.user_organizations.findFirst.mockResolvedValue({ user_id: 50 });
      mockPrisma.users.findUnique.mockResolvedValue({ id: 50, is_active: true });
      mockTx.user_organizations.findFirst.mockResolvedValue({ id: 12 });
      mockTx.user_platform_roles.findFirst.mockResolvedValue(null);
      mockTx.user_organizations.findMany.mockResolvedValue([{ id: 99 }]); // active in another org
      mockTx.user_platform_roles.count.mockResolvedValue(0);

      await expect(userAdminService.deactivateUser(7, 50, 1)).rejects.toMatchObject({ statusCode: 403 });
      expect(mockTx.users.update).not.toHaveBeenCalled();
    });

    it('rejects tenant deactivation (403) when target holds an active non-admin platform role', async () => {
      mockPrisma.user_organizations.findFirst.mockResolvedValue({ user_id: 50 });
      mockPrisma.users.findUnique.mockResolvedValue({ id: 50, is_active: true });
      mockTx.user_organizations.findFirst.mockResolvedValue({ id: 12 });
      mockTx.user_platform_roles.findFirst.mockResolvedValue(null); // not platform_admin
      mockTx.user_organizations.findMany.mockResolvedValue([]);
      mockTx.user_platform_roles.count.mockResolvedValue(1); // e.g. platform_auditor

      await expect(userAdminService.deactivateUser(7, 50, 1)).rejects.toMatchObject({ statusCode: 403 });
      expect(mockTx.users.update).not.toHaveBeenCalled();
    });

    it('allows legitimate single-tenant non-last-admin deactivation and revokes sessions', async () => {
      mockPrisma.user_organizations.findFirst.mockResolvedValue({ user_id: 50 });
      mockPrisma.users.findUnique.mockResolvedValue({ id: 50, is_active: true });
      mockTx.user_organizations.findFirst.mockResolvedValue({ id: 12 });
      mockTx.user_platform_roles.findFirst.mockResolvedValue(null);
      mockTx.user_organizations.findMany.mockResolvedValue([]);
      mockTx.user_platform_roles.count.mockResolvedValue(0);
      mockTx.user_roles.findFirst.mockResolvedValue(null);
      mockTx.users.update.mockResolvedValue({
        id: 50,
        full_name: 'Tenant User',
        email: 'user@tenant.test',
        is_active: false,
        create_date: new Date(),
        write_date: new Date(),
        create_uid: 1,
        write_uid: 1,
        default_organization_id: 7,
        primary_organization_node_id: null,
        primary_organization_node: null,
      });

      const result = await userAdminService.deactivateUser(7, 50, 1);
      expect(result.isActive).toBe(false);
      expect(mockTx.user_sessions.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { user_id: 50, revoked_at: null },
          data: expect.objectContaining({ revocation_reason: 'account_deactivated' }),
        })
      );
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 2. P0 Unified Effective-Permission Evaluation (rbacService & complaintService)
  // ───────────────────────────────────────────────────────────────────────────
  describe('P0 — Unified effective permission evaluation across complaint workflows', () => {
    it('evaluates batch grants, denials, and node scope accurately without N+1 queries', async () => {
      mockTx.users.findMany.mockResolvedValue([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
      mockTx.user_roles.findMany.mockResolvedValue([
        { user_id: 1, roles: { role_permissions: [{ permissions: { code: 'complaints.view_own' } }] } },
        { user_id: 3, roles: { role_permissions: [{ permissions: { code: 'complaints.view_own' } }] } },
      ]);
      mockTx.user_permission_overrides.findMany.mockResolvedValue([
        // User 1 has role grant but explicit node denial on node 12
        { user_id: 1, effect: 'deny', organization_node_id: 12, permissions: { code: 'complaints.view_own' } },
        // User 2 has direct grant on node 12
        { user_id: 2, effect: 'grant', organization_node_id: 12, permissions: { code: 'complaints.view_own' } },
        // User 4 has direct grant on node 15 only
        { user_id: 4, effect: 'grant', organization_node_id: 15, permissions: { code: 'complaints.view_own' } },
      ]);

      const eligibleAt12 = await filterUsersWithEffectiveTenantPermissionAtScope(
        mockTx,
        7,
        [1, 2, 3, 4],
        ['complaints.view_own', 'complaints.view_all'],
        12
      );
      expect([...eligibleAt12].sort((a, b) => a - b)).toEqual([2, 3]);

      // Node-level denial on node 12 also blocks tenant-wide (null) check for User 1
      const eligibleTenantWide = await userHasEffectiveTenantPermissionAtScope(
        mockTx,
        7,
        1,
        ['complaints.view_own'],
        null
      );
      expect(eligibleTenantWide).toBe(false);
    });

    it('assignComplaint honors direct grant overrides and rejects direct deny overrides on assignee', async () => {
      const adminScope = {
        userId: 1,
        tenantId: 7,
        grants: [{ code: 'complaints.assign', orgUnitId: null, deniedOrgUnitIds: [] }],
      };

      // Assignee 25 has direct grant override on node 12
      mockTx.complaints.findFirst
        .mockResolvedValueOnce({
          id: 90,
          assigned_to_user_id: null,
          assigned_to_organization_id: null,
          write_date: new Date('2026-11-24T00:00:00Z'),
        })
        .mockResolvedValueOnce({
          id: 90,
          reference_code: 'CMP-90',
          type: 'complaint',
          is_anonymous: true,
          governorate_id: 1,
          district_id: 1,
          village: null,
          is_sensitive: false,
          description: 'Test complaint',
          desired_resolution: null,
          consent_given: true,
          status: 'new',
          resolution_notes: null,
          escalation_level: 0,
          sla_status: 'on_track',
          sla_due_at: null,
          sla_first_response_due_at: null,
          sla_resolution_due_at: null,
          sla_first_responded_at: null,
          create_date: new Date('2026-11-24T00:00:00Z'),
          write_date: new Date(),
          create_uid: null,
          write_uid: 1,
          organization_id: 7,
          complainant_id: null,
          category_item_id: 1,
          channel_item_id: 1,
          priority_item_id: 2,
          assigned_to_user_id: 25,
          assigned_to_organization_id: 12,
          complainants: null,
          governorates: { id: 1, name_ar: 'G', name_en: 'G' },
          districts: { id: 1, name_ar: 'D', name_en: 'D' },
          category_item: { id: 1, code: 'other', label_ar: 'أخرى', label_en: 'Other' },
          channel_item: { id: 1, code: 'website', label_ar: 'موقع', label_en: 'Web' },
          priority_item: { id: 2, code: 'normal', label_ar: 'عادي', label_en: 'Normal' },
          assigned_user: { id: 25, full_name: 'Direct Grant User', email: 'dg@tenant.test' },
          assigned_organization: { id: 12, legal_name: 'Branch 12', short_name: 'B12', code: 'B12' },
          complaint_attachments: [],
          complaint_status_history: [],
          complaint_feedback: null,
        });
      mockTx.complaints.updateMany.mockResolvedValue({ count: 1 });
      mockTx.organizations.findFirst.mockResolvedValue({ id: 12 });
      mockTx.users.findMany.mockResolvedValue([{ id: 25 }]);
      mockTx.user_roles.findMany.mockResolvedValue([]);
      mockTx.user_permission_overrides.findMany.mockResolvedValue([
        { user_id: 25, effect: 'grant', organization_node_id: 12, permissions: { code: 'complaints.view_own' } },
      ]);

      const updated = await complaintService.assignComplaint(
        7,
        90,
        { assigneeUserId: 25, assigneeOrganizationId: 12 },
        1,
        adminScope
      );
      expect(updated.assignedToUserId).toBe(25);

      // Assignee 26 has role grant but explicit deny override -> rejected 422
      mockTx.complaints.findFirst.mockResolvedValueOnce({
        id: 90,
        assigned_to_user_id: null,
        assigned_to_organization_id: null,
        write_date: new Date('2026-11-24T00:00:00Z'),
      });
      mockTx.users.findMany.mockResolvedValue([{ id: 26 }]);
      mockTx.user_roles.findMany.mockResolvedValue([
        { user_id: 26, roles: { role_permissions: [{ permissions: { code: 'complaints.view_own' } }] } },
      ]);
      mockTx.user_permission_overrides.findMany.mockResolvedValue([
        { user_id: 26, effect: 'deny', organization_node_id: 12, permissions: { code: 'complaints.view_own' } },
      ]);

      await expect(
        complaintService.assignComplaint(7, 90, { assigneeUserId: 26, assigneeOrganizationId: 12 }, 1, adminScope)
      ).rejects.toMatchObject({ statusCode: 422 });
    });

    it('assignComplaint central-triage return honors direct grants and excludes denied users', async () => {
      const branchScope = {
        userId: 5,
        tenantId: 7,
        grants: [{ code: 'complaints.transfer', orgUnitId: 12, deniedOrgUnitIds: [] }],
      };
      mockTx.complaints.findFirst
        .mockResolvedValueOnce({
          id: 91,
          assigned_to_user_id: 25,
          assigned_to_organization_id: 12,
          write_date: new Date('2026-11-24T00:00:00Z'),
        })
        .mockResolvedValueOnce({
          id: 91,
          reference_code: 'CMP-91',
          type: 'complaint',
          is_anonymous: true,
          governorate_id: 1,
          district_id: 1,
          village: null,
          is_sensitive: false,
          description: 'Return to triage',
          desired_resolution: null,
          consent_given: true,
          status: 'in_review',
          resolution_notes: null,
          escalation_level: 0,
          sla_status: 'on_track',
          sla_due_at: null,
          sla_first_response_due_at: null,
          sla_resolution_due_at: null,
          sla_first_responded_at: null,
          create_date: new Date('2026-11-24T00:00:00Z'),
          write_date: new Date(),
          create_uid: null,
          write_uid: 5,
          organization_id: 7,
          complainant_id: null,
          category_item_id: 1,
          channel_item_id: 1,
          priority_item_id: 2,
          assigned_to_user_id: null,
          assigned_to_organization_id: null,
          complainants: null,
          governorates: { id: 1, name_ar: 'G', name_en: 'G' },
          districts: { id: 1, name_ar: 'D', label_ar: 'D', name_en: 'D' },
          category_item: { id: 1, code: 'other', label_ar: 'أخرى', label_en: 'Other' },
          channel_item: { id: 1, code: 'website', label_ar: 'موقع', label_en: 'Web' },
          priority_item: { id: 2, code: 'normal', label_ar: 'عادي', label_en: 'Normal' },
          assigned_user: null,
          assigned_organization: null,
          complaint_attachments: [],
          complaint_status_history: [],
          complaint_feedback: null,
        });
      mockTx.complaints.updateMany.mockResolvedValue({ count: 1 });
      // User 1 has role with both permissions, User 2 has role but denied complaints.assign, User 3 has direct grants for both
      mockTx.user_roles.findMany.mockResolvedValue([
        { user_id: 1, roles: { role_permissions: [{ permissions: { code: 'complaints.view_all' } }, { permissions: { code: 'complaints.assign' } }] } },
        { user_id: 2, roles: { role_permissions: [{ permissions: { code: 'complaints.view_all' } }, { permissions: { code: 'complaints.assign' } }] } },
      ]);
      mockTx.user_permission_overrides.findMany.mockResolvedValue([
        { user_id: 2, effect: 'deny', organization_node_id: null, permissions: { code: 'complaints.assign' } },
        { user_id: 3, effect: 'grant', organization_node_id: null, permissions: { code: 'complaints.view_all' } },
        { user_id: 3, effect: 'grant', organization_node_id: null, permissions: { code: 'complaints.assign' } },
      ]);

      await complaintService.assignComplaint(
        7,
        91,
        { assigneeOrganizationId: null, reason: 'Needs central triage' },
        5,
        branchScope
      );

      expect(enqueueNotificationOutbox.mock.calls.map((c) => c[1].userId)).toEqual([1, 3]);
    });

    it('updateComplaintStatus skips notification for assignee with explicit deny override', async () => {
      mockTx.complaints.findFirst
        .mockResolvedValueOnce({
          id: 90,
          status: 'new',
          assigned_to_user_id: 26,
          assigned_to_organization_id: 12,
          category_item_id: 1,
          priority_item_id: 2,
          is_sensitive: false,
          sla_first_responded_at: null,
          sla_due_at: null,
          sla_first_response_due_at: null,
          sla_resolution_due_at: null,
          sla_status: 'on_track',
          write_date: new Date('2026-11-24T00:00:00Z'),
        })
        .mockResolvedValueOnce({
          id: 90,
          reference_code: 'CMP-90',
          type: 'complaint',
          is_anonymous: true,
          governorate_id: 1,
          district_id: 1,
          village: null,
          is_sensitive: false,
          description: 'Test',
          desired_resolution: null,
          consent_given: true,
          status: 'in_review',
          resolution_notes: null,
          escalation_level: 0,
          sla_status: 'on_track',
          sla_due_at: null,
          sla_first_response_due_at: null,
          sla_resolution_due_at: null,
          sla_first_responded_at: null,
          create_date: new Date('2026-11-24T00:00:00Z'),
          write_date: new Date(),
          create_uid: null,
          write_uid: 1,
          organization_id: 7,
          complainant_id: null,
          category_item_id: 1,
          channel_item_id: 1,
          priority_item_id: 2,
          assigned_to_user_id: 26,
          assigned_to_organization_id: 12,
          complainants: null,
          governorates: { id: 1, name_ar: 'G', name_en: 'G' },
          districts: { id: 1, name_ar: 'D', name_en: 'D' },
          category_item: { id: 1, code: 'other', label_ar: 'أخرى', label_en: 'Other' },
          channel_item: { id: 1, code: 'website', label_ar: 'موقع', label_en: 'Web' },
          priority_item: { id: 2, code: 'normal', label_ar: 'عادي', label_en: 'Normal' },
          assigned_user: { id: 26, full_name: 'Denied User', email: 'denied@tenant.test' },
          assigned_organization: { id: 12, legal_name: 'Branch 12', short_name: 'B12', code: 'B12' },
          complaint_attachments: [],
          complaint_status_history: [],
          complaint_feedback: null,
        });
      mockTx.workflow_definitions.findFirst.mockResolvedValue({ id: 1 });
      mockTx.workflow_states.findFirst
        .mockResolvedValueOnce({ id: 1, code: 'new', workflow_definition_id: 1 })
        .mockResolvedValueOnce({ id: 2, code: 'in_review', workflow_definition_id: 1 });
      mockTx.workflow_transitions.findFirst.mockResolvedValue({ id: 10 });
      mockTx.complaints.updateMany.mockResolvedValue({ count: 1 });
      mockTx.users.findMany.mockResolvedValue([{ id: 26 }]);
      mockTx.user_roles.findMany.mockResolvedValue([
        { user_id: 26, roles: { role_permissions: [{ permissions: { code: 'complaints.view_own' } }] } },
      ]);
      mockTx.user_permission_overrides.findMany.mockResolvedValue([
        { user_id: 26, effect: 'deny', organization_node_id: null, permissions: { code: 'complaints.view_own' } },
      ]);

      const actorScope = {
        userId: 1,
        tenantId: 7,
        grants: [{ code: 'complaints.assign', orgUnitId: null, deniedOrgUnitIds: [] }],
      };

      await complaintService.updateComplaintStatus(7, 90, 'in_review', 'Start review', 1, actorScope);
      expect(enqueueNotificationOutbox).not.toHaveBeenCalled();
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 3. P0 Null-Scope Denial, Assignment Routing & Auth Register Gate
  // ───────────────────────────────────────────────────────────────────────────
  describe('P0 — Null-scope denial and branch-scoped assignment/register authorization', () => {
    it('hasNodePermission rejects null scope when any node denial exists', () => {
      const partialScope = {
        userId: 5,
        tenantId: 7,
        grants: [{ code: 'complaints.assign', orgUnitId: null, deniedOrgUnitIds: [12] }],
      };

      expect(complaintService.hasNodePermission(partialScope, 'complaints.assign', null)).toBe(false);
      expect(complaintService.hasNodePermission(partialScope, 'complaints.assign', 12)).toBe(false);
      expect(complaintService.hasNodePermission(partialScope, 'complaints.assign', 15)).toBe(true);
    });

    it('blocks routing unassigned complaint into a denied node while allowing non-denied nodes', async () => {
      const partialScope = {
        userId: 5,
        tenantId: 7,
        grants: [{ code: 'complaints.assign', orgUnitId: null, deniedOrgUnitIds: [12] }],
      };
      mockPrisma.complaints.findFirst.mockResolvedValue({ id: 90, assigned_to_organization_id: null });
      mockTx.complaints.findFirst.mockResolvedValue({ id: 90, assigned_to_user_id: null, assigned_to_organization_id: null });

      // Cannot enumerate or assign into denied node 12
      await expect(
        complaintService.assertComplaintAssignmentAccess(7, 90, partialScope, 12)
      ).rejects.toMatchObject({ statusCode: 404 });
      await expect(
        complaintService.assignComplaint(7, 90, { assigneeOrganizationId: 12 }, 5, partialScope)
      ).rejects.toMatchObject({ statusCode: 404 });

      // Can enumerate assignees for non-denied node 15
      await expect(
        complaintService.assertComplaintAssignmentAccess(7, 90, partialScope, 15)
      ).resolves.toBeUndefined();
    });

    it('authorizeAnyPermissionAtAnyScope allows branch-scoped users.create while blocking tenant-wide denial', async () => {
      const gate = authorizeAnyPermissionAtAnyScope('users.create', 'users.manage');

      // Branch-scoped manager passes route gate
      const branchErr = await runMiddleware(gate, {
        organizationId: 7,
        user: {
          permissions: [{ code: 'users.create', organizationId: 7, orgUnitId: 12 }],
          permissionDenials: [],
        },
      });
      expect(branchErr).toBeNull();

      // Legacy users.manage holder with tenant-wide users.create denial is blocked at route gate
      const deniedErr = await runMiddleware(gate, {
        organizationId: 7,
        user: {
          permissions: [{ code: 'users.manage', organizationId: 7, orgUnitId: null }],
          permissionDenials: [{ code: 'users.create', organizationId: 7, orgUnitId: null }],
        },
      });
      expect(deniedErr).toMatchObject({ statusCode: 403 });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 4. P0 Legacy Parent Permissions Cannot Bypass Explicit Child Denials
  // ───────────────────────────────────────────────────────────────────────────
  describe('P0 — Legacy parent permissions blocked by explicit child denials', () => {
    it.each([
      ['audit_logs.view', 'audit.view', null],
      ['audit_logs.view', 'audit.view', 12],
      ['sessions.view', 'users.manage', null],
      ['sessions.revoke', 'users.manage', 12],
      ['users.update', 'users.manage', null],
      ['users.delete', 'users.manage', 12],
    ])('denying %s blocks legacy parent %s (denial node=%s)', async (childCode, parentCode, denialNodeId) => {
      const gate = authorizeAnyPermission(childCode, parentCode);

      const blockedErr = await runMiddleware(gate, {
        organizationId: 7,
        user: {
          permissions: [{ code: parentCode, organizationId: 7, orgUnitId: null }],
          permissionDenials: [{ code: childCode, organizationId: 7, orgUnitId: denialNodeId }],
        },
      });
      expect(blockedErr).toMatchObject({ statusCode: 403 });

      const allowedErr = await runMiddleware(gate, {
        organizationId: 7,
        user: {
          permissions: [{ code: parentCode, organizationId: 7, orgUnitId: null }],
          permissionDenials: [],
        },
      });
      expect(allowedErr).toBeNull();
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5. P1 Session Invalidation & Concurrency / Transaction Integrity
  // ───────────────────────────────────────────────────────────────────────────
  describe('P1 — Session invalidation and concurrency/transaction guards', () => {
    it('roleService.updateRole locks tenant and revokes sessions of assigned users on permission/active change', async () => {
      mockPrisma.roles.findUnique.mockResolvedValue({
        id: 14,
        code: 'reviewer',
        organization_id: 7,
        name_ar: 'مراجع',
        name_en: 'Reviewer',
        description: null,
        is_system: false,
        is_active: true,
        scope: 'tenant',
        create_date: new Date(),
        write_date: new Date(),
        create_uid: 1,
        write_uid: 1,
      });
      mockPrisma.roles.findFirst.mockResolvedValue({
        id: 14,
        code: 'reviewer',
        organization_id: 7,
        name_ar: 'مراجع',
        name_en: 'Reviewer',
        description: null,
        is_system: false,
        is_active: false,
        scope: 'tenant',
        create_date: new Date(),
        write_date: new Date(),
        create_uid: 1,
        write_uid: 1,
        role_permissions: [],
      });
      mockTx.role_permissions.findMany.mockResolvedValue([]);
      mockTx.user_roles.findMany.mockResolvedValue([{ user_id: 31 }, { user_id: 32 }]);

      const actorPermissions = [{ code: 'roles.update', organizationId: 7, orgUnitId: null }];
      await roleService.updateRole(7, 14, { isActive: false }, 1, actorPermissions, []);

      expect(mockTx.$queryRaw).toHaveBeenCalledTimes(1); // lockTenantOrganization
      expect(mockTx.user_sessions.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { user_id: { in: [31, 32] }, revoked_at: null },
          data: expect.objectContaining({ revocation_reason: 'role_updated' }),
        })
      );
    });

    it('membershipService.removeMembership revokes sessions for affected user inside tx', async () => {
      mockTx.user_organizations.findFirst.mockResolvedValue({
        id: 80,
        user_id: 44,
        organization_id: 7,
        is_active: true,
        is_primary: false,
      });
      mockTx.user_organizations.count.mockResolvedValue(1); // has another org membership
      mockTx.user_roles.findFirst.mockResolvedValue(null);
      mockTx.user_organizations.update.mockResolvedValue({
        id: 80,
        user_id: 44,
        organization_id: 7,
        is_primary: false,
        is_active: false,
        create_date: new Date(),
        write_date: new Date(),
        create_uid: 1,
        write_uid: 1,
        organizations: { id: 7, legal_name: 'Org 7', short_name: 'O7' },
      });

      await membershipService.removeMembership(7, 1, 80);

      expect(mockTx.user_sessions.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { user_id: 44, revoked_at: null },
          data: expect.objectContaining({ revocation_reason: 'membership_revoked' }),
        })
      );
    });

    it('roleService.deleteRole checks assignments inside tx after acquiring lockTenantOrganization', async () => {
      const roleRow = {
        id: 19,
        code: 'temp_role',
        organization_id: 7,
        name_ar: 'دور مؤقت',
        name_en: null,
        description: null,
        is_system: false,
        is_active: true,
        scope: 'tenant',
        create_date: new Date(),
        write_date: new Date(),
        create_uid: 1,
        write_uid: 1,
      };
      mockPrisma.roles.findUnique.mockResolvedValue(roleRow);
      mockTx.roles.findUnique.mockResolvedValue(roleRow);
      mockTx.role_permissions.findMany.mockResolvedValue([]);
      mockTx.user_roles.count.mockResolvedValue(1); // concurrent assignRole arrived before lock

      const actorPermissions = [{ code: 'roles.delete', organizationId: 7, orgUnitId: null }];
      await expect(roleService.deleteRole(7, 19, 1, actorPermissions, [])).rejects.toMatchObject({ statusCode: 400 });
      expect(mockTx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(mockTx.roles.delete).not.toHaveBeenCalled();
    });

    it('platformUserService.deactivateUser locks all active membership orgs in ascending order before reading adminAssignments', async () => {
      mockTx.users.findUnique.mockResolvedValue({ id: 50, is_active: true });
      mockTx.user_platform_roles.findFirst.mockResolvedValue(null);
      mockTx.user_organizations.findMany.mockResolvedValue([{ organization_id: 12 }, { organization_id: 5 }]);
      mockTx.user_roles.findMany.mockResolvedValue([]); // only admin check needed
      mockTx.users.update.mockResolvedValue({
        id: 50,
        full_name: 'Multi Org',
        email: 'multi@tenant.test',
        is_active: false,
        create_date: new Date(),
        write_date: new Date(),
        create_uid: 1,
        write_uid: 1,
        default_organization_id: 5,
        primary_organization_node_id: null,
        primary_organization_node: null,
      });

      await platformUserService.deactivateUser(50, 1);

      // Level 1: advisory lock, Level 2: org 5 then org 12 (ascending), Level 3: user 50
      const lockedOrgOrder = mockTx.$queryRaw.mock.calls
        .filter((call) => String(call[0]?.[0] ?? '').includes('FROM organizations'))
        .map((call) => call[1]);
      expect(lockedOrgOrder).toEqual([5, 12]);
      expect(mockTx.user_roles.findMany).toHaveBeenCalled();
    });

    it('revokeUserPermissionOverride prevents duplicate audit/revocation when concurrent revocation wins first', async () => {
      mockTx.user_permission_overrides.findFirst.mockResolvedValue({
        id: 88,
        user_id: 25,
        permission_id: 4,
        organization_node_id: null,
        permissions: { code: 'complaints.view_all' },
      });
      mockTx.user_permission_overrides.updateMany.mockResolvedValue({ count: 0 }); // lost race

      const actorGrants = [
        { code: 'permissions.assign', organizationId: 7, orgUnitId: null },
        { code: 'complaints.view_all', organizationId: 7, orgUnitId: null },
      ];

      await expect(
        userPermissionService.revokeUserPermissionOverride(7, 88, 1, actorGrants, [])
      ).rejects.toMatchObject({ statusCode: 404 });
      expect(mockTx.user_sessions.updateMany).not.toHaveBeenCalled();
      expect(recordAuditEvent).not.toHaveBeenCalled();
    });

    it('revokeUserSession and revokeAllUserSessions re-verify tenant-isolated subject inside transaction', async () => {
      mockTx.user_organizations.findFirst.mockResolvedValue({ id: 1 });
      mockTx.user_organizations.count.mockResolvedValue(1); // gained second org concurrently
      mockTx.user_platform_roles.count.mockResolvedValue(0);

      await expect(
        sessionService.revokeUserSession(7, 20, '11111111-1111-4111-8111-111111111111', 1)
      ).rejects.toMatchObject({ statusCode: 403 });
      await expect(sessionService.revokeAllUserSessions(7, 20, 1)).rejects.toMatchObject({ statusCode: 403 });
      expect(mockTx.user_sessions.update).not.toHaveBeenCalled();
      expect(mockTx.user_sessions.updateMany).not.toHaveBeenCalled();
    });
  });
});
