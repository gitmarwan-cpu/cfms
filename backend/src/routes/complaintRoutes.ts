import express from 'express';
import { param, query } from 'express-validator';
import * as complaintController from '../controllers/complaintController';
import validate from '../middlewares/validate';
import upload, { cleanupUploadedFilesOnError, validateUploadedFileSignatures } from '../middlewares/upload';
import { authenticate, authorizeAnyPermissionAtAnyScope, authorizePermission, authorizePermissionForBodyValue } from '../middlewares/auth';
import { resolveAuthenticatedTenant } from '../middlewares/tenant';
import { createComplaintValidation, listComplaintsValidation, complaintIdParamValidation, reclassificationValidation, updateStatusValidation, assignmentValidation, escalateComplaintValidation, internalNoteValidation, complainantMessageValidation, informationRequestValidation, reopenComplaintValidation, communicationOutcomeValidation } from '../validations/complaintValidation';

/** Target statuses that additionally require `complaints.close` (closing only; rejection is unchanged). */
const CLOSED_TARGET_STATUSES = ['closed'] as const;

/**
 * Complaint read access is granted by either the tenant-wide `complaints.view_all` or the
 * own/node-scoped `complaints.view_own`. The per-record data scope (organization node or
 * direct assignee) is NOT resolved here — it is enforced in the service layer from trusted
 * RBAC data only, so out-of-scope records behave exactly like non-existent ones (404).
 */
const COMPLAINT_READ_PERMISSIONS = ['complaints.view_all', 'complaints.view_own'] as const;

const router = express.Router();
router.use(authenticate, resolveAuthenticatedTenant);
router.post('/', authorizePermission('complaints.create'), upload.array('attachments', 3), validateUploadedFileSignatures, validate(createComplaintValidation), complaintController.createStaffComplaint);
router.get('/', authorizeAnyPermissionAtAnyScope(...COMPLAINT_READ_PERMISSIONS), validate(listComplaintsValidation), complaintController.listComplaints);
router.get(
  '/:complaintId/attachments/:attachmentId',
  authorizeAnyPermissionAtAnyScope(...COMPLAINT_READ_PERMISSIONS),
  validate([
    param('complaintId').isInt({ min: 1 }).withMessage('معرّف الشكوى غير صالح'),
    param('attachmentId').isInt({ min: 1 }).withMessage('معرّف المرفق غير صالح'),
  ]),
  complaintController.downloadComplaintAttachment
);
router.get(
  '/:id/assignable-users',
  authorizeAnyPermissionAtAnyScope('complaints.assign', 'complaints.transfer'),
  validate([
    ...complaintIdParamValidation,
    query('organizationNodeId').optional().isInt({ min: 1 }).withMessage('الوحدة التنظيمية المحددة غير صالحة'),
    query('page').optional().isInt({ min: 1 }).withMessage('رقم الصفحة غير صالح'),
    query('limit').optional().isInt({ min: 1, max: 100 }).withMessage('الحد الأقصى للنتائج يجب أن يكون بين 1 و 100'),
    query('search').optional().isString().isLength({ max: 150 }).withMessage('نص البحث طويل جداً'),
  ]),
  complaintController.listComplaintAssignees
);
router.get('/:id/transitions', authorizeAnyPermissionAtAnyScope('complaints.assign'), validate(complaintIdParamValidation), complaintController.listComplaintTransitions);
router.get('/:id', authorizeAnyPermissionAtAnyScope(...COMPLAINT_READ_PERMISSIONS), validate(complaintIdParamValidation), complaintController.getComplaint);
router.get('/:id/timeline', authorizeAnyPermissionAtAnyScope(...COMPLAINT_READ_PERMISSIONS), validate(complaintIdParamValidation), complaintController.listComplaintTimeline);
router.post('/:id/notes', authorizeAnyPermissionAtAnyScope('complaints.assign'), validate(internalNoteValidation), complaintController.createInternalNote);
router.post('/:id/messages', authorizeAnyPermissionAtAnyScope('complaints.assign'), validate(complainantMessageValidation), complaintController.createComplainantMessage);
router.post('/:id/information-requests', authorizeAnyPermissionAtAnyScope('complaints.assign'), validate(informationRequestValidation), complaintController.createInformationRequest);
router.post('/:id/communication-outcomes', authorizeAnyPermissionAtAnyScope('complaints.assign'), validate(communicationOutcomeValidation), complaintController.createCommunicationOutcome);
router.post('/:id/reopen', authorizeAnyPermissionAtAnyScope('complaints.assign'), validate(reopenComplaintValidation), complaintController.reopenComplaint);
// Closing requires `complaints.close` in addition to the base `complaints.assign` permission;
// rejection transitions remain governed by `complaints.assign` alone.
router.patch(
  '/:id/status',
  authorizeAnyPermissionAtAnyScope('complaints.assign'),
  authorizePermissionForBodyValue('status', CLOSED_TARGET_STATUSES, 'complaints.close', true),
  validate(updateStatusValidation),
  complaintController.updateComplaintStatus
);
router.patch('/:id/assignment', authorizeAnyPermissionAtAnyScope('complaints.assign', 'complaints.transfer'), validate(assignmentValidation), complaintController.assignComplaint);
router.patch('/:id/reclassification', authorizeAnyPermissionAtAnyScope('complaints.reclassify'), validate(reclassificationValidation), complaintController.reclassifyComplaint);
router.post('/:id/escalate', authorizeAnyPermissionAtAnyScope('complaints.escalate'), validate(escalateComplaintValidation), complaintController.escalateComplaint);
router.post('/:id/regenerate-pin', authorizeAnyPermissionAtAnyScope('complaints.assign'), validate(complaintIdParamValidation), complaintController.regenerateTrackingPin);
// Post-creation attachment upload (GAP-02 / PADR-02): caseworkers with assign or view_own may
// supplement an existing complaint with additional files. Tenant-filtered lookup plus explicit
// read-scope and node-aware assignment authorization are enforced in the service layer (never from request params).
router.post(
  '/:id/attachments',
  authorizeAnyPermissionAtAnyScope('complaints.assign', 'complaints.view_own'),
  upload.array('attachments', 3),
  validateUploadedFileSignatures,
  validate(complaintIdParamValidation),
  complaintController.addComplaintAttachments,
  cleanupUploadedFilesOnError
);

export default router;
