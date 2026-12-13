import express from 'express';
import * as platformDashboardController from '../controllers/platformDashboardController';
import {
  authenticate,
  authorizeAnyPlatformPermission,
  authorizeSuperAdmin,
} from '../middlewares/auth';

const router = express.Router();

const platformAccess = [
  authenticate,
  authorizeAnyPlatformPermission(
    'platform.tenant.create',
    'platform.tenant.lifecycle',
    'platform.users.manage',
    'platform.roles.manage',
    'platform.memberships.manage',
    'platform.users.view_tenant_roles',
    'platform.audit.view',
    'platform.settings.manage'
  ),
];

router.get('/dashboard', ...platformAccess, platformDashboardController.getDashboard);
router.get('/metrics', ...platformAccess, platformDashboardController.getMetrics);

router.get('/approvals', ...platformAccess, platformDashboardController.listApprovals);
router.get('/approvals/:id', ...platformAccess, platformDashboardController.getApproval);
router.post('/approvals', authenticate, authorizeSuperAdmin, platformDashboardController.createApproval);
router.post('/approvals/:id/approve', authenticate, authorizeSuperAdmin, platformDashboardController.approveApproval);
router.post('/approvals/:id/reject', authenticate, authorizeSuperAdmin, platformDashboardController.rejectApproval);
router.post('/approvals/:id/cancel', authenticate, authorizeSuperAdmin, platformDashboardController.cancelApproval);
router.post('/approvals/:id/execute', authenticate, authorizeSuperAdmin, platformDashboardController.executeApproval);

router.get('/notifications', authenticate, authorizeSuperAdmin, platformDashboardController.listNotifications);
router.patch('/notifications/:id/read', authenticate, authorizeSuperAdmin, platformDashboardController.markNotificationRead);

router.get('/impersonation/status', ...platformAccess, platformDashboardController.getImpersonationStatus);
router.post('/impersonation/start', ...platformAccess, platformDashboardController.startImpersonation);

export default router;
