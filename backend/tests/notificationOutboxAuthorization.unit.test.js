'use strict';

const fs = require('fs');
const path = require('path');

jest.mock('../src/prisma/client', () => ({
  __esModule: true,
  default: {},
}));

const { authorizePermission } = require('../src/middlewares/auth.ts');

const invokeAuthorization = (permissionCode, user, organizationId = 17) => {
  const middleware = authorizePermission(permissionCode);
  const next = jest.fn();
  middleware({ user, organizationId }, {}, next);
  return next;
};

describe('WP-R4.2.1: notifications.outbox.view unit contracts', () => {
  describe('1. Runtime Authorization Middleware Contracts (Invoking Actual Auth Middleware)', () => {
    it('rejects user with audit.view alone when accessing notifications.outbox.view', () => {
      const next = invokeAuthorization('notifications.outbox.view', {
        roleCodes: ['admin'],
        permissions: [{ code: 'audit.view', organizationId: 17, orgUnitId: null }],
      });

      expect(next).toHaveBeenCalledTimes(1);
      const [error] = next.mock.calls[0];
      expect(error).toMatchObject({ statusCode: 403 });
    });

    it('allows user with notifications.outbox.view alone when accessing outbox', () => {
      const next = invokeAuthorization('notifications.outbox.view', {
        roleCodes: ['operator'],
        permissions: [{ code: 'notifications.outbox.view', organizationId: 17, orgUnitId: null }],
      });

      expect(next).toHaveBeenCalledWith();
    });

    it('rejects user with notifications.outbox.view alone when accessing audit.view', () => {
      const next = invokeAuthorization('audit.view', {
        roleCodes: ['operator'],
        permissions: [{ code: 'notifications.outbox.view', organizationId: 17, orgUnitId: null }],
      });

      expect(next).toHaveBeenCalledTimes(1);
      const [error] = next.mock.calls[0];
      expect(error).toMatchObject({ statusCode: 403 });
    });

    it('rejects admin role code without notifications.outbox.view permission', () => {
      const next = invokeAuthorization('notifications.outbox.view', {
        roleCodes: ['admin'],
        permissions: [],
      });

      expect(next).toHaveBeenCalledTimes(1);
      const [error] = next.mock.calls[0];
      expect(error).toMatchObject({ statusCode: 403 });
    });

    it('enforces tenant isolation: permission granted in org 18 is rejected in org 17', () => {
      const next = invokeAuthorization(
        'notifications.outbox.view',
        {
          roleCodes: ['admin'],
          permissions: [{ code: 'notifications.outbox.view', organizationId: 18, orgUnitId: null }],
        },
        17
      );

      expect(next).toHaveBeenCalledTimes(1);
      const [error] = next.mock.calls[0];
      expect(error).toMatchObject({ statusCode: 403 });
    });
  });

  describe('2. Migration SQL Structure and Filter Criteria Contract (Static SQL Text Inspection)', () => {
    const migrationPath = path.resolve(
      __dirname,
      '../prisma/migrations/20261117100000_add_notification_outbox_view_permission/migration.sql'
    );

    it('verifies migration file exists and contains required preflight conflict and active-role checks', () => {
      expect(fs.existsSync(migrationPath)).toBe(true);
      const sql = fs.readFileSync(migrationPath, 'utf8');

      // Preflight conflict checks
      expect(sql).toContain('v_existing_module <> \'notifications\'');
      expect(sql).toContain('v_existing_desc IS DISTINCT FROM \'عرض صحة صندوق الإشعارات\'');
      expect(sql).toContain('Authoritative system role admin (scope=tenant, is_system=true, organization_id=NULL) is missing');
      expect(sql).toContain('Authoritative system role admin (scope=tenant, is_system=true, organization_id=NULL) exists but is inactive');

      // Target role specification (including active requirement)
      expect(sql).toContain('WHERE r."code" = \'admin\'');
      expect(sql).toContain('AND r."scope" = \'tenant\'');
      expect(sql).toContain('AND r."is_system" = true');
      expect(sql).toContain('AND r."is_active" = true');
      expect(sql).toContain('AND r."organization_id" IS NULL');

      // Idempotency: WHERE NOT EXISTS checks
      expect(sql).toContain('WHERE NOT EXISTS (\n  SELECT 1 FROM "permissions" WHERE "code" = \'notifications.outbox.view\'\n)');
      expect(sql).toContain('WHERE rp."role_id" = r."id" AND rp."permission_id" = p."id"');
    });
  });

  describe('3. Preflight Conflict and Target Role Assertion Logic (JavaScript Logic Simulation - Not PostgreSQL Integration)', () => {
    const runPreflightAssertion = ({ roles, existingPermission }) => {
      const systemAdmin = roles.find(
        (r) => r.code === 'admin' && r.scope === 'tenant' && r.is_system === true && r.organization_id === null
      );
      if (!systemAdmin) {
        throw new Error('Authoritative system role admin (scope=tenant, is_system=true, organization_id=NULL) is missing.');
      }
      if (!systemAdmin.is_active) {
        throw new Error('Authoritative system role admin (scope=tenant, is_system=true, organization_id=NULL) exists but is inactive.');
      }

      if (existingPermission) {
        if (existingPermission.module !== 'notifications') {
          throw new Error(
            `Permission notifications.outbox.view already exists with an incompatible module definition (found "${existingPermission.module}", expected "notifications").`
          );
        }
        if (existingPermission.description_ar !== 'عرض صحة صندوق الإشعارات') {
          throw new Error(
            `Permission notifications.outbox.view already exists with an incompatible description_ar (found "${existingPermission.description_ar}", expected "عرض صحة صندوق الإشعارات").`
          );
        }
      }
    };

    const validRoles = [
      { id: 1, code: 'admin', scope: 'tenant', is_system: true, is_active: true, organization_id: null },
      { id: 2, code: 'staff', scope: 'tenant', is_system: true, is_active: true, organization_id: null },
      { id: 3, code: 'custom_admin', scope: 'tenant', is_system: false, is_active: true, organization_id: 10 },
    ];

    it('fails preflight when authoritative system admin template role is missing', () => {
      expect(() => {
        runPreflightAssertion({ roles: [], existingPermission: null });
      }).toThrow('Authoritative system role admin (scope=tenant, is_system=true, organization_id=NULL) is missing.');
    });

    it('fails preflight when authoritative system admin template exists but is inactive', () => {
      const inactiveAdminRoles = [
        { id: 1, code: 'admin', scope: 'tenant', is_system: true, is_active: false, organization_id: null },
      ];
      expect(() => {
        runPreflightAssertion({ roles: inactiveAdminRoles, existingPermission: null });
      }).toThrow('Authoritative system role admin (scope=tenant, is_system=true, organization_id=NULL) exists but is inactive.');
    });

    it('fails preflight when existing permission has conflicting module', () => {
      expect(() => {
        runPreflightAssertion({
          roles: validRoles,
          existingPermission: { module: 'audit', description_ar: 'عرض صحة صندوق الإشعارات' },
        });
      }).toThrow(/incompatible module definition/);
    });

    it('fails preflight when existing permission has conflicting description_ar', () => {
      expect(() => {
        runPreflightAssertion({
          roles: validRoles,
          existingPermission: { module: 'notifications', description_ar: 'وصف مخالف' },
        });
      }).toThrow(/incompatible description_ar/);
    });

    it('passes preflight when existing permission matches exact expected definition', () => {
      expect(() => {
        runPreflightAssertion({
          roles: validRoles,
          existingPermission: { module: 'notifications', description_ar: 'عرض صحة صندوق الإشعارات' },
        });
      }).not.toThrow();
    });

    it('passes preflight when permission does not exist yet and authoritative admin is active', () => {
      expect(() => {
        runPreflightAssertion({ roles: validRoles, existingPermission: null });
      }).not.toThrow();
    });
  });

  describe('4. Role Targeting and Custom Role Non-Mutation Contract (JavaScript Logic Simulation - Not PostgreSQL Integration)', () => {
    const rolesTable = [
      { id: 1, code: 'admin', scope: 'tenant', is_system: true, is_active: true, organization_id: null },
      { id: 2, code: 'staff', scope: 'tenant', is_system: true, is_active: true, organization_id: null },
      { id: 3, code: 'platform_admin', scope: 'platform', is_system: true, is_active: true, organization_id: null },
      { id: 4, code: 'custom_manager', scope: 'tenant', is_system: false, is_active: true, organization_id: 10 },
      { id: 5, code: 'custom_auditor', scope: 'tenant', is_system: false, is_active: true, organization_id: 12 },
      { id: 6, code: 'admin', scope: 'tenant', is_system: true, is_active: false, organization_id: null },
    ];

    const matchTargetRole = (r) =>
      r.code === 'admin' && r.scope === 'tenant' && r.is_system === true && r.is_active === true && r.organization_id === null;

    it('targets strictly the active system tenant admin template role and excludes all others', () => {
      const targetedRoles = rolesTable.filter(matchTargetRole);
      expect(targetedRoles).toHaveLength(1);
      expect(targetedRoles[0].id).toBe(1);
      expect(targetedRoles[0].code).toBe('admin');
      expect(targetedRoles[0].is_active).toBe(true);
      expect(targetedRoles[0].organization_id).toBeNull();
    });

    it('proves inactive system admin template role is excluded from default grant', () => {
      const inactiveAdmin = rolesTable.find((r) => r.id === 6);
      expect(inactiveAdmin).toBeDefined();
      expect(matchTargetRole(inactiveAdmin)).toBe(false);
    });

    it('proves custom roles are completely untouched and excluded from default grant', () => {
      const customRoles = rolesTable.filter((r) => r.is_system === false);
      expect(customRoles.length).toBeGreaterThan(0);
      for (const customRole of customRoles) {
        expect(matchTargetRole(customRole)).toBe(false);
      }
    });

    it('proves staff and platform_admin roles are excluded from default grant', () => {
      const staffRole = rolesTable.find((r) => r.code === 'staff');
      const platformRole = rolesTable.find((r) => r.code === 'platform_admin');
      expect(matchTargetRole(staffRole)).toBe(false);
      expect(matchTargetRole(platformRole)).toBe(false);
    });
  });

  describe('5. Uniqueness and Idempotency Verification (JavaScript Logic Simulation - Not PostgreSQL Integration)', () => {
    it('guarantees no duplicate permission or role_permissions entries upon repeated simulation', () => {
      const permissionsCatalog = new Map();
      const rolePermissionsTable = new Set();

      const insertPermission = (code, moduleName, desc) => {
        if (!permissionsCatalog.has(code)) {
          permissionsCatalog.set(code, { id: 100, code, module: moduleName, description_ar: desc });
        }
        return permissionsCatalog.get(code);
      };

      const grantRolePermission = (roleId, permissionId) => {
        const key = `${roleId}:${permissionId}`;
        if (!rolePermissionsTable.has(key)) {
          rolePermissionsTable.add(key);
          return true;
        }
        return false;
      };

      // Run 1
      const perm1 = insertPermission('notifications.outbox.view', 'notifications', 'عرض صحة صندوق الإشعارات');
      const granted1 = grantRolePermission(1, perm1.id);
      expect(granted1).toBe(true);

      // Run 2 (Repeated run)
      const perm2 = insertPermission('notifications.outbox.view', 'notifications', 'عرض صحة صندوق الإشعارات');
      const granted2 = grantRolePermission(1, perm2.id);
      expect(granted2).toBe(false); // Idempotent: not inserted again

      expect(permissionsCatalog.size).toBe(1);
      expect(rolePermissionsTable.size).toBe(1);
    });
  });

  describe('6. Seed and Setup Consistency (Static File Text Inspection)', () => {
    const seedPath = path.resolve(__dirname, '../prisma/seed.ts');
    const setupPath = path.resolve(__dirname, './setup.js');

    it('seed.ts defines notifications.outbox.view with exact module and description', () => {
      const seedContent = fs.readFileSync(seedPath, 'utf8');
      expect(seedContent).toContain(
        "['notifications.outbox.view', 'notifications', 'عرض صحة صندوق الإشعارات']"
      );
    });

    it('setup.js includes notifications.outbox.view in permissionCodes', () => {
      const setupContent = fs.readFileSync(setupPath, 'utf8');
      expect(setupContent).toContain("'notifications.outbox.view'");
    });
  });
});
