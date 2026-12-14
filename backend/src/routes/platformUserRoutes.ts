import express from 'express';
import * as platformUserController from '../controllers/platformUserController';
import validate from '../middlewares/validate';
import { authenticate, authorizeAnyPlatformPermission, authorizePlatformPermission, authorizeSuperAdmin } from '../middlewares/auth';
import { listMembershipsValidation, tenantParamValidation } from '../validations/platformMembershipDiscoveryValidation';
import {
  platformUserIdParamValidation,
  platformOrganizationUserParams,
  listPlatformUsersValidation,
  listMembershipUserOptionsValidation,
  createPlatformUserValidation,
  provisionPlatformUserValidation,
  provisionSecondarySuperAdminValidation,
  updatePlatformUserValidation,
  platformSuperAdminStatusValidation,
  platformUserMfaResetValidation,
  platformRoleAssignmentValidation,
  platformRoleChangeValidation,
  platformUserRoleAssignmentValidation,
  platformUserRoleRevocationValidation,
} from '../validations/platformUserValidation';

const router = express.Router();
const platformUsers = [authenticate, authorizePlatformPermission('platform.users.manage')];
const platformMemberships = [authenticate, authorizePlatformPermission('platform.memberships.manage')];
const tenantRoleManagement = [
  authenticate,
  authorizePlatformPermission('platform.memberships.manage'),
  authorizePlatformPermission('platform.users.view_tenant_roles'),
];
const tenantMembershipDiscovery = [
  authenticate,
  authorizeAnyPlatformPermission('platform.memberships.manage', 'platform.users.view_tenant_roles'),
];

router.get('/users', ...platformUsers, validate(listPlatformUsersValidation), platformUserController.listUsers);
router.get(
  '/membership-user-options',
  ...platformMemberships,
  validate(listMembershipUserOptionsValidation),
  platformUserController.listMembershipUserOptions
);
router.get('/users/assignable-roles', ...platformUsers, platformUserController.listAssignablePlatformRoles);
router.post('/users', ...platformUsers, validate(createPlatformUserValidation), platformUserController.createUser);
router.post(
  '/users/provision',
  ...platformUsers,
  validate(provisionPlatformUserValidation),
  platformUserController.provisionPlatformUser
);
router.post(
  '/users/super-admin-provision',
  authenticate,
  authorizeSuperAdmin,
  validate(provisionSecondarySuperAdminValidation),
  platformUserController.provisionSecondarySuperAdmin
);
router.get('/users/:userId', ...platformUsers, validate(platformUserIdParamValidation), platformUserController.getUserById);
router.put('/users/:userId', ...platformUsers, validate(updatePlatformUserValidation), platformUserController.updateUser);
router.patch(
  '/users/:userId/super-admin',
  authenticate,
  authorizeSuperAdmin,
  validate(platformSuperAdminStatusValidation),
  platformUserController.updateSuperAdminStatus
);
router.post(
  '/users/:userId/mfa-reset',
  ...platformUsers,
  authorizeSuperAdmin,
  validate(platformUserMfaResetValidation),
  platformUserController.resetUserMfa
);
router.patch('/users/:userId/deactivate', ...platformUsers, validate(platformUserIdParamValidation), platformUserController.deactivateUser);
router.patch('/users/:userId/activate', ...platformUsers, validate(platformUserIdParamValidation), platformUserController.activateUser);
router.post(
  '/users/:userId/platform-roles',
  ...platformUsers,
  validate(platformUserRoleAssignmentValidation),
  platformUserController.assignPlatformRole
);
router.delete(
  '/users/:userId/platform-roles/:roleId',
  ...platformUsers,
  validate(platformUserRoleRevocationValidation),
  platformUserController.revokePlatformRole
);

router.get(
  '/tenants/:organizationId/memberships',
  ...tenantMembershipDiscovery,
  validate(listMembershipsValidation),
  platformUserController.listTenantMemberships
);
router.get(
  '/tenants/:organizationId/roles',
  ...platformMemberships,
  validate(tenantParamValidation),
  platformUserController.listTenantRoles
);
router.get(
  '/tenants/:organizationId/organization-nodes',
  ...platformMemberships,
  validate(tenantParamValidation),
  platformUserController.listTenantOrganizationNodes
);

router.post(
  '/tenants/:organizationId/users/:userId/membership',
  ...platformMemberships,
  validate(platformOrganizationUserParams),
  platformUserController.addMembership
);
router.delete(
  '/tenants/:organizationId/users/:userId/membership',
  ...platformMemberships,
  validate(platformOrganizationUserParams),
  platformUserController.removeMembership
);
router.patch(
  '/tenants/:organizationId/users/:userId/membership/primary',
  ...platformMemberships,
  validate(platformOrganizationUserParams),
  platformUserController.setPrimaryMembership
);
router.post(
  '/tenants/:organizationId/users/:userId/roles',
  ...tenantRoleManagement,
  validate(platformRoleAssignmentValidation),
  platformUserController.assignRole
);
router.patch(
  '/tenants/:organizationId/users/:userId/roles/:userRoleId',
  ...tenantRoleManagement,
  validate(platformRoleChangeValidation),
  platformUserController.changeRole
);

export default router;
