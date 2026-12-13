import express from 'express';
import * as slaController from '../controllers/slaController';
import validate from '../middlewares/validate';
import { authenticate, authorizeAnyPermissionAtAnyScope, authorizePermission } from '../middlewares/auth';
import { resolveAuthenticatedTenant } from '../middlewares/tenant';
import {
  createSlaRuleValidation,
  updateEscalationPolicyValidation,
  updateSlaRuleValidation,
} from '../validations/slaValidation';

const router = express.Router();
router.use(authenticate, resolveAuthenticatedTenant);
router.get('/', authorizeAnyPermissionAtAnyScope('complaints.escalation.manage', 'organization.view'), slaController.listSlaRules);
router.get('/escalation-policy', authorizeAnyPermissionAtAnyScope('complaints.escalation.manage', 'organization.view'), slaController.getEscalationPolicy);
router.put('/escalation-policy', authorizePermission('complaints.escalation.manage'), validate(updateEscalationPolicyValidation), slaController.updateEscalationPolicy);
router.post('/', authorizeAnyPermissionAtAnyScope('complaints.escalation.manage'), validate(createSlaRuleValidation), slaController.createSlaRule);
router.post('/evaluate', authorizePermission('complaints.view_all'), slaController.evaluateSla);
router.patch('/:id', authorizeAnyPermissionAtAnyScope('complaints.escalation.manage'), validate(updateSlaRuleValidation), slaController.updateSlaRule);

export default router;
