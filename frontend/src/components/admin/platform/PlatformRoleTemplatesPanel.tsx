import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Archive, CheckCircle2, History, Lock, Plus, Send, Shield } from 'lucide-react';
import type { ApiClientError } from '../../../api/axiosClient';
import {
  archivePlatformRoleTemplate,
  createPlatformApproval,
  createPlatformRoleTemplate,
  fetchMfaStatus,
  fetchPlatformDashboard,
  fetchPlatformRoleTemplates,
  fetchPlatformTenantPermissions,
  publishPlatformRoleTemplate,
  verifyMfaStepUp,
  type GovernanceApprovalMode,
  type MfaStatus,
  type PlatformPermission,
  type RoleTemplateCategory,
  type RoleTemplateRecommendedScope,
  type RoleTemplateStatus,
  type RoleTemplateUpdatePolicy,
  type StandardTenantRoleTemplate,
} from '../../../api/platformApi';
import {
  MIN_SELF_ADMIN_REASON_LENGTH,
  isSessionMfaRecent,
  resolveDefaultRoleTemplateApprovalMode,
  validateAndBuildRoleTemplateApprovalInput,
} from './roleTemplateApprovalHelpers';
import { ConfirmDialog, DataState, Dialog, FormDialog } from '../AdminUi';
import MfaSecurityDialog, { MFA_STATUS_CHANGED_EVENT } from '../MfaSecurityDialog';
import { CheckboxRow } from '../../ui/Checkbox';
import { StatusBadge, type StatusTone } from '../../ui/StatusBadge';
import FilterBar from '../../patterns/FilterBar';
import SearchInput from '../../patterns/SearchInput';
import { useAuth } from '../../../context/AuthContext';
import { formatDateTime } from '../../../utils/dateTime';

const CATEGORY_LABELS: Record<RoleTemplateCategory, string> = {
  governance: 'الحوكمة والإدارة العليا',
  operations: 'العمليات ومعالجة الشكاوى',
  supervision: 'الإشراف التنظيمي',
  oversight: 'الرقابة والتدقيق',
  reporting: 'التقارير والمؤشرات',
  general: 'عام',
};

const SCOPE_LABELS: Record<RoleTemplateRecommendedScope, string> = {
  all: 'كامل المؤسسة',
  department: 'القسم / الوحدة التنظيمية',
  assigned: 'الحالات المسندة فقط',
};

const UPDATE_POLICY_LABELS: Record<RoleTemplateUpdatePolicy, string> = {
  manual_opt_in: 'تبنّي يدوي من المؤسسة',
  auto_sync_new_tenants: 'تطبيق على المؤسسات الجديدة',
  sync_system_role: 'مزامنة الدور النظامي تلقائياً',
};

const STATUS_META: Record<RoleTemplateStatus, { label: string; tone: StatusTone }> = {
  draft: { label: 'مسودة', tone: 'warning' },
  published: { label: 'منشور', tone: 'success' },
  archived: { label: 'مؤرشف', tone: 'neutral' },
};

const TENANT_MODULE_LABELS: Record<string, string> = {
  organization: 'المؤسسة',
  reference_data: 'البيانات المرجعية',
  org_structure: 'الهيكل التنظيمي',
  users: 'المستخدمون',
  roles: 'الأدوار والصلاحيات',
  permissions: 'الصلاحيات الفردية',
  sessions: 'الجلسات والأجهزة',
  complaints: 'الشكاوى والاقتراحات',
  audit: 'سجل التدقيق',
  notifications: 'الإشعارات',
};

type TemplateDraft = {
  key: string;
  nameAr: string;
  nameEn: string;
  description: string;
  category: RoleTemplateCategory;
  recommendedScope: RoleTemplateRecommendedScope;
  updatePolicy: RoleTemplateUpdatePolicy;
  permissionIds: number[];
  changeNote: string;
};

const emptyTemplateDraft: TemplateDraft = {
  key: '',
  nameAr: '',
  nameEn: '',
  description: '',
  category: 'operations',
  recommendedScope: 'all',
  updatePolicy: 'manual_opt_in',
  permissionIds: [],
  changeNote: '',
};

export default function PlatformRoleTemplatesPanel() {
  const { user } = useAuth();
  const isSuperAdmin = Boolean(user?.isSuperAdmin && user?.isActive);

  const [templates, setTemplates] = useState<StandardTenantRoleTemplate[]>([]);
  const [tenants, setTenants] = useState<Array<{ id: number; legalName: string; slug: string; lifecycleStatus: string }>>([]);
  const [tenantPermissions, setTenantPermissions] = useState<PlatformPermission[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'' | RoleTemplateCategory>('');
  const [statusFilter, setStatusFilter] = useState<'' | RoleTemplateStatus>('');

  const [editing, setEditing] = useState<StandardTenantRoleTemplate | null | undefined>(undefined);
  const [draft, setDraft] = useState<TemplateDraft>(emptyTemplateDraft);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [activeSuperAdmins, setActiveSuperAdmins] = useState<number | null>(null);
  const [mfaStatus, setMfaStatus] = useState<MfaStatus | null>(null);
  const [governanceLoading, setGovernanceLoading] = useState(false);
  const [approvalMode, setApprovalMode] = useState<GovernanceApprovalMode>('four_eyes');
  const [selfAdminReason, setSelfAdminReason] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [mfaBusy, setMfaBusy] = useState(false);
  const [mfaError, setMfaError] = useState('');
  const [mfaNotice, setMfaNotice] = useState('');
  const [mfaSetupOpen, setMfaSetupOpen] = useState(false);

  const [publishing, setPublishing] = useState<StandardTenantRoleTemplate | null>(null);
  const [publishScope, setPublishScope] = useState<'all_tenants' | 'selected_tenants'>('all_tenants');
  const [selectedTenantIds, setSelectedTenantIds] = useState<number[]>([]);
  const [syncGlobalRole, setSyncGlobalRole] = useState(false);
  const [publishNote, setPublishNote] = useState('');
  const [publishError, setPublishError] = useState('');
  const [publishingBusy, setPublishingBusy] = useState(false);

  const [archiving, setArchiving] = useState<StandardTenantRoleTemplate | null>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);

  const [historyItem, setHistoryItem] = useState<StandardTenantRoleTemplate | null>(null);

  const load = useCallback(() => {
    if (!isSuperAdmin) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    Promise.all([
      fetchPlatformRoleTemplates(),
      fetchPlatformTenantPermissions(),
      fetchPlatformDashboard().catch(() => null),
      fetchMfaStatus().catch(() => null),
    ])
      .then(([catalog, perms, dashboard, mfa]) => {
        setTemplates(catalog.templates);
        setTenants(catalog.tenants);
        setTenantPermissions(perms);
        if (dashboard?.administrators) {
          setActiveSuperAdmins(dashboard.administrators.activeSuperAdmins);
        }
        if (mfa) {
          setMfaStatus(mfa);
        }
      })
      .catch((err: ApiClientError) => setError(err.message || 'تعذر تحميل قوالب الأدوار المعيارية.'))
      .finally(() => setLoading(false));
  }, [isSuperAdmin]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const handleMfaChanged = (event: Event) => {
      const detail = (event as CustomEvent<MfaStatus | undefined>).detail;
      if (detail) {
        setMfaStatus(detail);
        setMfaError('');
        setFormError('');
      } else {
        fetchMfaStatus().then(setMfaStatus).catch(() => {});
      }
    };
    window.addEventListener(MFA_STATUS_CHANGED_EVENT, handleMfaChanged);
    return () => window.removeEventListener(MFA_STATUS_CHANGED_EVENT, handleMfaChanged);
  }, []);

  const filteredTemplates = useMemo(() => {
    const q = search.trim().toLowerCase();
    return templates.filter((tpl) => {
      if (categoryFilter && tpl.category !== categoryFilter) return false;
      if (statusFilter && tpl.status !== statusFilter) return false;
      if (q) {
        const matches =
          tpl.nameAr.toLowerCase().includes(q)
          || (tpl.nameEn ?? '').toLowerCase().includes(q)
          || tpl.key.toLowerCase().includes(q);
        if (!matches) return false;
      }
      return true;
    });
  }, [templates, search, categoryFilter, statusFilter]);

  const permissionGroups = useMemo(() => {
    const map = new Map<string, PlatformPermission[]>();
    for (const perm of tenantPermissions) {
      const mod = perm.module || 'general';
      if (!map.has(mod)) map.set(mod, []);
      map.get(mod)!.push(perm);
    }
    return [...map.entries()].sort((a, b) =>
      (TENANT_MODULE_LABELS[a[0]] ?? a[0]).localeCompare(TENANT_MODULE_LABELS[b[0]] ?? b[0], 'ar')
    );
  }, [tenantPermissions]);

  if (!isSuperAdmin) {
    return (
      <div className="admin-notice" role="status">
        <Lock size={15} aria-hidden="true" /> إدارة قوالب الأدوار المعيارية للمؤسسات محصورة بحساب Super Admin النشط.
      </div>
    );
  }

  const openCreate = () => {
    setEditing(null);
    setDraft(emptyTemplateDraft);
    setFormError('');
  };

  const openEdit = (tpl: StandardTenantRoleTemplate) => {
    setEditing(tpl);
    setDraft({
      key: tpl.key,
      nameAr: tpl.nameAr,
      nameEn: tpl.nameEn ?? '',
      description: tpl.description ?? '',
      category: tpl.category,
      recommendedScope: tpl.recommendedScope,
      updatePolicy: tpl.updatePolicy,
      permissionIds: tpl.permissionIds,
      changeNote: '',
    });
    setFormError('');
    setSelfAdminReason('');
    setMfaCode('');
    setMfaError('');
    setMfaNotice('');
    setApprovalMode(resolveDefaultRoleTemplateApprovalMode(activeSuperAdmins));
    setGovernanceLoading(true);
    Promise.all([
      fetchPlatformDashboard().catch(() => null),
      fetchMfaStatus().catch(() => null),
    ])
      .then(([dashboard, mfa]) => {
        if (dashboard?.administrators) {
          const saCount = dashboard.administrators.activeSuperAdmins;
          setActiveSuperAdmins(saCount);
          setApprovalMode(resolveDefaultRoleTemplateApprovalMode(saCount));
        }
        if (mfa) {
          setMfaStatus(mfa);
        }
      })
      .finally(() => setGovernanceLoading(false));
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
      setFormError('');
    } catch (err) {
      setMfaError((err as ApiClientError).message || 'تعذر التحقق من رمز MFA.');
    } finally {
      setMfaBusy(false);
    }
  };

  const togglePermission = (id: number, checked: boolean) =>
    setDraft((prev) => ({
      ...prev,
      permissionIds: checked ? [...prev.permissionIds, id] : prev.permissionIds.filter((x) => x !== id),
    }));

  const toggleGroup = (group: PlatformPermission[], checked: boolean) =>
    setDraft((prev) => {
      const ids = new Set(prev.permissionIds);
      for (const perm of group) {
        if (checked) ids.add(perm.id);
        else ids.delete(perm.id);
      }
      return { ...prev, permissionIds: [...ids] };
    });

  const hasRecentMfa = isSessionMfaRecent(mfaStatus?.sessionMfaVerifiedAt);
  const isSoleSuperAdmin = activeSuperAdmins === 1;
  const isMultipleSuperAdmins = typeof activeSuperAdmins === 'number' && activeSuperAdmins > 1;
  const editSubmitValidation = editing
    ? validateAndBuildRoleTemplateApprovalInput({
        templateKey: editing.key,
        draft,
        approvalMode,
        activeSuperAdmins,
        mfaStatus,
        selfAdminReason,
      })
    : null;

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    setFormError('');
    setNotice('');
    if (!draft.nameAr.trim()) {
      setFormError('الاسم بالعربية مطلوب.');
      return;
    }
    if (editing === null && !draft.key.trim()) {
      setFormError('رمز القالب مطلوب.');
      return;
    }
    if (editing) {
      const validation = validateAndBuildRoleTemplateApprovalInput({
        templateKey: editing.key,
        draft,
        approvalMode,
        activeSuperAdmins,
        mfaStatus,
        selfAdminReason,
      });
      if (!validation.ok) {
        setFormError(validation.error);
        return;
      }
      setSaving(true);
      try {
        const approval = await createPlatformApproval({
          ...validation.input,
          action: 'role_template.update',
        });
        setNotice(
          approvalMode === 'self_administrative'
            ? `تم إنشاء طلب اعتماد إداري ذاتي (#${approval.id}) لتحديث قالب الدور «${draft.nameAr.trim()}». يمكنك الآن اعتماده وتنفيذه من لوحة المنصة مع التحقق من MFA.`
            : `تم إنشاء طلب موافقة مزدوجة (#${approval.id}) لتحديث قالب الدور «${draft.nameAr.trim()}». يتطلب التنفيذ اعتماد مدير أعلى آخر.`
        );
        setEditing(undefined);
        load();
      } catch (err) {
        setFormError((err as ApiClientError).message || 'تعذر حفظ القالب.');
      } finally {
        setSaving(false);
      }
      return;
    }
    setSaving(true);
    try {
      await createPlatformRoleTemplate({
        key: draft.key.trim(),
        nameAr: draft.nameAr.trim(),
        nameEn: draft.nameEn.trim() || null,
        description: draft.description.trim() || null,
        category: draft.category,
        recommendedScope: draft.recommendedScope,
        updatePolicy: draft.updatePolicy,
        permissionIds: draft.permissionIds,
      });
      setNotice(`تم إنشاء قالب الدور «${draft.nameAr.trim()}» كمسودة.`);
      setEditing(undefined);
      load();
    } catch (err) {
      setFormError((err as ApiClientError).message || 'تعذر حفظ القالب.');
    } finally {
      setSaving(false);
    }
  };

  const openPublish = (tpl: StandardTenantRoleTemplate) => {
    setPublishing(tpl);
    setPublishScope(tpl.publishedScope);
    setSelectedTenantIds(tpl.targetOrganizationIds);
    setSyncGlobalRole(tpl.updatePolicy === 'sync_system_role');
    setPublishNote('');
    setPublishError('');
  };

  const handlePublish = async (event: FormEvent) => {
    event.preventDefault();
    if (!publishing) return;
    setPublishError('');
    setNotice('');
    setPublishingBusy(true);
    try {
      const updated = await publishPlatformRoleTemplate(publishing.key, {
        publishedScope: publishScope,
        targetOrganizationIds: publishScope === 'selected_tenants' ? selectedTenantIds : [],
        syncGlobalRole: publishScope === 'all_tenants' && syncGlobalRole,
        changeNote: publishNote.trim() || null,
      });
      setNotice(`تم نشر القالب «${updated.nameAr}» (الإصدار v${updated.version}) بنجاح.`);
      setPublishing(null);
      load();
    } catch (err) {
      setPublishError((err as ApiClientError).message || 'تعذر نشر القالب.');
    } finally {
      setPublishingBusy(false);
    }
  };

  const handleArchive = async () => {
    if (!archiving) return;
    setArchiveBusy(true);
    setNotice('');
    try {
      await archivePlatformRoleTemplate(archiving.key);
      setNotice(`تم أرشفة القالب «${archiving.nameAr}».`);
      setArchiving(null);
      load();
    } catch (err) {
      setError((err as ApiClientError).message || 'تعذر أرشفة القالب.');
      setArchiving(null);
    } finally {
      setArchiveBusy(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '10px',
        }}
      >
        <p className="admin-muted" style={{ margin: 0 }}>
          قوالب معيارية لصلاحيات المؤسسات (بدون أي صلاحيات منصة `platform.*`). لا يمكن لـ Tenant Admin تعديل القالب المعياري الأصلي.
        </p>
        <button type="button" className="btn btn-primary" onClick={openCreate}>
          <Plus size={16} aria-hidden="true" /> إنشاء قالب معياري
        </button>
      </div>

      {notice && (
        <div className="admin-success" role="status" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <span>{notice}</span>
          <Link to="/admin/platform#approvals" className="btn btn-outline">
            مراجعة وتنفيذ طلبات الموافقة
          </Link>
        </div>
      )}

      <FilterBar
        onReset={
          search || categoryFilter || statusFilter
            ? () => {
                setSearch('');
                setCategoryFilter('');
                setStatusFilter('');
              }
            : undefined
        }
      >
        <SearchInput label="بحث" value={search} onChange={setSearch} placeholder="بحث بالاسم أو الرمز..." />
        <label className="field" style={{ minWidth: '170px' }}>
          <span>التصنيف</span>
          <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value as '' | RoleTemplateCategory)}>
            <option value="">كل التصنيفات</option>
            {(Object.keys(CATEGORY_LABELS) as RoleTemplateCategory[]).map((cat) => (
              <option key={cat} value={cat}>{CATEGORY_LABELS[cat]}</option>
            ))}
          </select>
        </label>
        <label className="field" style={{ minWidth: '140px' }}>
          <span>الحالة</span>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as '' | RoleTemplateStatus)}>
            <option value="">كل الحالات</option>
            <option value="published">منشور</option>
            <option value="draft">مسودة</option>
            <option value="archived">مؤرشف</option>
          </select>
        </label>
      </FilterBar>

      <DataState loading={loading} error={error} empty={!filteredTemplates.length} onRetry={load}>
        <div className="card admin-table-card">
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>القالب</th>
                  <th>التصنيف</th>
                  <th>النطاق المقترح</th>
                  <th>الصلاحيات</th>
                  <th>الإصدار</th>
                  <th>آلية التحديث</th>
                  <th>النشر</th>
                  <th>إجراءات</th>
                </tr>
              </thead>
              <tbody>
                {filteredTemplates.map((tpl) => {
                  const st = STATUS_META[tpl.status];
                  return (
                    <tr key={tpl.key}>
                      <td>
                        <div>
                          <strong>{tpl.nameAr}</strong>
                          {tpl.nameEn && <div dir="ltr" className="admin-muted" style={{ fontSize: '12px' }}>{tpl.nameEn}</div>}
                          <div dir="ltr" className="role-code">{tpl.key}</div>
                          {tpl.description && <small className="admin-muted">{tpl.description}</small>}
                        </div>
                      </td>
                      <td>{CATEGORY_LABELS[tpl.category] ?? tpl.category}</td>
                      <td>{SCOPE_LABELS[tpl.recommendedScope] ?? tpl.recommendedScope}</td>
                      <td>
                        <span className="role-perm-count">
                          <Shield size={13} aria-hidden="true" /> {tpl.permissions.length}
                        </span>
                      </td>
                      <td>
                        <StatusBadge tone="info">v{tpl.version}</StatusBadge>
                      </td>
                      <td>
                        <span style={{ fontSize: '12px' }}>{UPDATE_POLICY_LABELS[tpl.updatePolicy]}</span>
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                          <StatusBadge tone={st.tone}>{st.label}</StatusBadge>
                          {tpl.status === 'published' && (
                            <small className="admin-muted">
                              {tpl.publishedScope === 'all_tenants'
                                ? 'كل المؤسسات'
                                : `${tpl.targetOrganizationIds.length} مؤسسة محددة`}
                            </small>
                          )}
                        </div>
                      </td>
                      <td className="admin-actions">
                        <button
                          type="button"
                          className="btn btn-outline"
                          onClick={() => openEdit(tpl)}
                          disabled={tpl.status === 'archived'}
                          title={tpl.status === 'archived' ? 'أعد نشر القالب قبل تعديله' : 'إنشاء طلب موافقة مزدوجة لتعديل القالب'}
                        >
                          تعديل
                        </button>
                        <button type="button" className="btn btn-primary" onClick={() => openPublish(tpl)}>
                          <Send size={13} aria-hidden="true" /> نشر
                        </button>
                        <button type="button" className="btn btn-outline" onClick={() => setHistoryItem(tpl)} title="سجل الإصدارات">
                          <History size={13} aria-hidden="true" />
                        </button>
                        {tpl.status !== 'archived' && (
                          <button type="button" className="admin-text-button danger" onClick={() => setArchiving(tpl)}>
                            <Archive size={13} aria-hidden="true" /> أرشفة
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </DataState>

      {editing !== undefined && (
        <FormDialog
          title={editing ? `تعديل القالب: ${editing.nameAr} (v${editing.version})` : 'إنشاء قالب دور معياري'}
          onClose={() => setEditing(undefined)}
          onSubmit={handleSave}
          saving={saving}
          submitDisabled={Boolean(editing && (governanceLoading || !editSubmitValidation?.ok))}
          error={formError}
        >
          <div className="admin-form-grid">
            {editing && (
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
                  <Lock size={14} aria-hidden="true" style={{ verticalAlign: 'middle', marginInlineEnd: '6px' }} />
                  {isSoleSuperAdmin
                    ? 'أنت المدير الأعلى النشط الوحيد حالياً؛ لا يتوفر مراجع مستقل لنمط Four-Eyes، ويمكنك استخدام مسار الاعتماد الإداري الذاتي الاستثنائي (self_administrative) بشروط الحوكمة.'
                    : 'تحديث قالب الدور المعياري يخضع لسياسة الموافقات المحوكمة (role_template.update) ولا يُطبَّق التعديل قبل الاعتماد والتنفيذ.'}
                </div>

                <fieldset style={{ border: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <legend style={{ fontWeight: 600, marginBottom: '4px' }}>نمط الموافقة</legend>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: isSoleSuperAdmin ? 'not-allowed' : 'pointer', opacity: isSoleSuperAdmin ? 0.7 : 1 }}>
                    <input
                      type="radio"
                      name="role-template-approval-mode"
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
                      name="role-template-approval-mode"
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

                {approvalMode === 'self_administrative' && (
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
                        placeholder="اشرح مبرر التعديل الإداري الذاتي لهذا القالب (10 أحرف على الأقل)..."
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
                            <button
                              type="button"
                              className="btn btn-primary"
                              onClick={() => setMfaSetupOpen(true)}
                            >
                              تفعيل MFA الآن
                            </button>
                          </div>
                        </div>
                      ) : hasRecentMfa ? (
                        <div className="admin-success" role="status" style={{ margin: 0 }}>
                          <CheckCircle2 size={14} aria-hidden="true" style={{ verticalAlign: 'middle', marginInlineEnd: '6px' }} />
                          تم التحقق الحديث من MFA (صالح لمدة 10 دقائق).
                        </div>
                      ) : (
                        <>
                          <div style={{ fontWeight: 600 }}>
                            التحقق الحديث من MFA مطلوب قبل الإرسال (نافذة 10 دقائق):
                          </div>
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
                            <button
                              type="button"
                              className="btn btn-outline"
                              disabled={mfaBusy}
                              onClick={() => void handleVerifyMfaStepUp()}
                            >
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
                )}
              </div>
            )}
            {editing === null && (
              <label className="field">
                رمز القالب
                <input
                  dir="ltr"
                  value={draft.key}
                  onChange={(e) => setDraft({ ...draft, key: e.target.value })}
                  required
                  pattern="[a-z][a-z0-9_]+"
                  placeholder="مثال: compliance_officer"
                />
              </label>
            )}
            <label className="field">
              الاسم بالعربية
              <input value={draft.nameAr} onChange={(e) => setDraft({ ...draft, nameAr: e.target.value })} required />
            </label>
            <label className="field">
              الاسم بالإنجليزية
              <input dir="ltr" value={draft.nameEn} onChange={(e) => setDraft({ ...draft, nameEn: e.target.value })} />
            </label>
            <label className="field">
              التصنيف
              <select
                value={draft.category}
                onChange={(e) => setDraft({ ...draft, category: e.target.value as RoleTemplateCategory })}
              >
                {(Object.keys(CATEGORY_LABELS) as RoleTemplateCategory[]).map((cat) => (
                  <option key={cat} value={cat}>{CATEGORY_LABELS[cat]}</option>
                ))}
              </select>
            </label>
            <label className="field">
              النطاق المقترح
              <select
                value={draft.recommendedScope}
                onChange={(e) => setDraft({ ...draft, recommendedScope: e.target.value as RoleTemplateRecommendedScope })}
              >
                {(Object.keys(SCOPE_LABELS) as RoleTemplateRecommendedScope[]).map((sc) => (
                  <option key={sc} value={sc}>{SCOPE_LABELS[sc]}</option>
                ))}
              </select>
            </label>
            <label className="field admin-field--full">
              آلية تحديث القالب لدى المؤسسات
              <select
                value={draft.updatePolicy}
                onChange={(e) => setDraft({ ...draft, updatePolicy: e.target.value as RoleTemplateUpdatePolicy })}
              >
                {(Object.keys(UPDATE_POLICY_LABELS) as RoleTemplateUpdatePolicy[]).map((pol) => (
                  <option key={pol} value={pol}>{UPDATE_POLICY_LABELS[pol]}</option>
                ))}
              </select>
            </label>
            <label className="field admin-field--full">
              الوصف
              <textarea value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            </label>
            {editing && (
              <label className="field admin-field--full">
                ملاحظة التغيير (تُسجل في سجل الإصدارات)
                <input
                  value={draft.changeNote}
                  onChange={(e) => setDraft({ ...draft, changeNote: e.target.value })}
                  placeholder="مثال: إضافة صلاحية إدارة قواعد التصعيد"
                />
              </label>
            )}
            <fieldset className="admin-field--full role-perm-fieldset">
              <legend>صلاحيات المؤسسة المسموحة (معزولة عن صلاحيات المنصة)</legend>
              <div className="role-perm-groups">
                {permissionGroups.map(([mod, perms]) => {
                  const all = perms.every((p) => draft.permissionIds.includes(p.id));
                  return (
                    <div className="role-perm-group" key={mod}>
                      <div className="role-perm-group-head">
                        <span className="role-perm-group-title">{TENANT_MODULE_LABELS[mod] ?? mod}</span>
                        <button
                          type="button"
                          className="admin-text-button role-perm-toggle"
                          onClick={() => toggleGroup(perms, !all)}
                        >
                          {all ? 'إلغاء تحديد الكل' : 'تحديد الكل'}
                        </button>
                      </div>
                      <div className="admin-check-grid">
                        {perms.map((p) => (
                          <CheckboxRow
                            key={p.id}
                            checked={draft.permissionIds.includes(p.id)}
                            onChange={(e) => togglePermission(p.id, e.target.checked)}
                            label={
                              <span>
                                <b dir="ltr">{p.code}</b>
                                {p.descriptionAr && <small>{p.descriptionAr}</small>}
                              </span>
                            }
                          />
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </fieldset>
          </div>
        </FormDialog>
      )}

      {publishing && (
        <FormDialog
          title={`نشر القالب: ${publishing.nameAr}`}
          onClose={() => setPublishing(null)}
          onSubmit={handlePublish}
          saving={publishingBusy}
          error={publishError}
          submitLabel="تأكيد النشر"
        >
          <div className="admin-form-grid">
            <label className="field admin-field--full">
              نطاق النشر
              <select
                value={publishScope}
                onChange={(e) => setPublishScope(e.target.value as 'all_tenants' | 'selected_tenants')}
              >
                <option value="all_tenants">نشر لجميع المؤسسات</option>
                <option value="selected_tenants">نشر لمؤسسات محددة فقط</option>
              </select>
            </label>

            {publishScope === 'selected_tenants' && (
              <fieldset className="admin-field--full role-perm-fieldset">
                <legend>المؤسسات المستهدفة</legend>
                <div className="admin-check-grid">
                  {tenants.map((t) => (
                    <CheckboxRow
                      key={t.id}
                      checked={selectedTenantIds.includes(t.id)}
                      onChange={(e) =>
                        setSelectedTenantIds((prev) =>
                          e.target.checked ? [...prev, t.id] : prev.filter((x) => x !== t.id)
                        )
                      }
                      label={
                        <span>
                          <b>{t.legalName}</b> <small dir="ltr">({t.slug})</small>
                        </span>
                      }
                    />
                  ))}
                </div>
              </fieldset>
            )}

            {publishScope === 'all_tenants' && publishing.key !== 'admin' && (
              <div className="field admin-field--full">
                <CheckboxRow
                  checked={syncGlobalRole}
                  onChange={(e) => setSyncGlobalRole(e.target.checked)}
                  label="مزامنة القالب كدور نظامي محمي للقراءة لدى المؤسسات (is_system = true)"
                />
              </div>
            )}

            <label className="field admin-field--full">
              ملاحظة الإصدار
              <input
                value={publishNote}
                onChange={(e) => setPublishNote(e.target.value)}
                placeholder="سبب النشر أو التحديث..."
              />
            </label>
          </div>
        </FormDialog>
      )}

      {archiving && (
        <ConfirmDialog
          title="أرشفة قالب الدور"
          message={`سيُؤرشف القالب «${archiving.nameAr}» ولن يظهر للمؤسسات كقالب منشور جديد.`}
          onClose={() => setArchiving(null)}
          onConfirm={handleArchive}
          busy={archiveBusy}
          danger
        />
      )}

      {historyItem && (
        <Dialog title={`سجل إصدارات القالب: ${historyItem.nameAr}`} onClose={() => setHistoryItem(null)}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ padding: '10px', borderRadius: '8px', border: '1px solid var(--color-border)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <CheckCircle2 size={15} aria-hidden="true" />
                <strong>الإصدار الحالي v{historyItem.version}</strong>
                <StatusBadge tone={STATUS_META[historyItem.status].tone}>
                  {STATUS_META[historyItem.status].label}
                </StatusBadge>
              </div>
              <div className="admin-muted" style={{ fontSize: '12px', marginTop: '4px' }}>
                آخر تحديث: {formatDateTime(historyItem.updatedAt)} · عدد الصلاحيات: {historyItem.permissionCodes.length}
              </div>
            </div>

            {historyItem.versionHistory.length === 0 ? (
              <p className="admin-muted">لا توجد إصدارات سابقة مسجلة لهذا القالب.</p>
            ) : (
              historyItem.versionHistory.map((snap) => (
                <div key={snap.version} style={{ padding: '10px', borderRadius: '8px', border: '1px solid var(--color-border)' }}>
                  <strong>الإصدار v{snap.version}</strong>
                  <div className="admin-muted" style={{ fontSize: '12px' }}>
                    نُشر في: {formatDateTime(snap.publishedAt)} · الصلاحيات: {snap.permissionCodes.length}
                  </div>
                  {snap.changeNote && <div style={{ fontSize: '13px', marginTop: '4px' }}>{snap.changeNote}</div>}
                </div>
              ))
            )}
          </div>
        </Dialog>
      )}

      {mfaSetupOpen && (
        <MfaSecurityDialog
          onClose={() => setMfaSetupOpen(false)}
          onStatusChange={(next) => {
            setMfaStatus(next);
            setMfaError('');
            setFormError('');
            if (next.mfaEnabled && isSessionMfaRecent(next.sessionMfaVerifiedAt)) {
              setMfaNotice('تم تفعيل MFA وتوثيق جلستك بنجاح (صالح لمدة 10 دقائق).');
            }
          }}
        />
      )}
    </div>
  );
}
