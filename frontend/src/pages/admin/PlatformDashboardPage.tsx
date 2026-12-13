import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Building2,
  CheckCircle2,
  KeyRound,
  Lock,
  Mail,
  RefreshCw,
  ScrollText,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  Users,
} from 'lucide-react';
import type { ApiClientError } from '../../api/axiosClient';
import {
  approvePlatformApproval,
  cancelPlatformApproval,
  executePlatformApproval,
  fetchImpersonationStatus,
  fetchPlatformApproval,
  fetchPlatformApprovals,
  fetchPlatformDashboard,
  rejectPlatformApproval,
  type ImpersonationStatus,
  type PlatformApprovalRequest,
  type PlatformDashboardData,
} from '../../api/platformApi';
import { ConfirmDialog, DataState, Dialog, FormDialog } from '../../components/admin/AdminUi';
import ApprovalReviewDetails from '../../components/admin/platform/ApprovalReviewDetails';
import { PLATFORM_NOTIFICATIONS_REFRESH_EVENT } from '../../components/admin/NotificationCenter';
import { PageHeader } from '../../components/patterns/PageHeader';
import { Textarea } from '../../components/ui/FormField';
import { StatusBadge, type StatusTone } from '../../components/ui/StatusBadge';
import { useAuth } from '../../context/AuthContext';
import { formatDateTime } from '../../utils/dateTime';

const APPROVAL_ACTION_LABELS: Record<string, string> = {
  'tenant.archive': 'أرشفة مؤسسة',
  'tenant.delete': 'حذف مؤسسة نهائياً',
  'super_admin.status_change': 'تغيير حالة Super Admin',
  'platform_user.role_change': 'تغيير دور مستخدم منصة',
  'platform_role.update': 'تعديل دور منصة حساس',
  'tenant.data_export': 'تصدير بيانات مؤسسة',
  'role_template.update': 'تعديل قالب دور معياري',
  'user.mfa_reset': 'إعادة تعيين المصادقة متعددة العوامل (MFA)',
};

const APPROVAL_STATUS_META: Record<string, { label: string; tone: StatusTone }> = {
  pending: { label: 'بانتظار الموافقة', tone: 'warning' },
  approved: { label: 'معتمد (جاهز للتنفيذ)', tone: 'info' },
  executed: { label: 'منفّذ', tone: 'success' },
  rejected: { label: 'مرفوض', tone: 'danger' },
  cancelled: { label: 'ملغى', tone: 'neutral' },
  expired: { label: 'منتهي الصلاحية', tone: 'neutral' },
};

const ALERT_TONE: Record<'info' | 'warning' | 'danger', StatusTone> = {
  info: 'info',
  warning: 'warning',
  danger: 'danger',
};

export default function PlatformDashboardPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const { user, hasPlatformPermission } = useAuth();
  const isSuperAdmin = Boolean(user?.isSuperAdmin && user?.isActive);
  const approvalsSectionRef = useRef<HTMLElement | null>(null);
  const handledReviewKeyRef = useRef<string | null>(null);
  const [approvalsHighlighted, setApprovalsHighlighted] = useState(false);
  const [dashboard, setDashboard] = useState<PlatformDashboardData | null>(null);
  const [approvals, setApprovals] = useState<PlatformApprovalRequest[]>([]);
  const [approvalStatusFilter, setApprovalStatusFilter] = useState<'pending' | 'approved' | 'rejected' | 'executed' | 'cancelled' | 'expired' | 'all'>('pending');
  const [impersonation, setImpersonation] = useState<ImpersonationStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [approvalsError, setApprovalsError] = useState('');
  const [notice, setNotice] = useState('');
  const [approvalActionError, setApprovalActionError] = useState('');
  const [pendingDecision, setPendingDecision] = useState<{
    item: PlatformApprovalRequest;
    type: 'approve' | 'reject' | 'cancel' | 'execute';
  } | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [decisionBusy, setDecisionBusy] = useState(false);

  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewItem, setReviewItem] = useState<PlatformApprovalRequest | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState('');
  const [reviewNotice, setReviewNotice] = useState('');
  const [reviewRejectOpen, setReviewRejectOpen] = useState(false);
  const [reviewRejectReason, setReviewRejectReason] = useState('');
  const [reviewBusy, setReviewBusy] = useState(false);

  const formatPayloadSummary = (item: PlatformApprovalRequest): string | null => {
    const snap = item.payloadSnapshot;
    if (!snap || typeof snap !== 'object') return null;
    if (item.action === 'super_admin.status_change' && typeof snap.isSuperAdmin === 'boolean') {
      return snap.isSuperAdmin ? 'ترقية إلى Super Admin' : 'إلغاء صفة Super Admin';
    }
    if (item.action === 'platform_user.role_change') {
      const opLabel = snap.operation === 'revoke' ? 'سحب دور منصة' : 'إسناد دور منصة';
      return snap.roleId ? `${opLabel} (#${String(snap.roleId)})` : opLabel;
    }
    if (item.action === 'platform_role.update') {
      const parts: string[] = [];
      if (typeof snap.isActive === 'boolean') parts.push(snap.isActive ? 'تفعيل الدور' : 'تعطيل الدور');
      if (Array.isArray(snap.permissionIds)) parts.push(`تحديث الصلاحيات (${snap.permissionIds.length})`);
      if (typeof snap.nameAr === 'string') parts.push(snap.nameAr);
      return parts.join(' · ') || null;
    }
    if (item.action === 'role_template.update') {
      const parts: string[] = [];
      if (typeof snap.key === 'string') parts.push(snap.key);
      if (typeof snap.nameAr === 'string') parts.push(snap.nameAr);
      else if (typeof snap.nameEn === 'string') parts.push(snap.nameEn);
      if (Array.isArray(snap.permissionIds)) parts.push(`${snap.permissionIds.length} صلاحية`);
      return parts.join(' · ') || null;
    }
    if ((item.action === 'tenant.archive' || item.action === 'user.mfa_reset') && typeof snap.reason === 'string' && snap.reason.trim()) {
      return snap.reason.trim();
    }
    return null;
  };

  const scrollToApprovalsSection = useCallback(() => {
    const section = approvalsSectionRef.current;
    if (!section) return;
    section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setApprovalsHighlighted(true);
  }, []);

  useEffect(() => {
    if (!approvalsHighlighted) return undefined;
    const timer = window.setTimeout(() => setApprovalsHighlighted(false), 2400);
    return () => window.clearTimeout(timer);
  }, [approvalsHighlighted]);

  const load = useCallback(() => {
    setLoading(true);
    setError('');
    setApprovalsError('');
    Promise.all([
      fetchPlatformDashboard(),
      fetchPlatformApprovals(approvalStatusFilter === 'all' ? {} : { status: approvalStatusFilter })
        .then((rows) => ({ ok: true as const, rows }))
        .catch((err: ApiClientError) => ({ ok: false as const, message: err.message || 'تعذر تحميل طلبات الموافقة المزدوجة.' })),
      fetchImpersonationStatus().catch(() => null),
    ])
      .then(([dash, approvalsResult, impStatus]) => {
        setDashboard(dash);
        if (approvalsResult.ok) {
          setApprovals(approvalsResult.rows);
        } else {
          setApprovals([]);
          setApprovalsError(approvalsResult.message);
        }
        setImpersonation(impStatus);
      })
      .catch((err: ApiClientError) => {
        if (err.status === 403) {
          setError('لا تملك صلاحية عرض لوحة عمليات المنصة. الوصول محصور بمديري ومشغلي المنصة المخولين.');
        } else {
          setError(err.message || 'تعذر تحميل لوحة تحكم المنصة.');
        }
      })
      .finally(() => setLoading(false));
  }, [approvalStatusFilter]);

  useEffect(() => {
    load();
  }, [load]);

  const openApprovalReview = useCallback(async (approvalId: number, fallbackItem?: PlatformApprovalRequest) => {
    setReviewOpen(true);
    setReviewItem(fallbackItem ?? null);
    setReviewLoading(true);
    setReviewError('');
    setReviewNotice('');
    setReviewRejectOpen(false);
    setReviewRejectReason('');
    try {
      const fresh = await fetchPlatformApproval(approvalId);
      setReviewItem(fresh);
    } catch (err) {
      setReviewError((err as ApiClientError).message || 'تعذر تحميل تفاصيل طلب الموافقة المزدوجة.');
    } finally {
      setReviewLoading(false);
    }
  }, []);

  useEffect(() => {
    if (loading || !dashboard) return;
    if (location.hash === '#approvals') {
      scrollToApprovalsSection();
    }
    const params = new URLSearchParams(location.search);
    const reviewIdParam = Number(params.get('approvalId'));
    const reviewNonce =
      location.state && typeof location.state === 'object' && 'reviewNonce' in location.state
        ? String((location.state as { reviewNonce?: unknown }).reviewNonce ?? '')
        : '';
    const navigationKey = `${location.pathname}${location.search}${location.hash}|${reviewNonce}`;
    if (Number.isSafeInteger(reviewIdParam) && reviewIdParam > 0 && handledReviewKeyRef.current !== navigationKey) {
      handledReviewKeyRef.current = navigationKey;
      void openApprovalReview(reviewIdParam);
    }
  }, [dashboard, loading, location.hash, location.pathname, location.search, location.state, openApprovalReview, scrollToApprovalsSection]);

  const handleReviewPendingApprovals = async () => {
    setApprovalActionError('');
    setNotice('');
    setApprovalsError('');
    setApprovalStatusFilter('pending');
    scrollToApprovalsSection();
    try {
      const pendingRows = await fetchPlatformApprovals({ status: 'pending' });
      setApprovals(pendingRows);
      const firstPending = pendingRows[0];
      if (pendingRows.length === 1 && firstPending) {
        await openApprovalReview(firstPending.id, firstPending);
      } else if (pendingRows.length === 0) {
        setNotice('لا توجد طلبات موافقة مزدوجة معلقة حالياً (تم تحديث القائمة).');
        load();
      }
    } catch (err) {
      setApprovalsError((err as ApiClientError).message || 'تعذر تحميل طلبات الموافقة المزدوجة المعلقة.');
    }
  };

  const closeReviewModal = () => {
    if (reviewBusy) return;
    setReviewOpen(false);
    setReviewItem(null);
    setReviewError('');
    setReviewNotice('');
    setReviewRejectOpen(false);
    setReviewRejectReason('');
    if (new URLSearchParams(location.search).has('approvalId')) {
      navigate('/admin/platform#approvals', { replace: true });
    }
  };

  const executeReviewAction = async (type: 'approve' | 'reject' | 'execute' | 'cancel') => {
    if (!reviewItem) return;
    setReviewBusy(true);
    setReviewError('');
    setReviewNotice('');
    setApprovalActionError('');
    setNotice('');
    try {
      let successMessage = '';
      if (type === 'approve') {
        await approvePlatformApproval(reviewItem.id);
        successMessage = `تم اعتماد طلب الموافقة المزدوجة رقم #${reviewItem.id}. يمكن الآن تنفيذه.`;
      } else if (type === 'reject') {
        await rejectPlatformApproval(reviewItem.id, reviewRejectReason.trim() || undefined);
        successMessage = `تم رفض طلب الموافقة المزدوجة رقم #${reviewItem.id} وتحديث حالته.`;
      } else if (type === 'execute') {
        await executePlatformApproval(reviewItem.id);
        successMessage = `تم تنفيذ طلب الموافقة المزدوجة رقم #${reviewItem.id} بنجاح.`;
      } else {
        await cancelPlatformApproval(reviewItem.id);
        successMessage = `تم إلغاء طلب الموافقة رقم #${reviewItem.id}.`;
      }

      setReviewRejectOpen(false);
      setReviewRejectReason('');
      setNotice(successMessage);
      setReviewNotice(successMessage);
      window.dispatchEvent(new CustomEvent(PLATFORM_NOTIFICATIONS_REFRESH_EVENT));
      try {
        const refreshed = await fetchPlatformApproval(reviewItem.id);
        setReviewItem(refreshed);
      } catch {
        setReviewOpen(false);
        setReviewItem(null);
      }
      load();
    } catch (err) {
      const apiErr = err as ApiClientError;
      setReviewError(apiErr.message || 'تعذر تنفيذ قرار الموافقة.');
      if (apiErr.status === 409 || apiErr.status === 410) {
        try {
          const refreshed = await fetchPlatformApproval(reviewItem.id);
          setReviewItem(refreshed);
        } catch {
          // Keep dialog open with the server error message.
        }
        load();
      }
    } finally {
      setReviewBusy(false);
    }
  };

  const executeDecision = async () => {
    if (!pendingDecision) return;
    setDecisionBusy(true);
    setApprovalActionError('');
    setNotice('');
    try {
      const { item, type } = pendingDecision;
      if (type === 'approve') {
        await approvePlatformApproval(item.id);
        setNotice(`تم اعتماد طلب الموافقة المزدوجة رقم #${item.id}. يمكن الآن تنفيذه.`);
      } else if (type === 'reject') {
        await rejectPlatformApproval(item.id, rejectReason.trim() || undefined);
        setNotice(`تم رفض طلب الموافقة المزدوجة رقم #${item.id}.`);
      } else if (type === 'execute') {
        await executePlatformApproval(item.id);
        setNotice(`تم تنفيذ طلب الموافقة المزدوجة رقم #${item.id} بنجاح.`);
      } else {
        await cancelPlatformApproval(item.id);
        setNotice(`تم إلغاء طلب الموافقة رقم #${item.id}.`);
      }
      setPendingDecision(null);
      setRejectReason('');
      window.dispatchEvent(new CustomEvent(PLATFORM_NOTIFICATIONS_REFRESH_EVENT));
      load();
    } catch (err) {
      const apiErr = err as ApiClientError;
      setApprovalActionError(apiErr.message || 'تعذر تنفيذ قرار الموافقة.');
      setPendingDecision(null);
      setRejectReason('');
      if (apiErr.status === 409 || apiErr.status === 410) {
        window.dispatchEvent(new CustomEvent(PLATFORM_NOTIFICATIONS_REFRESH_EVENT));
        load();
      }
    } finally {
      setDecisionBusy(false);
    }
  };

  const submitRejectDecision = async (event: FormEvent) => {
    event.preventDefault();
    await executeDecision();
  };

  const quickActions = [
    hasPlatformPermission('platform.tenant.create') && {
      to: '/admin/platform/tenants/new',
      label: 'تهيئة مؤسسة جديدة',
      desc: 'إنشاء مؤسسة وتعيين مسؤولها الأول',
      icon: <Building2 size={16} />,
    },
    hasPlatformPermission('platform.tenant.lifecycle') && {
      to: '/admin/platform/tenants',
      label: 'إدارة المؤسسات',
      desc: 'متابعة الحالات والإعدادات ومسؤولي المؤسسات',
      icon: <Building2 size={16} />,
    },
    hasPlatformPermission('platform.roles.manage') && {
      to: '/admin/platform/roles',
      label: 'الأدوار والقوالب المعيارية',
      desc: 'قوالب أدوار المؤسسات وأدوار المنصة',
      icon: <ShieldCheck size={16} />,
    },
    hasPlatformPermission('platform.users.manage') && {
      to: '/admin/platform/users',
      label: 'مستخدمو المنصة',
      desc: 'إدارة حسابات المنصة وأدوارها',
      icon: <Users size={16} />,
    },
    hasPlatformPermission('platform.audit.view') && {
      to: '/admin/platform/audit',
      label: 'سجل تدقيق المنصة',
      desc: 'مراجعة الأحداث الأمنية والإدارية',
      icon: <ScrollText size={16} />,
    },
    hasPlatformPermission('platform.settings.manage') && {
      to: '/admin/platform/settings/email',
      label: 'إعدادات البريد والإشعارات',
      desc: 'تكوين خادم SMTP واختبار الإرسال',
      icon: <Mail size={16} />,
    },
  ].filter(Boolean) as Array<{ to: string; label: string; desc: string; icon: JSX.Element }>;

  return (
    <div className="admin-page">
      <PageHeader
        title="لوحة عمليات المنصة (Super Admin)"
        description="متابعة حالة المؤسسات ومسؤوليها والتنبيهات الإدارية والأنشطة التشغيلية المجمّعة دون كشف محتوى الشكاوى أو بيانات المشتكين."
        actions={
          <button type="button" className="btn btn-outline" onClick={load} disabled={loading}>
            <RefreshCw size={15} aria-hidden="true" /> تحديث
          </button>
        }
      />

      {notice && (
        <div className="admin-success" role="status" style={{ marginBottom: '12px' }}>
          {notice}
        </div>
      )}
      {approvalActionError && (
        <div className="alert alert-danger" role="alert" style={{ marginBottom: '12px' }}>
          {approvalActionError}
        </div>
      )}

      <DataState loading={loading} error={error} empty={!dashboard} onRetry={load}>
        {dashboard && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            {/* Privacy Guarantee Banner */}
            <div
              className="card"
              style={{
                borderInlineStart: '4px solid var(--color-primary, #0e5f66)',
                background: 'var(--color-surface)',
              }}
            >
              <div className="card__body" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <Lock size={18} aria-hidden="true" />
                  <div>
                    <strong>سياسة خصوصية المنصة مفعّلة (v1.2 §3.3)</strong>
                    <div className="admin-muted" style={{ fontSize: '0.88rem' }}>
                      جميع المؤشرات مجمّعة على مستوى المنصة فقط؛ لا يتم عرض نصوص الشكاوى أو المرفقات أو بيانات المشتكين.
                    </div>
                  </div>
                </div>
                {impersonation && !impersonation.available && (
                  <Link to="/admin/platform/impersonation" style={{ textDecoration: 'none' }}>
                    <StatusBadge tone="neutral">
                      Impersonation: معطّل أمنياً (503) · عرض الضوابط
                    </StatusBadge>
                  </Link>
                )}
              </div>
            </div>

            {/* KPI Row */}
            <div className="dv2-kpi-row">
              <Link to="/admin/platform/tenants" className="dv2-kpi-link">
                <div className="dv2-kpi dv2-kpi--clickable dv2-kpi--primary">
                  <span className="dv2-kpi__icon"><Building2 size={18} /></span>
                  <span className="dv2-kpi__body">
                    <span className="dv2-kpi__value">{dashboard.organizations.total}</span>
                    <span className="dv2-kpi__label">إجمالي المؤسسات</span>
                    <span className="dv2-kpi__sub">
                      {dashboard.organizations.byStatus.active ?? 0} نشطة · +{dashboard.organizations.createdLast30Days} خلال 30 يوماً
                    </span>
                  </span>
                  <ArrowLeft size={14} className="dv2-kpi__arrow" aria-hidden />
                </div>
              </Link>

              <Link to="/admin/platform/tenants?lifecycleStatus=suspended" className="dv2-kpi-link">
                <div className="dv2-kpi dv2-kpi--clickable dv2-kpi--warning">
                  <span className="dv2-kpi__icon"><AlertTriangle size={18} /></span>
                  <span className="dv2-kpi__body">
                    <span className="dv2-kpi__value">
                      {(dashboard.organizations.byStatus.suspended ?? 0) + (dashboard.organizations.byStatus.provisioning ?? 0)}
                    </span>
                    <span className="dv2-kpi__label">موقوفة / قيد التهيئة</span>
                    <span className="dv2-kpi__sub">
                      {dashboard.organizations.byStatus.suspended ?? 0} موقوفة · {dashboard.organizations.byStatus.provisioning ?? 0} تهيئة
                    </span>
                  </span>
                  <ArrowLeft size={14} className="dv2-kpi__arrow" aria-hidden />
                </div>
              </Link>

              <div className="dv2-kpi dv2-kpi--success">
                <span className="dv2-kpi__icon"><UserCheck size={18} /></span>
                <span className="dv2-kpi__body">
                  <span className="dv2-kpi__value">{dashboard.administrators.activeTenantAdmins}</span>
                  <span className="dv2-kpi__label">مسؤولو المؤسسات النشطون</span>
                  <span className="dv2-kpi__sub">
                    {dashboard.users.activeMemberships} عضوية نشطة · {dashboard.organizations.totalOrgNodes} وحدة تنظيمية
                  </span>
                </span>
              </div>

              <Link to="/admin/platform/users" className="dv2-kpi-link">
                <div className="dv2-kpi dv2-kpi--clickable dv2-kpi--primary">
                  <span className="dv2-kpi__icon"><ShieldCheck size={18} /></span>
                  <span className="dv2-kpi__body">
                    <span className="dv2-kpi__value">{dashboard.administrators.activeSuperAdmins}</span>
                    <span className="dv2-kpi__label">حسابات Super Admin النشطة</span>
                    <span className="dv2-kpi__sub">
                      {dashboard.administrators.platformOperators} مشغل منصة · {dashboard.roles.platformRoles} دور منصة
                    </span>
                  </span>
                  <ArrowLeft size={14} className="dv2-kpi__arrow" aria-hidden />
                </div>
              </Link>

              <div className="dv2-kpi dv2-kpi--neutral">
                <span className="dv2-kpi__icon"><Activity size={18} /></span>
                <span className="dv2-kpi__body">
                  <span className="dv2-kpi__value">{dashboard.usage.activeSessions}</span>
                  <span className="dv2-kpi__label">الجلسات النشطة حالياً</span>
                  <span className="dv2-kpi__sub">
                    {dashboard.usage.sessionsLast24h} جلسة جديدة خلال 24 ساعة
                  </span>
                </span>
              </div>

              <div className="dv2-kpi dv2-kpi--neutral">
                <span className="dv2-kpi__icon"><KeyRound size={18} /></span>
                <span className="dv2-kpi__body">
                  <span className="dv2-kpi__value">{dashboard.roles.customTenantRoles}</span>
                  <span className="dv2-kpi__label">الأدوار المخصصة بالمؤسسات</span>
                  <span className="dv2-kpi__sub">
                    {dashboard.roles.standardTenantRoles} دور نظامي/قياسي
                  </span>
                </span>
              </div>
            </div>

            {/* Organization Lifecycle Breakdown + Quick Actions */}
            <div className="dv2-main-grid">
              <section className="dv2-panel">
                <header className="dv2-panel__head">
                  <h2 className="dv2-panel__title">
                    <span className="dv2-panel__icon" aria-hidden><Building2 size={15} /></span>
                    توزيع المؤسسات حسب حالة دورة الحياة
                  </h2>
                  <Link to="/admin/platform/tenants" className="dv2-see-all">
                    الدليل الكامل <ArrowLeft size={13} aria-hidden />
                  </Link>
                </header>
                <div className="dv2-panel__body">
                  <div className="admin-detail-fields" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '12px' }}>
                    <div>
                      <span className="admin-detail-label">نشطة</span>
                      <StatusBadge tone="success">{dashboard.organizations.byStatus.active ?? 0}</StatusBadge>
                    </div>
                    <div>
                      <span className="admin-detail-label">قيد التهيئة</span>
                      <StatusBadge tone="info">{dashboard.organizations.byStatus.provisioning ?? 0}</StatusBadge>
                    </div>
                    <div>
                      <span className="admin-detail-label">موقوفة</span>
                      <StatusBadge tone="warning">{dashboard.organizations.byStatus.suspended ?? 0}</StatusBadge>
                    </div>
                    <div>
                      <span className="admin-detail-label">معطّلة</span>
                      <StatusBadge tone="danger">{dashboard.organizations.byStatus.deactivated ?? 0}</StatusBadge>
                    </div>
                    <div>
                      <span className="admin-detail-label">مؤرشفة</span>
                      <StatusBadge tone="neutral">{dashboard.organizations.byStatus.archived ?? 0}</StatusBadge>
                    </div>
                  </div>
                  <div style={{ marginTop: '14px', paddingTop: '12px', borderTop: '1px solid var(--color-border)', fontSize: '0.88rem' }} className="admin-muted">
                    إجمالي المستخدمين في المنصة: <strong>{dashboard.users.total}</strong> ({dashboard.users.active} نشط / {dashboard.users.inactive} معطّل) · محاولات دخول فاشلة (24 س): <strong>{dashboard.usage.authFailures24h}</strong>
                    {dashboard.organizations.suppressedByStatus.some((bucket) => bucket.suppressed) && (
                      <span> · سياسة إخفاء المجموعات الصغيرة (&lt; {dashboard.privacyPolicy.smallGroupSuppressionThreshold}) مطبّقة على التقارير المجمّعة</span>
                    )}
                  </div>
                </div>
              </section>

              <section className="dv2-panel">
                <header className="dv2-panel__head">
                  <h2 className="dv2-panel__title">
                    <span className="dv2-panel__icon" aria-hidden><ShieldCheck size={15} /></span>
                    عمليات المنصة السريعة
                  </h2>
                </header>
                <div className="dv2-panel__body">
                  <div className="dv2-actions-grid">
                    {quickActions.map((action) => (
                      <Link key={action.to} to={action.to} className="dv2-action-link">
                        <span className="dv2-action-link__icon">{action.icon}</span>
                        <span className="dv2-action-link__label">{action.label}</span>
                        <span className="dv2-action-link__desc">{action.desc}</span>
                        <ArrowLeft size={13} className="dv2-action-link__arrow" aria-hidden />
                      </Link>
                    ))}
                  </div>
                </div>
              </section>
            </div>

            {/* Administrative Alerts */}
            <section className="dv2-panel">
              <header className="dv2-panel__head">
                <h2 className="dv2-panel__title">
                  <span className="dv2-panel__icon" aria-hidden><ShieldAlert size={15} /></span>
                  التنبيهات الإدارية والأمنية
                </h2>
                <StatusBadge tone={dashboard.alerts.length > 0 ? 'warning' : 'success'}>
                  {dashboard.alerts.length > 0 ? `${dashboard.alerts.length} تنبيهات` : 'لا توجد تنبيهات حرجة'}
                </StatusBadge>
              </header>
              <div className="dv2-panel__body">
                {dashboard.alerts.length === 0 ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }} className="admin-muted">
                    <CheckCircle2 size={16} aria-hidden="true" /> جميع المؤشرات الإدارية ضمن الوضع الطبيعي.
                  </div>
                ) : (
                  <div style={{ display: 'grid', gap: '10px' }}>
                    {dashboard.alerts.map((alert) => (
                      <div
                        key={alert.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: '10px',
                          padding: '10px 12px',
                          borderRadius: '8px',
                          border: '1px solid var(--color-border)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                          <StatusBadge tone={ALERT_TONE[alert.severity]}>{alert.count}</StatusBadge>
                          <div>
                            <strong>{alert.title}</strong>
                            <div className="admin-muted" style={{ fontSize: '0.86rem' }}>{alert.description}</div>
                          </div>
                        </div>
                        {alert.id === 'pending_approvals' || alert.to === '/admin/platform#approvals' ? (
                          <button
                            type="button"
                            className="btn btn-outline"
                            style={{ fontSize: '13px' }}
                            onClick={() => void handleReviewPendingApprovals()}
                          >
                            مراجعة
                          </button>
                        ) : (
                          <Link to={alert.to} className="btn btn-outline" style={{ fontSize: '13px' }}>
                            مراجعة
                          </Link>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* Four-Eyes Approvals */}
            <section
              ref={approvalsSectionRef}
              className="dv2-panel"
              id="approvals"
              style={
                approvalsHighlighted
                  ? { outline: '2px solid var(--color-primary, #0e5f66)', outlineOffset: '2px' }
                  : undefined
              }
            >
              <header className="dv2-panel__head" style={{ flexWrap: 'wrap', gap: '8px' }}>
                <h2 className="dv2-panel__title">
                  <span className="dv2-panel__icon" aria-hidden><ShieldCheck size={15} /></span>
                  طلبات الموافقة المزدوجة (Four-Eyes)
                </h2>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  {dashboard.usage.approvedPendingExecution > 0 && (
                    <StatusBadge tone="info">
                      {dashboard.usage.approvedPendingExecution} معتمد بانتظار التنفيذ
                    </StatusBadge>
                  )}
                  <StatusBadge tone={dashboard.usage.pendingApprovals > 0 ? 'warning' : 'neutral'}>
                    {dashboard.usage.pendingApprovals} طلب معلق
                  </StatusBadge>
                  <select
                    className="ds-select"
                    aria-label="تصفية حالة طلبات الموافقة"
                    value={approvalStatusFilter}
                    onChange={(event) =>
                      setApprovalStatusFilter(
                        event.target.value as 'pending' | 'approved' | 'rejected' | 'executed' | 'cancelled' | 'expired' | 'all'
                      )
                    }
                    style={{ minWidth: '150px', fontSize: '13px', padding: '4px 8px' }}
                  >
                    <option value="pending">بانتظار الموافقة</option>
                    <option value="approved">معتمد (جاهز للتنفيذ)</option>
                    <option value="executed">منفّذ</option>
                    <option value="rejected">مرفوض</option>
                    <option value="cancelled">ملغى</option>
                    <option value="expired">منتهي الصلاحية</option>
                    <option value="all">جميع الحالات</option>
                  </select>
                </div>
              </header>
              <div className="dv2-panel__body">
                {notice && (
                  <div className="admin-success" role="status" style={{ marginBottom: '12px' }}>
                    {notice}
                  </div>
                )}
                {approvalActionError && (
                  <div className="alert alert-danger" role="alert" style={{ marginBottom: '12px' }}>
                    {approvalActionError}
                  </div>
                )}
                {!isSuperAdmin && (
                  <div className="admin-notice" role="status" style={{ marginBottom: '12px' }}>
                    عرض للقراءة فقط: إنشاء طلبات الموافقة المزدوجة أو اعتمادها أو رفضها أو تنفيذها محصور بحساب المدير الأعلى النشط للمنصة (Super Admin).
                  </div>
                )}
                {approvalsError ? (
                  <div className="alert alert-danger" role="alert" style={{ margin: 0 }}>
                    {approvalsError}
                  </div>
                ) : approvals.length === 0 ? (
                  <p className="admin-muted" style={{ margin: 0 }}>
                    لا توجد طلبات موافقة مزدوجة مطابقة للتصفية الحالية.
                  </p>
                ) : (
                  <div className="admin-table-wrap">
                    <table className="admin-table">
                      <thead>
                        <tr>
                          <th>#</th>
                          <th>العملية والتفاصيل</th>
                          <th>الكيان</th>
                          <th>مقدم الطلب</th>
                          <th>الموافق / التوقيت</th>
                          <th>الحالة</th>
                          <th>إجراءات</th>
                        </tr>
                      </thead>
                      <tbody>
                        {approvals.map((item) => {
                          const meta = APPROVAL_STATUS_META[item.status] ?? { label: item.status, tone: 'neutral' as StatusTone };
                          const isOwn = item.requestedByUserId === user?.id;
                          const payloadSummary = formatPayloadSummary(item);
                          return (
                            <tr key={item.id}>
                              <td>{item.id}</td>
                              <td>
                                <strong>{APPROVAL_ACTION_LABELS[item.action] ?? item.action}</strong>
                                {payloadSummary && <div className="admin-muted" style={{ fontSize: '12px' }}>{payloadSummary}</div>}
                                {item.reason && <div className="admin-muted" style={{ fontSize: '12px' }}>السبب: {item.reason}</div>}
                              </td>
                              <td>
                                <span dir="ltr">{item.entityType}</span>
                                {item.entityId !== null && <span className="admin-muted" dir="ltr"> #{item.entityId}</span>}
                              </td>
                              <td>{item.requester?.fullName || item.requester?.email || `#${item.requestedByUserId}`}</td>
                              <td>
                                {item.approver ? (
                                  <div>
                                    <div>{item.approver.fullName || item.approver.email}</div>
                                    <div className="admin-muted" style={{ fontSize: '12px' }}>
                                      {item.executedAt ? `نُفذ: ${formatDateTime(item.executedAt)}` : `ينتهي: ${formatDateTime(item.expiresAt)}`}
                                    </div>
                                  </div>
                                ) : item.rejecter ? (
                                  <div>
                                    <div>رفض: {item.rejecter.fullName || item.rejecter.email}</div>
                                    {item.resolvedAt && <div className="admin-muted" style={{ fontSize: '12px' }}>{formatDateTime(item.resolvedAt)}</div>}
                                  </div>
                                ) : (
                                  <span>ينتهي: {formatDateTime(item.expiresAt)}</span>
                                )}
                              </td>
                              <td><StatusBadge tone={meta.tone}>{meta.label}</StatusBadge></td>
                              <td className="admin-actions">
                                <button
                                  type="button"
                                  className="btn btn-outline"
                                  onClick={() => void openApprovalReview(item.id, item)}
                                >
                                  مراجعة
                                </button>
                                {isSuperAdmin && item.status === 'pending' && !isOwn && (
                                  <>
                                    <button
                                      type="button"
                                      className="btn btn-primary"
                                      onClick={() => setPendingDecision({ item, type: 'approve' })}
                                    >
                                      اعتماد
                                    </button>
                                    <button
                                      type="button"
                                      className="admin-text-button danger"
                                      onClick={() => {
                                        setRejectReason('');
                                        setPendingDecision({ item, type: 'reject' });
                                      }}
                                    >
                                      رفض
                                    </button>
                                  </>
                                )}
                                {isSuperAdmin && item.status === 'approved' && (
                                  <>
                                    <button
                                      type="button"
                                      className="btn btn-primary"
                                      onClick={() => setPendingDecision({ item, type: 'execute' })}
                                    >
                                      تنفيذ الآن
                                    </button>
                                    {isOwn && (
                                      <button
                                        type="button"
                                        className="btn btn-outline"
                                        onClick={() => setPendingDecision({ item, type: 'cancel' })}
                                      >
                                        إلغاء طلبي
                                      </button>
                                    )}
                                  </>
                                )}
                                {isSuperAdmin && isOwn && item.status === 'pending' && (
                                  <button
                                    type="button"
                                    className="btn btn-outline"
                                    onClick={() => setPendingDecision({ item, type: 'cancel' })}
                                  >
                                    إلغاء طلبي
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </section>

            {/* Recent Platform Activities */}
            <section className="dv2-panel">
              <header className="dv2-panel__head">
                <h2 className="dv2-panel__title">
                  <span className="dv2-panel__icon" aria-hidden><ScrollText size={15} /></span>
                  الأنشطة الإدارية الأخيرة على مستوى المنصة
                </h2>
                {hasPlatformPermission('platform.audit.view') && (
                  <Link to="/admin/platform/audit" className="dv2-see-all">
                    سجل التدقيق الكامل <ArrowLeft size={13} aria-hidden />
                  </Link>
                )}
              </header>
              <div className="dv2-panel__body">
                {dashboard.recentActivities.length === 0 ? (
                  <p className="admin-muted" style={{ margin: 0 }}>لا توجد أنشطة مسجلة بعد.</p>
                ) : (
                  <div className="admin-table-wrap">
                    <table className="admin-table">
                      <thead>
                        <tr>
                          <th>الوقت</th>
                          <th>المنفّذ</th>
                          <th>العملية</th>
                          <th>الكيان</th>
                          <th>IP</th>
                        </tr>
                      </thead>
                      <tbody>
                        {dashboard.recentActivities.map((act) => (
                          <tr key={act.id}>
                            <td>{formatDateTime(act.createdAt)}</td>
                            <td>{act.actor?.fullName || act.actor?.email || <span className="admin-muted">النظام</span>}</td>
                            <td><code dir="ltr">{act.action}</code></td>
                            <td>
                              {act.entityType}
                              {act.entityId !== null ? ` #${act.entityId}` : ''}
                            </td>
                            <td dir="ltr">{act.ipAddress || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </section>
          </div>
        )}
      </DataState>

      {reviewOpen && (
        <Dialog
          title={reviewItem ? `مراجعة طلب الموافقة المزدوجة #${reviewItem.id}` : 'مراجعة طلب الموافقة المزدوجة'}
          onClose={closeReviewModal}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {reviewLoading && !reviewItem && (
              <p className="admin-muted" style={{ margin: 0 }}>جارٍ تحميل أحدث بيانات الطلب من الخادم…</p>
            )}
            {reviewNotice && (
              <div className="admin-success" role="status">
                {reviewNotice}
              </div>
            )}
            {reviewError && (
              <div className="alert alert-danger" role="alert">
                {reviewError}
              </div>
            )}
            {reviewItem && (() => {
              const statusMeta = APPROVAL_STATUS_META[reviewItem.status] ?? {
                label: reviewItem.status,
                tone: 'neutral' as StatusTone,
              };
              const isOwn = reviewItem.requestedByUserId === user?.id;
              const payloadSummary = formatPayloadSummary(reviewItem);
              return (
                <>
                  <div className="admin-detail-fields" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '10px' }}>
                    <div>
                      <span className="admin-detail-label">العملية</span>
                      <span className="admin-detail-value">
                        <strong>{APPROVAL_ACTION_LABELS[reviewItem.action] ?? reviewItem.action}</strong>
                      </span>
                    </div>
                    <div>
                      <span className="admin-detail-label">الحالة الحالية</span>
                      <span className="admin-detail-value">
                        <StatusBadge tone={statusMeta.tone}>{statusMeta.label}</StatusBadge>
                      </span>
                    </div>
                    <div>
                      <span className="admin-detail-label">الكيان المستهدف</span>
                      <span className="admin-detail-value" dir="ltr">
                        {reviewItem.entityType}
                        {reviewItem.entityId !== null ? ` #${reviewItem.entityId}` : ''}
                      </span>
                    </div>
                    <div>
                      <span className="admin-detail-label">مقدم الطلب</span>
                      <span className="admin-detail-value">
                        {reviewItem.requester?.fullName || reviewItem.requester?.email || `#${reviewItem.requestedByUserId}`}
                      </span>
                    </div>
                    <div>
                      <span className="admin-detail-label">تاريخ الإنشاء</span>
                      <span className="admin-detail-value">{formatDateTime(reviewItem.createdAt)}</span>
                    </div>
                    <div>
                      <span className="admin-detail-label">صلاحية الطلب حتى</span>
                      <span className="admin-detail-value">{formatDateTime(reviewItem.expiresAt)}</span>
                    </div>
                    {reviewItem.approver && (
                      <div>
                        <span className="admin-detail-label">الموافق</span>
                        <span className="admin-detail-value">
                          {reviewItem.approver.fullName || reviewItem.approver.email}
                        </span>
                      </div>
                    )}
                    {reviewItem.rejecter && (
                      <div>
                        <span className="admin-detail-label">الرافض</span>
                        <span className="admin-detail-value">
                          {reviewItem.rejecter.fullName || reviewItem.rejecter.email}
                        </span>
                      </div>
                    )}
                  </div>

                  {reviewItem.reason && (
                    <div>
                      <span className="admin-detail-label">سبب الطلب</span>
                      <p style={{ margin: '4px 0 0' }}>{reviewItem.reason}</p>
                    </div>
                  )}

                  <div>
                    <span className="admin-detail-label">تفاصيل العملية المطلوبة · Operation Review</span>
                    <div style={{ marginTop: '6px' }}>
                      <ApprovalReviewDetails
                        reviewSummary={reviewItem.reviewSummary}
                        fallbackSummary={payloadSummary}
                        isSuperAdmin={isSuperAdmin}
                      />
                    </div>
                  </div>

                  {!isSuperAdmin && (
                    <div className="admin-notice" role="status">
                      عرض للقراءة فقط: اعتماد طلبات الموافقة المزدوجة أو رفضها أو تنفيذها محصور بحساب المدير الأعلى النشط للمنصة.
                    </div>
                  )}

                  {isSuperAdmin && reviewItem.status === 'pending' && isOwn && (
                    <div className="admin-notice" role="status">
                      قاعدة الموافقة المزدوجة (Four-Eyes): لا يمكنك اعتماد أو رفض طلبك بنفسك؛ يجب أن يراجعه مدير أعلى آخر، أو يمكنك إلغاؤه.
                    </div>
                  )}

                  {isSuperAdmin && reviewItem.status === 'pending' && !isOwn && reviewRejectOpen && (
                    <form
                      onSubmit={(event) => {
                        event.preventDefault();
                        void executeReviewAction('reject');
                      }}
                      style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}
                    >
                      <Textarea
                        label="سبب الرفض (اختياري)"
                        value={reviewRejectReason}
                        onChange={(event) => setReviewRejectReason(event.target.value)}
                        maxLength={500}
                        disabled={reviewBusy}
                        hint="سيُحفظ القرار في سجل التدقيق الأمني للمنصة."
                      />
                      <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-outline"
                          disabled={reviewBusy}
                          onClick={() => {
                            setReviewRejectOpen(false);
                            setReviewRejectReason('');
                          }}
                        >
                          تراجع
                        </button>
                        <button type="submit" className="btn admin-btn-danger" disabled={reviewBusy}>
                          {reviewBusy ? 'جارٍ الرفض…' : 'تأكيد الرفض'}
                        </button>
                      </div>
                    </form>
                  )}

                  <footer style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap', paddingTop: '8px', borderTop: '1px solid var(--color-border)' }}>
                    <button type="button" className="btn btn-outline" onClick={closeReviewModal} disabled={reviewBusy}>
                      إغلاق
                    </button>
                    {isSuperAdmin && reviewItem.status === 'pending' && !isOwn && !reviewRejectOpen && (
                      <>
                        <button
                          type="button"
                          className="btn admin-btn-danger"
                          disabled={reviewBusy || reviewLoading}
                          onClick={() => setReviewRejectOpen(true)}
                        >
                          رفض
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={reviewBusy || reviewLoading}
                          onClick={() => void executeReviewAction('approve')}
                        >
                          {reviewBusy ? 'جارٍ الاعتماد…' : 'اعتماد'}
                        </button>
                      </>
                    )}
                    {isSuperAdmin && reviewItem.status === 'approved' && (
                      <>
                        {isOwn && (
                          <button
                            type="button"
                            className="btn btn-outline"
                            disabled={reviewBusy || reviewLoading}
                            onClick={() => void executeReviewAction('cancel')}
                          >
                            إلغاء طلبي
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={reviewBusy || reviewLoading}
                          onClick={() => void executeReviewAction('execute')}
                        >
                          {reviewBusy ? 'جارٍ التنفيذ…' : 'تنفيذ الآن'}
                        </button>
                      </>
                    )}
                    {isSuperAdmin && reviewItem.status === 'pending' && isOwn && (
                      <button
                        type="button"
                        className="btn btn-outline"
                        disabled={reviewBusy || reviewLoading}
                        onClick={() => void executeReviewAction('cancel')}
                      >
                        {reviewBusy ? 'جارٍ الإلغاء…' : 'إلغاء طلبي'}
                      </button>
                    )}
                  </footer>
                </>
              );
            })()}
          </div>
        </Dialog>
      )}

      {pendingDecision && pendingDecision.type === 'reject' && (
        <FormDialog
          title="رفض طلب الموافقة المزدوجة"
          onClose={() => {
            if (!decisionBusy) {
              setPendingDecision(null);
              setRejectReason('');
            }
          }}
          onSubmit={submitRejectDecision}
          saving={decisionBusy}
          error=""
          submitLabel="تأكيد الرفض"
        >
          <p className="admin-page-description">
            سيتم رفض الطلب #{pendingDecision.item.id} ({APPROVAL_ACTION_LABELS[pendingDecision.item.action] ?? pendingDecision.item.action}) نهائياً وتسجيل القرار في سجل التدقيق.
          </p>
          <Textarea
            label="سبب الرفض (اختياري)"
            value={rejectReason}
            onChange={(event) => setRejectReason(event.target.value)}
            maxLength={500}
            disabled={decisionBusy}
            hint="سيظهر السبب في سجل التدقيق الأمني للمنصة."
          />
        </FormDialog>
      )}

      {pendingDecision && pendingDecision.type !== 'reject' && (
        <ConfirmDialog
          title={
            pendingDecision.type === 'approve'
              ? 'اعتماد طلب الموافقة المزدوجة'
              : pendingDecision.type === 'execute'
                ? 'تنفيذ طلب الموافقة المزدوجة'
                : 'إلغاء طلب الموافقة'
          }
          message={`هل تريد ${pendingDecision.type === 'approve' ? 'اعتماد' : pendingDecision.type === 'execute' ? 'تنفيذ' : 'إلغاء'} الطلب #${pendingDecision.item.id} (${APPROVAL_ACTION_LABELS[pendingDecision.item.action] ?? pendingDecision.item.action})؟`}
          danger={pendingDecision.type === 'cancel'}
          confirmLabel={
            pendingDecision.type === 'approve'
              ? 'اعتماد الطلب'
              : pendingDecision.type === 'execute'
                ? 'تنفيذ الآن'
                : 'تأكيد الإلغاء'
          }
          onClose={() => setPendingDecision(null)}
          onConfirm={executeDecision}
          busy={decisionBusy}
        />
      )}
    </div>
  );
}
