import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type { ApiClientError } from '../../api/axiosClient';
import {
  activatePlatformUser,
  createPlatformApproval,
  deactivatePlatformUser,
  fetchAssignablePlatformRoles,
  fetchMfaStatus,
  fetchPlatformDashboard,
  fetchPlatformUser,
  verifyMfaStepUp,
  type AssignablePlatformRole,
  type GovernanceApprovalMode,
  type MfaStatus,
  type PlatformUserDetails,
} from '../../api/platformApi';
import MfaSecurityDialog, { MFA_STATUS_CHANGED_EVENT } from '../../components/admin/MfaSecurityDialog';
import {
  MIN_SELF_ADMIN_REASON_LENGTH,
  describeRoleChangeGovernanceBlocker,
  isSessionMfaRecent,
  resolveDefaultRoleChangeApprovalMode,
  validateAndBuildRoleChangeApprovalInput,
  type PlatformRoleOperation,
} from '../../components/admin/platform/platformRoleApprovalHelpers';
import { ConfirmDialog, DataState, FormDialog } from '../../components/admin/AdminUi';
import { PageHeader } from '../../components/patterns/PageHeader';
import { Select } from '../../components/ui/FormField';
import { StatusBadge, type StatusTone } from '../../components/ui/StatusBadge';
import { useAuth } from '../../context/AuthContext';
import { formatDateTime } from '../../utils/dateTime';

const statusMeta: Record<string, { label: string; tone: StatusTone } | undefined> = {
  provisioning: { label: 'قيد التهيئة', tone: 'info' },
  active: { label: 'نشط', tone: 'success' },
  suspended: { label: 'موقوف', tone: 'warning' },
  deactivated: { label: 'معطّل', tone: 'danger' },
  archived: { label: 'مؤرشف', tone: 'neutral' },
};

const parseUserId = (value: string | undefined): number | null => {
  if (!value || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

export default function PlatformUserDetailPage() {
  const { user: authUser, hasPlatformPermission } = useAuth();
  const canManageUsers = hasPlatformPermission('platform.users.manage');
  const actorIsSuperAdmin = Boolean(authUser?.isSuperAdmin && authUser?.isActive);
  const { userId: userIdParam } = useParams<{ userId: string }>();
  const navigate = useNavigate();
  const userId = parseUserId(userIdParam);
  const mountedRef = useRef(true);
  const [user, setUser] = useState<PlatformUserDetails | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [action, setAction] = useState<'activate' | 'deactivate' | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  // Platform role lifecycle state
  const [assignOpen, setAssignOpen] = useState(false);
  const [selectedRoleId, setSelectedRoleId] = useState('');
  const [assignableRoles, setAssignableRoles] = useState<AssignablePlatformRole[]>([]);
  const [rolesLoading, setRolesLoading] = useState(false);
  const [rolesError, setRolesError] = useState('');
  const [assignSaving, setAssignSaving] = useState(false);
  const [assignError, setAssignError] = useState('');

  const [pendingRevoke, setPendingRevoke] = useState<{ roleId: number; roleName: string } | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [superAdminAction, setSuperAdminAction] = useState<'grant' | 'revoke' | null>(null);
  const [superAdminBusy, setSuperAdminBusy] = useState(false);
  const [pendingApprovalId, setPendingApprovalId] = useState<number | null>(null);

  // Platform role governance state (mirrors role_template.update parity)
  const [activeSuperAdmins, setActiveSuperAdmins] = useState<number | null>(null);
  const [mfaStatus, setMfaStatus] = useState<MfaStatus | null>(null);
  const [governanceLoading, setGovernanceLoading] = useState(false);
  const [approvalMode, setApprovalMode] = useState<GovernanceApprovalMode>('four_eyes');
  const [selfAdminReason, setSelfAdminReason] = useState('');
  const [governanceNote, setGovernanceNote] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [mfaBusy, setMfaBusy] = useState(false);
  const [mfaError, setMfaError] = useState('');
  const [mfaNotice, setMfaNotice] = useState('');
  const [mfaSetupOpen, setMfaSetupOpen] = useState(false);

  const loadGovernanceContext = useCallback(() => {
    setGovernanceLoading(true);
    Promise.all([
      fetchPlatformDashboard().catch(() => null),
      fetchMfaStatus().catch(() => null),
    ])
      .then(([dashboard, mfa]) => {
        if (dashboard?.administrators) {
          const saCount = dashboard.administrators.activeSuperAdmins;
          setActiveSuperAdmins(saCount);
          setApprovalMode(resolveDefaultRoleChangeApprovalMode(saCount));
        }
        if (mfa) setMfaStatus(mfa);
      })
      .finally(() => setGovernanceLoading(false));
  }, []);

  useEffect(() => {
    const handleMfaChanged = (event: Event) => {
      const detail = (event as CustomEvent<MfaStatus | undefined>).detail;
      if (detail) {
        setMfaStatus(detail);
        setMfaError('');
      } else {
        fetchMfaStatus().then(setMfaStatus).catch(() => {});
      }
    };
    window.addEventListener(MFA_STATUS_CHANGED_EVENT, handleMfaChanged);
    return () => window.removeEventListener(MFA_STATUS_CHANGED_EVENT, handleMfaChanged);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadUser = useCallback(() => {
    if (userId === null) {
      setError('معرّف المستخدم غير صالح.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    fetchPlatformUser(userId)
      .then((data) => {
        if (mountedRef.current) setUser(data);
      })
      .catch((err: ApiClientError) => {
        if (mountedRef.current) setError(err.message || 'تعذر تحميل بيانات المستخدم.');
      })
      .finally(() => {
        if (mountedRef.current) setLoading(false);
      });
  }, [userId]);

  useEffect(() => {
    loadUser();
  }, [loadUser]);

  const confirmStatusChange = async () => {
    if (!user || !action) return;
    setBusy(true);
    setActionError('');
    try {
      const updated = action === 'activate'
        ? await activatePlatformUser(user.id)
        : await deactivatePlatformUser(user.id);
      if (mountedRef.current) {
        setUser((current) => current ? { ...current, ...updated } : updated as PlatformUserDetails);
        setNotice(action === 'activate' ? 'تم تفعيل الحساب بنجاح.' : 'تم إلغاء تفعيل الحساب بنجاح.');
        setAction(null);
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionError((err as ApiClientError).message || 'تعذر تحديث حالة الحساب.');
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  };

  const openAssignDialog = () => {
    setAssignOpen(true);
    setSelectedRoleId('');
    setAssignError('');
    setRolesLoading(true);
    setRolesError('');
    setSelfAdminReason('');
    setGovernanceNote('');
    setMfaCode('');
    setMfaError('');
    setMfaNotice('');
    setApprovalMode(resolveDefaultRoleChangeApprovalMode(activeSuperAdmins));
    loadGovernanceContext();
    fetchAssignablePlatformRoles()
      .then((data) => {
        if (mountedRef.current) setAssignableRoles(data);
      })
      .catch((err: ApiClientError) => {
        if (mountedRef.current) setRolesError(err.message || 'تعذر تحميل أدوار المنصة المتاحة.');
      })
      .finally(() => {
        if (mountedRef.current) setRolesLoading(false);
      });
  };

  const handleVerifyMfaStepUp = async () => {
    const trimmed = mfaCode.trim();
    setMfaError('');
    setMfaNotice('');
    if (!trimmed) {
      setMfaError('أدخل رمز التحقق من تطبيق المصادقة (أو رمز الاسترداد) أولاً.');
      return;
    }
    setMfaBusy(true);
    try {
      const res = await verifyMfaStepUp(trimmed);
      setMfaStatus((prev) => ({
        mfaEnabled: true,
        mfaEnrolledAt: prev?.mfaEnrolledAt ?? null,
        sessionMfaVerifiedAt: res.mfaVerifiedAt,
      }));
      setMfaCode('');
      setMfaNotice('تم التحقق الحديث من MFA بنجاح (صالح لمدة 10 دقائق).');
    } catch (err) {
      setMfaError((err as ApiClientError).message || 'تعذر التحقق من رمز MFA.');
    } finally {
      setMfaBusy(false);
    }
  };

  const submitRoleChangeApproval = async (
    operation: PlatformRoleOperation,
    roleId: number,
    roleName: string,
    setError: (message: string) => void
  ): Promise<boolean> => {
    if (!user) return false;
    const validation = validateAndBuildRoleChangeApprovalInput({
      operation,
      targetUserId: user.id,
      targetUserName: user.fullName,
      roleId,
      roleName,
      approvalMode,
      activeSuperAdmins,
      mfaStatus,
      selfAdminReason,
      note: governanceNote,
    });
    if (!validation.ok) {
      setError(validation.error);
      return false;
    }
    const approval = await createPlatformApproval({
      ...validation.input,
      action: 'platform_user.role_change',
    });
    setPendingApprovalId(approval.id);
    const isSelfAdministrative = validation.input.approvalMode === 'self_administrative';
    const actionLabel = operation === 'assign' ? 'إسناد' : 'إلغاء';
    setNotice(
      isSelfAdministrative
        ? `تم إنشاء طلب اعتماد إداري ذاتي (#${approval.id}) لـ${actionLabel} دور «${roleName}». يمكنك الآن اعتماده وتنفيذه من لوحة المنصة مع التحقق من MFA.`
        : `تم إنشاء طلب موافقة مزدوجة (#${approval.id}) لـ${actionLabel} دور «${roleName}»، وهو بانتظار اعتماد وتنفيذ مدير أعلى مستقل.`
    );
    return true;
  };

  const handleAssignRole = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!user) return;
    if (!selectedRoleId) {
      setAssignError('يرجى اختيار دور المنصة.');
      return;
    }
    if (!actorIsSuperAdmin) {
      setAssignError('يتطلب إسناد دور منصة صلاحية مدير أعلى نشط للمنصة لإنشاء طلب الموافقة المحوكمة.');
      return;
    }
    setAssignSaving(true);
    setAssignError('');
    setPendingApprovalId(null);
    try {
      const parsedRoleId = Number(selectedRoleId);
      const chosenRole = assignableRoles.find((role) => role.id === parsedRoleId);
      const roleName = chosenRole?.nameAr || chosenRole?.nameEn || `دور #${parsedRoleId}`;
      const created = await submitRoleChangeApproval('assign', parsedRoleId, roleName, setAssignError);
      if (created && mountedRef.current) {
        setAssignOpen(false);
        setSelectedRoleId('');
      }
    } catch (err) {
      if (mountedRef.current) {
        setAssignError((err as ApiClientError).message || 'تعذر إنشاء طلب إسناد دور المنصة.');
      }
    } finally {
      if (mountedRef.current) {
        setAssignSaving(false);
      }
    }
  };

  const confirmRevokeRole = async () => {
    if (!user || !pendingRevoke) return;
    if (!actorIsSuperAdmin) {
      setActionError('يتطلب إلغاء دور منصة صلاحية مدير أعلى نشط للمنصة لإنشاء طلب الموافقة المحوكمة.');
      setPendingRevoke(null);
      return;
    }
    setRevokeBusy(true);
    setActionError('');
    setPendingApprovalId(null);
    try {
      const created = await submitRoleChangeApproval(
        'revoke',
        pendingRevoke.roleId,
        pendingRevoke.roleName,
        setActionError
      );
      if (created && mountedRef.current) {
        setPendingRevoke(null);
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionError((err as ApiClientError).message || 'تعذر إنشاء طلب إلغاء دور المنصة.');
      }
    } finally {
      if (mountedRef.current) {
        setRevokeBusy(false);
      }
    }
  };

  const confirmSuperAdminChange = async () => {
    if (!user || !superAdminAction) return;
    setSuperAdminBusy(true);
    setActionError('');
    setPendingApprovalId(null);
    try {
      const nextStatus = superAdminAction === 'grant';
      const approval = await createPlatformApproval({
        action: 'super_admin.status_change',
        entityType: 'user',
        entityId: user.id,
        payload: { isSuperAdmin: nextStatus },
        reason: nextStatus
          ? `منح صفة المدير الأعلى للحساب ${user.fullName}`
          : `إلغاء صفة المدير الأعلى عن الحساب ${user.fullName}`,
      });
      if (mountedRef.current) {
        setPendingApprovalId(approval.id);
        setNotice(
          nextStatus
            ? `تم إنشاء طلب الموافقة المزدوجة رقم #${approval.id} لمنح صفة المدير الأعلى، وهو بانتظار اعتماد وتنفيذ مدير أعلى آخر.`
            : `تم إنشاء طلب الموافقة المزدوجة رقم #${approval.id} لإلغاء صفة المدير الأعلى، وهو بانتظار اعتماد وتنفيذ مدير أعلى آخر.`
        );
        setSuperAdminAction(null);
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionError((err as ApiClientError).message || 'تعذر إنشاء طلب تحديث صفة المدير الأعلى للمنصة.');
      }
    } finally {
      if (mountedRef.current) {
        setSuperAdminBusy(false);
      }
    }
  };

  const backAction = <Link className="btn btn-outline" to="/admin/platform/users">العودة إلى المستخدمين</Link>;

  const isSoleSuperAdmin = activeSuperAdmins === 1;
  const isMultipleSuperAdmins = typeof activeSuperAdmins === 'number' && activeSuperAdmins > 1;
  const hasRecentMfa = isSessionMfaRecent(mfaStatus?.sessionMfaVerifiedAt);
  const governanceBlocker = describeRoleChangeGovernanceBlocker({
    approvalMode,
    activeSuperAdmins,
    mfaStatus,
    selfAdminReason,
  });

  const governancePanel = (
    <div
      className="admin-field--full"
      style={{
        padding: '12px',
        borderRadius: '8px',
        background: approvalMode === 'self_administrative' ? 'var(--color-warning-bg)' : 'var(--color-info-bg)',
        border: approvalMode === 'self_administrative' ? '1px solid var(--color-warning-border)' : '1px solid var(--color-info-border)',
        color: approvalMode === 'self_administrative' ? 'var(--color-warning-text)' : 'var(--color-info-text)',
        fontSize: '0.88rem',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      }}
    >
      <div>
        {governanceLoading
          ? 'جارٍ التحقق من أهلية المراجعين وحالة MFA…'
          : isSoleSuperAdmin
            ? 'أنت المدير الأعلى النشط الوحيد حالياً؛ لا يتوفر مراجع مستقل لنمط Four-Eyes، ويمكنك استخدام مسار الاعتماد الإداري الذاتي الاستثنائي (self_administrative) بشروط الحوكمة.'
            : isMultipleSuperAdmins
              ? 'يتوفر مدير أعلى مستقل؛ تُنفَّذ العملية عبر الموافقة المزدوجة (four_eyes) باعتماد وتنفيذ مدير أعلى آخر.'
              : 'تعديل أدوار المنصة يخضع لسياسة الحوكمة (platform_user.role_change) ولا يُطبَّق قبل الاعتماد والتنفيذ.'}
      </div>

      <fieldset style={{ border: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '6px' }}>
        <legend style={{ fontWeight: 600, marginBottom: '4px' }}>نمط الموافقة</legend>
        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: isSoleSuperAdmin ? 'not-allowed' : 'pointer', opacity: isSoleSuperAdmin ? 0.7 : 1 }}>
          <input
            type="radio"
            name="platform-role-approval-mode"
            value="four_eyes"
            checked={approvalMode === 'four_eyes'}
            disabled={isSoleSuperAdmin}
            onChange={() => setApprovalMode('four_eyes')}
          />
          <span>
            <strong>موافقة مزدوجة (<span dir="ltr">four_eyes</span>)</strong>
            {isSoleSuperAdmin ? ' — غير متاح لعدم وجود مدير أعلى ثانٍ نشط' : ' — اعتماد وتنفيذ عبر مدير أعلى مستقل ثانٍ'}
          </span>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: isMultipleSuperAdmins ? 'not-allowed' : 'pointer', opacity: isMultipleSuperAdmins ? 0.7 : 1 }}>
          <input
            type="radio"
            name="platform-role-approval-mode"
            value="self_administrative"
            checked={approvalMode === 'self_administrative'}
            disabled={isMultipleSuperAdmins}
            onChange={() => setApprovalMode('self_administrative')}
          />
          <span>
            <strong>اعتماد إداري ذاتي استثنائي (<span dir="ltr">self_administrative</span>)</strong>
            {isMultipleSuperAdmins
              ? ' — محظور عند وجود أكثر من مدير أعلى نشط'
              : ' — للمدير الأعلى الوحيد مع سبب إلزامي والتحقق الحديث من MFA'}
          </span>
        </label>
      </fieldset>

      {approvalMode === 'self_administrative' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', paddingTop: '6px', borderTop: '1px solid rgba(180, 83, 9, 0.25)' }}>
          <label className="field" style={{ margin: 0 }}>
            <span>
              السبب الإداري الإلزامي ({selfAdminReason.trim().length}/{MIN_SELF_ADMIN_REASON_LENGTH}+ أحرف)
            </span>
            <textarea
              rows={2}
              value={selfAdminReason}
              onChange={(e) => setSelfAdminReason(e.target.value)}
              required
              minLength={MIN_SELF_ADMIN_REASON_LENGTH}
              maxLength={500}
              placeholder="اشرح مبرر الإجراء الإداري الذاتي وعدم توفر مراجع مستقل (10 أحرف على الأقل)..."
            />
          </label>

          <div
            style={{
              padding: '10px',
              borderRadius: '6px',
              background: 'var(--color-surface)',
              border: '1px solid var(--color-border)',
              color: 'var(--color-text)',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}
          >
            {governanceLoading && !mfaStatus ? (
              <span className="admin-muted">جارٍ التحقق من حالة المصادقة متعددة العوامل (MFA)…</span>
            ) : !mfaStatus?.mfaEnabled ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div className="alert alert-danger" role="alert" style={{ margin: 0 }}>
                  المصادقة متعددة العوامل (MFA) غير مفعّلة على حسابك؛ فعّل MFA أولاً لاستخدام نمط <span dir="ltr">self_administrative</span>.
                </div>
                <div>
                  <button type="button" className="btn btn-primary" onClick={() => setMfaSetupOpen(true)}>
                    تفعيل MFA الآن
                  </button>
                </div>
              </div>
            ) : hasRecentMfa ? (
              <div className="admin-success" role="status" style={{ margin: 0 }}>
                تم التحقق الحديث من MFA (صالح لمدة 10 دقائق).
              </div>
            ) : (
              <>
                <div style={{ fontWeight: 600 }}>التحقق الحديث من MFA مطلوب قبل الإرسال (نافذة 10 دقائق):</div>
                {mfaError && (
                  <div className="alert alert-danger" role="alert" style={{ margin: 0 }}>
                    {mfaError}
                  </div>
                )}
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <input
                    dir="ltr"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={mfaCode}
                    onChange={(e) => setMfaCode(e.target.value)}
                    placeholder="رمز MFA (6 أرقام أو رمز استرداد)"
                    style={{ flex: '1 1 200px' }}
                  />
                  <button type="button" className="btn btn-outline" disabled={mfaBusy} onClick={() => void handleVerifyMfaStepUp()}>
                    {mfaBusy ? 'جارٍ التحقق…' : 'تحقق من MFA الآن'}
                  </button>
                </div>
              </>
            )}
            {mfaNotice && (
              <div className="admin-success" role="status" style={{ margin: 0 }}>
                {mfaNotice}
              </div>
            )}
          </div>
        </div>
      ) : (
        <label className="field" style={{ margin: 0 }}>
          <span>ملاحظة / مبرر الطلب (تُسجَّل في سجل التدقيق)</span>
          <textarea
            rows={2}
            value={governanceNote}
            onChange={(e) => setGovernanceNote(e.target.value)}
            maxLength={500}
            placeholder="اشرح مبرر تعديل دور المنصة..."
          />
        </label>
      )}

      {governanceBlocker && (
        <div className="alert alert-danger" role="alert" style={{ margin: 0 }}>
          {governanceBlocker}
        </div>
      )}
    </div>
  );

  const governanceReady = !governanceBlocker && !governanceLoading;

  if (loading) {
    return <><PageHeader title="تفاصيل مستخدم المنصة" actions={backAction} /><DataState loading error="" empty={false} onRetry={loadUser}>{null}</DataState></>;
  }

  if (error || !user) {
    return <><PageHeader title="تفاصيل مستخدم المنصة" actions={backAction} /><DataState loading={false} error={error || 'المستخدم غير موجود.'} empty={false} onRetry={loadUser}>{null}</DataState></>;
  }

  const defaultOrgName =
    (user.defaultOrganizationId
      ? user.memberships.find((m) => m.organizationId === user.defaultOrganizationId)?.organization.legal_name
      : undefined) ||
    user.memberships.find((m) => m.isPrimary)?.organization.legal_name ||
    '—';

  const primaryNodeName = user.primaryOrganizationNode
    ? `${user.primaryOrganizationNode.legalName}${user.primaryOrganizationNode.code ? ` (${user.primaryOrganizationNode.code})` : ''}`
    : '—';

  const platformRoleNames = user.platformRoles
    .map(({ role }) => role.nameAr || role.name_ar || role.nameEn || role.name_en || role.code)
    .join('، ') || 'لا توجد';

  const availableRoles = assignableRoles.filter(
    (role) => !user.platformRoles.some((pr) => pr.roleId === role.id)
  );
  const targetIsSuperAdmin = Boolean(user.isSuperAdmin);
  const isSelf = authUser?.id === user.id;
  const canMutateProtectedTarget = !targetIsSuperAdmin || actorIsSuperAdmin;
  const hasTenantBindings =
    user.memberships.length > 0 ||
    user.tenantRoles.length > 0 ||
    user.defaultOrganizationId !== null ||
    user.primaryOrganizationNodeId !== null;
  const canGrantSuperAdmin = actorIsSuperAdmin && !targetIsSuperAdmin && user.isActive && !hasTenantBindings;
  const canRevokeSuperAdmin = actorIsSuperAdmin && targetIsSuperAdmin && !isSelf;

  return (
    <div>
      <PageHeader title={user.fullName} description="إدارة حساب المستخدم على مستوى المنصة فقط." actions={backAction} />
      {notice && (
        <div className="admin-success" role="status" style={{ marginBottom: '16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
          <span>{notice}</span>
          {pendingApprovalId && (
            <Link className="btn btn-outline" to="/admin/platform#approvals">
              متابعة الطلب #{pendingApprovalId}
            </Link>
          )}
        </div>
      )}
      {actionError && <div className="admin-state admin-state--error" role="alert" style={{ marginBottom: '16px' }}>{actionError}</div>}
      {targetIsSuperAdmin && !actorIsSuperAdmin && (
        <div className="admin-state admin-state--error" role="note" style={{ marginBottom: '16px' }}>
          هذا الحساب يحمل صفة «المدير الأعلى للمنصة» المحمي. لا يملك مستخدمو المنصة العاديون صلاحية تعديله أو تعطيله أو تغيير أدواره.
        </div>
      )}

      <div className="card">
        <div className="card__body">
          <div className="admin-detail-header">
            <div>
              <p className="admin-page-description">حالة الحساب والحماية</p>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                <StatusBadge tone={user.isActive ? 'success' : 'neutral'}>{user.isActive ? 'نشط' : 'معطّل'}</StatusBadge>
                {targetIsSuperAdmin && <StatusBadge tone="info">مدير أعلى للمنصة (محمي)</StatusBadge>}
              </div>
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              {actorIsSuperAdmin && (
                <button
                  className={targetIsSuperAdmin ? 'btn admin-btn-danger' : 'btn btn-outline'}
                  type="button"
                  disabled={superAdminBusy || (targetIsSuperAdmin ? !canRevokeSuperAdmin : !canGrantSuperAdmin)}
                  title={
                    targetIsSuperAdmin
                      ? (isSelf ? 'لا يمكنك إلغاء صفة المدير الأعلى عن حسابك بنفسك' : undefined)
                      : !user.isActive
                        ? 'يجب تفعيل الحساب قبل منحه صفة المدير الأعلى'
                        : hasTenantBindings
                          ? 'لا يمكن منح صفة المدير الأعلى لحساب يملك عضويات أو أدوار مستأجرين'
                          : undefined
                  }
                  onClick={() => setSuperAdminAction(targetIsSuperAdmin ? 'revoke' : 'grant')}
                >
                  {targetIsSuperAdmin ? 'إلغاء صفة المدير الأعلى' : 'منح صفة المدير الأعلى'}
                </button>
              )}
              {canManageUsers && (
                <button
                  className={user.isActive ? 'btn admin-btn-danger' : 'btn btn-primary'}
                  type="button"
                  disabled={!canMutateProtectedTarget || (user.isActive && isSelf)}
                  title={
                    !canMutateProtectedTarget
                      ? 'فقط المدير الأعلى للمنصة يملك صلاحية تعديل حالة هذا الحساب المحمي'
                      : user.isActive && isSelf
                        ? 'لا يمكنك إلغاء تفعيل حسابك بنفسك'
                        : undefined
                  }
                  onClick={() => setAction(user.isActive ? 'deactivate' : 'activate')}
                >
                  {user.isActive ? 'إلغاء تفعيل الحساب' : 'تفعيل الحساب'}
                </button>
              )}
            </div>
          </div>

          <dl className="admin-detail-grid">
            <div><dt>المعرّف</dt><dd>{user.id}</dd></div>
            <div><dt>البريد الإلكتروني</dt><dd dir="ltr">{user.email}</dd></div>
            <div><dt>تاريخ الإنشاء</dt><dd>{formatDateTime(user.createDate)}</dd></div>
            <div><dt>آخر تحديث</dt><dd>{formatDateTime(user.writeDate)}</dd></div>
            {user.membershipDetailsVisible && <><div><dt>المؤسسة الافتراضية</dt><dd>{defaultOrgName}</dd></div>
            <div><dt>العقدة التنظيمية الأساسية</dt><dd>{primaryNodeName}</dd></div>
            <div><dt>عدد العضويات</dt><dd>{user.memberships.length}</dd></div></>}
            <div><dt>أدوار المنصة</dt><dd>{platformRoleNames}</dd></div>
          </dl>
        </div>
      </div>

      <div className="card" style={{ marginTop: '24px' }}>
        <div className="card__body">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap', gap: '8px' }}>
            <h3 className="admin-section-title" style={{ margin: 0 }}>أدوار المنصة ({user.platformRoles.length})</h3>
            {canManageUsers && (
              <button
                className="btn btn-primary"
                type="button"
                onClick={openAssignDialog}
                disabled={!user.isActive || !canMutateProtectedTarget}
                title={
                  !canMutateProtectedTarget
                    ? 'فقط المدير الأعلى للمنصة يملك صلاحية تعديل أدوار حساب محمي'
                    : !user.isActive
                      ? 'لا يمكن إسناد دور لمستخدم معطّل'
                      : undefined
                }
              >
                إسناد دور منصة
              </button>
            )}
          </div>
          {user.platformRoles.length === 0 ? (
            <p className="admin-page-description">لا توجد أدوار منصة مسندة لهذا المستخدم.</p>
          ) : (
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>اسم الدور</th>
                    <th>الرمز البرمجي</th>
                    <th>حالة التعيين</th>
                    {canManageUsers && <th>الإجراءات</th>}
                  </tr>
                </thead>
                <tbody>
                  {user.platformRoles.map(({ role, roleId, assignmentState }) => {
                    const displayName = role.nameAr || role.name_ar || role.nameEn || role.name_en || role.code;
                    return (
                      <tr key={roleId}>
                        <td><strong>{displayName}</strong></td>
                        <td><code>{role.code}</code></td>
                        <td>
                          <StatusBadge tone={assignmentState === 'active' ? 'success' : 'neutral'}>
                            {assignmentState === 'active' ? 'نشط' : 'الدور غير مفعّل'}
                          </StatusBadge>
                        </td>
                        {canManageUsers && (
                          <td>
                            <button
                              className="btn admin-btn-danger"
                              type="button"
                              style={{ fontSize: '0.85rem', padding: '4px 10px' }}
                              onClick={() => {
                                setPendingRevoke({ roleId, roleName: displayName });
                                setActionError('');
                                setSelfAdminReason('');
                                setGovernanceNote('');
                                setMfaCode('');
                                setMfaError('');
                                setMfaNotice('');
                                setApprovalMode(resolveDefaultRoleChangeApprovalMode(activeSuperAdmins));
                                loadGovernanceContext();
                              }}
                              disabled={revokeBusy || !canMutateProtectedTarget}
                              title={!canMutateProtectedTarget ? 'فقط المدير الأعلى للمنصة يملك صلاحية تعديل أدوار حساب محمي' : undefined}
                            >
                              إلغاء الدور
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {user.membershipDetailsVisible && <div className="card" style={{ marginTop: '24px' }}>
        <div className="card__body">
          <h3 className="admin-section-title" style={{ marginBottom: '16px' }}>العضويات في المؤسسات ({user.memberships.length})</h3>
          {user.memberships.length === 0 ? (
            <p className="admin-page-description">لا توجد عضويات لهذا المستخدم.</p>
          ) : (
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>المؤسسة</th>
                    <th>نوع العضوية</th>
                    <th>حالة العضوية</th>
                    <th>حالة المؤسسة</th>
                  </tr>
                </thead>
                <tbody>
                  {user.memberships.map((membership) => {
                    const orgStatus = membership.organization.lifecycle_status;
                    const meta = statusMeta[orgStatus];
                    return (
                      <tr key={membership.id}>
                        <td><strong>{membership.organization.legal_name}</strong></td>
                        <td>{membership.isPrimary ? <StatusBadge tone="info">أساسية</StatusBadge> : 'فرعية'}</td>
                        <td><StatusBadge tone={membership.isActive ? 'success' : 'neutral'}>{membership.isActive ? 'نشطة' : 'معطّلة'}</StatusBadge></td>
                        <td><StatusBadge tone={meta?.tone || 'neutral'}>{meta?.label || '—'}</StatusBadge></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>}

      {user.tenantRoleAssignmentsVisible && <div className="card" style={{ marginTop: '24px' }}>
        <div className="card__body">
          <h3 className="admin-section-title" style={{ marginBottom: '16px' }}>تعيينات أدوار المستأجرين</h3>
          {user.tenantRoles.length === 0 ? <p className="admin-page-description">لا توجد تعيينات أدوار مستأجرين.</p> : (
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead><tr><th>الدور</th><th>المستأجر</th><th>الحالة</th></tr></thead>
                <tbody>{user.tenantRoles.map((assignment) => (
                  <tr key={assignment.id}>
                    <td>{assignment.role.nameAr || assignment.role.nameEn || assignment.role.code}</td>
                    <td>{assignment.organizationId}</td>
                    <td><StatusBadge tone={assignment.assignmentState === 'active' ? 'success' : 'warning'}>{assignment.assignmentState === 'active' ? 'نشط' : 'الدور غير مفعّل'}</StatusBadge></td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </div>
      </div>}

      {action && (
        <ConfirmDialog
          title={action === 'activate' ? 'تفعيل حساب المستخدم' : 'إلغاء تفعيل حساب المستخدم'}
          message={action === 'activate'
            ? `هل تريد تفعيل حساب «${user.fullName}»؟`
            : `هل تريد إلغاء تفعيل حساب «${user.fullName}»؟ لن يتمكن المستخدم من تسجيل الدخول حتى إعادة تفعيله.`}
          onClose={() => setAction(null)}
          onConfirm={confirmStatusChange}
          busy={busy}
        />
      )}

      {assignOpen && (
        <FormDialog
          title="إسناد دور منصة إضافي"
          onClose={() => {
            if (!assignSaving) setAssignOpen(false);
          }}
          onSubmit={handleAssignRole}
          saving={assignSaving}
          error={assignError}
          submitLabel="إرسال طلب الحوكمة"
          submitDisabled={!governanceReady || !selectedRoleId}
        >
          {rolesLoading ? (
            <p className="admin-page-description">جارٍ تحميل أدوار المنصة المتاحة…</p>
          ) : rolesError ? (
            <div className="admin-state admin-state--error" role="alert" style={{ marginBottom: '12px' }}>
              <p>{rolesError}</p>
              <button className="btn btn-outline" type="button" onClick={openAssignDialog}>
                إعادة المحاولة
              </button>
            </div>
          ) : availableRoles.length === 0 ? (
            <p className="admin-page-description">
              {assignableRoles.length === 0
                ? 'لا توجد أدوار منصة متاحة للإسناد حالياً.'
                : 'جميع أدوار المنصة المتاحة مسندة بالفعل لهذا المستخدم.'}
            </p>
          ) : (
            <div>
              <p className="admin-page-description" style={{ marginBottom: '16px' }}>
                اختر دور المنصة المراد إسناده إلى «{user.fullName}». لن يؤثر إسناد هذا الدور على أي أدوار أخرى مسندة للمستخدم.
              </p>
              <Select
                label="دور المنصة"
                required
                value={selectedRoleId}
                onChange={(e) => setSelectedRoleId(e.target.value)}
                disabled={assignSaving}
              >
                <option value="">-- اختر دور المنصة --</option>
                {availableRoles.map((role) => (
                  <option key={role.id} value={role.id}>
                    {role.nameAr || role.nameEn || `دور #${role.id}`}{role.description ? ` (${role.description})` : ''}
                  </option>
                ))}
              </Select>
            </div>
          )}
          {!rolesLoading && !rolesError && availableRoles.length > 0 && governancePanel}
        </FormDialog>
      )}

      {pendingRevoke && (
        <FormDialog
          title="إلغاء دور المنصة"
          onClose={() => {
            if (!revokeBusy) setPendingRevoke(null);
          }}
          onSubmit={(event) => {
            event.preventDefault();
            void confirmRevokeRole();
          }}
          saving={revokeBusy}
          error={actionError}
          submitLabel="إرسال طلب الحوكمة"
          submitDisabled={!governanceReady}
        >
          <p className="admin-page-description" style={{ marginBottom: '12px' }}>
            سيُسحب دور «{pendingRevoke.roleName}» من المستخدم «{user.fullName}»، ولن يتمكن من استخدام الصلاحيات المرتبطة بهذا الدور.
          </p>
          {governancePanel}
        </FormDialog>
      )}

      {superAdminAction && (
        <ConfirmDialog
          title={superAdminAction === 'grant' ? 'منح صفة المدير الأعلى للمنصة' : 'إلغاء صفة المدير الأعلى للمنصة'}
          message={
            superAdminAction === 'grant'
              ? `هل تريد منح «${user.fullName}» صفة المدير الأعلى المحمي للمنصة؟ يمنح هذا الحساب صلاحيات إدارة المنصة كافة ويظل معزولاً عن عضويات المستأجرين.`
              : `هل تريد إلغاء صفة المدير الأعلى عن «${user.fullName}»؟ سيتم إنهاء جلساته النشطة ولن يتمكن من تنفيذ عمليات المدير الأعلى إلا إذا مُنحت له الصفة مجدداً.`
          }
          onClose={() => {
            if (!superAdminBusy) setSuperAdminAction(null);
          }}
          onConfirm={confirmSuperAdminChange}
          busy={superAdminBusy}
        />
      )}

      {mfaSetupOpen && (
        <MfaSecurityDialog
          onClose={() => setMfaSetupOpen(false)}
          onStatusChange={(next) => {
            setMfaStatus(next);
            setMfaError('');
            if (next.mfaEnabled && isSessionMfaRecent(next.sessionMfaVerifiedAt)) {
              setMfaNotice('تم تفعيل MFA وتوثيق جلستك بنجاح (صالح لمدة 10 دقائق).');
            }
          }}
        />
      )}
    </div>
  );
}
