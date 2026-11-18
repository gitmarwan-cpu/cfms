import express from 'express';
import * as notificationController from '../controllers/notificationController';
import validate from '../middlewares/validate';
import { authenticate, authorizePermission } from '../middlewares/auth';
import { resolveAuthenticatedTenant } from '../middlewares/tenant';
import { notificationListValidation, notificationIdValidation, notificationOutboxListValidation } from '../validations/notificationValidation';

const router = express.Router();
router.use(authenticate, resolveAuthenticatedTenant);
router.get('/outbox', authorizePermission('notifications.outbox.view'), validate(notificationOutboxListValidation), notificationController.listOutbox);
router.get('/', validate(notificationListValidation), notificationController.list);
router.patch('/:id/read', validate(notificationIdValidation), notificationController.markRead);

export default router;
