import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { ApiClientError } from '../../api/axiosClient';
import {
  fetchAssignablePlatformRoles,
  fetchPlatformUsers,
  provisionPlatformUser,
  type AssignablePlatformRole,
  type PlatformUserListItem,
} from '../../api/platformApi';
import { DataState, Dialog } from '../../components/admin/AdminUi';
import { PageHeader } from '../../components/patterns/PageHeader';
import Pagination from '../../components/patterns/Pagination';
import SearchInput from '../../components/patterns/SearchInput';
import FilterBar from '../../components/patterns/FilterBar';
import { Input, Select } from '../../components/ui/FormField';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { formatDate } from '../../utils/dateTime';

type ActiveFilter = 'all' | 'active' | 'inactive';

const PAGE_LIMIT = 20;
interface ProvisionPlatformUserDraft {
  fullName: string;
  email: string;
  password: string;
  roleId: string;
}

const emptyDraft: ProvisionPlatformUserDraft = { fullName: '', email: '', password: '', roleId: '' };

export default function PlatformUsersPage() {
  const [users, setUsers] = useState<PlatformUserListItem[]>([]);
  const [pagination, setPagination] = useState<PlatformUserListResponse['pagination'] | null>(null);
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [activeFilter, setActiveFilter] = useState<ActiveFilter>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [draft, setDraft] = useState<ProvisionPlatformUserDraft>(emptyDraft);
  const [assignableRoles, setAssignableRoles] = useState<AssignablePlatformRole[]>([]);
  const [rolesLoading, setRolesLoading] = useState(false);
  const [rolesError, setRolesError] = useState('');
  const [notice, setNotice] = useState('');

  const loadUsers = useCallback(() => {
    setLoading(true);
    setError('');
    fetchPlatformUsers({
      page,
      limit: PAGE_LIMIT,
      search: search.trim() || undefined,
      isActive: activeFilter === 'all' ? undefined : activeFilter === 'active' ? 'true' : 'false',
    })
      .then((response) => {
        setUsers(response.data);
        setPagination(response.pagination);
      })
      .catch((err: ApiClientError) => setError(err.message || 'تعذر تحميل مستخدمي المنصة.'))
      .finally(() => setLoading(false));
  }, [activeFilter, page, search]);

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  const loadAssignableRoles = () => {
    setRolesLoading(true);
    setRolesError('');
    fetchAssignablePlatformRoles()
      .then(setAssignableRoles)
      .catch((err: ApiClientError) => setRolesError(err.message || 'تعذر تحميل أدوار المنصة المتاحة.'))
      .finally(() => setRolesLoading(false));
  };

  const openCreate = () => {
    setDraft(emptyDraft);
    setFormError('');
    setAssignableRoles([]);
    setCreateOpen(true);
    loadAssignableRoles();
  };

  const submitCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError('');

    if (rolesLoading) {
      setFormError('يرجى انتظار تحميل أدوار المنصة المتاحة.');
      return;
    }
    if (rolesError) {
      setFormError('تعذر تحميل الأدوار المطلوبة لإنشاء المستخدم. أعد المحاولة.');
      return;
    }
    if (assignableRoles.length === 0) {
      setFormError('لا توجد أدوار منصة قابلة للإسناد حالياً.');
      return;
    }
    if (!draft.fullName.trim() || !draft.email.trim() || !draft.password || !draft.roleId) {
      setFormError('يرجى استكمال جميع الحقول المطلوبة، بما فيها دور المنصة.');
      return;
    }

    setSaving(true);
    try {
      const provisioned = await provisionPlatformUser({
        fullName: draft.fullName.trim(),
        email: draft.email.trim(),
        password: draft.password,
        roleId: Number(draft.roleId),
      });
      setCreateOpen(false);
      setDraft(emptyDraft);
      const roleName = provisioned.platformRole.role.nameAr || provisioned.platformRole.role.nameEn || provisioned.platformRole.role.code;
      setNotice(`تم إنشاء حساب المستخدم وإسناد دور المنصة «${roleName}» بنجاح.`);
      loadUsers();
    } catch (err) {
      setFormError((err as ApiClientError).message || 'تعذر إنشاء المستخدم.');
    } finally {
      setSaving(false);
    }
  };

  const resetFilters = () => {
    setSearchInput('');
    setSearch('');
    setActiveFilter('all');
    setPage(1);
  };

  const hasFilters = searchInput !== '' || activeFilter !== 'all';
  const canSubmitProvision = !saving && !rolesLoading && !rolesError && assignableRoles.length > 0 && draft.roleId !== '';

  return (
    <div>
      <PageHeader
        title="مستخدمو المنصة"
        description="إدارة حسابات المستخدمين على مستوى المنصة دون إدارة عضويات أو أدوار المستأجرين."
        actions={<button className="btn btn-primary" type="button" onClick={openCreate}>إضافة مستخدم</button>}
      />

      {notice && <div className="admin-success" role="status" style={{ marginBottom: '16px' }}>{notice}</div>}

      <FilterBar onReset={hasFilters ? resetFilters : undefined}>
        <SearchInput
          label="بحث عن مستخدم"
          value={searchInput}
          onChange={setSearchInput}
          onSubmit={() => { setPage(1); setSearch(searchInput); }}
          placeholder="الاسم أو البريد الإلكتروني…"
        />
        <label className="ds-field">
          <span className="ds-label">الحالة</span>
          <select
            className="ds-select"
            value={activeFilter}
            onChange={(event) => { setActiveFilter(event.target.value as ActiveFilter); setPage(1); }}
          >
            <option value="all">الكل</option>
            <option value="active">نشط</option>
            <option value="inactive">معطّل</option>
          </select>
        </label>
      </FilterBar>

      <DataState loading={loading} error={error} empty={!loading && !error && users.length === 0} onRetry={loadUsers}>
        <div className="card admin-table-card">
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>الاسم</th>
                  <th>البريد الإلكتروني</th>
                  <th>الحالة</th>
                  <th>العضويات</th>
                  <th>تاريخ الإنشاء</th>
                  <th aria-label="إجراء" />
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.id}>
                    <td>
                      <strong>{user.fullName}</strong>
                      {user.isSuperAdmin && (
                        <>
                          {' '}
                          <StatusBadge tone="info">مدير أعلى</StatusBadge>
                        </>
                      )}
                    </td>
                    <td dir="ltr">{user.email}</td>
                    <td><StatusBadge tone={user.isActive ? 'success' : 'neutral'}>{user.isActive ? 'نشط' : 'معطّل'}</StatusBadge></td>
                    <td>{user.activeMembershipCount} نشطة / {user.membershipCount} إجمالاً</td>
                    <td>{formatDate(user.createDate)}</td>
                    <td className="admin-actions">
                      <Link className="btn btn-outline" to={`/admin/platform/users/${user.id}`}>عرض</Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {pagination && <Pagination page={pagination.page} totalPages={pagination.totalPages} total={pagination.total} onPageChange={setPage} />}
        </div>
      </DataState>

      {createOpen && (
        <Dialog
          title="إضافة مستخدم منصة"
          onClose={() => setCreateOpen(false)}
          describedBy={formError ? 'platform-user-provision-form-error' : rolesError ? 'platform-user-provision-roles-error' : undefined}
        >
          <form className="admin-dialog__form" onSubmit={submitCreate}>
            {formError && <div id="platform-user-provision-form-error" className="alert alert-danger" role="alert">{formError}</div>}
            <div className="admin-form-grid">
              <Input label="الاسم الكامل" value={draft.fullName} onChange={(event) => setDraft({ ...draft, fullName: event.target.value })} required autoComplete="name" />
              <Input label="البريد الإلكتروني" type="email" dir="ltr" value={draft.email} onChange={(event) => setDraft({ ...draft, email: event.target.value })} required autoComplete="email" />
              <Input label="كلمة المرور" type="password" dir="ltr" value={draft.password} onChange={(event) => setDraft({ ...draft, password: event.target.value })} required minLength={8} autoComplete="new-password" hint="ثمانية أحرف على الأقل وتتضمن رقماً." />
              <Select
                label="دور المنصة"
                value={draft.roleId}
                onChange={(event) => setDraft({ ...draft, roleId: event.target.value })}
                required
                disabled={rolesLoading || Boolean(rolesError) || assignableRoles.length === 0}
                hint={rolesLoading ? 'جارٍ تحميل الأدوار المتاحة…' : undefined}
              >
                <option value="">
                  {rolesLoading ? 'جارٍ تحميل الأدوار…' : 'اختر دوراً للمنصة'}
                </option>
                {assignableRoles.map((role) => (
                  <option key={role.id} value={role.id}>
                    {role.nameAr || role.nameEn || `الدور ${role.id}`}
                  </option>
                ))}
              </Select>
              {rolesError && (
                <div id="platform-user-provision-roles-error" className="alert alert-danger" role="alert">
                  <p>{rolesError}</p>
                  <button className="btn btn-outline" type="button" onClick={loadAssignableRoles} disabled={rolesLoading}>إعادة تحميل الأدوار</button>
                </div>
              )}
              {!rolesLoading && !rolesError && assignableRoles.length === 0 && (
                <p className="ds-hint" role="status">لا توجد أدوار منصة قابلة للإسناد حالياً. لا يمكن إنشاء مستخدم من هذه الشاشة حتى يتوفر دور مؤهل.</p>
              )}
            </div>
            <footer>
              <button className="btn btn-outline" type="button" onClick={() => setCreateOpen(false)} disabled={saving}>إلغاء</button>
              <button className="btn btn-primary" type="submit" disabled={!canSubmitProvision}>{saving ? 'جارٍ الحفظ…' : 'إنشاء المستخدم'}</button>
            </footer>
          </form>
        </Dialog>
      )}
    </div>
  );
}

type PlatformUserListResponse = Awaited<ReturnType<typeof fetchPlatformUsers>>;
