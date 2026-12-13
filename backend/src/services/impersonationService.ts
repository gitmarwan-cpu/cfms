import ApiError from '../utils/ApiError';
import { RECENT_MFA_WINDOW_MS } from './mfaService';

/**
 * RBAC-IMP-01 (RBAC-FOUNDATION-RULES-v1.2 §3.5 & §9):
 *
 * Impersonation MUST remain unavailable until:
 *   1. The dedicated `Support Agent` role & permission scope are explicitly
 *      designed and approved (§3.5 forbids creating it prematurely).
 *   2. Mandatory MFA + step-up verification, dual-identity UI banner, Tenant
 *      Owner notifications, and integration tests are all active (§9).
 *
 * Super Admin NEVER receives automatic impersonation access.
 */
export const IMPERSONATION_MAX_DURATION_MS = 30 * 60 * 1000;
export const IMPERSONATION_MIN_REASON_LENGTH = 10;

export const IMPERSONATION_FORBIDDEN_ACTIONS = [
  'delete',
  'export',
  'password_reset',
  'user_delete',
  'organization_delete',
  'billing_manage',
] as const;

export type ImpersonationForbiddenAction = typeof IMPERSONATION_FORBIDDEN_ACTIONS[number];

export interface ImpersonationStartValidationInput {
  isFeatureApprovedAndEnabled: boolean;
  actorIsSuperAdmin: boolean;
  actorHasApprovedSupportAgentRole: boolean;
  actorUserId: number;
  targetUserId: number;
  reason?: string | null;
  ticketId?: string | null;
  mfaVerifiedAt?: Date | null;
  durationMinutes?: number;
  now?: Date;
}

export const isImpersonationActionForbidden = (action: string): boolean =>
  (IMPERSONATION_FORBIDDEN_ACTIONS as readonly string[]).includes(action);

export const validateImpersonationStartPolicy = (
  input: ImpersonationStartValidationInput
): void => {
  if (!input.isFeatureApprovedAndEnabled) {
    throw new ApiError(
      503,
      'آلية الدخول بالنيابة (Impersonation) غير مفعّلة حالياً حتى اعتماد دور Support Agent وتفعيل جميع ضوابط MFA والإشعار والتدقيق',
      { code: 'IMPERSONATION_UNAVAILABLE' }
    );
  }

  if (input.actorIsSuperAdmin && !input.actorHasApprovedSupportAgentRole) {
    throw new ApiError(403, 'لا يحصل المدير الأعلى للمنصة على صلاحية الدخول بالنيابة تلقائياً', {
      code: 'IMPERSONATION_SUPER_ADMIN_FORBIDDEN',
    });
  }

  if (!input.actorHasApprovedSupportAgentRole) {
    throw new ApiError(403, 'هذه الآلية محصورة بدور Support Agent المعتمد', {
      code: 'IMPERSONATION_ROLE_REQUIRED',
    });
  }

  if (input.actorUserId === input.targetUserId) {
    throw new ApiError(400, 'لا يمكن بدء جلسة دخول بالنيابة عن نفس الحساب');
  }

  const trimmedReason = input.reason?.trim() ?? '';
  if (trimmedReason.length < IMPERSONATION_MIN_REASON_LENGTH) {
    throw new ApiError(422, 'سبب الدخول بالنيابة إلزامي ويجب ألا يقل عن 10 أحرف');
  }

  if (!input.ticketId?.trim()) {
    throw new ApiError(422, 'رقم تذكرة الدعم الفني إلزامي لبدء الدخول بالنيابة');
  }

  const now = input.now ?? new Date();
  if (!input.mfaVerifiedAt || now.getTime() - input.mfaVerifiedAt.getTime() > RECENT_MFA_WINDOW_MS) {
    throw new ApiError(403, 'يتطلب الدخول بالنيابة تحقق MFA حديث خلال آخر 10 دقائق', {
      code: 'MFA_STEP_UP_REQUIRED',
    });
  }

  const durationMs = (input.durationMinutes ?? 30) * 60 * 1000;
  if (durationMs <= 0 || durationMs > IMPERSONATION_MAX_DURATION_MS) {
    throw new ApiError(422, 'المدة القصوى لجلسة الدخول بالنيابة هي 30 دقيقة');
  }
};

export const startImpersonationSession = async (
  input: Omit<ImpersonationStartValidationInput, 'isFeatureApprovedAndEnabled'>
): Promise<never> => {
  // Always fail-closed until Support Agent & mandatory MFA rollout are approved.
  validateImpersonationStartPolicy({
    ...input,
    isFeatureApprovedAndEnabled: false,
  });
  throw new ApiError(503, 'آلية الدخول بالنيابة غير متاحة', { code: 'IMPERSONATION_UNAVAILABLE' });
};
