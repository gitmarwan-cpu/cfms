import type {
  CreatePlatformApprovalInput,
  GovernanceApprovalMode,
  MfaStatus,
  RoleTemplateCategory,
  RoleTemplateRecommendedScope,
  RoleTemplateUpdatePolicy,
} from '../../../api/platformApi';

export const RECENT_MFA_WINDOW_MS = 10 * 60 * 1000;
export const MIN_SELF_ADMIN_REASON_LENGTH = 10;

export interface RoleTemplateDraftPayloadInput {
  nameAr: string;
  nameEn: string;
  description: string;
  category: RoleTemplateCategory;
  recommendedScope: RoleTemplateRecommendedScope;
  updatePolicy: RoleTemplateUpdatePolicy;
  permissionIds: number[];
  changeNote: string;
}

/**
 * Checks whether the current session completed MFA step-up within the 10-minute governance window.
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

/**
 * Defaults to `self_administrative` when the actor is the sole active Super Admin;
 * keeps `four_eyes` when two or more active Super Admins exist (or count is unknown).
 */
export const resolveDefaultRoleTemplateApprovalMode = (
  activeSuperAdmins: number | null | undefined
): GovernanceApprovalMode => (activeSuperAdmins === 1 ? 'self_administrative' : 'four_eyes');

/**
 * Validates all prerequisites for the chosen approval mode before submitting `role_template.update`.
 */
export const validateAndBuildRoleTemplateApprovalInput = ({
  templateKey,
  draft,
  approvalMode,
  activeSuperAdmins,
  mfaStatus,
  selfAdminReason,
  nowMs = Date.now(),
}: {
  templateKey: string;
  draft: RoleTemplateDraftPayloadInput;
  approvalMode: GovernanceApprovalMode;
  activeSuperAdmins: number | null | undefined;
  mfaStatus: MfaStatus | null | undefined;
  selfAdminReason: string;
  nowMs?: number;
}): { ok: true; input: CreatePlatformApprovalInput } | { ok: false; error: string } => {
  const trimmedNameAr = draft.nameAr.trim();
  if (!trimmedNameAr) {
    return { ok: false, error: 'الاسم بالعربية مطلوب.' };
  }

  const trimmedSelfReason = selfAdminReason.trim();
  const trimmedChangeNote = draft.changeNote.trim();

  if (approvalMode === 'self_administrative') {
    if (typeof activeSuperAdmins === 'number' && activeSuperAdmins > 1) {
      return {
        ok: false,
        error: 'يتوفر أكثر من مدير أعلى نشط؛ يجب استخدام الموافقة المزدوجة (Four-Eyes) عبر مراجع مستقل.',
      };
    }
    if (!mfaStatus?.mfaEnabled) {
      return {
        ok: false,
        error: 'يتطلب الاعتماد الإداري الذاتي تفعيل المصادقة متعددة العوامل (MFA) على حسابك أولاً.',
      };
    }
    if (!isSessionMfaRecent(mfaStatus.sessionMfaVerifiedAt, nowMs)) {
      return {
        ok: false,
        error: 'يتطلب الاعتماد الإداري الذاتي تحققاً حديثاً من MFA (خلال آخر 10 دقائق) قبل إرسال الطلب.',
      };
    }
    if (trimmedSelfReason.length < MIN_SELF_ADMIN_REASON_LENGTH) {
      return {
        ok: false,
        error: `يتطلب الاعتماد الإداري الذاتي سبباً توثيقياً إلزامياً لا يقل عن ${MIN_SELF_ADMIN_REASON_LENGTH} أحرف.`,
      };
    }
  } else if (activeSuperAdmins === 1) {
    return {
      ok: false,
      error: 'أنت المدير الأعلى النشط الوحيد؛ اختر نمط «self_administrative» مع سبب إلزامي وMFA حديث أو أنشئ مدير أعلى ثانياً.',
    };
  }

  return {
    ok: true,
    input: {
      action: 'role_template.update',
      approvalMode,
      entityType: 'role_template',
      entityId: null,
      payload: {
        key: templateKey,
        nameAr: trimmedNameAr,
        nameEn: draft.nameEn.trim() || null,
        description: draft.description.trim() || null,
        category: draft.category,
        recommendedScope: draft.recommendedScope,
        updatePolicy: draft.updatePolicy,
        permissionIds: draft.permissionIds,
        changeNote: trimmedChangeNote || null,
      },
      reason:
        approvalMode === 'self_administrative'
          ? trimmedSelfReason
          : trimmedChangeNote || `تحديث قالب الدور المعياري ${templateKey}`,
    },
  };
};
