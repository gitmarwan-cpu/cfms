import express from 'express';
import * as userRoleController from '../controllers/userRoleController';
import * as userAdminController from '../controllers/userAdminController';
import * as membershipController from '../controllers/membershipController';
import * as sessionController from '../controllers/sessionController';
import validate from '../middlewares/validate';
import { authenticate, authorizePermission } from '../middlewares/auth';
import { resolveAuthenticatedTenant } from '../middlewares/tenant';
import { userIdParamValidation, userRoleIdParamValidation, assignRoleValidation, sessionIdParamValidation, listSessionsValidation } from '../validations/userRoleValidation';
import { listUsersValidation, userAdminIdParamValidation, updateUserValidation } from '../validations/userAdminValidation';
import { membershipIdParamValidation, addMembershipValidation, resetPasswordValidation } from '../validations/userMembershipValidation';

const router = express.Router();
router.use(authenticate, resolveAuthenticatedTenant);

// ── User list (GET /) ─────────────────────────────────────────────────────────
router.get('/', authorizePermission('users.view'), validate(listUsersValidation), userAdminController.listUsers);

// ── Routes with static path segments ─────────────────────────────────────────
// IMPORTANT: These must be declared before the dynamic /:userId routes so that
// Express matches /roles/:id, /memberships/:id and /:userId/reset-password
// before falling through to /:userId.
router.get('/:userId/roles', authorizePermission('users.view'), validate(userIdParamValidation), userRoleController.listUserRoles);
router.get('/:userId/sessions', authorizePermission('users.view'), validate(listSessionsValidation), sessionController.list);
router.delete('/:userId/sessions/:sessionId', authorizePermission('users.manage'), validate([...userIdParamValidation, ...sessionIdParamValidation]), sessionController.revoke);
router.delete('/:userId/sessions', authorizePermission('users.manage'), validate(userIdParamValidation), sessionController.revokeAll);
router.post('/:userId/roles', authorizePermission('users.manage'), validate(assignRoleValidation), userRoleController.assignRole);
router.delete('/roles/:userRoleId', authorizePermission('users.manage'), validate(userRoleIdParamValidation), userRoleController.revokeRole);

// ── Membership lifecycle (Phase 3) ───────────────────────────────────────────
// The target organization is ALWAYS req.organizationId (tenant context from
// the JWT + X-Organization-Id header) — never a client-supplied identifier.
router.get('/:userId/memberships', authorizePermission('users.view'), validate(userIdParamValidation), membershipController.listMemberships);
router.post('/:userId/memberships', authorizePermission('users.manage'), validate(addMembershipValidation), membershipController.addMembership);
router.delete('/memberships/:membershipId', authorizePermission('users.manage'), validate(membershipIdParamValidation), membershipController.removeMembership);
router.patch('/memberships/:membershipId/primary', authorizePermission('users.manage'), validate(membershipIdParamValidation), membershipController.setPrimaryMembership);

// ── Admin-issued password reset (Phase 3) ────────────────────────────────────
router.post('/:userId/reset-password', authorizePermission('users.manage'), validate(resetPasswordValidation), userAdminController.resetPassword);

// ── User detail / update / activate / deactivate (dynamic /:userId) ───────────
router.get('/:userId', authorizePermission('users.view'), validate(userAdminIdParamValidation), userAdminController.getUserById);
router.put('/:userId', authorizePermission('users.manage'), validate(updateUserValidation), userAdminController.updateUser);
router.patch('/:userId/deactivate', authorizePermission('users.manage'), validate(userAdminIdParamValidation), userAdminController.deactivateUser);
router.patch('/:userId/activate', authorizePermission('users.manage'), validate(userAdminIdParamValidation), userAdminController.activateUser);

export default router;
