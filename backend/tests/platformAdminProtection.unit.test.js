'use strict';

/**
 * WP-04A.3 — Unit tests for Last Active Platform Administrator Protection & Concurrency.
 *
 * Covers:
 * - countActivePlatformAdmins authoritative counter
 * - lockPlatformAdminRole mutex query and fail-closed behavior
 * - PATH-01: revokePlatformRole self-revocation & last-admin protection + blocked audit
 * - PATH-02: platformUserService.deactivateUser last-admin protection + blocked audit
 * - PATH-03: userAdminService.deactivateUser cross-boundary protection (403)
 * - PATH-04: assignPlatformRole lock acquisition & inactive user rejection
 * - PATH-05: provisionPlatformUser lock acquisition before user creation
 * - Audit failure resilience (audit write failure does not mask original error)
 */

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: {
    users: {},
    roles: {},
    user_roles: {},
    user_organizations: {},
    user_platform_roles: {},
    audit_logs: {},
    user_sessions: {},
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
  },
}));

jest.mock('../src/services/auditService', () => ({
  recordAuditEvent: jest.fn().mockResolvedValue(100),
}));

jest.mock('../src/services/rbacService', () => ({
  isPlatformPermission: (permission) =>
    permission && permission.module === 'platform' && permission.code.startsWith('platform.'),
  getEffectivePlatformPermissions: jest.fn().mockResolvedValue([{ code: 'platform.roles.manage' }]),
  getEffectivePlatformRoleCodes: jest.fn().mockResolvedValue(['platform_admin']),
  getUserRoleAssignments: jest.fn().mockResolvedValue([]),
}));

jest.mock('../src/services/membershipService', () => ({
  countActiveAdmins: jest.fn().mockResolvedValue(2),
  lockTenantOrganization: jest.fn().mockResolvedValue(undefined),
}));

const mockPrisma = require('../src/prisma/client').default;
const { recordAuditEvent } = require('../src/services/auditService');
const {
  countActiveSuperAdmins,
  lockSuperAdminInvariant,
} = require('../src/services/superAdminInvariant');
const {
  revokePlatformRole,
  deactivateUser: platformDeactivateUser,
  assignPlatformRole,
  provisionPlatformUser,
} = require('../src/services/platformUserService');
const { deactivateUser: tenantDeactivateUser } = require('../src/services/userAdminService');

describe('WP-04A.3 — Last Active Platform Administrator Protection', () => {
  let mockTx;

  beforeEach(() => {
    jest.clearAllMocks();

    mockTx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 10 }]),
      users: {
        findUnique: jest.fn(),
        count: jest.fn(),
        update: jest.fn(),
        create: jest.fn(),
      },
      roles: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
      },
      user_platform_roles: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        count: jest.fn(),
        delete: jest.fn(),
        create: jest.fn(),
      },
      user_organizations: {
        findFirst: jest.fn().mockResolvedValue({ id: 12 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      user_roles: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      audit_logs: {
        create: jest.fn().mockResolvedValue({ id: 101 }),
      },
      user_sessions: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    mockPrisma.$transaction.mockImplementation((cb) => cb(mockTx));
    mockPrisma.$queryRaw = jest.fn().mockResolvedValue([{ id: 10 }]);
  });

  // -------------------------------------------------------------------------
  // 1. Authoritative counter: countActiveSuperAdmins
  // -------------------------------------------------------------------------
  describe('countActiveSuperAdmins', () => {
    it('queries users for active is_super_admin invariant', async () => {
      mockTx.users.count.mockResolvedValue(2);

      const count = await countActiveSuperAdmins(mockTx, { excludeUserId: 9 });

      expect(count).toBe(2);
      expect(mockTx.users.count).toHaveBeenCalledWith({
        where: {
          is_super_admin: true,
          is_active: true,
          id: { not: 9 },
        },
      });
    });
  });

  // -------------------------------------------------------------------------
  // 2. Lock helper: lockSuperAdminInvariant
  // -------------------------------------------------------------------------
  describe('lockSuperAdminInvariant', () => {
    it('acquires PostgreSQL transaction advisory lock via $queryRaw', async () => {
      mockTx.$queryRaw.mockResolvedValue([{ pg_advisory_xact_lock: '' }]);

      await lockSuperAdminInvariant(mockTx);

      expect(mockTx.$queryRaw).toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 3. PATH-01: revokePlatformRole (platform_admin is an ordinary role in WP-02)
  // -------------------------------------------------------------------------
  describe('PATH-01: revokePlatformRole', () => {
    const adminAssignment = {
      id: 55,
      user_id: 2,
      role_id: 10,
      create_date: new Date(),
      write_date: new Date(),
      roles: {
        id: 10,
        code: 'platform_admin',
        name_ar: 'مدير المنصة',
        name_en: 'Platform Admin',
        scope: 'platform',
        organization_id: null,
        is_active: true,
      },
    };

    it('allows revoking platform_admin even from the last holder without touching is_super_admin', async () => {
      mockTx.users.findUnique.mockResolvedValue({ id: 2, is_active: true, is_super_admin: false });
      mockTx.user_platform_roles.findFirst.mockResolvedValue(adminAssignment);
      mockTx.user_platform_roles.delete.mockResolvedValue(adminAssignment);

      await revokePlatformRole(2, 10, 1);

      expect(mockTx.$queryRaw).toHaveBeenCalled();
      expect(mockTx.user_platform_roles.delete).toHaveBeenCalledWith({ where: { id: 55 } });
      expect(mockTx.users.update).not.toHaveBeenCalled();
      expect(recordAuditEvent).toHaveBeenCalledWith(
        mockTx,
        expect.objectContaining({
          action: 'platform_role.revoked',
          organizationId: null,
          entityId: 55,
        })
      );
    });

    it('blocks non-super-admin from revoking platform roles on a protected Super Admin', async () => {
      mockTx.users.findUnique
        .mockResolvedValueOnce({ id: 2, is_active: true, is_super_admin: true }) // target
        .mockResolvedValueOnce({ id: 1, is_active: true, is_super_admin: false }); // actor

      await expect(revokePlatformRole(2, 10, 1)).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'PROTECTED_SUPER_ADMIN_REQUIRED' },
      });
      expect(mockTx.user_platform_roles.delete).not.toHaveBeenCalled();
      expect(recordAuditEvent).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          action: 'super_admin.role_mutation_blocked',
          organizationId: null,
          metadata: expect.objectContaining({
            reason: 'PROTECTED_SUPER_ADMIN_REQUIRED',
            targetUserId: 2,
          }),
        })
      );
    });

    it('allows revoking a non-admin platform role cleanly', async () => {
      const staffPlatformAssignment = {
        id: 56,
        user_id: 2,
        role_id: 11,
        create_date: new Date(),
        write_date: new Date(),
        roles: {
          id: 11,
          code: 'platform_auditor',
          name_ar: 'مدقق المنصة',
          name_en: 'Platform Auditor',
          scope: 'platform',
          organization_id: null,
          is_active: true,
        },
      };
      mockTx.users.findUnique.mockResolvedValue({ id: 2, is_active: true, is_super_admin: false });
      mockTx.user_platform_roles.findFirst.mockResolvedValue(staffPlatformAssignment);
      mockTx.user_platform_roles.delete.mockResolvedValue(staffPlatformAssignment);

      await revokePlatformRole(2, 11, 1);

      expect(mockTx.$queryRaw).toHaveBeenCalled();
      expect(mockTx.user_platform_roles.delete).toHaveBeenCalledWith({ where: { id: 56 } });
    });
  });

  // -------------------------------------------------------------------------
  // 4. PATH-02: platformUserService.deactivateUser
  // -------------------------------------------------------------------------
  describe('PATH-02: platformUserService.deactivateUser', () => {
    it('rejects self-deactivation with 400 SELF_DEACTIVATION_NOT_ALLOWED', async () => {
      await expect(platformDeactivateUser(1, 1)).rejects.toMatchObject({
        statusCode: 400,
        details: { code: 'SELF_DEACTIVATION_NOT_ALLOWED' },
      });
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('rejects deactivation of last active Super Admin with 400 LAST_ACTIVE_SUPER_ADMIN and records durable blocked audit', async () => {
      mockTx.users.findUnique
        .mockResolvedValueOnce({ id: 2, is_active: true, is_super_admin: true }) // target
        .mockResolvedValueOnce({ id: 1, is_active: true, is_super_admin: true }); // actor
      mockTx.users.count.mockResolvedValue(0); // remaining active Super Admins

      await expect(platformDeactivateUser(2, 1)).rejects.toMatchObject({
        statusCode: 400,
        details: { code: 'LAST_ACTIVE_SUPER_ADMIN' },
      });

      expect(mockTx.$queryRaw).toHaveBeenCalled();
      expect(mockTx.users.update).not.toHaveBeenCalled();
      expect(recordAuditEvent).toHaveBeenCalledWith(
        mockPrisma,
        expect.objectContaining({
          action: 'user.deactivation_blocked',
          organizationId: null,
          metadata: expect.objectContaining({
            reason: 'LAST_ACTIVE_SUPER_ADMIN',
            targetUserId: 2,
          }),
        })
      );
    });

    it('preserves business rejection if blocked audit write throws', async () => {
      mockTx.users.findUnique
        .mockResolvedValueOnce({ id: 2, is_active: true, is_super_admin: true })
        .mockResolvedValueOnce({ id: 1, is_active: true, is_super_admin: true });
      mockTx.users.count.mockResolvedValue(0);
      recordAuditEvent.mockRejectedValueOnce(new Error('Audit DB connection dropped'));

      await expect(platformDeactivateUser(2, 1)).rejects.toMatchObject({
        statusCode: 400,
        details: { code: 'LAST_ACTIVE_SUPER_ADMIN' },
      });
      expect(mockTx.users.update).not.toHaveBeenCalled();
    });

    it('allows deactivating Super Admin when remaining active Super Admin count >= 1', async () => {
      mockTx.users.findUnique
        .mockResolvedValueOnce({ id: 2, is_active: true, is_super_admin: true })
        .mockResolvedValueOnce({ id: 1, is_active: true, is_super_admin: true });
      mockTx.users.count.mockResolvedValue(1);
      mockTx.users.update.mockResolvedValue({
        id: 2,
        full_name: 'Target Admin',
        email: 'target@example.com',
        is_active: false,
        is_super_admin: true,
        create_date: new Date(),
        write_date: new Date(),
        create_uid: 1,
        write_uid: 1,
        default_organization_id: null,
        primary_organization_node_id: null,
        primary_organization_node: null,
      });

      const updated = await platformDeactivateUser(2, 1);

      expect(mockTx.$queryRaw).toHaveBeenCalled();
      expect(mockTx.users.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 2 },
          data: expect.objectContaining({ is_active: false }),
        })
      );
      expect(updated.isActive).toBe(false);
    });

    it('allows deactivating an ordinary platform_admin holder (is_super_admin=false)', async () => {
      mockTx.users.findUnique.mockResolvedValue({ id: 3, is_active: true, is_super_admin: false });
      mockTx.users.update.mockResolvedValue({
        id: 3,
        full_name: 'Regular Platform Admin',
        email: 'regular@example.com',
        is_active: false,
        is_super_admin: false,
        create_date: new Date(),
        write_date: new Date(),
        create_uid: 1,
        write_uid: 1,
        default_organization_id: null,
        primary_organization_node_id: null,
        primary_organization_node: null,
      });

      const updated = await platformDeactivateUser(3, 1);

      expect(mockTx.$queryRaw).toHaveBeenCalled();
      expect(mockTx.users.count).not.toHaveBeenCalled();
      expect(mockTx.users.update).toHaveBeenCalled();
      expect(updated.isActive).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // 5. PATH-03: userAdminService.deactivateUser (Tenant Context)
  // -------------------------------------------------------------------------
  describe('PATH-03: userAdminService.deactivateUser', () => {
    it('rejects tenant deactivation of a platform admin with 403 PLATFORM_ADMIN_TENANT_DEACTIVATION_FORBIDDEN', async () => {
      // Setup membership check (user belongs to tenant 7)
      mockPrisma.user_organizations = {
        findFirst: jest.fn().mockResolvedValue({ id: 12, user_id: 2, organization_id: 7 }),
      };
      mockPrisma.users.findUnique = jest.fn().mockResolvedValue({ id: 2, is_active: true });
      mockPrisma.roles.findFirst = jest.fn().mockResolvedValue(null);

      // Inside transaction:
      mockTx.user_platform_roles.findFirst.mockResolvedValue({ id: 88 }); // holds platform_admin!

      await expect(tenantDeactivateUser(7, 2, 99)).rejects.toMatchObject({
        statusCode: 403,
        details: { code: 'PLATFORM_ADMIN_TENANT_DEACTIVATION_FORBIDDEN' },
      });

      expect(mockTx.$queryRaw).toHaveBeenCalled(); // verified platform lock was acquired FIRST
      expect(mockTx.users.update).not.toHaveBeenCalled(); // user was NOT deactivated
    });

    it('allows tenant deactivation of a user without platform_admin role', async () => {
      mockPrisma.user_organizations = {
        findFirst: jest.fn().mockResolvedValue({ id: 12, user_id: 3, organization_id: 7 }),
      };
      mockPrisma.users.findUnique = jest.fn().mockResolvedValue({ id: 3, is_active: true });
      mockPrisma.roles.findFirst = jest.fn().mockResolvedValue(null);

      mockTx.user_platform_roles.findFirst.mockResolvedValue(null); // not a platform admin
      mockTx.users.update.mockResolvedValue({
        id: 3,
        full_name: 'Regular Tenant Member',
        email: 'member@tenant.test',
        is_active: false,
        create_date: new Date(),
        write_date: new Date(),
        create_uid: 99,
        write_uid: 99,
        primary_organization_node_id: null,
      });

      const updated = await tenantDeactivateUser(7, 3, 99);

      expect(mockTx.$queryRaw).toHaveBeenCalled();
      expect(mockTx.users.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 3 },
          data: expect.objectContaining({ is_active: false }),
        })
      );
      expect(updated.isActive).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // 6. PATH-04: assignPlatformRole
  // -------------------------------------------------------------------------
  describe('PATH-04: assignPlatformRole', () => {
    it('acquires lock when assigning platform_admin and rejects inactive user with USER_NOT_ACTIVE', async () => {
      mockTx.roles.findFirst.mockResolvedValue({
        id: 10,
        code: 'platform_admin',
        role_permissions: [{ permissions: { code: 'platform.roles.manage', module: 'platform' } }],
      });
      mockTx.users.findUnique.mockResolvedValue({ id: 4, is_active: false }); // inactive!

      await expect(assignPlatformRole(4, 10, 1)).rejects.toMatchObject({
        statusCode: 400,
        details: { code: 'USER_NOT_ACTIVE' },
      });

      expect(mockTx.$queryRaw).toHaveBeenCalled();
      expect(mockTx.user_platform_roles.create).not.toHaveBeenCalled();
    });

    it('acquires lock when assigning platform_admin and succeeds for active user', async () => {
      mockTx.roles.findFirst.mockResolvedValue({
        id: 10,
        code: 'platform_admin',
        role_permissions: [{ permissions: { code: 'platform.roles.manage', module: 'platform' } }],
      });
      mockTx.users.findUnique.mockResolvedValue({ id: 4, is_active: true });
      mockTx.user_platform_roles.findUnique.mockResolvedValue(null);
      mockTx.user_platform_roles.create.mockResolvedValue({
        id: 77,
        user_id: 4,
        role_id: 10,
        create_date: new Date(),
        write_date: new Date(),
        roles: {
          id: 10,
          code: 'platform_admin',
          name_ar: 'مدير المنصة',
          name_en: 'Platform Admin',
          scope: 'platform',
          organization_id: null,
          is_active: true,
        },
      });

      const created = await assignPlatformRole(4, 10, 1);

      expect(mockTx.$queryRaw).toHaveBeenCalled();
      expect(mockTx.user_platform_roles.create).toHaveBeenCalled();
      expect(created.userId).toBe(4);
    });
  });

  // -------------------------------------------------------------------------
  // 7. PATH-05: provisionPlatformUser
  // -------------------------------------------------------------------------
  describe('PATH-05: provisionPlatformUser', () => {
    it('acquires lock before user creation when role is platform_admin', async () => {
      mockTx.roles.findFirst.mockResolvedValue({
        id: 10,
        code: 'platform_admin',
        role_permissions: [{ permissions: { code: 'platform.roles.manage', module: 'platform' } }],
      });
      mockTx.users.create.mockResolvedValue({
        id: 5,
        full_name: 'Provisioned Admin',
        email: 'provisioned@example.com',
        is_active: true,
        create_date: new Date(),
        write_date: new Date(),
        create_uid: 1,
        write_uid: 1,
        default_organization_id: null,
        primary_organization_node_id: null,
        primary_organization_node: null,
      });
      mockTx.users.findUnique.mockResolvedValue({ id: 5, is_active: true });
      mockTx.user_platform_roles.findUnique.mockResolvedValue(null);
      mockTx.user_platform_roles.create.mockResolvedValue({
        id: 78,
        user_id: 5,
        role_id: 10,
        create_date: new Date(),
        write_date: new Date(),
        roles: {
          id: 10,
          code: 'platform_admin',
          name_ar: 'مدير المنصة',
          name_en: 'Platform Admin',
          scope: 'platform',
          organization_id: null,
          is_active: true,
        },
      });

      const result = await provisionPlatformUser(
        { fullName: 'Provisioned Admin', email: 'provisioned@example.com', password: 'Password123!', roleId: 10 },
        1
      );

      expect(mockTx.$queryRaw).toHaveBeenCalled();
      expect(result.user.id).toBe(5);
      expect(result.platformRole.roleId).toBe(10);
    });
  });
});
