import type { AppRequest, AppResponse } from '../types/http';
import catchAsync from '../utils/catchAsync';
import * as platformDashboardService from '../services/platformDashboardService';
import * as platformGovernanceService from '../services/platformGovernanceService';
import * as approvalService from '../services/approvalService';
import * as approvalExecutionService from '../services/approvalExecutionService';
import * as approvalReviewService from '../services/approvalReviewService';
import * as impersonationService from '../services/impersonationService';
import * as platformNotificationService from '../services/platformNotificationService';

const getDashboard = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const data = await platformDashboardService.getPlatformDashboardData(req.user!.id);
  res.status(200).json({ success: true, data });
});

const getMetrics = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const data = await platformGovernanceService.getPlatformAggregatedMetrics(req.user!.id);
  res.status(200).json({ success: true, data });
});

const mapApprovalRequest = (
  row: Awaited<ReturnType<typeof approvalService.getApprovalRequestById>>,
  canInspectPayload: boolean
) => ({
  id: row.id,
  action: row.action,
  approvalMode: (row as { approval_mode?: string }).approval_mode ?? 'four_eyes',
  organizationId: row.organization_id,
  entityType: row.entity_type,
  entityId: row.entity_id,
  payloadSnapshot: canInspectPayload
    ? approvalService.sanitizeApprovalPayloadSnapshot(row.action, row.payload_snapshot)
    : null,
  reason: row.reason,
  mfaVerifiedAt: (row as { mfa_verified_at?: Date | null }).mfa_verified_at ?? null,
  status: row.status,
  expiresAt: row.expires_at,
  resolvedAt: row.resolved_at,
  executedAt: row.executed_at,
  createdAt: row.created_at,
  requestedByUserId: row.requested_by_user_id,
  approvedByUserId: row.approved_by_user_id,
  rejectedByUserId: row.rejected_by_user_id,
  requester: row.requester
    ? { id: row.requester.id, fullName: row.requester.full_name, email: row.requester.email }
    : null,
  approver: row.approver
    ? { id: row.approver.id, fullName: row.approver.full_name, email: row.approver.email }
    : null,
  rejecter: row.rejecter
    ? { id: row.rejecter.id, fullName: row.rejecter.full_name, email: row.rejecter.email }
    : null,
});

const toViewerContext = (req: AppRequest): approvalService.GovernanceViewerContext => ({
  userId: req.user!.id,
  isActive: req.user?.isActive !== false,
  isSuperAdmin: req.user?.isSuperAdmin === true,
  platformPermissions: req.user?.platformPermissions ?? [],
});

const listApprovals = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const status = typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim() : undefined;
  const action = typeof req.query.action === 'string' && req.query.action.trim() ? req.query.action.trim() : undefined;
  const viewer = toViewerContext(req);
  const rows = await approvalService.listApprovalRequests({ status, action }, viewer);
  res.status(200).json({
    success: true,
    data: rows.map((row) =>
      mapApprovalRequest(
        row,
        viewer.isActive && (viewer.isSuperAdmin || row.requested_by_user_id === viewer.userId)
      )
    ),
  });
});

const getApproval = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const viewer = toViewerContext(req);
  const row = await approvalService.getApprovalRequestById(req.params.id, viewer);
  const canInspectPayload = Boolean(viewer.isActive && (viewer.isSuperAdmin || row.requested_by_user_id === viewer.userId));
  const reviewSummary = canInspectPayload
    ? await approvalReviewService.buildApprovalReviewSummary(row)
    : null;
  res.status(200).json({
    success: true,
    data: {
      ...mapApprovalRequest(row, canInspectPayload),
      reviewSummary,
    },
  });
});

const listNotifications = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await platformNotificationService.listPlatformNotifications(req.user!.id, {
    page: typeof req.query.page === 'string' ? req.query.page : undefined,
    limit: typeof req.query.limit === 'string' ? req.query.limit : undefined,
    unreadOnly: typeof req.query.unreadOnly === 'string' ? req.query.unreadOnly : undefined,
  });
  res.status(200).json({ success: true, ...result });
});

const markNotificationRead = catchAsync(async (req: AppRequest, res: AppResponse) => {
  await platformNotificationService.markPlatformNotificationRead(req.user!.id, req.params.id);
  res.status(200).json({ success: true });
});

const createApproval = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const created = await approvalService.createApprovalRequest(req.user!.id, req.body, {
    sessionId: req.sessionId,
  });
  res.status(201).json({ success: true, message: 'تم إنشاء طلب الموافقة بنجاح', data: created });
});

const approveApproval = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const updated = await approvalService.approveApprovalRequest(req.params.id, req.user!.id, {
    sessionId: req.sessionId,
  });
  res.status(200).json({ success: true, message: 'تم اعتماد طلب الموافقة بنجاح', data: updated });
});

const rejectApproval = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const updated = await approvalService.rejectApprovalRequest(req.params.id, req.user!.id, req.body?.reason);
  res.status(200).json({ success: true, message: 'تم رفض طلب الموافقة بنجاح', data: updated });
});

const cancelApproval = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const updated = await approvalService.cancelApprovalRequest(req.params.id, req.user!.id);
  res.status(200).json({ success: true, message: 'تم إلغاء طلب الموافقة بنجاح', data: updated });
});

const executeApproval = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const executed = await approvalExecutionService.executeApprovalRequest(req.params.id, req.user!.id, {
    sessionId: req.sessionId,
  });
  res.status(200).json({ success: true, message: 'تم تنفيذ طلب الموافقة بنجاح', data: executed });
});

const getImpersonationStatus = catchAsync(async (_req: AppRequest, res: AppResponse) => {
  res.status(200).json({
    success: true,
    data: {
      available: false,
      code: 'IMPERSONATION_UNAVAILABLE',
      reason: 'آلية الدخول بالنيابة (Impersonation) معطلة حتى اعتماد دور Support Agent وتفعيل جميع ضوابط MFA والإشعار والتدقيق.',
      requiredControls: {
        minReasonLength: impersonationService.IMPERSONATION_MIN_REASON_LENGTH,
        ticketRequired: true,
        recentMfaMinutes: 10,
        maxDurationMinutes: 30,
        notifyTenantOwner: true,
        forbiddenActions: impersonationService.IMPERSONATION_FORBIDDEN_ACTIONS,
      },
    },
  });
});

const startImpersonation = catchAsync(async (req: AppRequest, res: AppResponse) => {
  await impersonationService.startImpersonationSession({
    actorIsSuperAdmin: Boolean(req.user?.isSuperAdmin),
    actorHasApprovedSupportAgentRole: false,
    actorUserId: req.user!.id,
    targetUserId: Number(req.body?.targetUserId) || 0,
    reason: req.body?.reason,
    ticketId: req.body?.ticketId,
    durationMinutes: req.body?.durationMinutes,
  });
  res.status(503).json({ success: false, code: 'IMPERSONATION_UNAVAILABLE' });
});

export {
  getDashboard,
  getMetrics,
  listApprovals,
  getApproval,
  createApproval,
  approveApproval,
  rejectApproval,
  cancelApproval,
  executeApproval,
  listNotifications,
  markNotificationRead,
  getImpersonationStatus,
  startImpersonation,
};
