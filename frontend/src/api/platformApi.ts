import axiosClient from './axiosClient';

export interface PlatformUserListParams {
  page?: number;
  limit?: number;
  search?: string;
  isActive?: 'true' | 'false';
}

export interface PrimaryOrganizationNodeSummary {
  id: number;
  legalName: string;
  code: string | null;
}

export interface PlatformUser {
  id: number;
  fullName: string;
  email: string;
  isActive: boolean;
  isSuperAdmin?: boolean;
  createDate: string | null;
  writeDate: string | null;
  createUid: number | null;
  writeUid: number | null;
  defaultOrganizationId: number | null;
  primaryOrganizationNodeId: number | null;
  primaryOrganizationNode?: PrimaryOrganizationNodeSummary | null;
}

export interface PlatformUserListItem extends PlatformUser {
  membershipCount: number;
  activeMembershipCount: number;
}

export interface PlatformUserListResponse {
  data: PlatformUserListItem[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export interface MembershipUserOption {
  id: number;
  fullName: string;
  email: string;
}

export interface MembershipUserOptionsParams {
  page?: number;
  limit?: number;
  search?: string;
}

export interface MembershipUserOptionsResponse {
  data: MembershipUserOption[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export interface PlatformRoleSummary {
  roleId: number;
  assignmentState: 'active' | 'role_inactive';
  role: {
    code: string;
    nameAr: string | null;
    nameEn: string | null;
    name_ar?: string | null;
    name_en?: string | null;
    scope: string;
    is_active: boolean;
  };
}

export interface PlatformUserDetails extends PlatformUser {
  membershipDetailsVisible: boolean;
  tenantRoleAssignmentsVisible: boolean;
  memberships: Array<{
    id: number;
    organizationId: number;
    isPrimary: boolean;
    isActive: boolean;
    organization: {
      id: number;
      legal_name: string;
      slug: string;
      lifecycle_status: string;
    };
  }>;
  tenantRoles: Array<{
    id: number;
    roleId: number;
    organizationId: number;
    organizationNodeId: number | null;
    assignmentState: 'active' | 'role_inactive';
    role: {
      code: string;
      nameAr: string | null;
      nameEn: string | null;
      scope: string;
      is_active: boolean;
    };
  }>;
  platformRoles: PlatformRoleSummary[];
}

export interface CreatePlatformUserInput {
  fullName: string;
  email: string;
  password: string;
}

/** Limited role representation returned by GET /platform/users/assignable-roles. */
export interface AssignablePlatformRole {
  id: number;
  nameAr: string;
  nameEn: string | null;
  description: string | null;
}

/** Required payload for atomically provisioning a platform user and role. */
export interface ProvisionPlatformUserInput extends CreatePlatformUserInput {
  roleId: number;
}

export interface PlatformRoleAssignment {
  id: number;
  userId: number;
  roleId: number;
  createDate: string | null;
  writeDate: string | null;
  role: {
    id: number;
    code: string;
    nameAr: string | null;
    nameEn: string | null;
    scope: 'platform';
    organizationId: null;
    isActive: boolean;
  };
}

/** Response data returned by POST /platform/users/provision. */
export interface ProvisionedPlatformUser {
  user: PlatformUser;
  platformRole: PlatformRoleAssignment;
}

export interface TenantProvisioningInput {
  legalName: string;
  slug: string;
  shortName: string | null;
  description: string | null;
  countryId: number | null;
  governorateId: number | null;
  districtId: number | null;
  email: string | null;
  website: string | null;
  initialAdmin: {
    fullName: string;
    email: string;
    password: string;
  };
}

export interface ProvisionedTenant {
  organization: {
    id: number;
    legalName: string;
    slug: string;
    lifecycleStatus: string;
    statusChangedAt: string | null;
    statusChangedByUserId: number | null;
    statusReason: string | null;
  };
  rootOrganizationNode: {
    id: number;
    parentId: number | null;
    rootOrganizationId: number | null;
    orgUnitTypeId: number | null;
  };
  initialAdmin: {
    id: number;
    fullName: string;
    email: string;
    isActive: boolean;
  };
  membership: {
    id: number;
    userId: number;
    organizationId: number;
    isPrimary: boolean;
    isActive: boolean;
  };
  tenantRole: {
    id: number;
    code: string;
    scope: string;
    organizationId: number | null;
    assignmentId: number;
  };
}

export type PlatformTenantLifecycleStatus =
  | 'provisioning'
  | 'active'
  | 'suspended'
  | 'deactivated'
  | 'archived';

export interface PlatformTenantListParams {
  page?: number;
  limit?: number;
  search?: string;
  lifecycleStatus?: PlatformTenantLifecycleStatus;
}

export interface PlatformTenantDirectoryItem {
  id: number;
  legalName: string;
  shortName: string | null;
  slug: string;
  countryId: number | null;
  governorateId: number | null;
  districtId: number | null;
  isActive: boolean;
  lifecycleStatus: PlatformTenantLifecycleStatus;
  statusChangedAt: string | null;
  statusReason: string | null;
  createdAt: string | null;
}

export interface TenantLocationReference {
  id: number;
  nameAr: string;
  nameEn: string | null;
}

export interface TenantUserReference {
  id: number;
  fullName: string;
  email: string;
}

export interface PlatformTenantDetails extends PlatformTenantDirectoryItem {
  description: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  defaultLanguage: 'ar' | 'en';
  timezone: string;
  anonymousComplaintsPolicy: 'allowed' | 'not_allowed' | 'optional';
  writeDate: string | null;
  statusChangedByUserId: number | null;
  deletedAt: string | null;
  parentId: number | null;
  rootOrganizationId: number | null;
  orgUnitTypeId: number | null;
  country?: TenantLocationReference | null;
  governorate?: TenantLocationReference | null;
  district?: TenantLocationReference | null;
  statusChangedByUser?: TenantUserReference | null;
}

export interface PlatformTenantLifecycleResult {
  tenantId: number;
  lifecycleStatus: PlatformTenantLifecycleStatus;
  statusChangedAt: string | null;
  statusChangedByUserId: number | null;
  statusReason: string | null;
}

export interface PlatformTenantListResponse {
  data: PlatformTenantDirectoryItem[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export interface PlatformTenantMembershipRoleAssignment {
  id: number;
  roleId: number;
  organizationNodeId: number | null;
  assignmentState: 'active' | 'role_inactive';
  role: {
    id: number;
    code: string;
    nameAr: string | null;
    nameEn: string | null;
    scope: 'tenant';
    organizationId: number | null;
    isActive: boolean;
  };
  organizationNode: {
    id: number;
    legalName: string;
    shortName: string | null;
    code: string | null;
  } | null;
}

export interface PlatformTenantMembership {
  id: number;
  userId: number;
  organizationId: number;
  isPrimary: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  user: {
    id: number;
    fullName: string;
    email: string;
    isActive: boolean;
  };
  tenantRoles: PlatformTenantMembershipRoleAssignment[];
}

export interface PlatformTenantMembershipListParams {
  page?: number;
  limit?: number;
  search?: string;
}

export interface PlatformTenantMembershipListResponse {
  data: PlatformTenantMembership[];
  tenantRoleAssignmentsVisible: boolean;
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export interface PlatformTenantRole {
  id: number;
  code: string;
  nameAr: string;
  nameEn: string | null;
  description: string | null;
  organizationId: number | null;
  isSystem: boolean;
  isActive: boolean;
  scope: 'tenant';
}

export interface PlatformTenantOrganizationNode {
  id: number;
  name: string;
  shortName: string | null;
  code: string | null;
  parentId: number | null;
  rootOrganizationId: number | null;
  orgUnitTypeId: number | null;
  isActive: boolean;
  unitType: {
    id: number;
    code: string;
    nameAr: string;
    nameEn: string | null;
    hierarchyLevel: number;
  } | null;
}

export interface PlatformMembershipMutation {
  id: number;
  userId: number;
  organizationId: number;
  isPrimary: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  organization: {
    id: number;
    legalName: string;
    shortName: string | null;
  } | null;
}

export interface PlatformTenantRoleAssignment {
  id: number;
  userId: number;
  roleId: number;
  organizationId: number;
  organizationNodeId: number | null;
  createDate: string | null;
  writeDate: string | null;
  createUid: number | null;
  writeUid: number | null;
  createdAt: string | null;
  updatedAt: string | null;
  role: {
    id: number;
    code: string;
    nameAr: string | null;
    nameEn: string | null;
  };
  organizationNode: {
    id: number;
    legalName: string;
    shortName: string | null;
    code: string | null;
  } | null;
}

export interface PlatformTenantRoleInput {
  roleId: number;
  organizationNodeId?: number | null;
}

interface ApiEnvelope<T> {
  success: boolean;
  data: T;
  pagination?: PlatformTenantListResponse['pagination'];
  tenantRoleAssignmentsVisible?: boolean;
}

const unwrap = async <T>(request: Promise<{ data: ApiEnvelope<T> }>): Promise<T> => (await request).data.data;

export const fetchPlatformUsers = async (params: PlatformUserListParams = {}): Promise<PlatformUserListResponse> => {
  const query: Record<string, string> = {};
  if (params.page !== undefined) query.page = String(params.page);
  if (params.limit !== undefined) query.limit = String(params.limit);
  if (params.search) query.search = params.search;
  if (params.isActive !== undefined) query.isActive = params.isActive;

  const response = await axiosClient.get<ApiEnvelope<PlatformUserListItem[]>>('/platform/users', { params: query });
  return {
    data: response.data.data,
    pagination: response.data.pagination ?? { total: 0, page: 1, limit: 20, totalPages: 0 },
  };
};

export const fetchMembershipUserOptions = async (
  params: MembershipUserOptionsParams = {}
): Promise<MembershipUserOptionsResponse> => {
  const query: Record<string, string> = {};
  if (params.page !== undefined) query.page = String(params.page);
  if (params.limit !== undefined) query.limit = String(params.limit);
  if (params.search) query.search = params.search;

  const response = await axiosClient.get<ApiEnvelope<MembershipUserOption[]>>('/platform/membership-user-options', { params: query });
  return {
    data: response.data.data,
    pagination: response.data.pagination ?? { total: 0, page: 1, limit: 20, totalPages: 0 },
  };
};

export const fetchPlatformUser = (userId: number): Promise<PlatformUserDetails> =>
  unwrap<PlatformUserDetails>(axiosClient.get(`/platform/users/${userId}`));

export const createPlatformUser = (input: CreatePlatformUserInput): Promise<PlatformUser> =>
  unwrap<PlatformUser>(axiosClient.post('/platform/users', input));

export const fetchAssignablePlatformRoles = (): Promise<AssignablePlatformRole[]> =>
  unwrap<AssignablePlatformRole[]>(axiosClient.get('/platform/users/assignable-roles'));

export const provisionPlatformUser = (input: ProvisionPlatformUserInput): Promise<ProvisionedPlatformUser> =>
  unwrap<ProvisionedPlatformUser>(axiosClient.post('/platform/users/provision', input));

export const activatePlatformUser = (userId: number): Promise<PlatformUser> =>
  unwrap<PlatformUser>(axiosClient.patch(`/platform/users/${userId}/activate`));

export const deactivatePlatformUser = (userId: number): Promise<PlatformUser> =>
  unwrap<PlatformUser>(axiosClient.patch(`/platform/users/${userId}/deactivate`));

export const updatePlatformSuperAdminStatus = (
  userId: number,
  isSuperAdmin: boolean
): Promise<PlatformUser> =>
  unwrap<PlatformUser>(axiosClient.patch(`/platform/users/${userId}/super-admin`, { isSuperAdmin }));

export const assignPlatformRole = (userId: number, roleId: number): Promise<PlatformRoleAssignment> =>
  unwrap<PlatformRoleAssignment>(axiosClient.post(`/platform/users/${userId}/platform-roles`, { roleId }));

export const revokePlatformRole = async (userId: number, roleId: number): Promise<void> => {
  await axiosClient.delete(`/platform/users/${userId}/platform-roles/${roleId}`);
};

export const provisionTenant = (input: TenantProvisioningInput): Promise<ProvisionedTenant> =>
  unwrap<ProvisionedTenant>(axiosClient.post('/platform/tenants', input));

export const fetchPlatformTenants = async (
  params: PlatformTenantListParams = {}
): Promise<PlatformTenantListResponse> => {
  const query: Record<string, string> = {};
  if (params.page !== undefined) query.page = String(params.page);
  if (params.limit !== undefined) query.limit = String(params.limit);
  if (params.search) query.search = params.search;
  if (params.lifecycleStatus) query.lifecycleStatus = params.lifecycleStatus;

  const response = await axiosClient.get<ApiEnvelope<PlatformTenantDirectoryItem[]>>('/platform/tenants', { params: query });
  return {
    data: response.data.data,
    pagination: response.data.pagination ?? { total: 0, page: 1, limit: 20, totalPages: 0 },
  };
};

export const fetchPlatformTenant = (organizationId: number): Promise<PlatformTenantDetails> =>
  unwrap<PlatformTenantDetails>(axiosClient.get(`/platform/tenants/${organizationId}`));

const transitionPlatformTenant = (
  organizationId: number,
  transition: 'suspend' | 'reactivate' | 'deactivate' | 'archive',
  reason?: string
): Promise<PlatformTenantLifecycleResult> =>
  unwrap<PlatformTenantLifecycleResult>(
    axiosClient.patch(
      `/platform/tenants/${organizationId}/${transition}`,
      reason?.trim() ? { reason: reason.trim() } : {}
    )
  );

export const suspendPlatformTenant = (organizationId: number, reason?: string) =>
  transitionPlatformTenant(organizationId, 'suspend', reason);

export const reactivatePlatformTenant = (organizationId: number, reason?: string) =>
  transitionPlatformTenant(organizationId, 'reactivate', reason);

export const deactivatePlatformTenant = (organizationId: number, reason?: string) =>
  transitionPlatformTenant(organizationId, 'deactivate', reason);

export const archivePlatformTenant = (organizationId: number, reason?: string) =>
  transitionPlatformTenant(organizationId, 'archive', reason);

export const fetchPlatformTenantMemberships = async (
  organizationId: number,
  params: PlatformTenantMembershipListParams = {}
): Promise<PlatformTenantMembershipListResponse> => {
  const query: Record<string, string> = {};
  if (params.page !== undefined) query.page = String(params.page);
  if (params.limit !== undefined) query.limit = String(params.limit);
  if (params.search) query.search = params.search;

  const response = await axiosClient.get<ApiEnvelope<PlatformTenantMembership[]>>(
    `/platform/tenants/${organizationId}/memberships`,
    { params: query }
  );
  return {
    data: response.data.data,
    pagination: response.data.pagination ?? { total: 0, page: 1, limit: 20, totalPages: 0 },
    tenantRoleAssignmentsVisible: response.data.tenantRoleAssignmentsVisible === true,
  };
};

export const fetchPlatformTenantRoles = (organizationId: number): Promise<PlatformTenantRole[]> =>
  unwrap<PlatformTenantRole[]>(axiosClient.get(`/platform/tenants/${organizationId}/roles`));

export const fetchPlatformTenantOrganizationNodes = (
  organizationId: number
): Promise<PlatformTenantOrganizationNode[]> =>
  unwrap<PlatformTenantOrganizationNode[]>(axiosClient.get(`/platform/tenants/${organizationId}/organization-nodes`));

export const addPlatformTenantMembership = (
  organizationId: number,
  userId: number
): Promise<PlatformMembershipMutation> =>
  unwrap<PlatformMembershipMutation>(axiosClient.post(`/platform/tenants/${organizationId}/users/${userId}/membership`, {}));

export const deactivatePlatformTenantMembership = (
  organizationId: number,
  userId: number
): Promise<PlatformMembershipMutation> =>
  unwrap<PlatformMembershipMutation>(axiosClient.delete(`/platform/tenants/${organizationId}/users/${userId}/membership`));

export const setPlatformTenantPrimaryMembership = (
  organizationId: number,
  userId: number
): Promise<PlatformMembershipMutation> =>
  unwrap<PlatformMembershipMutation>(axiosClient.patch(`/platform/tenants/${organizationId}/users/${userId}/membership/primary`));

export const assignPlatformTenantRole = (
  organizationId: number,
  userId: number,
  input: PlatformTenantRoleInput
): Promise<PlatformTenantRoleAssignment> =>
  unwrap<PlatformTenantRoleAssignment>(axiosClient.post(`/platform/tenants/${organizationId}/users/${userId}/roles`, input));

export const changePlatformTenantRole = (
  organizationId: number,
  userId: number,
  userRoleId: number,
  input: PlatformTenantRoleInput
): Promise<PlatformTenantRoleAssignment> =>
  unwrap<PlatformTenantRoleAssignment>(axiosClient.patch(`/platform/tenants/${organizationId}/users/${userId}/roles/${userRoleId}`, input));

export interface PlatformAuditLogActor {
  id: number;
  fullName: string;
  email: string;
}

export interface PlatformAuditLog {
  id: number;
  organizationId: number | null;
  actorUserId: number | null;
  actor: PlatformAuditLogActor | null;
  action: string;
  entityType: string;
  entityId: number | null;
  ipAddress: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface PlatformAuditListParams {
  page?: number;
  limit?: number;
  entityType?: string;
  entityId?: string;
  organizationId?: string;
  action?: string;
  search?: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface PlatformAuditListResponse {
  data: PlatformAuditLog[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export const fetchPlatformAuditLogs = async (
  params: PlatformAuditListParams = {}
): Promise<PlatformAuditListResponse> => {
  const query: Record<string, string> = {};
  if (params.page !== undefined) query.page = String(params.page);
  if (params.limit !== undefined) query.limit = String(params.limit);
  if (params.entityType) query.entityType = params.entityType;
  if (params.entityId) query.entityId = params.entityId;
  if (params.organizationId) query.organizationId = params.organizationId;
  if (params.action) query.action = params.action;
  if (params.search) query.search = params.search;
  if (params.dateFrom) query.dateFrom = params.dateFrom;
  if (params.dateTo) query.dateTo = params.dateTo;

  const response = await axiosClient.get<ApiEnvelope<PlatformAuditLog[]>>('/platform/audit-logs', { params: query });
  return {
    data: response.data.data,
    pagination: response.data.pagination ?? { total: 0, page: 1, limit: 50, totalPages: 0 },
  };
};

// ── Platform Role management ──────────────────────────────────────────────────

/** Platform-scoped permission as returned by GET /platform/roles/permissions. */
export interface PlatformPermission {
  id: number;
  code: string;
  module: string;
  descriptionAr: string | null;
}

/** Full platform role as returned by GET /platform/roles and GET /platform/roles/:id. */
export interface PlatformRole {
  id: number;
  code: string;
  organizationId: number | null;
  nameAr: string;
  nameEn: string | null;
  description: string | null;
  isSystem: boolean;
  isActive: boolean;
  scope: 'platform';
  permissions: PlatformPermission[];
  createDate: string | null;
  writeDate: string | null;
}

/** Payload for POST /platform/roles. */
export interface CreatePlatformRoleInput {
  code: string;
  nameAr: string;
  nameEn?: string | null;
  description?: string | null;
  permissionIds?: number[];
}

/** Payload for PUT /platform/roles/:id. */
export interface UpdatePlatformRoleInput {
  nameAr?: string;
  nameEn?: string | null;
  description?: string | null;
  isActive?: boolean;
  permissionIds?: number[];
}

export const fetchPlatformRoles = (): Promise<PlatformRole[]> =>
  unwrap<PlatformRole[]>(axiosClient.get('/platform/roles'));

export const fetchPlatformRole = (id: number): Promise<PlatformRole> =>
  unwrap<PlatformRole>(axiosClient.get(`/platform/roles/${id}`));

export const createPlatformRole = (input: CreatePlatformRoleInput): Promise<PlatformRole> =>
  unwrap<PlatformRole>(axiosClient.post('/platform/roles', input));

export const updatePlatformRole = (id: number, input: UpdatePlatformRoleInput): Promise<PlatformRole> =>
  unwrap<PlatformRole>(axiosClient.put(`/platform/roles/${id}`, input));

export const fetchPlatformPermissions = (): Promise<PlatformPermission[]> =>
  unwrap<PlatformPermission[]>(axiosClient.get('/platform/roles/permissions'));

// ── WP-04B: Platform Dashboard & Four-Eyes Approvals ─────────────────────────

export interface PlatformAlertItem {
  id: string;
  severity: 'info' | 'warning' | 'danger';
  title: string;
  description: string;
  count: number;
  to: string;
}

export interface PlatformDashboardData {
  privacyPolicy: {
    aggregationOnly: boolean;
    complaintContentExposed: boolean;
    smallGroupSuppressionThreshold: number;
  };
  organizations: {
    total: number;
    createdLast30Days: number;
    totalOrgNodes: number;
    byStatus: Record<PlatformTenantLifecycleStatus, number>;
    suppressedByStatus: Array<{ key: string; count: number | null; suppressed: boolean }>;
  };
  administrators: {
    activeTenantAdmins: number;
    platformOperators: number;
    activeSuperAdmins: number;
    superAdminsWithoutMfa: number;
  };
  users: {
    total: number;
    active: number;
    inactive: number;
    totalMemberships: number;
    activeMemberships: number;
  };
  roles: {
    platformRoles: number;
    standardTenantRoles: number;
    customTenantRoles: number;
  };
  usage: {
    activeSessions: number;
    sessionsLast24h: number;
    pendingApprovals: number;
    approvedPendingExecution: number;
    authFailures24h: number;
  };
  alerts: PlatformAlertItem[];
  recentActivities: PlatformAuditLog[];
}

export interface ReviewPermissionItem {
  id: number;
  code: string;
  module: string;
  descriptionAr: string | null;
}

export interface ReviewPermissionDiff {
  added: ReviewPermissionItem[];
  removed: ReviewPermissionItem[];
  unchanged: ReviewPermissionItem[];
  omitted: boolean;
}

export interface ReviewFieldChange {
  key: string;
  labelAr: string;
  labelEn: string;
  previousValue: string | null;
  newValue: string | null;
  previousValueAr?: string | null;
  previousValueEn?: string | null;
  newValueAr?: string | null;
  newValueEn?: string | null;
  isEmptyCleared?: boolean;
  status: 'changed' | 'unchanged' | 'added' | 'removed' | 'omitted' | 'info';
  explanationAr?: string;
  explanationEn?: string;
  dir?: 'rtl' | 'ltr';
}

export interface ReviewPolicyItem {
  key: string;
  labelAr: string;
  labelEn: string;
  previousCode: string | null;
  previousLabelAr: string | null;
  previousLabelEn: string | null;
  newCode: string | null;
  newLabelAr: string | null;
  newLabelEn: string | null;
  shortImpactAr?: string;
  shortImpactEn?: string;
  explanationAr: string;
  explanationEn: string;
  changed: boolean;
  omitted: boolean;
}

export interface ApprovalReviewSummary {
  action: string;
  operationMode: 'update' | 'create' | 'state_change' | 'action';
  actionTitleAr: string;
  actionTitleEn: string;
  decisionSummaryAr?: string;
  decisionSummaryEn?: string;
  targetSummary: {
    entityType: string;
    entityId: number | null;
    titleAr: string;
    titleEn: string;
    subtitle?: string | null;
    subtitleEn?: string | null;
    currentStatusLabelAr?: string | null;
    currentStatusLabelEn?: string | null;
  };
  expectedImpactAr: string;
  expectedImpactEn: string;
  fieldChanges: ReviewFieldChange[];
  policyChanges: ReviewPolicyItem[];
  permissionDiff: ReviewPermissionDiff | null;
}

export type GovernanceApprovalMode = 'four_eyes' | 'self_administrative';

export interface PlatformApprovalRequest {
  id: number;
  action: string;
  approvalMode?: GovernanceApprovalMode;
  mfaVerifiedAt?: string | null;
  organizationId: number | null;
  entityType: string;
  entityId: number | null;
  payloadSnapshot?: Record<string, unknown> | null;
  reviewSummary?: ApprovalReviewSummary | null;
  reason: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired' | 'executed';
  expiresAt: string;
  resolvedAt: string | null;
  executedAt: string | null;
  createdAt: string;
  requestedByUserId: number;
  approvedByUserId: number | null;
  rejectedByUserId: number | null;
  requester: PlatformAuditLogActor | null;
  approver: PlatformAuditLogActor | null;
  rejecter: PlatformAuditLogActor | null;
}

export interface PlatformNotification {
  id: number;
  organizationId: null;
  userId: number;
  type: string;
  title: string;
  message: string;
  entityType: string | null;
  entityId: number | null;
  metadata?: Record<string, unknown> | null;
  readAt: string | null;
  createdAt: string;
}

export interface PlatformNotificationListResponse {
  notifications: PlatformNotification[];
  unreadCount: number;
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export interface CreatePlatformApprovalInput {
  action:
    | 'tenant.archive'
    | 'tenant.delete'
    | 'super_admin.status_change'
    | 'platform_user.role_change'
    | 'platform_role.update'
    | 'tenant.data_export'
    | 'role_template.update';
  approvalMode?: GovernanceApprovalMode;
  organizationId?: number | null;
  entityType: string;
  entityId?: number | null;
  payload: unknown;
  reason?: string | null;
  ttlHours?: number;
}

export interface ImpersonationStatus {
  available: boolean;
  code: string;
  reason: string;
  requiredControls: {
    minReasonLength: number;
    ticketRequired: boolean;
    recentMfaMinutes: number;
    maxDurationMinutes: number;
    notifyTenantOwner: boolean;
    forbiddenActions: string[];
  };
}

export const fetchPlatformDashboard = (): Promise<PlatformDashboardData> =>
  unwrap<PlatformDashboardData>(axiosClient.get('/platform/dashboard'));

export const fetchPlatformApprovals = (params: { status?: string; action?: string } = {}): Promise<PlatformApprovalRequest[]> =>
  unwrap<PlatformApprovalRequest[]>(axiosClient.get('/platform/approvals', { params }));

export const fetchPlatformApproval = (id: number): Promise<PlatformApprovalRequest> =>
  unwrap<PlatformApprovalRequest>(axiosClient.get(`/platform/approvals/${id}`));

export const createPlatformApproval = async (
  input: CreatePlatformApprovalInput
): Promise<PlatformApprovalRequest> => {
  const created = await unwrap<PlatformApprovalRequest>(axiosClient.post('/platform/approvals', input));
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('cfms_platform_notifications_refresh'));
  }
  return created;
};

export const approvePlatformApproval = (id: number): Promise<PlatformApprovalRequest> =>
  unwrap<PlatformApprovalRequest>(axiosClient.post(`/platform/approvals/${id}/approve`));

export const rejectPlatformApproval = (id: number, reason?: string): Promise<PlatformApprovalRequest> =>
  unwrap<PlatformApprovalRequest>(axiosClient.post(`/platform/approvals/${id}/reject`, { reason }));

export const cancelPlatformApproval = (id: number): Promise<PlatformApprovalRequest> =>
  unwrap<PlatformApprovalRequest>(axiosClient.post(`/platform/approvals/${id}/cancel`));

export const executePlatformApproval = (id: number): Promise<PlatformApprovalRequest> =>
  unwrap<PlatformApprovalRequest>(axiosClient.post(`/platform/approvals/${id}/execute`));

export const fetchImpersonationStatus = (): Promise<ImpersonationStatus> =>
  unwrap<ImpersonationStatus>(axiosClient.get('/platform/impersonation/status'));

export const fetchPlatformNotifications = async (
  params: { page?: number; limit?: number; unreadOnly?: boolean } = {}
): Promise<PlatformNotificationListResponse> => {
  const response = await axiosClient.get<{
    data: PlatformNotification[];
    unreadCount: number;
    pagination: PlatformNotificationListResponse['pagination'];
  }>('/platform/notifications', { params });
  return {
    notifications: response.data.data,
    unreadCount: response.data.unreadCount,
    pagination: response.data.pagination,
  };
};

export const markPlatformNotificationRead = (id: number): Promise<void> =>
  axiosClient.patch(`/platform/notifications/${id}/read`).then(() => undefined);

// ── WP-04C: Standard Tenant Role Templates ────────────────────────────────────

export type RoleTemplateCategory = 'governance' | 'operations' | 'supervision' | 'oversight' | 'reporting' | 'general';
export type RoleTemplateStatus = 'draft' | 'published' | 'archived';
export type RoleTemplateUpdatePolicy = 'manual_opt_in' | 'auto_sync_new_tenants' | 'sync_system_role';
export type RoleTemplateRecommendedScope = 'all' | 'department' | 'assigned';

export interface RoleTemplateVersionSnapshot {
  version: number;
  publishedAt: string;
  publishedByUserId: number | null;
  permissionCodes: string[];
  changeNote: string | null;
}

export interface StandardTenantRoleTemplate {
  key: string;
  nameAr: string;
  nameEn: string | null;
  description: string | null;
  category: RoleTemplateCategory;
  recommendedScope: RoleTemplateRecommendedScope;
  permissionCodes: string[];
  permissionIds: number[];
  permissions: Array<{ id: number; code: string; module: string; descriptionAr: string | null }>;
  version: number;
  status: RoleTemplateStatus;
  updatePolicy: RoleTemplateUpdatePolicy;
  publishedScope: 'all_tenants' | 'selected_tenants';
  targetOrganizationIds: number[];
  isBuiltIn: boolean;
  syncedGlobalRoleId: number | null;
  publishedAt: string | null;
  publishedByUserId: number | null;
  updatedAt: string;
  updatedByUserId: number | null;
  versionHistory: RoleTemplateVersionSnapshot[];
}

export interface PlatformRoleTemplatesCatalogResponse {
  templates: StandardTenantRoleTemplate[];
  tenants: Array<{
    id: number;
    legalName: string;
    slug: string;
    lifecycleStatus: PlatformTenantLifecycleStatus;
  }>;
}

export interface TenantRoleTemplateInput {
  key?: string;
  nameAr: string;
  nameEn?: string | null;
  description?: string | null;
  category: RoleTemplateCategory;
  recommendedScope: RoleTemplateRecommendedScope;
  permissionIds: number[];
  updatePolicy: RoleTemplateUpdatePolicy;
  changeNote?: string | null;
}

export const fetchPlatformRoleTemplates = (): Promise<PlatformRoleTemplatesCatalogResponse> =>
  unwrap<PlatformRoleTemplatesCatalogResponse>(axiosClient.get('/platform/role-templates'));

export const fetchPlatformTenantPermissions = (): Promise<PlatformPermission[]> =>
  unwrap<PlatformPermission[]>(axiosClient.get('/platform/role-templates/tenant-permissions'));

export const createPlatformRoleTemplate = (input: TenantRoleTemplateInput): Promise<StandardTenantRoleTemplate> =>
  unwrap<StandardTenantRoleTemplate>(axiosClient.post('/platform/role-templates', input));

export const updatePlatformRoleTemplate = (
  key: string,
  input: TenantRoleTemplateInput & { approvalRequestId?: number }
): Promise<StandardTenantRoleTemplate> =>
  unwrap<StandardTenantRoleTemplate>(axiosClient.put(`/platform/role-templates/${encodeURIComponent(key)}`, input));

export const publishPlatformRoleTemplate = (
  key: string,
  input: {
    publishedScope: 'all_tenants' | 'selected_tenants';
    targetOrganizationIds?: number[];
    syncGlobalRole?: boolean;
    changeNote?: string | null;
  }
): Promise<StandardTenantRoleTemplate> =>
  unwrap<StandardTenantRoleTemplate>(axiosClient.post(`/platform/role-templates/${encodeURIComponent(key)}/publish`, input));

export const archivePlatformRoleTemplate = (key: string): Promise<StandardTenantRoleTemplate> =>
  unwrap<StandardTenantRoleTemplate>(axiosClient.post(`/platform/role-templates/${encodeURIComponent(key)}/archive`));

// ── WP-04D: Tenant Settings Update & Administrators Management ───────────────

export interface UpdatePlatformTenantInput {
  legalName?: string;
  shortName?: string | null;
  description?: string | null;
  phone?: string | null;
  email?: string | null;
  website?: string | null;
  countryId?: number | null;
  governorateId?: number | null;
  districtId?: number | null;
  defaultLanguage?: 'ar' | 'en';
  timezone?: string;
  anonymousComplaintsPolicy?: 'allowed' | 'not_allowed' | 'optional';
}

export interface TenantAdministratorItem {
  id: number;
  fullName: string;
  email: string;
  isActive: boolean;
  membershipActive: boolean;
  isPrimary: boolean;
  lastLoginAt: string | null;
  roles: Array<{ id: number; code: string; nameAr: string; isActive: boolean }>;
}

export interface PlatformTenantSummary {
  metrics: {
    totalMemberships: number;
    activeMemberships: number;
    orgNodesCount: number;
    customRolesCount: number;
    activeAdminsCount: number;
  };
  administrators: TenantAdministratorItem[];
}

export const updatePlatformTenant = (
  organizationId: number,
  input: UpdatePlatformTenantInput
): Promise<PlatformTenantDetails> =>
  unwrap<PlatformTenantDetails>(axiosClient.patch(`/platform/tenants/${organizationId}`, input));

export const fetchPlatformTenantSummary = (organizationId: number): Promise<PlatformTenantSummary> =>
  unwrap<PlatformTenantSummary>(axiosClient.get(`/platform/tenants/${organizationId}/summary`));

export const assignPlatformTenantAdmin = (
  organizationId: number,
  input: {
    mode: 'new_user' | 'existing_user';
    userId?: number;
    fullName?: string;
    email?: string;
    password?: string;
    roleCode?: 'admin' | 'tenant_owner' | 'tenant_admin';
  }
): Promise<{ id: number; fullName: string; email: string; roleCode: string }> =>
  unwrap<{ id: number; fullName: string; email: string; roleCode: string }>(
    axiosClient.post(`/platform/tenants/${organizationId}/admins`, input)
  );

// ── Self-Service MFA ──────────────────────────────────────────────────────────

export interface MfaStatus {
  mfaEnabled: boolean;
  mfaEnrolledAt: string | null;
  sessionMfaVerifiedAt: string | null;
  remainingRecoveryCodes?: number;
}

export const fetchMfaStatus = (): Promise<MfaStatus> =>
  unwrap<MfaStatus>(axiosClient.get('/auth/mfa/status'));

export const beginMfaEnrollment = (): Promise<{ secret: string; otpauthUri: string; qrRenderingSupported: boolean }> =>
  unwrap<{ secret: string; otpauthUri: string; qrRenderingSupported: boolean }>(axiosClient.post('/auth/mfa/enroll'));

export const confirmMfaEnrollment = (code: string): Promise<{ mfaEnabled: boolean; recoveryCodes: string[] }> =>
  unwrap<{ mfaEnabled: boolean; recoveryCodes: string[] }>(axiosClient.post('/auth/mfa/confirm', { code }));

export const verifyMfaStepUp = (code: string): Promise<{ mfaVerifiedAt: string; method: 'totp' | 'recovery' }> =>
  unwrap<{ mfaVerifiedAt: string; method: 'totp' | 'recovery' }>(axiosClient.post('/auth/mfa/step-up', { code }));

export const regenerateMfaRecoveryCodes = (
  currentPassword: string,
  code: string
): Promise<{ recoveryCodes: string[] }> =>
  unwrap<{ recoveryCodes: string[] }>(
    axiosClient.post('/auth/mfa/recovery-codes/regenerate', { currentPassword, code })
  );

export const disableMfa = (currentPassword: string, code: string): Promise<void> =>
  axiosClient.post('/auth/mfa/disable', { currentPassword, code }).then(() => undefined);
