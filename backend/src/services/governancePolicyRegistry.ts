import ApiError from '../utils/ApiError';

export const RECENT_MFA_WINDOW_MS = 10 * 60 * 1000;

export const GOVERNANCE_ACTIONS = [
  'tenant.archive',
  'tenant.delete',
  'super_admin.status_change',
  'platform_user.role_change',
  'platform_role.update',
  'tenant.data_export',
  'role_template.update',
  'user.mfa_reset',
] as const;

export type GovernanceAction = (typeof GOVERNANCE_ACTIONS)[number];

export const APPROVAL_MODES = ['four_eyes', 'self_administrative'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export const MIN_SELF_ADMIN_REASON_LENGTH = 10;

export interface GovernancePolicyContext {
  payload?: Record<string, unknown> | null;
}

export interface GovernanceActionPolicy {
  action: GovernanceAction;
  riskLevel: 'high' | 'critical';
  requestPermissions: readonly string[];
  approvePermissions: readonly string[];
  executePermissions: readonly string[];
  requireSuperAdminToRequest: boolean;
  requireSuperAdminToApprove: boolean;
  requireSuperAdminToExecute: boolean;
  allowSelfAdministrative: boolean | ((context?: GovernancePolicyContext) => boolean);
  requireRecentMfa: boolean;
  recentMfaWindowMs: number;
  requireIndependentReviewer: boolean;
  executorImplemented: boolean;
  minSelfAdministrativeReasonLength: number;
}

export interface GovernanceActorProfile {
  id: number;
  isActive: boolean;
  isSuperAdmin: boolean;
  platformPermissions: ReadonlySet<string>;
}

const REGISTRY: Record<GovernanceAction, GovernanceActionPolicy> = {
  'role_template.update': {
    action: 'role_template.update',
    riskLevel: 'high',
    requestPermissions: ['platform.roles.manage'],
    approvePermissions: ['platform.roles.manage'],
    executePermissions: ['platform.roles.manage'],
    requireSuperAdminToRequest: false,
    requireSuperAdminToApprove: true,
    requireSuperAdminToExecute: true,
    allowSelfAdministrative: true,
    requireRecentMfa: true,
    recentMfaWindowMs: RECENT_MFA_WINDOW_MS,
    requireIndependentReviewer: true,
    executorImplemented: true,
    minSelfAdministrativeReasonLength: MIN_SELF_ADMIN_REASON_LENGTH,
  },
  'platform_role.update': {
    action: 'platform_role.update',
    riskLevel: 'high',
    requestPermissions: ['platform.roles.manage'],
    approvePermissions: ['platform.roles.manage'],
    executePermissions: ['platform.roles.manage'],
    requireSuperAdminToRequest: false,
    requireSuperAdminToApprove: true,
    requireSuperAdminToExecute: true,
    allowSelfAdministrative: true,
    requireRecentMfa: true,
    recentMfaWindowMs: RECENT_MFA_WINDOW_MS,
    requireIndependentReviewer: true,
    executorImplemented: true,
    minSelfAdministrativeReasonLength: MIN_SELF_ADMIN_REASON_LENGTH,
  },
  'platform_user.role_change': {
    action: 'platform_user.role_change',
    riskLevel: 'high',
    requestPermissions: ['platform.users.manage'],
    approvePermissions: ['platform.users.manage'],
    executePermissions: ['platform.users.manage'],
    requireSuperAdminToRequest: false,
    requireSuperAdminToApprove: true,
    requireSuperAdminToExecute: true,
    allowSelfAdministrative: true,
    requireRecentMfa: true,
    recentMfaWindowMs: RECENT_MFA_WINDOW_MS,
    requireIndependentReviewer: true,
    executorImplemented: true,
    minSelfAdministrativeReasonLength: MIN_SELF_ADMIN_REASON_LENGTH,
  },
  'tenant.archive': {
    action: 'tenant.archive',
    riskLevel: 'critical',
    requestPermissions: ['platform.tenant.lifecycle'],
    approvePermissions: ['platform.tenant.lifecycle'],
    executePermissions: ['platform.tenant.lifecycle'],
    requireSuperAdminToRequest: false,
    requireSuperAdminToApprove: true,
    requireSuperAdminToExecute: true,
    allowSelfAdministrative: false,
    requireRecentMfa: true,
    recentMfaWindowMs: RECENT_MFA_WINDOW_MS,
    requireIndependentReviewer: true,
    executorImplemented: true,
    minSelfAdministrativeReasonLength: MIN_SELF_ADMIN_REASON_LENGTH,
  },
  'super_admin.status_change': {
    action: 'super_admin.status_change',
    riskLevel: 'critical',
    requestPermissions: ['platform.users.manage'],
    approvePermissions: ['platform.users.manage'],
    executePermissions: ['platform.users.manage'],
    requireSuperAdminToRequest: true,
    requireSuperAdminToApprove: true,
    requireSuperAdminToExecute: true,
    // Granting a second Super Admin is permitted under sole-Super-Admin self_administrative;
    // revoking Super Admin status is strictly prohibited from self-approval.
    allowSelfAdministrative: (context) => context?.payload?.isSuperAdmin === true,
    requireRecentMfa: true,
    recentMfaWindowMs: RECENT_MFA_WINDOW_MS,
    requireIndependentReviewer: true,
    executorImplemented: true,
    minSelfAdministrativeReasonLength: MIN_SELF_ADMIN_REASON_LENGTH,
  },
  'user.mfa_reset': {
    action: 'user.mfa_reset',
    riskLevel: 'critical',
    requestPermissions: ['platform.users.manage'],
    approvePermissions: ['platform.users.manage'],
    executePermissions: ['platform.users.manage'],
    requireSuperAdminToRequest: true,
    requireSuperAdminToApprove: true,
    requireSuperAdminToExecute: true,
    allowSelfAdministrative: false,
    requireRecentMfa: true,
    recentMfaWindowMs: RECENT_MFA_WINDOW_MS,
    requireIndependentReviewer: true,
    executorImplemented: true,
    minSelfAdministrativeReasonLength: MIN_SELF_ADMIN_REASON_LENGTH,
  },
  'tenant.delete': {
    action: 'tenant.delete',
    riskLevel: 'critical',
    requestPermissions: ['platform.tenant.lifecycle'],
    approvePermissions: ['platform.tenant.lifecycle'],
    executePermissions: ['platform.tenant.lifecycle'],
    requireSuperAdminToRequest: true,
    requireSuperAdminToApprove: true,
    requireSuperAdminToExecute: true,
    allowSelfAdministrative: false,
    requireRecentMfa: true,
    recentMfaWindowMs: RECENT_MFA_WINDOW_MS,
    requireIndependentReviewer: true,
    executorImplemented: false,
    minSelfAdministrativeReasonLength: MIN_SELF_ADMIN_REASON_LENGTH,
  },
  'tenant.data_export': {
    action: 'tenant.data_export',
    riskLevel: 'critical',
    requestPermissions: ['platform.audit.view'],
    approvePermissions: ['platform.audit.view'],
    executePermissions: ['platform.audit.view'],
    requireSuperAdminToRequest: true,
    requireSuperAdminToApprove: true,
    requireSuperAdminToExecute: true,
    allowSelfAdministrative: false,
    requireRecentMfa: true,
    recentMfaWindowMs: RECENT_MFA_WINDOW_MS,
    requireIndependentReviewer: true,
    executorImplemented: false,
    minSelfAdministrativeReasonLength: MIN_SELF_ADMIN_REASON_LENGTH,
  },
};

export const governancePolicyRegistry: Readonly<Record<GovernanceAction, Readonly<GovernanceActionPolicy>>> =
  Object.freeze(
    Object.fromEntries(
      Object.entries(REGISTRY).map(([key, policy]) => [key, Object.freeze(policy)])
    ) as Record<GovernanceAction, Readonly<GovernanceActionPolicy>>
  );

export const isGovernanceAction = (action: unknown): action is GovernanceAction =>
  typeof action === 'string' && Object.prototype.hasOwnProperty.call(governancePolicyRegistry, action);

export const getGovernancePolicy = (action: unknown): Readonly<GovernanceActionPolicy> => {
  if (!isGovernanceAction(action)) {
    throw new ApiError(422, 'نوع العملية غير مدعوم في سجل سياسات الحوكمة');
  }
  return governancePolicyRegistry[action];
};

export const isSelfAdministrativeAllowed = (
  policy: Readonly<GovernanceActionPolicy>,
  context?: GovernancePolicyContext
): boolean => {
  if (typeof policy.allowSelfAdministrative === 'function') {
    return policy.allowSelfAdministrative(context);
  }
  return policy.allowSelfAdministrative;
};

const actorHasAnyPermission = (
  actor: GovernanceActorProfile,
  requiredPermissions: readonly string[]
): boolean => {
  if (!actor.isActive) return false;
  if (actor.isSuperAdmin) return true;
  if (requiredPermissions.length === 0) return true;
  return requiredPermissions.some((code) => actor.platformPermissions.has(code));
};

export const canActorRequestAction = (
  actor: GovernanceActorProfile,
  action: GovernanceAction
): boolean => {
  const policy = getGovernancePolicy(action);
  if (!actor.isActive) return false;
  if (policy.requireSuperAdminToRequest && !actor.isSuperAdmin) return false;
  return actorHasAnyPermission(actor, policy.requestPermissions);
};

export const canActorApproveAction = (
  actor: GovernanceActorProfile,
  action: GovernanceAction
): boolean => {
  const policy = getGovernancePolicy(action);
  if (!actor.isActive) return false;
  if (policy.requireSuperAdminToApprove && !actor.isSuperAdmin) return false;
  return actorHasAnyPermission(actor, policy.approvePermissions);
};

export const canActorExecuteAction = (
  actor: GovernanceActorProfile,
  action: GovernanceAction
): boolean => {
  const policy = getGovernancePolicy(action);
  if (!actor.isActive) return false;
  if (policy.requireSuperAdminToExecute && !actor.isSuperAdmin) return false;
  return actorHasAnyPermission(actor, policy.executePermissions);
};

export const canActorViewApprovalRequest = (
  actor: GovernanceActorProfile,
  request: { action: string; requested_by_user_id: number }
): boolean => {
  if (!actor.isActive) return false;
  if (actor.isSuperAdmin) return true;
  if (request.requested_by_user_id === actor.id) return true;
  if (!isGovernanceAction(request.action)) return false;
  return canActorApproveAction(actor, request.action);
};

export const assertActorCanRequestPolicy = (
  actor: GovernanceActorProfile,
  action: GovernanceAction
): Readonly<GovernanceActionPolicy> => {
  const policy = getGovernancePolicy(action);
  if (!actor.isActive || (policy.requireSuperAdminToRequest && !actor.isSuperAdmin)) {
    throw new ApiError(403, 'هذه العملية محصورة بالمدير الأعلى النشط للمنصة', {
      code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
    });
  }
  if (!actorHasAnyPermission(actor, policy.requestPermissions)) {
    throw new ApiError(403, 'لا تملك صلاحية تقديم طلب موافقة لهذه العملية', {
      code: 'GOVERNANCE_REQUEST_PERMISSION_REQUIRED',
    });
  }
  return policy;
};

export const assertActorCanApprovePolicy = (
  actor: GovernanceActorProfile,
  action: GovernanceAction
): Readonly<GovernanceActionPolicy> => {
  const policy = getGovernancePolicy(action);
  if (!actor.isActive || (policy.requireSuperAdminToApprove && !actor.isSuperAdmin)) {
    throw new ApiError(403, 'هذه العملية محصورة بالمدير الأعلى النشط للمنصة', {
      code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
    });
  }
  if (!actorHasAnyPermission(actor, policy.approvePermissions)) {
    throw new ApiError(403, 'لا تملك صلاحية اعتماد طلب الموافقة لهذه العملية', {
      code: 'GOVERNANCE_APPROVE_PERMISSION_REQUIRED',
    });
  }
  return policy;
};

export const assertActorCanExecutePolicy = (
  actor: GovernanceActorProfile,
  action: GovernanceAction
): Readonly<GovernanceActionPolicy> => {
  const policy = getGovernancePolicy(action);
  if (!actor.isActive || (policy.requireSuperAdminToExecute && !actor.isSuperAdmin)) {
    throw new ApiError(403, 'فقط المدير الأعلى النشط للمنصة يملك صلاحية تنفيذ طلبات الموافقة', {
      code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
    });
  }
  if (!actorHasAnyPermission(actor, policy.executePermissions)) {
    throw new ApiError(403, 'لا تملك صلاحية تنفيذ طلب الموافقة لهذه العملية', {
      code: 'GOVERNANCE_EXECUTE_PERMISSION_REQUIRED',
    });
  }
  return policy;
};

export const getPublicGovernancePolicySummary = (action: GovernanceAction) => {
  const policy = getGovernancePolicy(action);
  return {
    action: policy.action,
    riskLevel: policy.riskLevel,
    requestPermissions: [...policy.requestPermissions],
    approvePermissions: [...policy.approvePermissions],
    executePermissions: [...policy.executePermissions],
    requireSuperAdminToRequest: policy.requireSuperAdminToRequest,
    requireSuperAdminToApprove: policy.requireSuperAdminToApprove,
    requireSuperAdminToExecute: policy.requireSuperAdminToExecute,
    allowSelfAdministrative:
      typeof policy.allowSelfAdministrative === 'function'
        ? 'conditional_grant_only'
        : policy.allowSelfAdministrative,
    requireRecentMfa: policy.requireRecentMfa,
    requireIndependentReviewer: policy.requireIndependentReviewer,
    executorImplemented: policy.executorImplemented,
  };
};
