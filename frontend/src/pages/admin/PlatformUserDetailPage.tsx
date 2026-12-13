import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type { ApiClientError } from '../../api/axiosClient';
import {
  activatePlatformUser,
  createPlatformApproval,
  deactivatePlatformUser,
  fetchAssignablePlatformRoles,
  fetchPlatformUser,
  type AssignablePlatformRole,
  type PlatformUserDetails,
} from '../../api/platformApi';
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

  const handleAssignRole = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!user) return;
    if (!selectedRoleId) {
      setAssignError('يرجى اختيار دور المنصة.');
      return;
    }
    if (!actorIsSuperAdmin) {
      setAssignError('يتطلب إسناد دور منصة إنشاء طلب موافقة مزدوجة (Four-Eyes) من مدير أعلى للمنصة.');
      return;
    }
    setAssignSaving(true);
    setAssignError('');
    setPendingApprovalId(null);
    try {
      const parsedRoleId = Number(selectedRoleId);
      const approval = await createPlatformApproval({
        action: 'platform_user.role_change',
        entityType: 'user',
        entityId: user.id,
        payload: { operation: 'assign', roleId: parsedRoleId },
        reason: `إسناد دور منصة #${parsedRoleId} للمستخدم ${user.fullName}`,
      });
      if (mountedRef.current) {
        setAssignOpen(false);
        setSelectedRoleId('');
        setPendingApprovalId(approval.id);
        setNotice(`تم إنشاء طلب الموافقة المزدوجة رقم #${approval.id} لإسناد دور المنصة، وهو بانتظار اعتماد وتنفيذ مدير أعلى آخر.`);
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
      setActionError('يتطلب إلغاء دور منصة إنشاء طلب موافقة مزدوجة (Four-Eyes) من مدير أعلى للمنصة.');
      setPendingRevoke(null);
      return;
    }
    setRevokeBusy(true);
    setActionError('');
    setPendingApprovalId(null);
    try {
      const approval = await createPlatformApproval({
        action: 'platform_user.role_change',
        entityType: 'user',
        entityId: user.id,
        payload: { operation: 'revoke', roleId: pendingRevoke.roleId },
        reason: `إلغاء دور «${pendingRevoke.roleName}» من المستخدم ${user.fullName}`,
      });
      if (mountedRef.current) {
        setPendingApprovalId(approval.id);
        setNotice(`تم إنشاء طلب الموافقة المزدوجة رقم #${approval.id} لإلغاء دور «${pendingRevoke.roleName}»، وهو بانتظار اعتماد وتنفيذ مدير أعلى آخر.`);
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
                              onClick={() => setPendingRevoke({ roleId, roleName: displayName })}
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
          submitLabel="إسناد الدور"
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
        </FormDialog>
      )}

      {pendingRevoke && (
        <ConfirmDialog
          title="إلغاء دور المنصة"
          message={`هل أنت متأكد من إلغاء دور «${pendingRevoke.roleName}» من المستخدم «${user.fullName}»؟ لن يتمكن المستخدم من استخدام الصلاحيات المرتبطة بهذا الدور.`}
          onClose={() => {
            if (!revokeBusy) setPendingRevoke(null);
          }}
          onConfirm={confirmRevokeRole}
          busy={revokeBusy}
        />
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
    </div>
  );
}
