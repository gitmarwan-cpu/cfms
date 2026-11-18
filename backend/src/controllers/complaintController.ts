import type { AppRequest, AppResponse } from '../types/http';
import type { AppNext } from '../types/http';
import type { Response } from 'express';

import catchAsync from '../utils/catchAsync';
import ApiError from '../utils/ApiError';
import * as complaintService from '../services/complaintService';
import * as complaintCommunicationService from '../services/complaintCommunicationService';
import * as complaintFeedbackService from '../services/complaintFeedbackService';
import * as slaService from '../services/slaService';
import * as userAdminService from '../services/userAdminService';

/**
 * Derives the complaint read scope of the authenticated caller from trusted RBAC data
 * (effective permissions for the active organization + the authenticated user id).
 * Query/body/params/headers are never consulted for scope.
 */
const resolveComplaintVisibility = (req: AppRequest) =>
  complaintService.resolveComplaintVisibility({
    organizationId: req.organizationId,
    userId: req.user?.id ?? null,
    permissions: req.user?.permissions,
  });

const submitPublicComplaint = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const { complaint, trackingPin } = await complaintService.createComplaint(req.organizationId, req.body, req.files);
  res.status(201).json({ success: true, message: 'تم استلام طلبك بنجاح. احتفظ بالرقم المرجعي ورمز المتابعة لمتابعة حالة طلبك.', data: { id: complaint.id, referenceCode: complaint.referenceCode, trackingPin } });
});

const trackPublicComplaint = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await complaintService.trackComplaint(req.organizationId, req.body.referenceCode, req.body.pin);
  const communications = await complaintCommunicationService.listPublicCommunication(
    req.organizationId,
    req.body.referenceCode,
    req.body.pin,
  );
  const feedback = await complaintFeedbackService.getPublicFeedback(
    req.organizationId,
    req.body.referenceCode,
    req.body.pin,
  );
  res.status(200).json({ success: true, data: {
    ...result,
    communications,
    feedback,
    feedbackAvailable: ['resolved', 'closed'].includes(result.status),
  } });
});

const respondToInformationRequest = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await complaintCommunicationService.respondToInformationRequest(
    req.organizationId,
    req.body.referenceCode,
    req.body.pin,
    req.body.requestId,
    req.body.response,
  );
  res.status(201).json({ success: true, data: result });
});

const submitPublicFeedback = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const feedback = await complaintFeedbackService.submitPublicFeedback(
    req.organizationId,
    req.body.referenceCode,
    req.body.pin,
    req.body.rating,
    req.body.comment,
  );
  res.status(201).json({ success: true, data: feedback });
});

const createStaffComplaint = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const { complaint } = await complaintService.createComplaint(req.organizationId, req.body, req.files, req.user!.id);
  res.status(201).json({ success: true, message: 'تم تسجيل الطلب بنجاح', data: complaint });
});

const listComplaints = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await complaintService.listComplaints(req.organizationId, req.query, resolveComplaintVisibility(req));
  res.status(200).json({ success: true, ...result });
});

const getComplaint = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const visibility = resolveComplaintVisibility(req);
  const complaint = await complaintService.getComplaintById(
    req.organizationId,
    req.params.id,
    visibility
  );
  const timeline = await complaintCommunicationService.listComplaintTimeline(req.organizationId, req.params.id, visibility);
  const feedback = await complaintFeedbackService.getFeedbackForComplaint(req.organizationId!, Number(req.params.id));
  res.status(200).json({ success: true, data: { ...complaint, timeline, feedback } });
});

const listComplaintTimeline = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const timeline = await complaintCommunicationService.listComplaintTimeline(
    req.organizationId,
    req.params.id,
    resolveComplaintVisibility(req),
  );
  res.status(200).json({ success: true, data: timeline });
});

const createInternalNote = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await complaintCommunicationService.createInternalNote(
    req.organizationId,
    req.params.id,
    req.body.note,
    complaintService.resolveComplaintActorScope(req.organizationId, req.user),
    req.body.idempotencyKey ?? req.headers['idempotency-key'],
  );
  res.status(result.duplicate ? 200 : 201).json({ success: true, data: result });
});

const createComplainantMessage = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await complaintCommunicationService.createComplainantMessage(
    req.organizationId,
    req.params.id,
    req.body.message,
    complaintService.resolveComplaintActorScope(req.organizationId, req.user),
    req.body.idempotencyKey ?? req.headers['idempotency-key'],
  );
  res.status(result.duplicate ? 200 : 201).json({ success: true, data: result });
});

const createInformationRequest = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await complaintCommunicationService.createInformationRequest(
    req.organizationId,
    req.params.id,
    req.body.request,
    req.body.responseDeadline,
    complaintService.resolveComplaintActorScope(req.organizationId, req.user),
    req.body.idempotencyKey ?? req.headers['idempotency-key'],
  );
  res.status(result.duplicate ? 200 : 201).json({ success: true, data: result });
});

const createCommunicationOutcome = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await complaintCommunicationService.createCommunicationOutcome(
    req.organizationId,
    req.params.id,
    req.body.channel,
    req.body.outcome,
    req.body.note,
    complaintService.resolveComplaintActorScope(req.organizationId, req.user),
    req.body.idempotencyKey ?? req.headers['idempotency-key'],
  );
  res.status(result.duplicate ? 200 : 201).json({ success: true, data: result });
});

const reopenComplaint = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const complaint = await complaintService.updateComplaintStatus(
    req.organizationId,
    req.params.id,
    'in_review',
    req.body.reason,
    req.user!.id,
    complaintService.resolveComplaintActorScope(req.organizationId, req.user),
  );
  res.status(200).json({ success: true, message: 'تمت إعادة فتح الشكوى', data: complaint });
});

const downloadComplaintAttachment = catchAsync(async (req: AppRequest, res: Response, next: AppNext) => {
  const attachment = await complaintService.getComplaintAttachmentForDownload(
    req.organizationId,
    req.params.complaintId,
    req.params.attachmentId,
    resolveComplaintVisibility(req)
  );
  res.setHeader('Content-Type', attachment.mimeType);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(attachment.originalName)}`);
  res.sendFile(attachment.filePath, (error) => {
    if (error && !res.headersSent) next(new ApiError(404, 'المرفق غير موجود'));
  });
});

const listComplaintAssignees = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const actorScope = complaintService.resolveComplaintActorScope(req.organizationId, req.user);
  await complaintService.assertComplaintAssignmentAccess(
    req.organizationId,
    req.params.id,
    actorScope,
    req.query.organizationNodeId,
  );
  const result = await userAdminService.listComplaintAssignees(req.organizationId!, {
    organizationNodeId: req.query.organizationNodeId,
    page: req.query.page,
    limit: req.query.limit,
    search: req.query.search,
  });
  res.status(200).json({ success: true, ...result });
});

const listComplaintTransitions = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const actorScope = complaintService.resolveComplaintActorScope(req.organizationId, req.user);
  const transitions = await complaintService.getComplaintTransitions(req.organizationId, req.params.id, actorScope);
  res.status(200).json({ success: true, data: transitions });
});

const updateComplaintStatus = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const { status, note } = req.body;
  const actorScope = complaintService.resolveComplaintActorScope(req.organizationId, req.user);
  const complaint = await complaintService.updateComplaintStatus(
    req.organizationId,
    req.params.id,
    status,
    note,
    req.user!.id,
    actorScope
  );
  res.status(200).json({ success: true, message: 'تم تحديث حالة الطلب', data: complaint });
});

const assignComplaint = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const actorScope = complaintService.resolveComplaintActorScope(req.organizationId, req.user);
  const complaint = await complaintService.assignComplaint(
    req.organizationId,
    req.params.id,
    {
      assigneeUserId: req.body.assigneeUserId,
      assigneeOrganizationId: req.body.assigneeOrganizationId,
      reason: req.body.reason,
    },
    req.user!.id,
    actorScope
  );
  res.status(200).json({ success: true, message: 'تم تحديث تعيين الشكوى', data: complaint });
});

const reclassifyComplaint = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const actorScope = complaintService.resolveComplaintActorScope(req.organizationId, req.user);
  const complaint = await complaintService.reclassifyComplaint(
    req.organizationId,
    req.params.id,
    { category: req.body.category, priority: req.body.priority },
    req.user!.id,
    actorScope
  );
  res.status(200).json({ success: true, message: 'تم إعادة تصنيف الشكوى', data: complaint });
});

const escalateComplaint = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const actorScope = complaintService.resolveComplaintActorScope(req.organizationId, req.user);
  await slaService.escalateComplaint(
    req.organizationId,
    req.params.id,
    { note: req.body.note },
    req.user!.id,
    actorScope
  );
  const complaint = await complaintService.getComplaintById(req.organizationId, req.params.id);
  res.status(200).json({ success: true, message: 'تم تصعيد الشكوى', data: complaint });
});

const regenerateTrackingPin = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const actorScope = complaintService.resolveComplaintActorScope(req.organizationId, req.user);
  await complaintService.regenerateTrackingPin(
    req.organizationId,
    req.params.id,
    req.user!.id,
    actorScope
  );
  res.status(200).json({ success: true, message: 'تم تحديث رمز المتابعة' });
});

const addComplaintAttachments = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const actorScope = complaintService.resolveComplaintActorScope(req.organizationId, req.user);
  const attachments = await complaintService.addComplaintAttachments(
    req.organizationId,
    req.params.id,
    req.files,
    resolveComplaintVisibility(req),
    actorScope,
    req.user!.id
  );
  res.status(201).json({ success: true, message: 'تم رفع المرفقات بنجاح', data: attachments });
});

export {
  listComplaintAssignees,
  submitPublicComplaint,
  trackPublicComplaint,
  respondToInformationRequest,
  submitPublicFeedback,
  createStaffComplaint,
  listComplaints,
  getComplaint,
  listComplaintTimeline,
  createInternalNote,
  createComplainantMessage,
  createInformationRequest,
  createCommunicationOutcome,
  reopenComplaint,
  downloadComplaintAttachment,
  listComplaintTransitions,
  updateComplaintStatus,
  assignComplaint,
  reclassifyComplaint,
  escalateComplaint,
  regenerateTrackingPin,
  addComplaintAttachments,
};
