import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Building2, Edit3, ShieldCheck, UserPlus, Users } from 'lucide-react';
import type { ApiClientError } from '../../api/axiosClient';
import {
  activatePlatformUser,
  archivePlatformTenant,
  assignPlatformTenantAdmin,
  createPlatformApproval,
  deactivatePlatformTenant,
  deactivatePlatformUser,
  fetchMembershipUserOptions,
  fetchPlatformTenant,
  fetchPlatformTenantSummary,
  reactivatePlatformTenant,
  suspendPlatformTenant,
  updatePlatformTenant,
  type MembershipUserOption,
  type PlatformTenantDetails,
  type PlatformTenantLifecycleStatus,
  type PlatformTenantSummary,
} from '../../api/platformApi';
import { ConfirmDialog, DataState, FormDialog } from '../../components/admin/AdminUi';
import LocationSelect from '../../components/LocationSelect';
import { PageHeader } from '../../components/patterns/PageHeader';
import { Input, Select, Textarea } from '../../components/ui/FormField';
import { StatusBadge, type StatusTone } from '../../components/ui/StatusBadge';
import { useAuth } from '../../context/AuthContext';
import { formatDateTime } from '../../utils/dateTime';

const parseOrganizationId = (value: string | undefined): number | null => {
  if (!value || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

const statusMeta: Record<PlatformTenantLifecycleStatus, { label: string; tone: StatusTone }> = {
  provisioning: { label: 'قيد التهيئة', tone: 'info' },
  active: { label: 'نشط', tone: 'success' },
  suspended: { label: 'موقوف', tone: 'warning' },
  deactivated: { label: 'معطّل', tone: 'danger' },
  archived: { label: 'مؤرشف', tone: 'neutral' },
};

type LifecycleAction = 'suspend' | 'reactivate' | 'deactivate' | 'archive';

const ACTION_META: Record<LifecycleAction, { title: string; message: string; submitLabel: string }> = {
  suspend: {
    title: 'إيقاف المستأجر',
    message: 'سيتم منع الوصول التشغيلي إلى هذا المستأجر مع الإبقاء على العضويات والأدوار دون تغيير.',
    submitLabel: 'تأكيد الإيقاف',
  },
  reactivate: {
    title: 'تفعيل / إعادة تفعيل المستأجر',
    message: 'سيتم تفعيل المستأجر والسماح بالوصول وفق العضويات والأدوار الحالية.',
    submitLabel: 'تأكيد التفعيل',
  },
  deactivate: {
    title: 'تعطيل المستأجر',
    message: 'سيتم تعطيل المستأجر. لا يمكن أرشفته إلا بعد هذه الخطوة.',
    submitLabel: 'تأكيد التعطيل',
  },
  archive: {
    title: 'أرشفة المستأجر',
    message: 'ستصبح الأرشفة نهائية ضمن دورة الحياة، ولن يكون المستأجر متاحاً للعمليات العادية.',
    submitLabel: 'تأكيد الأرشفة',
  },
};

const ACTIONS_BY_STATUS: Record<PlatformTenantLifecycleStatus, LifecycleAction[]> = {
  provisioning: ['reactivate'],
  active: ['suspend', 'deactivate'],
  suspended: ['reactivate'],
  deactivated: ['archive'],
  archived: [],
};

const actionLabel = (status: PlatformTenantLifecycleStatus, action: LifecycleAction): string => {
  if (action === 'reactivate') {
    return status === 'provisioning' ? 'تفعيل المؤسسة' : 'إعادة تفعيل المستأجر';
  }
  if (action === 'suspend') return 'إيقاف المستأجر';
  if (action === 'deactivate') return 'تعطيل المستأجر';
  return 'أرشفة المستأجر';
};

const actionClassName: Record<LifecycleAction, string> = {
  suspend: 'btn btn-outline',
  reactivate: 'btn btn-primary',
  deactivate: 'btn admin-btn-danger',
  archive: 'btn admin-btn-danger',
};

const lifecycleActionError = (error: unknown): string => {
  const apiError = error as ApiClientError;
  const errorCode = !Array.isArray(apiError.details)
    ? (apiError.details as { code?: string } | undefined)?.code
    : undefined;
  if (errorCode === 'FOUR_EYES_APPROVAL_REQUIRED') {
    return 'يتطلب أرشفة المؤسسة موافقة مزدوجة (Four-Eyes) معتمدة من مدير أعلى للمنصة.';
  }
  if (apiError.status === 403) return 'لا تملك صلاحية إدارة دورة حياة هذا المستأجر.';
  if (apiError.status === 404) return 'المستأجر غير موجود أو لم يعد متاحاً.';
  if (apiError.status === 409) return 'هذا الانتقال غير مسموح من الحالة الحالية للمستأجر.';
  if (apiError.status === 422) return 'بيانات الانتقال غير صالحة. تحقق من السبب المدخل.';
  return apiError.message || 'تعذر تحديث دورة حياة المستأجر.';
};

export default function PlatformTenantDetailPage() {
  const { user, hasPlatformPermission } = useAuth();
  const isSuperAdmin = Boolean(user?.isSuperAdmin && user?.isActive);
  const canManageUsers = hasPlatformPermission('platform.users.manage');
  const canManageMemberships = hasPlatformPermission('platform.memberships.manage');
  const { organizationId: organizationIdParam } = useParams<{ organizationId: string }>();
  const organizationId = parseOrganizationId(organizationIdParam);

  const [tenant, setTenant] = useState<PlatformTenantDetails | null>(null);
  const [summary, setSummary] = useState<PlatformTenantSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [action, setAction] = useState<LifecycleAction | null>(null);
  const [reason, setReason] = useState('');
  const [actionError, setActionError] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [pendingArchiveApprovalId, setPendingArchiveApprovalId] = useState<number | null>(null);

  // Edit settings dialog
  const [editOpen, setEditOpen] = useState(false);
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState('');
  const [editDraft, setEditDraft] = useState({
    legalName: '',
    shortName: '',
    description: '',
    phone: '',
    email: '',
    website: '',
    countryId: '',
    governorateId: '',
    districtId: '',
    defaultLanguage: 'ar' as 'ar' | 'en',
    timezone: 'Asia/Aden',
    anonymousComplaintsPolicy: 'allowed' as 'allowed' | 'not_allowed' | 'optional',
  });

  // Assign / Create Tenant Admin dialog
  const [adminOpen, setAdminOpen] = useState(false);
  const [adminMode, setAdminMode] = useState<'new_user' | 'existing_user'>('new_user');
  const [adminSaving, setAdminSaving] = useState(false);
  const [adminError, setAdminError] = useState('');
  const [userOptions, setUserOptions] = useState<MembershipUserOption[]>([]);
  const [adminDraft, setAdminDraft] = useState({
    userId: '',
    fullName: '',
    email: '',
    password: '',
    roleCode: 'admin' as 'admin' | 'tenant_owner' | 'tenant_admin',
  });

  // Toggle admin user activation
  const [togglingAdmin, setTogglingAdmin] = useState<{ id: number; fullName: string; isActive: boolean } | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);

  const loadTenant = useCallback(() => {
    if (organizationId === null) {
      setError('معرّف المؤسسة غير صالح.');
      setLoading(false);
      return;
    }

    setLoading(true);
    setError('');
    Promise.all([
      fetchPlatformTenant(organizationId),
      fetchPlatformTenantSummary(organizationId).catch(() => null),
    ])
      .then(([nextTenant, nextSummary]) => {
        setTenant(nextTenant);
        setSummary(nextSummary);
      })
      .catch((err: ApiClientError) => setError(err.message || 'تعذر تحميل بيانات المستأجر.'))
      .finally(() => setLoading(false));
  }, [organizationId]);

  useEffect(() => {
    loadTenant();
  }, [loadTenant]);

  const openAction = (nextAction: LifecycleAction) => {
    if (!tenant || !ACTIONS_BY_STATUS[tenant.lifecycleStatus].includes(nextAction)) return;
    setAction(nextAction);
    setReason('');
    setActionError('');
    setNotice('');
  };

  const confirmTransition = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!tenant || !action) return;

    setActionBusy(true);
    setActionError('');
    setNotice('');
    setPendingArchiveApprovalId(null);
    try {
      if (action === 'suspend') await suspendPlatformTenant(tenant.id, reason);
      if (action === 'reactivate') await reactivatePlatformTenant(tenant.id, reason);
      if (action === 'deactivate') await deactivatePlatformTenant(tenant.id, reason);
      if (action === 'archive') {
        if (isSuperAdmin) {
          const trimmedReason = reason.trim() || null;
          const approval = await createPlatformApproval({
            action: 'tenant.archive',
            organizationId: tenant.id,
            entityType: 'organization',
            entityId: tenant.id,
            payload: { reason: trimmedReason },
            reason: trimmedReason ?? `أرشفة المؤسسة ${tenant.legalName}`,
          });
          setAction(null);
          setReason('');
          setPendingArchiveApprovalId(approval.id);
          setNotice(`تم إنشاء طلب الموافقة المزدوجة رقم #${approval.id} لأرشفة المؤسسة، وهو بانتظار اعتماد وتنفيذ مدير أعلى آخر.`);
          return;
        }
        await archivePlatformTenant(tenant.id, reason);
      }
      setAction(null);
      setReason('');
      setNotice('تم تحديث دورة حياة المستأجر بنجاح.');
      await loadTenant();
    } catch (transitionError) {
      setActionError(lifecycleActionError(transitionError));
    } finally {
      setActionBusy(false);
    }
  };

  const openEdit = () => {
    if (!tenant) return;
    setEditDraft({
      legalName: tenant.legalName || '',
      shortName: tenant.shortName || '',
      description: tenant.description || '',
      phone: tenant.phone || '',
      email: tenant.email || '',
      website: tenant.website || '',
      countryId: tenant.countryId ? String(tenant.countryId) : '',
      governorateId: tenant.governorateId ? String(tenant.governorateId) : '',
      districtId: tenant.districtId ? String(tenant.districtId) : '',
      defaultLanguage: tenant.defaultLanguage || 'ar',
      timezone: tenant.timezone || 'Asia/Aden',
      anonymousComplaintsPolicy: tenant.anonymousComplaintsPolicy || 'allowed',
    });
    setEditError('');
    setEditOpen(true);
  };

  const submitEdit = async (event: FormEvent) => {
    event.preventDefault();
    if (!tenant) return;
    setEditSaving(true);
    setEditError('');
    setNotice('');
    try {
      await updatePlatformTenant(tenant.id, {
        legalName: editDraft.legalName.trim(),
        shortName: editDraft.shortName.trim() || null,
        description: editDraft.description.trim() || null,
        phone: editDraft.phone.trim() || null,
        email: editDraft.email.trim() || null,
        website: editDraft.website.trim() || null,
        countryId: editDraft.countryId ? Number(editDraft.countryId) : null,
        governorateId: editDraft.governorateId ? Number(editDraft.governorateId) : null,
        districtId: editDraft.districtId ? Number(editDraft.districtId) : null,
        defaultLanguage: editDraft.defaultLanguage,
        timezone: editDraft.timezone.trim(),
        anonymousComplaintsPolicy: editDraft.anonymousComplaintsPolicy,
      });
      setEditOpen(false);
      setNotice('تم تحديث بيانات المؤسسة وإعداداتها الأساسية بنجاح.');
      await loadTenant();
    } catch (err) {
      setEditError((err as ApiClientError).message || 'تعذر تحديث بيانات المؤسسة.');
    } finally {
      setEditSaving(false);
    }
  };

  const openAssignAdmin = () => {
    setAdminMode('new_user');
    setAdminDraft({ userId: '', fullName: '', email: '', password: '', roleCode: 'admin' });
    setAdminError('');
    setAdminOpen(true);
    fetchMembershipUserOptions({ page: 1, limit: 50 })
      .then((res) => setUserOptions(res.data))
      .catch(() => setUserOptions([]));
  };

  const submitAssignAdmin = async (event: FormEvent) => {
    event.preventDefault();
    if (!tenant) return;
    setAdminSaving(true);
    setAdminError('');
    setNotice('');
    try {
      const assigned = await assignPlatformTenantAdmin(
        tenant.id,
        adminMode === 'new_user'
          ? {
              mode: 'new_user',
              fullName: adminDraft.fullName.trim(),
              email: adminDraft.email.trim(),
              password: adminDraft.password,
              roleCode: adminDraft.roleCode,
            }
          : {
              mode: 'existing_user',
              userId: Number(adminDraft.userId),
              roleCode: adminDraft.roleCode,
            }
      );
      setAdminOpen(false);
      setNotice(`تم تعيين «${assigned.fullName}» كمسؤول للمؤسسة بنجاح.`);
      await loadTenant();
    } catch (err) {
      setAdminError((err as ApiClientError).message || 'تعذر تعيين مسؤول المؤسسة.');
    } finally {
      setAdminSaving(false);
    }
  };

  const confirmToggleAdminStatus = async () => {
    if (!togglingAdmin) return;
    setToggleBusy(true);
    setNotice('');
    try {
      if (togglingAdmin.isActive) {
        await deactivatePlatformUser(togglingAdmin.id);
        setNotice(`تم تعطيل حساب «${togglingAdmin.fullName}» بنجاح.`);
      } else {
        await activatePlatformUser(togglingAdmin.id);
        setNotice(`تم تفعيل حساب «${togglingAdmin.fullName}» بنجاح.`);
      }
      setTogglingAdmin(null);
      await loadTenant();
    } catch (err) {
      setError((err as ApiClientError).message || 'تعذر تحديث حالة الحساب.');
      setTogglingAdmin(null);
    } finally {
      setToggleBusy(false);
    }
  };

  const backAction = (
    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
      {tenant && canManageMemberships && (
        <Link className="btn btn-outline" to={`/admin/platform/memberships-roles?organizationId=${tenant.id}`}>
          <Users size={15} aria-hidden="true" /> العضويات والأدوار
        </Link>
      )}
      {tenant && tenant.lifecycleStatus !== 'archived' && (
        <button type="button" className="btn btn-outline" onClick={openEdit}>
          <Edit3 size={15} aria-hidden="true" /> تعديل البيانات والإعدادات
        </button>
      )}
      <Link className="btn btn-outline" to="/admin/platform/tenants">العودة إلى الدليل</Link>
    </div>
  );

  if (loading) {
    return (
      <>
        <PageHeader title="تفاصيل المستأجر" actions={<Link className="btn btn-outline" to="/admin/platform/tenants">العودة إلى الدليل</Link>} />
        <DataState loading error="" empty={false} onRetry={loadTenant}>{null}</DataState>
      </>
    );
  }

  if (error || !tenant) {
    return (
      <>
        <PageHeader title="تفاصيل المستأجر" actions={<Link className="btn btn-outline" to="/admin/platform/tenants">العودة إلى الدليل</Link>} />
        <DataState loading={false} error={error || 'المستأجر غير موجود.'} empty={false} onRetry={loadTenant}>{null}</DataState>
      </>
    );
  }

  const status = statusMeta[tenant.lifecycleStatus];
  const countryName = tenant.country?.nameAr || tenant.country?.nameEn || '—';
  const governorateName = tenant.governorate?.nameAr || tenant.governorate?.nameEn || '—';
  const districtName = tenant.district?.nameAr || tenant.district?.nameEn || '—';
  const statusChangedByName = tenant.statusChangedByUser?.fullName || tenant.statusChangedByUser?.email || '—';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <PageHeader
        title={tenant.legalName}
        description="إدارة دورة الحياة والبيانات الأساسية ومسؤولي المؤسسة على مستوى المنصة فقط."
        actions={backAction}
      />

      {notice && (
        <div className="admin-success" role="status" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
          <span>{notice}</span>
          {pendingArchiveApprovalId && (
            <Link className="btn btn-outline" to="/admin/platform#approvals">
              متابعة الطلب #{pendingArchiveApprovalId}
            </Link>
          )}
        </div>
      )}

      {/* Summary KPIs */}
      {summary && (
        <div className="dv2-kpi-row">
          <div className="dv2-kpi dv2-kpi--primary">
            <span className="dv2-kpi__icon"><ShieldCheck size={18} /></span>
            <span className="dv2-kpi__body">
              <span className="dv2-kpi__value">{summary.metrics.activeAdminsCount}</span>
              <span className="dv2-kpi__label">مسؤولو المؤسسة النشطون</span>
            </span>
          </div>
          <div className="dv2-kpi dv2-kpi--success">
            <span className="dv2-kpi__icon"><Users size={18} /></span>
            <span className="dv2-kpi__body">
              <span className="dv2-kpi__value">{summary.metrics.activeMemberships}</span>
              <span className="dv2-kpi__label">العضويات النشطة</span>
              <span className="dv2-kpi__sub">من أصل {summary.metrics.totalMemberships} عضوية</span>
            </span>
          </div>
          <div className="dv2-kpi dv2-kpi--neutral">
            <span className="dv2-kpi__icon"><Building2 size={18} /></span>
            <span className="dv2-kpi__body">
              <span className="dv2-kpi__value">{summary.metrics.orgNodesCount}</span>
              <span className="dv2-kpi__label">الوحدات التنظيمية النشطة</span>
            </span>
          </div>
          <div className="dv2-kpi dv2-kpi--neutral">
            <span className="dv2-kpi__icon"><ShieldCheck size={18} /></span>
            <span className="dv2-kpi__body">
              <span className="dv2-kpi__value">{summary.metrics.customRolesCount}</span>
              <span className="dv2-kpi__label">الأدوار المخصصة</span>
            </span>
          </div>
        </div>
      )}

      {/* Lifecycle & Basic Info */}
      <section className="card">
        <div className="card__body">
          <div className="admin-detail-header">
            <div>
              <p className="admin-page-description">حالة دورة الحياة</p>
              <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
            </div>
            <div className="admin-page-actions">
              {ACTIONS_BY_STATUS[tenant.lifecycleStatus].map((nextAction) => (
                <button
                  key={nextAction}
                  className={actionClassName[nextAction]}
                  type="button"
                  onClick={() => openAction(nextAction)}
                  disabled={actionBusy}
                >
                  {actionLabel(tenant.lifecycleStatus, nextAction)}
                </button>
              ))}
            </div>
          </div>

          <dl className="admin-detail-grid">
            <div><dt>المعرّف</dt><dd>{tenant.id}</dd></div>
            <div><dt>الاسم المختصر</dt><dd>{tenant.shortName || '—'}</dd></div>
            <div><dt>المعرّف (slug)</dt><dd dir="ltr">{tenant.slug}</dd></div>
            <div><dt>الوصف</dt><dd>{tenant.description || '—'}</dd></div>
            <div><dt>الهاتف</dt><dd dir="ltr">{tenant.phone || '—'}</dd></div>
            <div><dt>البريد الإلكتروني</dt><dd dir="ltr">{tenant.email || '—'}</dd></div>
            <div><dt>الموقع الإلكتروني</dt><dd dir="ltr">{tenant.website || '—'}</dd></div>
            <div><dt>اللغة الافتراضية</dt><dd>{tenant.defaultLanguage === 'en' ? 'English' : 'العربية'}</dd></div>
            <div><dt>المنطقة الزمنية</dt><dd dir="ltr">{tenant.timezone || 'Asia/Aden'}</dd></div>
            <div><dt>الشكاوى المجهولة</dt><dd>{tenant.anonymousComplaintsPolicy === 'not_allowed' ? 'غير مسموح' : tenant.anonymousComplaintsPolicy === 'optional' ? 'اختياري' : 'مسموح'}</dd></div>
            <div><dt>الحالة الفعلية</dt><dd>{tenant.isActive ? 'مفعّلة' : 'غير مفعّلة'}</dd></div>
            <div><dt>الدولة</dt><dd>{countryName}</dd></div>
            <div><dt>المحافظة</dt><dd>{governorateName}</dd></div>
            <div><dt>المديرية</dt><dd>{districtName}</dd></div>
            <div><dt>تاريخ الإنشاء</dt><dd>{formatDateTime(tenant.createdAt)}</dd></div>
            <div><dt>آخر تحديث</dt><dd>{formatDateTime(tenant.writeDate)}</dd></div>
            <div><dt>آخر تغيير للحالة</dt><dd>{formatDateTime(tenant.statusChangedAt)}</dd></div>
            <div><dt>منفّذ تغيير الحالة</dt><dd>{statusChangedByName}</dd></div>
            <div><dt>سبب تغيير الحالة</dt><dd>{tenant.statusReason || '—'}</dd></div>
            <div><dt>تاريخ الأرشفة/الحذف</dt><dd>{formatDateTime(tenant.deletedAt)}</dd></div>
          </dl>
        </div>
      </section>

      {/* Tenant Administrators Management */}
      <section className="card">
        <div className="card__header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: '1rem' }}>مسؤولو المؤسسة</h2>
            <p className="admin-muted" style={{ margin: '2px 0 0', fontSize: '0.85rem' }}>
              تعيين مسؤولي المؤسسة وإدارة حالة حساباتهم وفق سياسات العزل وحماية آخر مسؤول نشط.
            </p>
          </div>
          {['active', 'provisioning'].includes(tenant.lifecycleStatus) && (
            <button type="button" className="btn btn-primary" onClick={openAssignAdmin}>
              <UserPlus size={15} aria-hidden="true" /> تعيين مسؤول مؤسسة
            </button>
          )}
        </div>
        <div className="card__body">
          {!summary || summary.administrators.length === 0 ? (
            <p className="admin-muted" style={{ margin: 0 }}>لا يوجد مسؤولون معيّنون لهذه المؤسسة حالياً.</p>
          ) : (
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>الاسم</th>
                    <th>البريد الإلكتروني</th>
                    <th>الأدوار</th>
                    <th>حالة الحساب</th>
                    <th>العضوية</th>
                    <th>آخر تسجيل دخول</th>
                    <th>إجراءات</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.administrators.map((admin) => (
                    <tr key={admin.id}>
                      <td><strong>{admin.fullName}</strong></td>
                      <td dir="ltr">{admin.email}</td>
                      <td>
                        <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                          {admin.roles.map((r) => (
                            <StatusBadge key={r.id} tone={r.isActive ? 'info' : 'neutral'}>{r.nameAr}</StatusBadge>
                          ))}
                        </div>
                      </td>
                      <td>
                        <StatusBadge tone={admin.isActive ? 'success' : 'danger'}>
                          {admin.isActive ? 'نشط' : 'معطّل'}
                        </StatusBadge>
                      </td>
                      <td>
                        <StatusBadge tone={admin.membershipActive ? 'success' : 'neutral'}>
                          {admin.membershipActive ? (admin.isPrimary ? 'رئيسية نشطة' : 'نشطة') : 'موقوفة'}
                        </StatusBadge>
                      </td>
                      <td>{admin.lastLoginAt ? formatDateTime(admin.lastLoginAt) : '—'}</td>
                      <td className="admin-actions">
                        {canManageUsers && (
                          <>
                            <Link className="btn btn-outline" to={`/admin/platform/users/${admin.id}`}>
                              التفاصيل
                            </Link>
                            <button
                              type="button"
                              className={admin.isActive ? 'admin-text-button danger' : 'btn btn-outline'}
                              onClick={() => setTogglingAdmin({ id: admin.id, fullName: admin.fullName, isActive: admin.isActive })}
                            >
                              {admin.isActive ? 'تعطيل الحساب' : 'تفعيل الحساب'}
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {/* Lifecycle Transition Dialog */}
      {action && (
        <FormDialog
          title={ACTION_META[action].title}
          onClose={() => { if (!actionBusy) setAction(null); }}
          onSubmit={confirmTransition}
          saving={actionBusy}
          error={actionError}
          submitLabel={ACTION_META[action].submitLabel}
        >
          <p className="admin-page-description">{ACTION_META[action].message}</p>
          <Textarea
            label="سبب التغيير (اختياري)"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            maxLength={255}
            disabled={actionBusy}
            hint="يمكن تسجيل سبب مختصر لهذا الانتقال."
          />
        </FormDialog>
      )}

      {/* Edit Basic Details & Settings Dialog */}
      {editOpen && (
        <FormDialog
          title="تعديل بيانات المؤسسة وإعداداتها الأساسية"
          onClose={() => { if (!editSaving) setEditOpen(false); }}
          onSubmit={submitEdit}
          saving={editSaving}
          error={editError}
          submitLabel="حفظ التعديلات"
        >
          <div className="admin-form-grid">
            <Input
              label="الاسم القانوني للمؤسسة"
              value={editDraft.legalName}
              onChange={(e) => setEditDraft({ ...editDraft, legalName: e.target.value })}
              required
            />
            <Input
              label="الاسم المختصر"
              value={editDraft.shortName}
              onChange={(e) => setEditDraft({ ...editDraft, shortName: e.target.value })}
            />
            <Input
              label="البريد الإلكتروني"
              type="email"
              dir="ltr"
              value={editDraft.email}
              onChange={(e) => setEditDraft({ ...editDraft, email: e.target.value })}
            />
            <Input
              label="رقم الهاتف"
              dir="ltr"
              value={editDraft.phone}
              onChange={(e) => setEditDraft({ ...editDraft, phone: e.target.value })}
            />
            <Input
              label="الموقع الإلكتروني"
              dir="ltr"
              value={editDraft.website}
              onChange={(e) => setEditDraft({ ...editDraft, website: e.target.value })}
              placeholder="https://example.org"
            />
            <Select
              label="اللغة الافتراضية"
              value={editDraft.defaultLanguage}
              onChange={(e) => setEditDraft({ ...editDraft, defaultLanguage: e.target.value as 'ar' | 'en' })}
            >
              <option value="ar">العربية</option>
              <option value="en">English</option>
            </Select>
            <Input
              label="المنطقة الزمنية"
              dir="ltr"
              value={editDraft.timezone}
              onChange={(e) => setEditDraft({ ...editDraft, timezone: e.target.value })}
            />
            <Select
              label="سياسة الشكاوى المجهولة"
              value={editDraft.anonymousComplaintsPolicy}
              onChange={(e) =>
                setEditDraft({
                  ...editDraft,
                  anonymousComplaintsPolicy: e.target.value as 'allowed' | 'not_allowed' | 'optional',
                })
              }
            >
              <option value="allowed">مسموح</option>
              <option value="optional">اختياري</option>
              <option value="not_allowed">غير مسموح</option>
            </Select>
            <div className="admin-field--full">
              <LocationSelect
                showCountry
                isRequired={false}
                countryId={editDraft.countryId}
                governorateId={editDraft.governorateId}
                districtId={editDraft.districtId}
                // Functional updates: LocationSelect fires several callbacks in one event, so
                // spreading the stale `editDraft` would let the last call overwrite the others.
                onCountryChange={(value) =>
                  setEditDraft((draft) => ({ ...draft, countryId: value, governorateId: '', districtId: '' }))
                }
                onGovernorateChange={(value) =>
                  setEditDraft((draft) => ({ ...draft, governorateId: value, districtId: '' }))
                }
                onDistrictChange={(value) =>
                  setEditDraft((draft) => ({ ...draft, districtId: value }))
                }
              />
            </div>
            <div className="admin-field--full">
              <Textarea
                label="الوصف"
                value={editDraft.description}
                onChange={(e) => setEditDraft({ ...editDraft, description: e.target.value })}
              />
            </div>
          </div>
        </FormDialog>
      )}

      {/* Assign / Create Tenant Admin Dialog */}
      {adminOpen && (
        <FormDialog
          title="تعيين مسؤول مؤسسة"
          onClose={() => { if (!adminSaving) setAdminOpen(false); }}
          onSubmit={submitAssignAdmin}
          saving={adminSaving}
          error={adminError}
          submitLabel="تعيين المسؤول"
        >
          <div className="admin-form-grid">
            <Select
              label="طريقة التعيين"
              value={adminMode}
              onChange={(e) => setAdminMode(e.target.value as 'new_user' | 'existing_user')}
            >
              <option value="new_user">إنشاء حساب مسؤول جديد</option>
              <option value="existing_user">تعيين مستخدم حالي</option>
            </Select>
            <Select
              label="الدور"
              value={adminDraft.roleCode}
              onChange={(e) =>
                setAdminDraft({ ...adminDraft, roleCode: e.target.value as 'admin' | 'tenant_owner' | 'tenant_admin' })
              }
            >
              <option value="admin">مدير النظام (admin)</option>
              <option value="tenant_owner">مالك المؤسسة (tenant_owner)</option>
              <option value="tenant_admin">مدير المؤسسة (tenant_admin)</option>
            </Select>

            {adminMode === 'new_user' ? (
              <>
                <Input
                  label="الاسم الكامل"
                  value={adminDraft.fullName}
                  onChange={(e) => setAdminDraft({ ...adminDraft, fullName: e.target.value })}
                  required
                />
                <Input
                  label="البريد الإلكتروني"
                  type="email"
                  dir="ltr"
                  value={adminDraft.email}
                  onChange={(e) => setAdminDraft({ ...adminDraft, email: e.target.value })}
                  required
                />
                <div className="admin-field--full">
                  <Input
                    label="كلمة المرور"
                    type="password"
                    dir="ltr"
                    value={adminDraft.password}
                    onChange={(e) => setAdminDraft({ ...adminDraft, password: e.target.value })}
                    required
                    minLength={8}
                  />
                </div>
              </>
            ) : (
              <div className="admin-field--full">
                <Select
                  label="اختر المستخدم"
                  value={adminDraft.userId}
                  onChange={(e) => setAdminDraft({ ...adminDraft, userId: e.target.value })}
                  required
                >
                  <option value="">— اختر مستخدماً —</option>
                  {userOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.fullName} ({opt.email})
                    </option>
                  ))}
                </Select>
              </div>
            )}
          </div>
        </FormDialog>
      )}

      {togglingAdmin && (
        <ConfirmDialog
          title={togglingAdmin.isActive ? 'تعطيل حساب المسؤول' : 'تفعيل حساب المسؤول'}
          message={
            togglingAdmin.isActive
              ? `سيتم تعطيل حساب «${togglingAdmin.fullName}» وإبطال جلساته النشطة (تُطبق سياسة حماية آخر مسؤول نشط).`
              : `سيتم إعادة تفعيل حساب «${togglingAdmin.fullName}».`
          }
          onClose={() => setTogglingAdmin(null)}
          onConfirm={confirmToggleAdminStatus}
          busy={toggleBusy}
          danger={togglingAdmin.isActive}
        />
      )}
    </div>
  );
}
