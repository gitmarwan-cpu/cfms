import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { applyRoleTemplate, createRole, deleteRole, fetchPermissions, fetchRoles, fetchRoleTemplates, updateRole, type Permission, type Role, type RoleTemplate } from '../../api/adminApi';
import type { ApiClientError } from '../../api/axiosClient';
import { ConfirmDialog, DataState, FormDialog } from '../../components/admin/AdminUi';
import { PageHeader } from '../../components/patterns/PageHeader';
import { useAuth } from '../../context/AuthContext';
import { Building2, Globe, Lock, Plus } from 'lucide-react';
import { CheckboxRow } from '../../components/ui/Checkbox';

type Draft = { code: string; nameAr: string; nameEn: string; description: string; isActive: boolean; permissionIds: number[] };
const empty: Draft = { code: '', nameAr: '', nameEn: '', description: '', isActive: true, permissionIds: [] };

// Human-readable Arabic labels for the permission modules returned by the API.
const MODULE_LABELS: Record<string, string> = {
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
const moduleLabel = (module?: string | null) => MODULE_LABELS[module ?? ''] || module || 'عام';

export default function RolesPage() {
  const { hasPermission, currentOrganizationId } = useAuth();
  const canManage = currentOrganizationId !== null && currentOrganizationId !== undefined
    && hasPermission('roles.manage', currentOrganizationId);
  const canCreate = canManage || (currentOrganizationId !== null && currentOrganizationId !== undefined
    && hasPermission('roles.create', currentOrganizationId));
  const canUpdate = canManage || (currentOrganizationId !== null && currentOrganizationId !== undefined
    && hasPermission('roles.update', currentOrganizationId));
  const canDelete = canManage || (currentOrganizationId !== null && currentOrganizationId !== undefined
    && hasPermission('roles.delete', currentOrganizationId));
  const [roles, setRoles] = useState<Role[]>([]);
  const [templates, setTemplates] = useState<RoleTemplate[]>([]);
  const [permissions, setPermissions] = useState<Permission[]>([]);
  const [showTemplates, setShowTemplates] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Role | null | undefined>();
  const [sourceTemplateKey, setSourceTemplateKey] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Role | null>(null);
  const [draft, setDraft] = useState<Draft>(empty);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');

  const load = () => {
    setLoading(true);
    setError('');
    Promise.all([fetchRoles(), fetchPermissions(), fetchRoleTemplates().catch(() => [] as RoleTemplate[])])
      .then(([nextRoles, nextPermissions, nextTemplates]) => {
        setRoles(nextRoles);
        setPermissions(nextPermissions);
        setTemplates(nextTemplates);
      })
      .catch((e: ApiClientError) => setError(e.message))
      .finally(() => setLoading(false));
  };
  useEffect(load, []);

  // Group the flat permission list by its module so the form is navigable
  // instead of a wall of unrelated checkboxes.
  const groups = useMemo(() => {
    const map = new Map<string, Permission[]>();
    for (const p of permissions) {
      const key = p.module ?? 'general';
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(p);
    }
    return [...map.entries()].sort((a, b) => moduleLabel(a[0]).localeCompare(moduleLabel(b[0]), 'ar'));
  }, [permissions]);

  const openFromTemplate = (tpl: RoleTemplate) => {
    const allowedPermissionIds = new Set(permissions.map((p) => p.id));
    setSourceTemplateKey(tpl.key);
    setEditing(null);
    setFormError('');
    setDraft({
      code: `${tpl.key}_custom`,
      nameAr: `${tpl.nameAr} (مخصص)`,
      nameEn: tpl.nameEn ? `${tpl.nameEn} Custom` : '',
      description: tpl.description || '',
      isActive: true,
      permissionIds: tpl.permissionIds.filter((id) => allowedPermissionIds.has(id)),
    });
  };

  const open = (role?: Role) => {
    if (role && (role.isSystem || role.organizationId === null)) return;
    setSourceTemplateKey(null);
    setEditing(role ?? null);
    setFormError('');
    setDraft(role
      ? { code: role.code, nameAr: role.nameAr, nameEn: role.nameEn || '', description: role.description || '', isActive: role.isActive, permissionIds: role.permissions.map((p) => p.id) }
      : empty);
  };

  const togglePermission = (id: number, checked: boolean) => {
    setDraft({ ...draft, permissionIds: checked ? [...draft.permissionIds, id] : draft.permissionIds.filter((x) => x !== id) });
  };

  const toggleGroup = (group: Permission[], checked: boolean) => {
    const ids = new Set(draft.permissionIds);
    for (const p of group) { if (checked) ids.add(p.id); else ids.delete(p.id); }
    setDraft({ ...draft, permissionIds: [...ids] });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setFormError('');
    if (!draft.nameAr.trim() || (!editing && !draft.code.trim())) {
      setFormError('الاسم والرمز مطلوبان.');
      return;
    }
    setSaving(true);
    try {
      if (editing) {
        await updateRole(editing.id, { nameAr: draft.nameAr, nameEn: draft.nameEn || null, description: draft.description || null, isActive: draft.isActive, permissionIds: draft.permissionIds });
      } else if (sourceTemplateKey) {
        await applyRoleTemplate(sourceTemplateKey, { code: draft.code, nameAr: draft.nameAr, nameEn: draft.nameEn || null, description: draft.description || null, permissionIds: draft.permissionIds });
      } else {
        await createRole({ code: draft.code, nameAr: draft.nameAr, nameEn: draft.nameEn || null, description: draft.description || null, permissionIds: draft.permissionIds });
      }
      setEditing(undefined);
      setSourceTemplateKey(null);
      load();
    } catch (e) {
      setFormError((e as ApiClientError).message);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    try {
      await deleteRole(deleting.id);
      setDeleting(null);
      load();
    } catch (e) {
      setError((e as ApiClientError).message);
      setDeleting(null);
    }
  };

  return (
    <>
      <PageHeader
        title="الأدوار والصلاحيات"
        description="إدارة أدوار المؤسسة وتحديد الصلاحيات المرتبطة بها لكل وحدة عمل."
        actions={
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {canCreate && templates.length > 0 && (
              <button type="button" className="btn btn-outline" onClick={() => setShowTemplates((v) => !v)}>
                {showTemplates ? 'إخفاء القوالب المعيارية' : `القوالب المعيارية (${templates.length})`}
              </button>
            )}
            {canCreate && (
              <button className="btn btn-primary" onClick={() => open()}>
                <Plus size={16} aria-hidden="true" /> إضافة دور مخصص
              </button>
            )}
          </div>
        }
      />
      {showTemplates && templates.length > 0 && (
        <section className="card" style={{ marginBottom: '16px' }}>
          <div className="card__header">
            <h2 style={{ margin: 0, fontSize: '1rem' }}>قوالب الأدوار المعيارية المنشورة (للقراءة والاعتماد كدور مخصص)</h2>
          </div>
          <div className="card__body">
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>القالب</th>
                    <th>الإصدار</th>
                    <th>النطاق المقترح</th>
                    <th>الصلاحيات</th>
                    {canCreate && <th>إجراء</th>}
                  </tr>
                </thead>
                <tbody>
                  {templates.map((tpl) => (
                    <tr key={tpl.key}>
                      <td>
                        <strong>{tpl.nameAr}</strong>
                        {tpl.nameEn && <div dir="ltr" className="admin-muted" style={{ fontSize: '12px' }}>{tpl.nameEn}</div>}
                        <div dir="ltr" className="role-code">{tpl.key}</div>
                        {tpl.description && <small className="admin-muted">{tpl.description}</small>}
                      </td>
                      <td><StatusBadge tone="info">v{tpl.version ?? 1}</StatusBadge></td>
                      <td>{tpl.recommendedScope === 'all' ? 'كامل المؤسسة' : tpl.recommendedScope === 'department' ? 'القسم' : 'المسندة فقط'}</td>
                      <td>{tpl.permissions.length}</td>
                      {canCreate && (
                        <td>
                          <button type="button" className="btn btn-outline" onClick={() => openFromTemplate(tpl)}>
                            اعتماد كدور مخصص
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      )}
      <DataState loading={loading} error={error} empty={!roles.length} onRetry={load}>
        <div className="card admin-table-card">
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>الدور</th>
                  <th>الرمز</th>
                  <th>الصلاحيات</th>
                  <th>النطاق</th>
                  <th>الحالة</th>
                  {(canUpdate || canDelete) && <th>إجراءات</th>}
                </tr>
              </thead>
              <tbody>
                {roles.map((role) => (
                  <tr key={role.id}>
                    <td>
                      <span className="role-name">
                        <strong>{role.nameAr}</strong>
                        {role.isSystem && (
                          <span className="role-badge role-badge--system" title="دور نظامي محمي لا يمكن حذفه">
                            <Lock size={12} aria-hidden="true" /> نظامي
                          </span>
                        )}
                      </span>
                      {role.description && <small className="admin-muted role-desc">{role.description}</small>}
                    </td>
                    <td className="role-code" dir="ltr">{role.code}</td>
                    <td><span className="role-perm-count">{role.permissions.length}</span></td>
                    <td>
                      <span className="role-scope">
                        {role.isSystem ? <Globe size={13} aria-hidden="true" /> : <Building2 size={13} aria-hidden="true" />}
                        {role.isSystem ? 'عام' : 'المؤسسة'}
                      </span>
                    </td>
                    <td><StatusBadge tone={role.isActive ? 'success' : 'neutral'}>{role.isActive ? 'نشط' : 'معطّل'}</StatusBadge></td>
                    {(canUpdate || canDelete) && (
                      <td className="admin-actions">
                        {role.isSystem || role.organizationId === null ? (
                          <span className="admin-muted" style={{ fontSize: '12px' }}>
                            <Lock size={12} aria-hidden="true" /> محمي (للقراءة فقط)
                          </span>
                        ) : (
                          <>
                            {canUpdate && <button className="btn btn-outline" onClick={() => open(role)}>تعديل</button>}
                            {canDelete && (
                              <button className="admin-text-button danger" onClick={() => setDeleting(role)}>حذف</button>
                            )}
                          </>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </DataState>

      {editing !== undefined && (editing ? canUpdate : canCreate) && (
        <FormDialog
          title={editing ? 'تعديل الدور' : 'إضافة دور'}
          onClose={() => setEditing(undefined)}
          onSubmit={submit}
          saving={saving}
          error={formError}
        >
          <div className="admin-form-grid">
            {!editing && (
              <label className="field">
                الرمز
                <input dir="ltr" value={draft.code} onChange={(e) => setDraft({ ...draft, code: e.target.value })} required pattern="[a-z0-9_]+" />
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
            <label className="field admin-field--full">
              الوصف
              <textarea value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            </label>
            <label className="field admin-field--full">
              <span>الحالة</span>
              <CheckboxRow
                label="نشط"
                checked={draft.isActive}
                onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })}
              />
            </label>
            <fieldset className="admin-field--full role-perm-fieldset">
              <legend>الصلاحيات</legend>
              <div className="role-perm-groups">
                {groups.map(([moduleKey, perms]) => {
                  const all = perms.every((p) => draft.permissionIds.includes(p.id));
                  return (
                    <div className="role-perm-group" key={moduleKey}>
                      <div className="role-perm-group-head">
                        <span className="role-perm-group-title">{moduleLabel(moduleKey)}</span>
                        <button type="button" className="admin-text-button role-perm-toggle" onClick={() => toggleGroup(perms, !all)}>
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

      {deleting && canDelete && (
        <ConfirmDialog
          title="حذف الدور"
          message={`سيُحذف الدور «${deleting.nameAr}» نهائياً إذا لم يكن مستخدماً.`}
          onClose={() => setDeleting(null)}
          onConfirm={remove}
        />
      )}
    </>
  );
}