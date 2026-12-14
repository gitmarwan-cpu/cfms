export const EXECUTABLE_APPROVAL_ACTIONS: ReadonlySet<string> = new Set([
  'tenant.archive',
  'super_admin.status_change',
  'platform_user.role_change',
  'platform_role.update',
  'role_template.update',
  'user.mfa_reset',
]);

export interface ReviewActionVisibility {
  isOwn: boolean;
  isSelfMfaTarget: boolean;
  isTerminal: boolean;
  hasSeparateExecutor: boolean;
  canApprove: boolean;
  canReject: boolean;
  canCancel: boolean;
  canExecute: boolean;
}

export const resolveReviewActionState = ({
  isSuperAdmin,
  isActive = true,
  currentUserId,
  request,
}: {
  isSuperAdmin: boolean;
  isActive?: boolean;
  currentUserId?: number | null;
  request: {
    action: string;
    approvalMode?: 'four_eyes' | 'self_administrative';
    status: string;
    entityId: number | null;
    requestedByUserId: number;
  };
}): ReviewActionVisibility => {
  const authorizedSuperAdmin = Boolean(isSuperAdmin && isActive);
  const isOwn = currentUserId !== undefined && currentUserId !== null && request.requestedByUserId === currentUserId;
  const isSelfAdminMode = request.approvalMode === 'self_administrative';
  const isSelfMfaTarget =
    request.action === 'user.mfa_reset'
    && currentUserId !== undefined
    && currentUserId !== null
    && request.entityId === currentUserId;
  const isTerminal =
    request.status === 'executed'
    || request.status === 'rejected'
    || request.status === 'cancelled'
    || request.status === 'expired';
  const hasSeparateExecutor = EXECUTABLE_APPROVAL_ACTIONS.has(request.action);
  const canApprove =
    authorizedSuperAdmin
    && request.status === 'pending'
    && !isSelfMfaTarget
    && (isSelfAdminMode ? isOwn : !isOwn);
  const canReject = authorizedSuperAdmin && request.status === 'pending' && !isOwn && !isSelfMfaTarget;
  const canCancel = authorizedSuperAdmin && isOwn && (request.status === 'pending' || request.status === 'approved');
  const canExecute = authorizedSuperAdmin && request.status === 'approved' && !isSelfMfaTarget && hasSeparateExecutor;

  return {
    isOwn,
    isSelfMfaTarget,
    isTerminal,
    hasSeparateExecutor,
    canApprove,
    canReject,
    canCancel,
    canExecute,
  };
};
