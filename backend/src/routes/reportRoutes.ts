import express from 'express';
import * as reportController from '../controllers/reportController';
import validate from '../middlewares/validate';
import { authenticate, authorizeTenantWideOrNodePermission } from '../middlewares/auth';
import { resolveAuthenticatedTenant } from '../middlewares/tenant';
import { complaintReportValidation } from '../validations/reportValidation';

const router = express.Router();
router.use(authenticate, resolveAuthenticatedTenant);
router.get(
  '/complaints',
  authorizeTenantWideOrNodePermission('complaints.view_all', (req) => req.query.organizationNodeId),
  validate(complaintReportValidation),
  reportController.complaintSummary
);

export default router;
