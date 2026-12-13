import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { StatusBadge } from '../../components/ui/StatusBadge';
import {
  createPlatformApproval,
  fetchPlatformRoles,
  fetchPlatformPermissions,
  createPlatformRole,
  updatePlatformRole,
  type PlatformRole,
  type PlatformPermission,
  type CreatePlatformRoleInput,
  type UpdatePlatformRoleInput,
} from '../../api/platformApi';
import type { ApiClientError } from '../../api/axiosClient';
import { ConfirmDialog, DataState, FormDialog } from '../../components/admin/AdminUi';
import { PageHeader } from '../../components/patterns/PageHeader';
import { CheckboxRow } from '../../components/ui/Checkbox';
import { useAuth } from '../../context/AuthContext';
import PlatformRoleTemplatesPanel from '../../components/admin/platform/PlatformRoleTemplatesPanel';
import { Lock, Plus, Shield } from 'lucide-react';

// Human-readable Arabic label for the platform scope value.
const SCOPE_LABELS: Record<string, string> = {
  platform: 'منصة',
};
const scopeLabel = (scope: string) => SCOPE_LABELS[scope] ?? scope;

// Human-readable Arabic labels for platform permission module names.
const PLATFORM_MODULE_LABELS: Record<string, string> = {
  platform: 'المنصة',
};
const platformModuleLabel = (module: string) =>
  PLATFORM_MODULE_LABELS[module] ?? module ?? 'عام';

type Draft = {
  code: string;
  nameAr: string;
  nameEn: string;
  description: string;
  isActive: boolean;
  permissionIds: number[];
};

const emptyDraft: Draft = {
  code: '',
  nameAr: '',
  nameEn: '',
  description: '',
  isActive: true,
  permissionIds: [],
};

function roleToDraft(role: PlatformRole): Draft {
  return {
    code: role.code,
    nameAr: role.nameAr,
    nameEn: role.nameEn ?? '',
    description: role.description ?? '',
    isActive: role.isActive,
    permissionIds: role.permissions.map((p) => p.id),
  };
}

export default function PlatformRolesPage() {
  const { user } = useAuth();
  const isSuperAdmin = Boolean(user?.isSuperAdmin);
  const [activeTab, setActiveTab] = useState<'templates' | 'platform_roles'>(
    isSuperAdmin ? 'templates' : 'platform_roles'
  );
  const [roles, setRoles] = useState<PlatformRole[]>([]);
  const [permissions, setPermissions] = useState<PlatformPermission[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // editing === undefined  → dialog closed
  // editing === null       → creating a new role
  // editing === PlatformRole → editing existing role
  const [editing, setEditing] = useState<PlatformRole | null | undefined>(undefined);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');

  // Confirm toggle-activation dialog
  const [toggling, setToggling] = useState<PlatformRole | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [pendingApprovalId, setPendingApprovalId] = useState<number | null>(null);

  const load = () => {
    setLoading(true);
    setError('');
    Promise.all([fetchPlatformRoles(), fetchPlatformPermissions()])
      .then(([nextRoles, nextPermissions]) => {
        setRoles(nextRoles);
        setPermissions(nextPermissions);
      })
      .catch((e: ApiClientError) => setError(e.message))
      .finally(() => setLoading(false));
  };
  useEffect(load, []);

  // Group platform permissions by module for the form UI.
  const permGroups = useMemo(() => {
    const map = new Map<string, PlatformPermission[]>();
    for (const p of permissions) {
      const key = p.module ?? 'platform';
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(p);
    }
    return [...map.entries()].sort((a, b) =>
      platformModuleLabel(a[0]).localeCompare(platformModuleLabel(b[0]), 'ar')
    );
  }, [permissions]);

  const openCreate = () => {
    setEditing(null);
    setDraft(emptyDraft);
    setFormError('');
  };

  const openEdit = (role: PlatformRole) => {
    setEditing(role);
    setDraft(roleToDraft(role));
    setFormError('');
  };

  const closeDialog = () => setEditing(undefined);

  const togglePermission = (id: number, checked: boolean) =>
    setDraft((prev) => ({
      ...prev,
      permissionIds: checked
        ? [...prev.permissionIds, id]
        : prev.permissionIds.filter((x) => x !== id),
    }));

  const toggleGroup = (group: PlatformPermission[], checked: boolean) =>
    setDraft((prev) => {
      const ids = new Set(prev.permissionIds);
      for (const p of group) {
        if (checked) ids.add(p.id);
        else ids.delete(p.id);
      }
      return { ...prev, permissionIds: [...ids] };
    });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setFormError('');
    if (!draft.nameAr.trim()) {
      setFormError('الاسم بالعربية مطلوب.');
      return;
    }
    if (editing === null && !draft.code.trim()) {
      setFormError('الرمز مطلوب عند إنشاء دور جديد.');
      return;
    }
    setSaving(true);
    setNotice('');
    setPendingApprovalId(null);
    try {
      if (editing) {
        const originalPermIds = [...editing.permissions.map((p) => p.id)].sort((a, b) => a - b);
        const nextPermIds = [...draft.permissionIds].sort((a, b) => a - b);
        const permissionsChanged = !editing.isSystem && JSON.stringify(originalPermIds) !== JSON.stringify(nextPermIds);
        const statusChanged = !editing.isSystem && draft.isActive !== editing.isActive;

        if (permissionsChanged || statusChanged) {
          const approvalPayload: UpdatePlatformRoleInput = {
            nameAr: draft.nameAr,
            nameEn: draft.nameEn || null,
            description: draft.description || null,
            ...(statusChanged ? { isActive: draft.isActive } : {}),
            ...(permissionsChanged ? { permissionIds: draft.permissionIds } : {}),
          };
          const approval = await createPlatformApproval({
            action: 'platform_role.update',
            entityType: 'role',
            entityId: editing.id,
            payload: approvalPayload,
            reason: `تحديث صلاحيات/حالة دور المنصة «${editing.nameAr}»`,
          });
          setPendingApprovalId(approval.id);
          setNotice(`تم إنشاء طلب الموافقة المزدوجة رقم #${approval.id} لتحديث دور المنصة «${editing.nameAr}»، وهو بانتظار اعتماد وتنفيذ مدير أعلى آخر.`);
        } else {
          const payload: UpdatePlatformRoleInput = {
            nameAr: draft.nameAr,
            nameEn: draft.nameEn || null,
            description: draft.description || null,
          };
          await updatePlatformRole(editing.id, payload);
          setNotice(`تم تحديث بيانات دور المنصة «${draft.nameAr}» بنجاح.`);
        }
      } else {
        // Creating new
        const payload: CreatePlatformRoleInput = {
          code: draft.code,
          nameAr: draft.nameAr,
          nameEn: draft.nameEn || null,
          description: draft.description || null,
          permissionIds: draft.permissionIds,
        };
        await createPlatformRole(payload);
        setNotice(`تم إنشاء دور المنصة «${draft.nameAr}» بنجاح.`);
      }
      closeDialog();
      load();
    } catch (e) {
      setFormError((e as ApiClientError).message);
    } finally {
      setSaving(false);
    }
  };

  // Sensitive active-status changes require Four-Eyes approval.
  const confirmToggle = async () => {
    if (!toggling) return;
    setToggleBusy(true);
    setNotice('');
    setPendingApprovalId(null);
    try {
      const approval = await createPlatformApproval({
        action: 'platform_role.update',
        entityType: 'role',
        entityId: toggling.id,
        payload: { isActive: !toggling.isActive },
        reason: `${toggling.isActive ? 'تعطيل' : 'تفعيل'} دور المنصة «${toggling.nameAr}»`,
      });
      setPendingApprovalId(approval.id);
      setNotice(`تم إنشاء طلب الموافقة المزدوجة رقم #${approval.id} لتغيير حالة دور «${toggling.nameAr}»، وهو بانتظار اعتماد وتنفيذ مدير أعلى آخر.`);
      setToggling(null);
    } catch (e) {
      setError((e as ApiClientError).message);
      setToggling(null);
    } finally {
      setToggleBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title="أدوار المنصة وقوالب المؤسسات المعيارية"
        description="فصل تام بين أدوار المنصة (platform.*) وبين قوالب الأدوار المعيارية الخاصة بالمؤسسات."
        actions={
          isSuperAdmin && activeTab === 'platform_roles' ? (
            <button className="btn btn-primary" onClick={openCreate} type="button">
              <Plus size={16} aria-hidden="true" /> إضافة دور منصة
            </button>
          ) : undefined
        }
      />

      <div style={{ display: 'flex', gap: '8px', marginBottom: '14px', flexWrap: 'wrap' }} role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'templates'}
          className={activeTab === 'templates' ? 'btn btn-primary' : 'btn btn-outline'}
          onClick={() => setActiveTab('templates')}
        >
          قوالب أدوار المؤسسات المعيارية
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'platform_roles'}
          className={activeTab === 'platform_roles' ? 'btn btn-primary' : 'btn btn-outline'}
          onClick={() => setActiveTab('platform_roles')}
        >
          أدوار المنصة (System / Platform Roles)
        </button>
      </div>

      {activeTab === 'templates' ? (
        <PlatformRoleTemplatesPanel />
      ) : (
        <>
          {notice && (
            <div className="admin-success" role="status" style={{ marginBottom: '1rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
              <span>{notice}</span>
              {pendingApprovalId && (
                <Link className="btn btn-outline" to="/admin/platform#approvals">
                  متابعة الطلب #{pendingApprovalId}
                </Link>
              )}
            </div>
          )}
          {!isSuperAdmin && (
            <div className="admin-notice" role="status" style={{ marginBottom: '1rem' }}>
              عرض للقراءة فقط: إنشاء أدوار المنصة أو تعديل صلاحياتها محصور بالمدير الأعلى النشط للمنصة.
            </div>
          )}

          <DataState loading={loading} error={error} empty={!roles.length} onRetry={load}>
        <div className="card admin-table-card">
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>الدور</th>
                  <th>الرمز</th>
                  <th>النطاق</th>
                  <th>الصلاحيات</th>
                  <th>الحالة</th>
                  <th>إجراءات</th>
                </tr>
              </thead>
              <tbody>
                {roles.map((role) => (
                  <tr key={role.id}>
                    <td>
                      <span className="role-name">
                        <strong>{role.nameAr}</strong>
                        {role.isSystem && (
                          <span
                            className="role-badge role-badge--system"
                            title="دور نظامي محمي — لا يمكن تعطيله أو تعديل صلاحياته"
                          >
                            <Lock size={12} aria-hidden="true" /> نظامي
                          </span>
                        )}
                      </span>
                      {role.description && (
                        <small className="admin-muted role-desc">{role.description}</small>
                      )}
                    </td>
                    <td className="role-code" dir="ltr">
                      {role.code}
                    </td>
                    <td>
                      <span className="role-scope">{scopeLabel(role.scope)}</span>
                    </td>
                    <td>
                      <span className="role-perm-count">
                        <Shield size={13} aria-hidden="true" />
                        {role.permissions.length}
                      </span>
                    </td>
                    <td>
                      <StatusBadge tone={role.isActive ? 'success' : 'neutral'}>
                        {role.isActive ? 'نشط' : 'معطّل'}
                      </StatusBadge>
                    </td>
                    <td className="admin-actions">
                      {isSuperAdmin ? (
                        <>
                          <button
                            className="btn btn-outline"
                            type="button"
                            onClick={() => openEdit(role)}
                          >
                            تعديل
                          </button>
                          {/* Deactivation/activation — blocked for system roles */}
                          {!role.isSystem && (
                            <button
                              className={
                                role.isActive
                                  ? 'admin-text-button danger'
                                  : 'admin-text-button'
                              }
                              type="button"
                              onClick={() => setToggling(role)}
                            >
                              {role.isActive ? 'تعطيل' : 'تفعيل'}
                            </button>
                          )}
                        </>
                      ) : (
                        <span className="admin-muted">للقراءة فقط</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </DataState>
        </>
      )}

      {/* ── Create / Edit dialog ──────────────────────────────────────── */}
      {editing !== undefined && (
        <FormDialog
          title={editing ? `تعديل الدور: ${editing.nameAr}` : 'إضافة دور منصة'}
          onClose={closeDialog}
          onSubmit={submit}
          saving={saving}
          error={formError}
        >
          <div className="admin-form-grid">
            {/* Code — only on create; not editable after creation */}
            {editing === null && (
              <label className="field">
                الرمز
                <input
                  dir="ltr"
                  value={draft.code}
                  onChange={(e) => setDraft({ ...draft, code: e.target.value })}
                  required
                  pattern="[a-z0-9_]+"
                  placeholder="مثال: platform_viewer"
                />
              </label>
            )}

            <label className="field">
              الاسم بالعربية
              <input
                value={draft.nameAr}
                onChange={(e) => setDraft({ ...draft, nameAr: e.target.value })}
                required
              />
            </label>

            <label className="field">
              الاسم بالإنجليزية
              <input
                dir="ltr"
                value={draft.nameEn}
                onChange={(e) => setDraft({ ...draft, nameEn: e.target.value })}
              />
            </label>

            <label className="field admin-field--full">
              الوصف
              <textarea
                value={draft.description}
                onChange={(e) => setDraft({ ...draft, description: e.target.value })}
              />
            </label>

            {/* Active toggle — hidden for system roles (backend forbids deactivation) */}
            {editing && !editing.isSystem && (
              <label className="field admin-field--full">
                <span>الحالة</span>
                <CheckboxRow
                  label="نشط"
                  checked={draft.isActive}
                  onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })}
                />
              </label>
            )}

            {/* Permission selector — hidden for system roles (backend forbids modification) */}
            {!(editing && editing.isSystem) && (
              <fieldset className="admin-field--full role-perm-fieldset">
                <legend>صلاحيات المنصة</legend>
                {permGroups.length === 0 ? (
                  <p className="admin-muted">لا توجد صلاحيات متاحة.</p>
                ) : (
                  <div className="role-perm-groups">
                    {permGroups.map(([moduleKey, perms]) => {
                      const allSelected = perms.every((p) =>
                        draft.permissionIds.includes(p.id)
                      );
                      return (
                        <div className="role-perm-group" key={moduleKey}>
                          <div className="role-perm-group-head">
                            <span className="role-perm-group-title">
                              {platformModuleLabel(moduleKey)}
                            </span>
                            <button
                              type="button"
                              className="admin-text-button role-perm-toggle"
                              onClick={() => toggleGroup(perms, !allSelected)}
                            >
                              {allSelected ? 'إلغاء تحديد الكل' : 'تحديد الكل'}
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
                )}
              </fieldset>
            )}

            {/* Read-only notice for system roles */}
            {editing && editing.isSystem && (
              <div className="admin-field--full">
                <p className="admin-muted" role="note">
                  <Lock size={13} aria-hidden="true" /> الأدوار النظامية محمية — لا يمكن تعديل
                  صلاحياتها أو تعطيلها. يمكنك فقط تعديل الاسم والوصف.
                </p>
              </div>
            )}
          </div>
        </FormDialog>
      )}

      {/* ── Activate / Deactivate confirm ─────────────────────────────── */}
      {toggling && (
        <ConfirmDialog
          title={toggling.isActive ? 'تعطيل الدور' : 'تفعيل الدور'}
          message={
            toggling.isActive
              ? `سيُعطَّل الدور «${toggling.nameAr}». لن يتمكن مستخدمو هذا الدور من ممارسة صلاحياته حتى إعادة تفعيله.`
              : `سيُعاد تفعيل الدور «${toggling.nameAr}».`
          }
          onClose={() => setToggling(null)}
          onConfirm={confirmToggle}
          busy={toggleBusy}
        />
      )}
    </>
  );
}
