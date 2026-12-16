import type {
  CreatePlatformApprovalInput,
  GovernanceApprovalMode,
  MfaStatus,
} from '../../../api/platformApi';

export const RECENT_MFA_WINDOW_MS = 10 * 60 * 1000;
export const MIN_SELF_ADMIN_REASON_LENGTH = 10;

export type PlatformRoleOperation = 'assign' | 'revoke';

export interface PlatformRoleGovernanceContext {
  operation: PlatformRoleOperation;
  targetUserId: number;
  targetUserName: string;
  roleId: number;
  roleName: string;
  /** Governance path explicitly chosen by the requester in the UI. */
  approvalMode: GovernanceApprovalMode;
  /** Live count of active Super Admins reported by the platform dashboard. */
  activeSuperAdmins: number | null | undefined;
  mfaStatus: MfaStatus | null | undefined;
  /** Mandatory documented reason for the exceptional self-administrative path. */
  selfAdminReason: string;
  /** Optional descriptive note used as the Four-Eyes request reason. */
  note?: string;
  nowMs?: number;
}

/**
 * Mirrors the server-side governance policy for `platform_user.role_change`:
 * the sole active Super Admin has no independent reviewer, so the exceptional
 * `self_administrative` path must be preferred over a Four-Eyes deadlock.
 */
export const isSessionMfaRecent = (
  sessionMfaVerifiedAt: string | null | undefined,
  nowMs: number = Date.now()
): boolean => {
  if (!sessionMfaVerifiedAt) return false;
  const parsed = Date.parse(sessionMfaVerifiedAt);
  if (Number.isNaN(parsed)) return false;
  return nowMs - parsed <= RECENT_MFA_WINDOW_MS;
};

export const resolveDefaultRoleChangeApprovalMode = (
  activeSuperAdmins: number | null | undefined
): GovernanceApprovalMode => (activeSuperAdmins === 1 ? 'self_administrative' : 'four_eyes');

export const buildPlatformRoleChangeApprovalPayload = (
  operation: PlatformRoleOperation,
  roleId: number
): { operation: PlatformRoleOperation; roleId: number } => ({ operation, roleId });

/**
 * Explains why no governance path is currently available, so the UI never shows a
 * generic message that implies creating a second Super Admin is the only option.
 */
export const describeRoleChangeGovernanceBlocker = ({
  approvalMode,
  activeSuperAdmins,
  mfaStatus,
  selfAdminReason,
  nowMs = Date.now(),
}: {
  approvalMode: GovernanceApprovalMode;
  activeSuperAdmins: number | null | undefined;
  mfaStatus: MfaStatus | null | undefined;
  selfAdminReason: string;
  nowMs?: number;
}): string | null => {
  const isMultipleSuperAdmins = typeof activeSuperAdmins === 'number' && activeSuperAdmins > 1;

  if (approvalMode === 'self_administrative') {
    if (isMultipleSuperAdmins) {
      return 'يتوفر أكثر من مدير أعلى نشط؛ يجب استخدام الموافقة المزدوجة (Four-Eyes) عبر مراجع مستقل.';
    }
    if (!mfaStatus?.mfaEnabled) {
      return 'يتطلب الاعتماد الإداري الذاتي تفعيل المصادقة متعددة العوامل (MFA) على حسابك أولاً.';
    }
    if (!isSessionMfaRecent(mfaStatus.sessionMfaVerifiedAt, nowMs)) {
      return 'يتطلب الاعتماد الإداري الذاتي تحققاً حديثاً من MFA (خلال آخر 10 دقائق) قبل إرسال الطلب.';
    }
    if (selfAdminReason.trim().length < MIN_SELF_ADMIN_REASON_LENGTH) {
      return `يتطلب الاعتماد الإداري الذاتي سبباً توثيقياً إلزامياً لا يقل عن ${MIN_SELF_ADMIN_REASON_LENGTH} أحرف.`;
    }
    return null;
  }

  if (activeSuperAdmins === 1) {
    return 'أنت المدير الأعلى النشط الوحيد؛ لا يتوفر مراجع مستقل لنمط Four-Eyes. استخدم مسار «self_administrative» مع سبب إلزامي وMFA حديث، أو أنشئ مديراً أعلى ثانياً.';
  }
  if (activeSuperAdmins === 0) {
    return 'لا يوجد مدير أعلى نشط لمراجعة الطلب؛ لا يمكن إنشاء طلب موافقة مزدوجة حالياً.';
  }
  return null;
};

/**
 * Validates the chosen governance path and builds the approval-creation input.
 * Returns a blocker message when the selected path cannot be completed.
 */
export const validateAndBuildRoleChangeApprovalInput = (
  context: PlatformRoleGovernanceContext
): { ok: true; input: CreatePlatformApprovalInput } | { ok: false; error: string } => {
  const {
    operation,
    targetUserId,
    targetUserName,
    roleId,
    roleName,
    approvalMode,
    activeSuperAdmins,
    mfaStatus,
    selfAdminReason,
    note,
    nowMs = Date.now(),
  } = context;

  const blocker = describeRoleChangeGovernanceBlocker({
    approvalMode,
    activeSuperAdmins,
    mfaStatus,
    selfAdminReason,
    nowMs,
  });
  if (blocker) return { ok: false, error: blocker };

  const trimmedSelfReason = selfAdminReason.trim();
  const trimmedNote = (note ?? '').trim();
  const actionLabelAr = operation === 'assign' ? 'إسناد' : 'إلغاء';
  const defaultNote = `${actionLabelAr} دور «${roleName}» ${operation === 'assign' ? 'للمستخدم' : 'من المستخدم'} ${targetUserName}`;

  return {
    ok: true,
    input: {
      action: 'platform_user.role_change',
      approvalMode,
      entityType: 'user',
      entityId: targetUserId,
      payload: buildPlatformRoleChangeApprovalPayload(operation, roleId),
      reason: approvalMode === 'self_administrative'
        ? trimmedSelfReason
        : trimmedNote || defaultNote,
    },
  };
};
