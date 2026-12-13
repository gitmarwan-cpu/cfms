import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { ApiClientError } from '../../api/axiosClient';
import {
  addPlatformTenantMembership,
  assignPlatformTenantRole,
  changePlatformTenantRole,
  deactivatePlatformTenantMembership,
  fetchMembershipUserOptions,
  fetchPlatformTenantMemberships,
  fetchPlatformTenantOrganizationNodes,
  fetchPlatformTenantRoles,
  fetchPlatformTenants,
  setPlatformTenantPrimaryMembership,
  type PlatformTenantDirectoryItem,
  type PlatformTenantMembership,
  type PlatformTenantOrganizationNode,
  type PlatformTenantRole,
  type MembershipUserOption,
} from '../../api/platformApi';
import { ConfirmDialog, DataState, FormDialog } from '../../components/admin/AdminUi';
import DataTable, { type DataTableColumn } from '../../components/admin/ui/DataTable';
import FilterBar from '../../components/patterns/FilterBar';
import Pagination from '../../components/patterns/Pagination';
import { PageHeader } from '../../components/patterns/PageHeader';
import SearchInput from '../../components/patterns/SearchInput';
import { Input, Select } from '../../components/ui/FormField';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { useAuth } from '../../context/AuthContext';

const PAGE_LIMIT = 20;

type MembershipAction = {
  type: 'reactivate' | 'deactivate' | 'primary';
  membership: PlatformTenantMembership;
  tenantId: number;
  contextKey: string;
  tenantContextVersion: number;
};

type RoleDialogState = {
  membership: PlatformTenantMembership;
  assignmentId: number | null;
  tenantId: number;
  contextKey: string;
  tenantContextVersion: number;
};

type TenantContextSnapshot = {
  tenantId: number;
  contextKey: string;
  tenantContextVersion: number;
};

const getErrorMessage = (error: unknown, fallback: string) =>
  (error as ApiClientError)?.message || fallback;

const roleName = (role: PlatformTenantMembership['tenantRoles'][number]['role']) =>
  role.nameAr || role.nameEn || role.code;

const nodeName = (node: PlatformTenantOrganizationNode) =>
  node.shortName || node.name || node.code || String(node.id);

export default function PlatformMembershipsRolesPage() {
  const { hasPlatformPermission, protectedContextKey } = useAuth();
  const [searchParams] = useSearchParams();
  const requestedOrganizationId = (() => {
    const raw = searchParams.get('organizationId');
    if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) ? parsed : null;
  })();
  const canManageMemberships = hasPlatformPermission('platform.memberships.manage');
  const canViewTenantRoles = hasPlatformPermission('platform.users.view_tenant_roles');
  const mountedRef = useRef(true);
  const contextKeyRef = useRef(protectedContextKey);
  const selectedTenantRef = useRef<number | null>(null);
  const tenantDirectoryRequestRef = useRef(0);
  const tenantDataRequestRef = useRef(0);
  const usersRequestRef = useRef(0);
  const tenantContextVersionRef = useRef(0);
  const [tenants, setTenants] = useState<PlatformTenantDirectoryItem[]>([]);
  const [selectedTenantId, setSelectedTenantId] = useState<number | null>(null);
  const [tenantDirectoryContextKey, setTenantDirectoryContextKey] = useState<string | null>(null);
  const [tenantsLoading, setTenantsLoading] = useState(true);
  const [tenantsError, setTenantsError] = useState('');
  const [tenantPage, setTenantPage] = useState(1);
  const [tenantSearchInput, setTenantSearchInput] = useState('');
  const [tenantSearch, setTenantSearch] = useState('');
  const [tenantPagination, setTenantPagination] = useState<Awaited<ReturnType<typeof fetchPlatformTenants>>['pagination'] | null>(null);

  const [memberships, setMemberships] = useState<PlatformTenantMembership[]>([]);
  const [roles, setRoles] = useState<PlatformTenantRole[]>([]);
  const [nodes, setNodes] = useState<PlatformTenantOrganizationNode[]>([]);
  const [pagination, setPagination] = useState<Awaited<ReturnType<typeof fetchPlatformTenantMemberships>>['pagination'] | null>(null);
  const [membershipsLoading, setMembershipsLoading] = useState(false);
  const [membershipsError, setMembershipsError] = useState('');
  const [tenantRoleAssignmentsVisible, setTenantRoleAssignmentsVisible] = useState(false);
  const [tenantDataContextKey, setTenantDataContextKey] = useState<string | null>(null);
  const [loadedTenantId, setLoadedTenantId] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');

  const [users, setUsers] = useState<MembershipUserOption[]>([]);
  const [usersLoading, setUsersLoading] = useState(false);
  const [usersError, setUsersError] = useState('');
  const [usersContextKey, setUsersContextKey] = useState<string | null>(null);
  const [userPage, setUserPage] = useState(1);
  const [userSearchInput, setUserSearchInput] = useState('');
  const [userSearch, setUserSearch] = useState('');
  const [userPagination, setUserPagination] = useState<Awaited<ReturnType<typeof fetchMembershipUserOptions>>['pagination'] | null>(null);
  const [membershipDialogContext, setMembershipDialogContext] = useState<TenantContextSnapshot | null>(null);
  const [selectedUserId, setSelectedUserId] = useState('');
  const [membershipSaving, setMembershipSaving] = useState(false);
  const [membershipFormError, setMembershipFormError] = useState('');

  const [pendingAction, setPendingAction] = useState<MembershipAction | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState('');

  const [roleDialog, setRoleDialog] = useState<RoleDialogState | null>(null);
  const [roleId, setRoleId] = useState('');
  const [nodeId, setNodeId] = useState('');
  const [roleSaving, setRoleSaving] = useState(false);
  const [roleFormError, setRoleFormError] = useState('');

  contextKeyRef.current = protectedContextKey;
  selectedTenantRef.current = selectedTenantId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      tenantDirectoryRequestRef.current += 1;
      tenantDataRequestRef.current += 1;
      usersRequestRef.current += 1;
    };
  }, []);

  const isCurrentContext = (contextKey: string) =>
    mountedRef.current && contextKeyRef.current === contextKey;

  const invalidateTenantData = useCallback(() => {
    tenantContextVersionRef.current += 1;
    tenantDataRequestRef.current += 1;
    setMemberships([]);
    setRoles([]);
    setNodes([]);
    setPagination(null);
    setMembershipsError('');
    setTenantRoleAssignmentsVisible(false);
    setTenantDataContextKey(null);
    setLoadedTenantId(null);
    setMembershipDialogContext(null);
    setSelectedUserId('');
    setMembershipSaving(false);
    setPendingAction(null);
    setActionBusy(false);
    setRoleDialog(null);
    setRoleSaving(false);
    setActionError('');
    setRoleFormError('');
  }, []);

  useEffect(() => {
    invalidateTenantData();
    usersRequestRef.current += 1;
    setUsers([]);
    setUserPagination(null);
    setUsersError('');
    setUsersContextKey(null);
  }, [invalidateTenantData, protectedContextKey, selectedTenantId]);

  const loadTenants = useCallback(async () => {
    const requestId = ++tenantDirectoryRequestRef.current;
    const requestContextKey = protectedContextKey;
    setTenantsLoading(true);
    setTenantsError('');
    try {
      const response = await fetchPlatformTenants({
        page: tenantPage,
        limit: PAGE_LIMIT,
        search: tenantSearch.trim() || undefined,
      });
      if (!isCurrentContext(requestContextKey) || tenantDirectoryRequestRef.current !== requestId) return;
      setTenants(response.data);
      setTenantPagination(response.pagination);
      setTenantDirectoryContextKey(requestContextKey);
      setSelectedTenantId((current) => {
        if (current && response.data.some((tenant) => tenant.id === current)) return current;
        if (requestedOrganizationId && response.data.some((tenant) => tenant.id === requestedOrganizationId)) {
          return requestedOrganizationId;
        }
        return response.data.find((tenant) => tenant.lifecycleStatus === 'active')?.id ?? null;
      });
    } catch (error) {
      if (!isCurrentContext(requestContextKey) || tenantDirectoryRequestRef.current !== requestId) return;
      setTenantsError(getErrorMessage(error, 'تعذر تحميل قائمة المستأجرين.'));
      setTenantDirectoryContextKey(requestContextKey);
    } finally {
      if (isCurrentContext(requestContextKey) && tenantDirectoryRequestRef.current === requestId) {
        setTenantsLoading(false);
      }
    }
  }, [protectedContextKey, requestedOrganizationId, tenantPage, tenantSearch]);

  useEffect(() => {
    void loadTenants();
    return () => {
      tenantDirectoryRequestRef.current += 1;
    };
  }, [loadTenants]);

  const loadTenantData = useCallback(async () => {
    const requestTenantId = selectedTenantId;
    const requestContextKey = protectedContextKey;
    const requestId = ++tenantDataRequestRef.current;
    if (!requestTenantId) {
      if (isCurrentContext(requestContextKey) && tenantDataRequestRef.current === requestId) {
        setMembershipsLoading(false);
      }
      return;
    }

    setMembershipsLoading(true);
    setMembershipsError('');
    setMemberships([]);
    setRoles([]);
    setNodes([]);
    setTenantRoleAssignmentsVisible(false);
    try {
      const membershipResponse = await fetchPlatformTenantMemberships(requestTenantId, {
        page,
        limit: PAGE_LIMIT,
        search: search.trim() || undefined,
      });
      const managementReferences = canManageMemberships && canViewTenantRoles
        ? await Promise.all([
            fetchPlatformTenantRoles(requestTenantId),
            fetchPlatformTenantOrganizationNodes(requestTenantId),
          ])
        : null;
      if (!isCurrentContext(requestContextKey)
        || tenantDataRequestRef.current !== requestId
        || selectedTenantRef.current !== requestTenantId) return;
      setMemberships(membershipResponse.data);
      setPagination(membershipResponse.pagination);
      setTenantRoleAssignmentsVisible(membershipResponse.tenantRoleAssignmentsVisible);
      setRoles(managementReferences?.[0] ?? []);
      setNodes(managementReferences?.[1] ?? []);
      setLoadedTenantId(requestTenantId);
      setTenantDataContextKey(requestContextKey);
    } catch (error) {
      if (!isCurrentContext(requestContextKey)
        || tenantDataRequestRef.current !== requestId
        || selectedTenantRef.current !== requestTenantId) return;
      setMembershipsError(getErrorMessage(error, 'تعذر تحميل بيانات عضويات المستأجر.'));
      setLoadedTenantId(requestTenantId);
      setTenantDataContextKey(requestContextKey);
    } finally {
      if (isCurrentContext(requestContextKey)
        && tenantDataRequestRef.current === requestId
        && selectedTenantRef.current === requestTenantId) {
        setMembershipsLoading(false);
      }
    }
  }, [canManageMemberships, canViewTenantRoles, page, protectedContextKey, search, selectedTenantId]);

  useEffect(() => {
    void loadTenantData();
    return () => {
      tenantDataRequestRef.current += 1;
    };
  }, [loadTenantData]);

  const selectedTenant = useMemo(
    () => tenants.find((tenant) => tenant.id === selectedTenantId) ?? null,
    [selectedTenantId, tenants]
  );

  const loadUsers = useCallback(async () => {
    const requestId = ++usersRequestRef.current;
    const requestContextKey = protectedContextKey;
    setUsersLoading(true);
    setUsersError('');
    try {
      const response = await fetchMembershipUserOptions({
        page: userPage,
        limit: PAGE_LIMIT,
        search: userSearch.trim() || undefined,
      });
      if (!isCurrentContext(requestContextKey) || usersRequestRef.current !== requestId) return;
      setUsers(response.data);
      setUserPagination(response.pagination);
      setUsersContextKey(requestContextKey);
    } catch (error) {
      if (!isCurrentContext(requestContextKey) || usersRequestRef.current !== requestId) return;
      setUsersError(getErrorMessage(error, 'تعذر تحميل المستخدمين لإضافة العضوية.'));
      setUsersContextKey(requestContextKey);
    } finally {
      if (isCurrentContext(requestContextKey) && usersRequestRef.current === requestId) {
        setUsersLoading(false);
      }
    }
  }, [protectedContextKey, userPage, userSearch]);

  useEffect(() => {
    if (!membershipDialogContext) return;
    void loadUsers();
    return () => {
      usersRequestRef.current += 1;
    };
  }, [loadUsers, membershipDialogContext]);

  const availableUsers = useMemo(() => {
    const activeMembershipUserIds = new Set(
      memberships.filter((membership) => membership.isActive).map((membership) => membership.userId)
    );
    return users.filter((user) => !activeMembershipUserIds.has(user.id));
  }, [memberships, users]);

  const tenantDataIsCurrent = tenantDataContextKey === protectedContextKey
    && loadedTenantId === selectedTenantId;
  const usersAreCurrent = usersContextKey === protectedContextKey;
  const tenantDirectoryIsCurrent = tenantDirectoryContextKey === protectedContextKey;
  const canUseTenantData = (tenantId: number) =>
    tenantDataIsCurrent
    && selectedTenantRef.current === tenantId
    && contextKeyRef.current === protectedContextKey;

  const isCurrentTenantOperation = (
    tenantId: number,
    contextKey: string,
    tenantContextVersion: number
  ) =>
    mountedRef.current
    && contextKeyRef.current === contextKey
    && selectedTenantRef.current === tenantId
    && tenantContextVersionRef.current === tenantContextVersion;

  const openMembershipDialog = () => {
    if (!selectedTenantId || !tenantDataIsCurrent) return;
    setMembershipFormError('');
    setUsersError('');
    setSelectedUserId('');
    setUserPage(1);
    setUserSearchInput('');
    setUserSearch('');
    setMembershipDialogContext({
      tenantId: selectedTenantId,
      contextKey: protectedContextKey,
      tenantContextVersion: tenantContextVersionRef.current,
    });
  };

  const submitMembership = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const dialogContext = membershipDialogContext;
    const tenantId = dialogContext?.tenantId;
    const userId = Number(selectedUserId);
    if (!dialogContext || !tenantId || !selectedUserId) {
      setMembershipFormError('اختر مستخدماً لإضافة العضوية أو إعادة تفعيلها.');
      return;
    }
    if (!isCurrentTenantOperation(
      dialogContext.tenantId,
      dialogContext.contextKey,
      dialogContext.tenantContextVersion
    ) || !canUseTenantData(tenantId) || !usersAreCurrent || !availableUsers.some((user) => user.id === userId)) {
      setMembershipFormError('تغيّر سياق المستأجر أو المستخدم. أعد فتح العملية من البيانات الحالية.');
      return;
    }
    const operationContextKey = protectedContextKey;
    const operationTenantContextVersion = tenantContextVersionRef.current;
    setMembershipSaving(true);
    setMembershipFormError('');
    try {
      await addPlatformTenantMembership(tenantId, userId);
      if (!isCurrentTenantOperation(tenantId, operationContextKey, operationTenantContextVersion)) return;
      setMembershipDialogContext(null);
      void loadTenantData();
    } catch (error) {
      if (!isCurrentTenantOperation(tenantId, operationContextKey, operationTenantContextVersion)) return;
      setMembershipFormError(getErrorMessage(error, 'تعذر إضافة العضوية أو إعادة تفعيلها.'));
    } finally {
      if (isCurrentTenantOperation(tenantId, operationContextKey, operationTenantContextVersion)) setMembershipSaving(false);
    }
  };

  const confirmMembershipAction = async () => {
    if (!pendingAction) return;
    const { tenantId, membership, contextKey, tenantContextVersion } = pendingAction;
    const membershipIsCurrent = memberships.some((entry) => entry.id === membership.id && entry.userId === membership.userId);
    if (!isCurrentTenantOperation(tenantId, contextKey, tenantContextVersion) || !membershipIsCurrent) {
      setPendingAction(null);
      setActionError('تغيّر سياق المستأجر أو العضوية. أعد تنفيذ العملية من البيانات الحالية.');
      return;
    }
    const operationContextKey = protectedContextKey;
    const operationTenantContextVersion = tenantContextVersionRef.current;
    if (!isCurrentTenantOperation(tenantId, operationContextKey, operationTenantContextVersion)) {
      setPendingAction(null);
      setActionError('تغيّر سياق المستأجر أو العضوية. أعد تنفيذ العملية من البيانات الحالية.');
      return;
    }
    setActionBusy(true);
    setActionError('');
    try {
      if (pendingAction.type === 'reactivate') {
        await addPlatformTenantMembership(tenantId, membership.userId);
      } else if (pendingAction.type === 'deactivate') {
        await deactivatePlatformTenantMembership(tenantId, membership.userId);
      } else {
        await setPlatformTenantPrimaryMembership(tenantId, membership.userId);
      }
      if (!isCurrentTenantOperation(tenantId, operationContextKey, operationTenantContextVersion)) return;
      setPendingAction(null);
      void loadTenantData();
    } catch (error) {
      if (!isCurrentTenantOperation(tenantId, operationContextKey, operationTenantContextVersion)) return;
      setActionError(getErrorMessage(error, 'تعذر تنفيذ عملية العضوية.'));
    } finally {
      if (isCurrentTenantOperation(tenantId, operationContextKey, operationTenantContextVersion)) setActionBusy(false);
    }
  };

  const openRoleDialog = (membership: PlatformTenantMembership, assignment?: PlatformTenantMembership['tenantRoles'][number]) => {
    if (!selectedTenantId || !canManageMemberships || !tenantRoleAssignmentsVisible || !canUseTenantData(selectedTenantId)) return;
    setRoleDialog({
      membership,
      assignmentId: assignment?.id ?? null,
      tenantId: selectedTenantId,
      contextKey: protectedContextKey,
      tenantContextVersion: tenantContextVersionRef.current,
    });
    setRoleId(assignment ? String(assignment.roleId) : '');
    setNodeId(assignment?.organizationNodeId ? String(assignment.organizationNodeId) : '');
    setRoleFormError('');
  };

  const submitRole = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!roleDialog || !roleId) {
      setRoleFormError('اختر دوراً tenant-scoped قبل الحفظ.');
      return;
    }
    const { tenantId, membership, assignmentId, contextKey, tenantContextVersion } = roleDialog;
    const selectedRoleId = Number(roleId);
    const selectedNodeId = nodeId ? Number(nodeId) : null;
    const currentMembership = memberships.find((entry) => entry.id === membership.id && entry.userId === membership.userId);
    const membershipIsCurrent = currentMembership !== undefined;
    const roleIsCurrent = roles.some((role) => role.id === selectedRoleId);
    const nodeIsCurrent = selectedNodeId === null || nodes.some((node) => node.id === selectedNodeId);
    const assignmentIsCurrent = assignmentId === null
      || currentMembership?.tenantRoles.some((assignment) => assignment.id === assignmentId);
    if (!isCurrentTenantOperation(tenantId, contextKey, tenantContextVersion)
      || !membershipIsCurrent
      || !assignmentIsCurrent
      || !roleIsCurrent
      || !nodeIsCurrent) {
      setRoleDialog(null);
      setRoleFormError('تغيّر سياق المستأجر أو بيانات الدور. أعد تنفيذ العملية من البيانات الحالية.');
      return;
    }
    const operationContextKey = protectedContextKey;
    const operationTenantContextVersion = tenantContextVersionRef.current;
    if (!isCurrentTenantOperation(tenantId, operationContextKey, operationTenantContextVersion)) {
      setRoleFormError('تغيّر سياق المستأجر. أعد فتح العملية من البيانات الحالية.');
      return;
    }
    setRoleSaving(true);
    setRoleFormError('');
    const input = {
      roleId: selectedRoleId,
      organizationNodeId: selectedNodeId,
    };
    try {
      if (assignmentId) {
        await changePlatformTenantRole(tenantId, membership.userId, assignmentId, input);
      } else {
        await assignPlatformTenantRole(tenantId, membership.userId, input);
      }
      if (!isCurrentTenantOperation(tenantId, operationContextKey, operationTenantContextVersion)) return;
      setRoleDialog(null);
      void loadTenantData();
    } catch (error) {
      if (!isCurrentTenantOperation(tenantId, operationContextKey, operationTenantContextVersion)) return;
      setRoleFormError(getErrorMessage(error, 'تعذر إسناد الدور أو تغييره.'));
    } finally {
      if (isCurrentTenantOperation(tenantId, operationContextKey, operationTenantContextVersion)) setRoleSaving(false);
    }
  };

  const columns = useMemo<DataTableColumn<PlatformTenantMembership>[]>(() => [
    {
      key: 'user',
      header: 'المستخدم',
      render: (membership) => <><strong>{membership.user.fullName}</strong><br /><span dir="ltr">{membership.user.email}</span></>,
    },
    {
      key: 'accountStatus',
      header: 'الحساب',
      render: (membership) => <StatusBadge tone={membership.user.isActive ? 'success' : 'neutral'}>{membership.user.isActive ? 'نشط' : 'معطّل'}</StatusBadge>,
    },
    {
      key: 'membershipStatus',
      header: 'العضوية',
      render: (membership) => <><StatusBadge tone={membership.isActive ? 'success' : 'neutral'}>{membership.isActive ? 'نشطة' : 'معطّلة'}</StatusBadge>{membership.isPrimary && <span className="status-badge status-badge--info">أساسية</span>}</>,
    },
    {
      key: 'roles',
      header: 'الأدوار والوحدات',
      render: (membership) => !tenantRoleAssignmentsVisible ? (
        <span className="muted">لا تملك صلاحية عرض تعيينات الأدوار.</span>
      ) : membership.tenantRoles.length === 0 ? (
        <span className="muted">لا يوجد دور</span>
      ) : (
        <div className="admin-actions">
          {membership.tenantRoles.map((assignment) => (
            <button key={assignment.id} className="btn btn-outline" type="button" disabled={!membership.isActive || !canManageMemberships} onClick={() => openRoleDialog(membership, assignment)}>
              {roleName(assignment.role)}{assignment.organizationNode ? ` — ${assignment.organizationNode.shortName || assignment.organizationNode.legalName}` : ''}
              {' '}<StatusBadge tone={assignment.assignmentState === 'active' ? 'success' : 'warning'}>{assignment.assignmentState === 'active' ? 'نشط' : 'الدور غير مفعّل'}</StatusBadge>
            </button>
          ))}
        </div>
      ),
    },
  ], [canManageMemberships, selectedTenantId, tenantDataIsCurrent, tenantRoleAssignmentsVisible]);

  const renderActions = (membership: PlatformTenantMembership) => (
    <div className="admin-actions">
      {membership.isActive ? (
        <>
          {tenantRoleAssignmentsVisible && <button className="btn btn-outline" type="button" onClick={() => openRoleDialog(membership)}>إسناد دور</button>}
          {!membership.isPrimary && <button className="btn btn-outline" type="button" onClick={() => { if (selectedTenantId && tenantDataIsCurrent) { setActionError(''); setPendingAction({ type: 'primary', membership, tenantId: selectedTenantId, contextKey: protectedContextKey, tenantContextVersion: tenantContextVersionRef.current }); } }}>تعيين كأساسية</button>}
          <button className="btn admin-btn-danger" type="button" onClick={() => { if (selectedTenantId && tenantDataIsCurrent) { setActionError(''); setPendingAction({ type: 'deactivate', membership, tenantId: selectedTenantId, contextKey: protectedContextKey, tenantContextVersion: tenantContextVersionRef.current }); } }}>تعطيل</button>
        </>
      ) : (
        <button className="btn btn-outline" type="button" onClick={() => { if (selectedTenantId && tenantDataIsCurrent) { setActionError(''); setPendingAction({ type: 'reactivate', membership, tenantId: selectedTenantId, contextKey: protectedContextKey, tenantContextVersion: tenantContextVersionRef.current }); } }}>إعادة تفعيل</button>
      )}
    </div>
  );

  const hasSelectedActiveTenant = tenantDirectoryIsCurrent && selectedTenant?.lifecycleStatus === 'active';

  return (
    <div>
      <PageHeader
        title="عضويات وأدوار المستأجرين"
        description={canManageMemberships ? 'إدارة عضويات المستخدمين على مستوى المنصة. تظهر تعيينات الأدوار فقط لمن يملك صلاحيتها المستقلة.' : 'عرض تعيينات أدوار المستأجرين المصرح بها فقط.'}
        actions={canManageMemberships ? <button className="btn btn-primary" type="button" disabled={!hasSelectedActiveTenant || !tenantDataIsCurrent} onClick={openMembershipDialog}>إضافة أو إعادة تفعيل عضوية</button> : undefined}
      />

      <DataState
        loading={tenantsLoading || !tenantDirectoryIsCurrent}
        error={tenantDirectoryIsCurrent ? tenantsError : ''}
        empty={tenantDirectoryIsCurrent && !tenantsLoading && !tenantsError && tenants.length === 0}
        onRetry={loadTenants}
      >
        <div className="card" style={{ marginBottom: '16px' }}>
          <FilterBar onReset={tenantSearchInput || tenantSearch ? () => { setTenantSearchInput(''); setTenantSearch(''); setTenantPage(1); } : undefined}>
            <SearchInput label="بحث عن مستأجر" value={tenantSearchInput} onChange={setTenantSearchInput} onSubmit={() => { setTenantPage(1); setTenantSearch(tenantSearchInput); }} placeholder="الاسم القانوني أو الاسم المختصر أو المعرّف…" />
          </FilterBar>
          <div className="admin-form-grid">
            <Select label="المستأجر" value={selectedTenantId ? String(selectedTenantId) : ''} onChange={(event) => {
              const nextTenantId = event.target.value ? Number(event.target.value) : null;
              selectedTenantRef.current = nextTenantId;
              invalidateTenantData();
              setSelectedTenantId(nextTenantId);
              setPage(1);
              setSearch('');
              setSearchInput('');
            }}>
              <option value="">اختر مستأجراً نشطاً</option>
              {tenants.map((tenant) => (
                <option key={tenant.id} value={tenant.id} disabled={tenant.lifecycleStatus !== 'active'}>
                  {tenant.legalName} — {tenant.lifecycleStatus}
                </option>
              ))}
            </Select>
          </div>
          {tenantPagination && <Pagination page={tenantPagination.page} totalPages={tenantPagination.totalPages} total={tenantPagination.total} onPageChange={setTenantPage} />}
          {selectedTenant && !hasSelectedActiveTenant && <p className="ds-hint">عمليات العضوية والأدوار متاحة فقط للمستأجر النشط.</p>}
        </div>
      </DataState>

      {selectedTenantId && hasSelectedActiveTenant && (
        <>
          <FilterBar onReset={searchInput || search ? () => { setSearchInput(''); setSearch(''); setPage(1); } : undefined}>
            <SearchInput label="بحث في العضويات" value={searchInput} onChange={setSearchInput} onSubmit={() => { setPage(1); setSearch(searchInput); }} placeholder="الاسم أو البريد الإلكتروني…" />
          </FilterBar>
          <DataTable
            columns={columns}
            data={tenantDataIsCurrent ? memberships : []}
            rowKey={(membership) => membership.id}
            loading={membershipsLoading || !tenantDataIsCurrent}
            error={tenantDataIsCurrent ? membershipsError : ''}
            onRetry={loadTenantData}
            pagination={pagination && pagination.totalPages > 1 ? { page: pagination.page, totalPages: pagination.totalPages, onPageChange: setPage } : null}
            rowActions={canManageMemberships ? renderActions : undefined}
            actionsHeader={canManageMemberships ? 'إجراءات' : undefined}
          />
        </>
      )}

      {actionError && <div className="alert alert-danger" role="alert" style={{ marginTop: '16px' }}>{actionError}</div>}

      {membershipDialogContext && isCurrentTenantOperation(
        membershipDialogContext.tenantId,
        membershipDialogContext.contextKey,
        membershipDialogContext.tenantContextVersion
      ) && (
        <FormDialog title="إضافة أو إعادة تفعيل عضوية" onClose={() => setMembershipDialogContext(null)} onSubmit={submitMembership} saving={membershipSaving} error={membershipFormError} submitLabel="حفظ العضوية">
          <div className="admin-form-grid">
            <Input
              label="بحث عن مستخدم"
              value={userSearchInput}
              onChange={(event) => setUserSearchInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  setUserPage(1);
                  setUserSearch(userSearchInput);
                }
              }}
              placeholder="الاسم أو البريد الإلكتروني…"
            />
            <button className="btn btn-outline" type="button" onClick={() => { setUserPage(1); setUserSearch(userSearchInput); }}>بحث</button>
          </div>
          {usersLoading || !usersAreCurrent ? <p>جارٍ تحميل خيارات المستخدمين…</p> : usersError ? <div className="alert alert-danger" role="alert">{usersError}</div> : (
            <>
              <Select label="المستخدم" value={selectedUserId} onChange={(event) => setSelectedUserId(event.target.value)} required>
                <option value="">اختر مستخدماً</option>
                {availableUsers.map((user) => {
                  const existing = memberships.find((membership) => membership.userId === user.id);
                  return <option key={user.id} value={user.id}>{user.fullName} — {user.email}{existing && !existing.isActive ? ' (ستتم إعادة التفعيل)' : ''}</option>;
                })}
              </Select>
              {userPagination && <Pagination page={userPagination.page} totalPages={userPagination.totalPages} total={userPagination.total} onPageChange={setUserPage} />}
            </>
          )}
          {usersAreCurrent && !usersLoading && !usersError && availableUsers.length === 0 && <p className="ds-hint">لا يوجد مستخدم متاح للإضافة أو إعادة التفعيل في القائمة الحالية.</p>}
        </FormDialog>
      )}

      {roleDialog && isCurrentTenantOperation(
        roleDialog.tenantId,
        roleDialog.contextKey,
        roleDialog.tenantContextVersion
      ) && (
        <FormDialog title={roleDialog.assignmentId ? 'تغيير الدور tenant-scoped' : 'إسناد دور tenant-scoped'} onClose={() => setRoleDialog(null)} onSubmit={submitRole} saving={roleSaving} error={roleFormError} submitLabel="حفظ الدور">
          <div className="admin-form-grid">
            <Select label="الدور" value={roleId} onChange={(event) => setRoleId(event.target.value)} required>
              <option value="">اختر دوراً</option>
              {roles.map((role) => <option key={role.id} value={role.id}>{role.nameAr || role.nameEn || role.code}</option>)}
            </Select>
            <Select label="الوحدة التنظيمية (اختياري)" value={nodeId} onChange={(event) => setNodeId(event.target.value)}>
              <option value="">على مستوى المستأجر</option>
              {nodes.map((node) => <option key={node.id} value={node.id}>{nodeName(node)}</option>)}
            </Select>
          </div>
        </FormDialog>
      )}

      {pendingAction && isCurrentTenantOperation(
        pendingAction.tenantId,
        pendingAction.contextKey,
        pendingAction.tenantContextVersion
      ) && (
        <ConfirmDialog
          title={pendingAction.type === 'primary' ? 'تعيين العضوية الأساسية' : pendingAction.type === 'deactivate' ? 'تعطيل العضوية' : 'إعادة تفعيل العضوية'}
          message={pendingAction.type === 'primary' ? `هل تريد تعيين عضوية ${pendingAction.membership.user.fullName} كعضوية أساسية؟` : pendingAction.type === 'deactivate' ? `هل تريد تعطيل عضوية ${pendingAction.membership.user.fullName}؟ قد تمنع قواعد آخر مدير تنفيذ العملية.` : `هل تريد إعادة تفعيل عضوية ${pendingAction.membership.user.fullName}؟`}
          onClose={() => setPendingAction(null)}
          onConfirm={confirmMembershipAction}
          busy={actionBusy}
        />
      )}
    </div>
  );
}
