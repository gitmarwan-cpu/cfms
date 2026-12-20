import axiosClient from './axiosClient';

// ── Shared Reference Types ───────────────────────────────────────────

export interface ReferenceItem {
  id: number;
  code: string;
  labelAr: string;
  labelEn: string | null;
  referenceListId?: number;
  sortOrder?: number;
  isActive?: boolean;
  isDefault?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface LocationRef {
  id: number;
  nameEn: string;
  nameAr: string;
}

export interface UserRef {
  id: number;
  fullName: string;
  email: string;
}

export interface OrganizationRef {
  id: number;
  name: string;
  code: string;
}

// ── Pagination ───────────────────────────────────────────────────────

export interface PaginationInfo {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

// ── Complainant ──────────────────────────────────────────────────────

export interface Complainant {
  id: number;
  organizationId: number;
  fullName: string;
  phone: string | null;
  email: string | null;
  genderItemId: number | null;
  ageGroupItemId: number | null;
  relationshipItemId: number | null;
  beneficiaryExternalId: string | null;
  genderItem?: ReferenceItem | null;
  ageGroupItem?: ReferenceItem | null;
  relationshipItem?: ReferenceItem | null;
}

// ── Complaint Types ──────────────────────────────────────────────────

export type ComplaintStatus = 'new' | 'in_review' | 'resolved' | 'closed' | 'rejected';
export type SlaStatus = 'none' | 'on_track' | 'overdue' | 'met';
export type CommunicationChannel = 'phone' | 'email' | 'whatsapp' | 'in_person' | 'other';

export interface Attachment {
  id: number;
  complaintId: number;
  originalName: string;
  storedFileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

export interface StatusHistoryEntry {
  id: number;
  complaintId: number;
  fromStatus: string | null;
  toStatus: string;
  note: string | null;
  changedByUserId: number | null;
  createdAt: string;
}

export type ComplaintTimelineEntry =
  | {
      id: string;
      type: 'status_change';
      visibility: 'internal';
      fromStatus: string | null;
      toStatus: string;
      content: string | null;
      author: UserRef | null;
      createdAt: string;
    }
  | {
      id: number;
      type: 'internal_note';
      visibility: 'internal';
      content: string;
      author: UserRef | null;
      createdAt: string;
    }
  | {
      id: number;
      type: 'complainant_message' | 'information_request' | 'information_response';
      visibility: 'external';
      content: string;
      author: UserRef | null;
      deliveryStatus?: string;
      responseDeadline?: string | null;
      status?: 'pending' | 'overdue' | 'responded';
      requestId?: number | null;
      createdAt: string;
    }
  | {
      id: string;
      type: 'communication_outcome' | 'satisfaction_feedback';
      visibility: 'internal';
      content: string | null;
      channel?: CommunicationChannel | null;
      outcome?: string;
      rating?: number;
      author: UserRef | null;
      createdAt: string;
    }
  | {
      id: number;
      type: 'assignment_change' | 'reclassification';
      visibility: 'internal';
      content: string;
      author: UserRef | null;
      createdAt: string;
    };

export interface ComplaintFeedback {
  id: number;
  rating: number;
  comment: string | null;
  submittedAt: string;
}

export interface EscalationEvent {
  id: number;
  organizationId: number;
  complaintId: number;
  slaRuleId: number | null;
  fromLevel: number;
  toLevel: number;
  reason: string;
  note: string | null;
  triggeredByUserId: number | null;
  createdAt: string;
}

export interface AdminComplaint {
  id: number;
  referenceCode: string;
  organizationId: number;
  complainantId: number;
  createdByUserId: number | null;
  type: 'complaint' | 'proposal';
  isAnonymous: boolean;
  governorateId: number | null;
  districtId: number | null;
  village: string | null;
  categoryItemId: number | null;
  priorityItemId: number | null;
  channelItemId: number | null;
  isSensitive: boolean;
  consentGiven: boolean;
  description: string;
  desiredResolution: string | null;
  projectReferenceCode: string | null;
  isRelatedToStaff: boolean;
  relatedStaffName: string | null;
  relatedStaffPosition: string | null;
  staffIncidentDetails: string | null;
  status: ComplaintStatus;
  assignedToUserId: number | null;
  assignedToOrganizationId: number | null;
  slaRuleId: number | null;
  slaDueAt: string | null;
  slaFirstResponseDueAt: string | null;
  slaFirstRespondedAt: string | null;
  slaStatus: SlaStatus;
  escalationLevel: number;
  lastEscalatedAt: string | null;
  createdAt: string;
  updatedAt: string;
  // Nested relations
  complainant: Complainant | null;
  governorate: LocationRef | null;
  district: LocationRef | null;
  attachments: Attachment[];
  assignedTo: UserRef | null;
  assignedToOrganization: OrganizationRef | null;
  categoryItem: ReferenceItem | null;
  channelItem: ReferenceItem | null;
  priorityItem: ReferenceItem | null;
  // Virtual string fields
  category: string | null;
  channel: string | null;
  priority: string | null;
  trackingPinHash?: string | null;
}

export interface AdminComplaintDetail extends AdminComplaint {
  statusHistory: StatusHistoryEntry[];
  escalationEvents: EscalationEvent[];
  timeline: ComplaintTimelineEntry[];
  feedback: ComplaintFeedback | null;
}

export interface ComplaintTransition {
  id: number;
  code: string;
  nameAr: string;
  nameEn: string | null;
  toStatus: ComplaintStatus;
}

// ── Complaint List Filters ───────────────────────────────────────────

export interface ComplaintListFilters {
  page?: number;
  limit?: number;
  status?: ComplaintStatus;
  type?: 'complaint' | 'proposal';
  governorateId?: number;
  districtId?: number;
  category?: string;
  priority?: string;
  slaStatus?: SlaStatus;
  assignment?: 'all' | 'assigned' | 'unassigned' | 'mine';
  search?: string;
  isSensitive?: boolean;
}

// ── Complaint API ────────────────────────────────────────────────────

interface ComplaintListResponse {
  success: boolean;
  data: AdminComplaint[];
  pagination: PaginationInfo;
}

export const fetchComplaints = async (
  filters: ComplaintListFilters = {}
): Promise<{ data: AdminComplaint[]; pagination: PaginationInfo }> => {
  const params = new URLSearchParams();
  if (filters.page) params.append('page', String(filters.page));
  if (filters.limit) params.append('limit', String(filters.limit));
  if (filters.status) params.append('status', filters.status);
  if (filters.type) params.append('type', filters.type);
  if (filters.governorateId) params.append('governorateId', String(filters.governorateId));
  if (filters.districtId) params.append('districtId', String(filters.districtId));
  if (filters.category) params.append('category', filters.category);
  if (filters.priority) params.append('priority', filters.priority);
  if (filters.slaStatus) params.append('slaStatus', filters.slaStatus);
  if (filters.assignment && filters.assignment !== 'all') params.append('assignment', filters.assignment);
  if (filters.search?.trim()) params.append('search', filters.search.trim());
  if (filters.isSensitive !== undefined) params.append('isSensitive', String(filters.isSensitive));

  const query = params.toString();
  const url = query ? `/complaints?${query}` : '/complaints';
  const res = await axiosClient.get<ComplaintListResponse>(url);
  return {
    data: res.data.data,
    pagination: res.data.pagination,
  };
};

export const getComplaint = async (id: number): Promise<AdminComplaintDetail> => {
  const res = await axiosClient.get<{ success: boolean; data: AdminComplaintDetail }>(
    `/complaints/${id}`
  );
  return res.data.data;
};

export const createInternalNote = async (
  id: number,
  note: string,
  idempotencyKey?: string,
): Promise<void> => {
  await axiosClient.post(`/complaints/${id}/notes`, { note, idempotencyKey });
};

export const createComplainantMessage = async (
  id: number,
  message: string,
  idempotencyKey?: string,
): Promise<void> => {
  await axiosClient.post(`/complaints/${id}/messages`, { message, idempotencyKey });
};

export const createInformationRequest = async (
  id: number,
  request: string,
  responseDeadline?: string,
  idempotencyKey?: string,
): Promise<void> => {
  await axiosClient.post(`/complaints/${id}/information-requests`, {
    request,
    responseDeadline: responseDeadline || null,
    idempotencyKey,
  });
};

export const reopenComplaint = async (id: number, reason: string): Promise<AdminComplaintDetail> => {
  const res = await axiosClient.post<{ success: boolean; data: AdminComplaintDetail }>(
    `/complaints/${id}/reopen`,
    { reason },
  );
  return res.data.data;
};

export type CommunicationOutcome =
  | 'contact_successful'
  | 'no_answer'
  | 'details_unavailable'
  | 'follow_up_required'
  | 'further_contact_requested'
  | 'other';

export const createCommunicationOutcome = async (
  id: number,
  channel: CommunicationChannel,
  outcome: CommunicationOutcome,
  note?: string,
  idempotencyKey?: string,
): Promise<void> => {
  await axiosClient.post(`/complaints/${id}/communication-outcomes`, { channel, outcome, note, idempotencyKey });
};

export const fetchComplaintTransitions = async (id: number): Promise<ComplaintTransition[]> => {
  const res = await axiosClient.get<{ success: boolean; data: ComplaintTransition[] }>(
    `/complaints/${id}/transitions`
  );
  return res.data.data;
};

export const updateComplaintStatus = async (
  id: number,
  status: ComplaintStatus,
  note?: string
): Promise<AdminComplaintDetail> => {
  const res = await axiosClient.patch<{ success: boolean; data: AdminComplaintDetail }>(
    `/complaints/${id}/status`,
    { status, note }
  );
  return res.data.data;
};

export interface ComplaintReclassificationPayload {
  category?: string;
  priority?: string | null;
}

export const reclassifyComplaint = async (
  id: number,
  payload: ComplaintReclassificationPayload
): Promise<AdminComplaintDetail> => {
  const res = await axiosClient.patch<{ success: boolean; data: AdminComplaintDetail }>(
    `/complaints/${id}/reclassification`,
    payload
  );
  return res.data.data;
};

export interface ComplaintAssigneeDto {
  id: number;
  fullName: string;
  email: string;
  primaryOrganizationNodeId: number | null;
}

export interface ComplaintAssigneeListResponse {
  data: ComplaintAssigneeDto[];
  pagination: { total: number; page: number; limit: number; totalPages: number };
}

export const fetchComplaintAssignees = async (
  complaintId: number,
  organizationNodeId: number | null,
  search = '',
  page = 1
): Promise<ComplaintAssigneeListResponse> => {
  const params: Record<string, string | number> = { page, limit: 50 };
  if (organizationNodeId !== null) params.organizationNodeId = organizationNodeId;
  if (search.trim()) params.search = search.trim();
  const res = await axiosClient.get<{ success: boolean; data: ComplaintAssigneeDto[]; pagination: ComplaintAssigneeListResponse['pagination'] }>(
    `/complaints/${complaintId}/assignable-users`, { params }
  );
  return { data: res.data.data, pagination: res.data.pagination };
};

export const updateComplaintAssignment = async (
  id: number,
  assigneeUserId: number | null,
  assigneeOrganizationId: number | null,
  reason?: string
): Promise<AdminComplaintDetail> => {
  const res = await axiosClient.patch<{ success: boolean; data: AdminComplaintDetail }>(
    `/complaints/${id}/assignment`,
    { assigneeUserId, assigneeOrganizationId, reason }
  );
  return res.data.data;
};

export const escalateComplaint = async (
  id: number,
  note?: string
): Promise<AdminComplaintDetail> => {
  const res = await axiosClient.post<{ success: boolean; data: AdminComplaintDetail }>(
    `/complaints/${id}/escalate`,
    { note }
  );
  return res.data.data;
};

export const regenerateTrackingPin = async (
  id: number
): Promise<{ success: boolean; message: string }> => {
  const res = await axiosClient.post<{ success: boolean; message: string; data: any }>(
    `/complaints/${id}/regenerate-pin`
  );
  return { success: res.data.success, message: res.data.message };
};

export const downloadComplaintAttachment = async (
  complaintId: number,
  attachmentId: number
): Promise<Blob> => {
  const res = await axiosClient.get<Blob>(
    `/complaints/${complaintId}/attachments/${attachmentId}`,
    { responseType: 'blob' }
  );
  return res.data;
};

export const uploadComplaintAttachments = async (
  complaintId: number,
  files: File[]
): Promise<Attachment[]> => {
  const formData = new FormData();
  files.forEach((file) => formData.append('attachments', file));
  const res = await axiosClient.post<{ success: boolean; data: Attachment[] }>(
    `/complaints/${complaintId}/attachments`,
    formData,
    { headers: { 'Content-Type': 'multipart/form-data' } }
  );
  return res.data.data;
};



// ── Notification Types ───────────────────────────────────────────────

export interface Notification {
  id: number;
  organizationId: number;
  userId: number;
  type: string;
  title: string;
  message: string;
  entityType: string | null;
  entityId: number | null;
  metadata: Record<string, unknown> | null;
  readAt: string | null;
  createdAt: string;
}

// ── Notification API ─────────────────────────────────────────────────

interface NotificationListResponse {
  success: boolean;
  data: Notification[];
  unreadCount: number;
  pagination: PaginationInfo;
}

export const fetchNotifications = async (
  params: { page?: number; limit?: number; unreadOnly?: boolean } = {}
): Promise<{ notifications: Notification[]; unreadCount: number; pagination: PaginationInfo }> => {
  const searchParams = new URLSearchParams();
  if (params.page) searchParams.append('page', String(params.page));
  if (params.limit) searchParams.append('limit', String(params.limit));
  if (params.unreadOnly !== undefined) searchParams.append('unreadOnly', String(params.unreadOnly));

  const query = searchParams.toString();
  const url = query ? `/notifications?${query}` : '/notifications';
  const res = await axiosClient.get<NotificationListResponse>(url);
  return {
    notifications: res.data.data,
    unreadCount: res.data.unreadCount,
    pagination: res.data.pagination,
  };
};

export const markNotificationRead = async (id: number): Promise<void> => {
  await axiosClient.patch(`/notifications/${id}/read`);
};

export type NotificationOutboxStatus = 'pending' | 'processing' | 'delivered' | 'failed';

export interface NotificationOutboxEvent {
  id: number;
  organizationId: number;
  complaintId: number;
  recipientUserId: number;
  notificationType: string;
  status: NotificationOutboxStatus;
  attemptCount: number;
  lastError: string | null;
  createdAt: string;
  lastAttemptAt: string | null;
  nextAttemptAt: string;
  lockedUntil: string | null;
  deliveredAt: string | null;
}

export interface NotificationOutboxSummary {
  pending: number;
  processing: number;
  delivered: number;
  failed: number;
}

interface NotificationOutboxResponse {
  success: boolean;
  data: NotificationOutboxEvent[];
  summary: NotificationOutboxSummary;
  pagination: PaginationInfo;
}

export const fetchNotificationOutbox = async (
  params: { page?: number; limit?: number; status?: NotificationOutboxStatus } = {}
): Promise<{ events: NotificationOutboxEvent[]; summary: NotificationOutboxSummary; pagination: PaginationInfo }> => {
  const searchParams = new URLSearchParams();
  if (params.page) searchParams.append('page', String(params.page));
  if (params.limit) searchParams.append('limit', String(params.limit));
  if (params.status) searchParams.append('status', params.status);
  const query = searchParams.toString();
  const url = query ? `/notifications/outbox?${query}` : '/notifications/outbox';
  const res = await axiosClient.get<NotificationOutboxResponse>(url);
  return { events: res.data.data, summary: res.data.summary, pagination: res.data.pagination };
};

// ── Report Types ─────────────────────────────────────────────────────

export interface ReportData {
  period: {
    from: string | null;
    to: string | null;
    organizationNodeId: number | null;
  };
  summary: {
    total: number;
    open: number;
    overdue: number;
    escalated: number;
    assigned: number;
    assignedToUser?: number;
    assignedToOrganization?: number;
    unassigned: number;
    sensitive: number;
    averageFirstResponseMinutes: number | null;
    averageResolutionMinutes: number | null;
    firstResponseMeasured: number;
    resolutionMeasured: number;
    slaEvaluated: number;
    slaMet: number;
    slaComplianceRate: number | null;
  };
  byStatus: Array<{
    status: string;
    total: number;
  }>;
  byType: Array<{
    type: 'complaint' | 'proposal';
    total: number;
  }>;
  byPriority: Array<{
    itemId: number | null;
    code: string | null;
    labelAr: string;
    labelEn: string | null;
    total: number;
  }>;
  byCategory: Array<{
    itemId: number;
    code: string;
    labelAr: string;
    labelEn: string;
    total: number;
  }>;
  byMonth: Array<{
    period: string;
    total: number;
  }>;
  byOrganizationUnit: Array<{
    organizationId: number | null;
    name: string;
    code: string | null;
    total: number;
  }>;
}

// ── Report API ───────────────────────────────────────────────────────

export const fetchReportData = async (
  from?: string,
  to?: string,
  organizationNodeId?: number
): Promise<ReportData> => {
  const params = new URLSearchParams();
  if (from) params.append('from', from);
  if (to) params.append('to', to);
  if (organizationNodeId) params.append('organizationNodeId', String(organizationNodeId));

  const query = params.toString();
  const url = query ? `/reports/complaints?${query}` : '/reports/complaints';
  const res = await axiosClient.get<{ success: boolean; data: ReportData }>(url);
  return res.data.data;
};

// ── Org Structure Types ──────────────────────────────────────────────

export interface OrgUnit {
  id: number;
  organizationId: number;
  orgUnitTypeId: number;
  parentId: number | null;
  name: string;
  code: string | null;
  isActive: boolean;
  unitType?: {
    id: number;
    code: string;
    nameAr: string;
    nameEn: string | null;
  };
  manager?: UserRef | null;
}

// ── Org Structure API ────────────────────────────────────────────────

export const fetchOrgUnits = async (): Promise<any[]> => {
  return fetchOrganizationNodes();
};

// ── Organization Nodes API (authoritative hierarchy backend endpoint /organization/nodes) ──

export interface OrganizationNodeDto {
  id: number;
  name: string;
  shortName: string | null;
  code: string | null;
  parentId: number | null;
  rootOrganizationId: number | null;
  orgUnitTypeId: number | null;
  countryId: number | null;
  governorateId: number | null;
  districtId: number | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  unitType: {
    id: number;
    code: string;
    nameAr: string;
    nameEn: string | null;
    hierarchyLevel: number;
  } | null;
}

export interface CreateOrganizationNodeInput {
  name: string;
  shortName?: string | null;
  code?: string | null;
  orgUnitTypeId: number;
  parentId?: number | null;
  countryId?: number | null;
  governorateId?: number | null;
  districtId?: number | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  isActive?: boolean;
}

export interface UpdateOrganizationNodeInput {
  name?: string;
  shortName?: string | null;
  code?: string | null;
  orgUnitTypeId?: number;
  parentId?: number | null;
  countryId?: number | null;
  governorateId?: number | null;
  districtId?: number | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  isActive?: boolean;
}

/** Fetches organizational hierarchy nodes from the backend (/organization/nodes). */
export const fetchOrganizationNodes = async (): Promise<OrganizationNodeDto[]> => {
  const res = await axiosClient.get<{ success: boolean; data: OrganizationNodeDto[] }>('/organization/nodes');
  return res.data.data;
};

/** Creates a node in the organizational hierarchy (/organization/nodes). */
export const createOrganizationNode = (payload: CreateOrganizationNodeInput): Promise<OrganizationNodeDto> =>
  unwrap<OrganizationNodeDto>(axiosClient.post('/organization/nodes', payload));

/** Updates an existing node in the organizational hierarchy (/organization/nodes/:id). */
export const updateOrganizationNode = (id: number, payload: UpdateOrganizationNodeInput): Promise<OrganizationNodeDto> =>
  unwrap<OrganizationNodeDto>(axiosClient.put(`/organization/nodes/${id}`, payload));

/** Deactivates an organization node (/organization/nodes/:id/deactivate). */
export const deactivateOrganizationNode = (id: number): Promise<OrganizationNodeDto> =>
  unwrap<OrganizationNodeDto>(axiosClient.patch(`/organization/nodes/${id}/deactivate`));

/** Reactivates a previously deactivated organization node (/organization/nodes/:id/activate). */
export const activateOrganizationNode = (id: number): Promise<OrganizationNodeDto> =>
  unwrap<OrganizationNodeDto>(axiosClient.patch(`/organization/nodes/${id}/activate`));

// ── Organization (Tenant) Creation API ───────────────────────────────
// Distinct from creating an organizational unit: this creates a new
// Organization/Tenant together with its automatic Root Organizational Unit.

export interface CreateOrganizationInput {
  legalName: string;
  slug: string;
  shortName?: string | null;
  description?: string | null;
  countryId?: number | null;
  governorateId?: number | null;
  districtId?: number | null;
  email?: string | null;
  website?: string | null;
}

export const createOrganization = async (payload: CreateOrganizationInput): Promise<OrganizationSettings> => {
  const res = await axiosClient.post<{ success: boolean; data: OrganizationSettings }>('/organization', payload);
  return res.data.data;
};

// ── Administration APIs (contracts mirrored from backend/src/routes) ──


export interface Permission { id: number; code: string; nameAr: string; descriptionAr?: string | null; module?: string | null; }
export interface Role {
  id: number; code: string; organizationId: number | null; nameAr: string; nameEn: string | null;
  description: string | null; isSystem: boolean; isActive: boolean; permissions: Permission[];
}
export interface ReferenceList { id: number; key: string; nameAr: string; nameEn: string | null; items?: ReferenceItem[]; }
export type WhatsAppProvider = 'meta' | 'twilio' | 'custom';
export interface WhatsAppNotificationSettings {
  enabled?: boolean;
  provider?: WhatsAppProvider;
  sendReference?: boolean;
  sendPin?: boolean;
  sendTrackingUrl?: boolean;
  notifyOnStatusChange?: boolean;
  notifyOnResolved?: boolean;
  notifyOnClosed?: boolean;
  removeApiKey?: boolean;
  apiKey?: string;
  phoneNumberId?: string;
}
export interface OrganizationNotificationSettings {
  whatsapp?: WhatsAppNotificationSettings;
  [key: string]: unknown;
}
export interface OrganizationSettings {
  id: number; legalName: string; shortName: string | null; slug: string; logoUrl: string | null; faviconUrl: string | null;
  description: string | null; vision: string | null; mission: string | null; phone: string | null; email: string | null;
  website: string | null; country: string | null; countryId: number | null; governorateId: number | null; districtId: number | null;
  city: string | null; address: string | null; defaultLanguage: 'ar' | 'en'; timezone: string | null; primaryColor: string | null;
  secondaryColor: string | null; accentColor: string | null; anonymousComplaintsPolicy: 'allowed' | 'not_allowed' | 'optional';
  notificationSettings?: OrganizationNotificationSettings;
}
export interface OrgUnitType { id: number; code: string; nameAr: string; nameEn: string | null; hierarchyLevel: number; isActive: boolean; allowedParentTypeId: number | null; }
export interface SlaRule { id: number; name: string; complaintType: 'complaint' | 'proposal' | null; categoryItemId: number | null; priorityItemId: number | null; isSensitive: boolean | null; firstResponseHours: number; resolutionHours: number; escalationIntervalHours: number; maxEscalationLevel: number; isActive: boolean; createdAt: string; updatedAt: string; }
export interface AuditLog { id: number; actor: UserRef | null; action: string; entityType: string; entityId: number | null; ipAddress?: string | null; metadata: unknown; createdAt: string; }
export interface RoleTemplate {
  key: string;
  nameAr: string;
  nameEn: string | null;
  description: string | null;
  category?: string;
  recommendedScope: 'all' | 'department' | 'assigned';
  version?: number;
  updatePolicy?: string;
  permissionIds: number[];
  permissions: Permission[];
}
export interface TenantDashboardSummary {
  users: { totalMembers: number; activeUsers: number; inactiveUsers: number; activeSessions: number } | null;
  roles: { total: number; customRoles: number; systemRoles: number; activeRoles: number } | null;
  orgStructure: { totalNodes: number; activeNodes: number } | null;
  outbox: { pending: number; failed: number; sent: number } | null;
  recentActivities: Array<{ id: number; action: string; entityType: string; entityId: number | null; createdAt: string; actor: UserRef | null }> | null;
}

const unwrap = async <T>(request: Promise<{ data: { data: T } }>): Promise<T> => (await request).data.data;
export const fetchRoles = () => unwrap<Role[]>(axiosClient.get('/roles'));
export const fetchRoleTemplates = () => unwrap<RoleTemplate[]>(axiosClient.get('/roles/templates'));
export const applyRoleTemplate = (
  key: string,
  payload: Partial<Pick<Role, 'code' | 'nameAr' | 'nameEn' | 'description'>> & { permissionIds?: number[] } = {}
) => unwrap<Role>(axiosClient.post(`/roles/templates/${encodeURIComponent(key)}/apply`, payload));
export const fetchTenantDashboardSummary = () => unwrap<TenantDashboardSummary>(axiosClient.get('/organization/dashboard-summary'));
export const fetchPermissions = () => unwrap<Permission[]>(axiosClient.get('/roles/permissions'));
export const createRole = (payload: Pick<Role, 'code' | 'nameAr' | 'nameEn' | 'description'> & { permissionIds: number[] }) => unwrap<Role>(axiosClient.post('/roles', payload));
export const updateRole = (id: number, payload: Partial<Pick<Role, 'nameAr' | 'nameEn' | 'description' | 'isActive'>> & { permissionIds?: number[] }) => unwrap<Role>(axiosClient.put(`/roles/${id}`, payload));
export const deleteRole = (id: number) => axiosClient.delete(`/roles/${id}`);
export const fetchOrganization = () => unwrap<OrganizationSettings>(axiosClient.get('/organization'));
export const updateOrganization = (payload: Partial<OrganizationSettings>) => unwrap<OrganizationSettings>(axiosClient.put('/organization', payload));
export interface OrganizationLogoUploadResponse {
  logoUrl: string;
  file: {
    id: number;
    originalFilename: string;
    mimeType: string;
    fileSize: number;
    checksum: string;
    createDate: string;
    writeDate: string;
    createUid: number | null;
    writeUid: number | null;
  };
}
export const uploadOrganizationLogo = (file: File) => {
  const formData = new FormData();
  formData.append('logo', file);
  return unwrap<OrganizationLogoUploadResponse>(
    axiosClient.post('/organization/logo', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
  );
};
export const deleteOrganizationLogo = () => unwrap<{ logoUrl: null }>(axiosClient.delete('/organization/logo'));
export const fetchOrgUnitTypes = () => unwrap<OrgUnitType[]>(axiosClient.get('/org-structure/unit-types'));
export const createOrgUnit = (payload: Record<string, unknown>) => unwrap<OrgUnit>(axiosClient.post('/org-structure/units', payload));
export const updateOrgUnit = (id: number, payload: Record<string, unknown>) => unwrap<OrgUnit>(axiosClient.put(`/org-structure/units/${id}`, payload));
export const deactivateOrgUnit = (id: number) => axiosClient.patch(`/org-structure/units/${id}/deactivate`);
export const fetchReferenceLists = () => unwrap<ReferenceList[]>(axiosClient.get('/reference-data'));
export const fetchAdminReferenceItems = (key: string) => unwrap<ReferenceItem[]>(axiosClient.get(`/reference-data/${key}/items/admin`));
export const createReferenceItem = (key: string, payload: Record<string, unknown>) => unwrap<ReferenceItem>(axiosClient.post(`/reference-data/${key}/items`, payload));
export const updateReferenceItem = (key: string, id: number, payload: Record<string, unknown>) => unwrap<ReferenceItem>(axiosClient.put(`/reference-data/${key}/items/${id}`, payload));
export const deactivateReferenceItem = (key: string, id: number) => axiosClient.patch(`/reference-data/${key}/items/${id}/deactivate`);
export const fetchSlaRules = () => unwrap<SlaRule[]>(axiosClient.get('/sla-rules'));
export const createSlaRule = (payload: Record<string, unknown>) => unwrap<SlaRule>(axiosClient.post('/sla-rules', payload));
export const updateSlaRule = (id: number, payload: Record<string, unknown>) => unwrap<SlaRule>(axiosClient.patch(`/sla-rules/${id}`, payload));
export const evaluateSla = () => unwrap<{ evaluated: number; overdue: number; escalated: number }>(axiosClient.post('/sla-rules/evaluate'));
export const fetchAuditLogs = async (params: { page?: number; limit?: number; entityType?: string; entityId?: string; action?: string; search?: string; dateFrom?: string; dateTo?: string } = {}) => {
  const response = await axiosClient.get<{ data: AuditLog[]; pagination: PaginationInfo }>('/audit-logs', { params });
  return response.data;
};
