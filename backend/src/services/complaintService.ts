import { Prisma } from '@prisma/client';
import fs from 'node:fs/promises';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import * as locationService from './locationService';
import { recordAuditEvent } from './auditService';
import { enqueueNotificationOutbox } from './notificationService';
import { calculateDueDates, computeSlaStatus, matchSlaRule, resolveComplaintSlaFields, slaStatusForStatusChange } from './slaService';
import { assertTrackingPinDeliveryAvailable, sendComplaintReceipt } from './whatsappService';
import generateReferenceCode from '../utils/generateReferenceCode';
import { generatePin, hashPin, verifyPin } from '../utils/pin';
import { resolveActiveItem, resolveActiveItemWithClient } from './referenceDataService';
import { cleanupUploadedFiles, resolveStoredUploadPath } from '../middlewares/upload';

type DatabaseClient = typeof prisma | Prisma.TransactionClient;
type IdInput = string | number | null | undefined;

export interface ComplaintPayload {
  type: 'complaint' | 'proposal';
  isAnonymous?: boolean;
  fullName?: string | null;
  phone?: string | null;
  email?: string | null;
  gender?: string | null;
  ageGroup?: string | null;
  relationship?: string | null;
  beneficiaryExternalId?: string | null;
  governorateId: string | number;
  districtId: string | number;
  village?: string | null;
  category: string;
  priority?: string | null;
  isSensitive?: boolean;
  description: string;
  desiredResolution?: string | null;
  projectReferenceCode?: string | null;
  isRelatedToStaff?: boolean;
  relatedStaffName?: string | null;
  relatedStaffPosition?: string | null;
  staffIncidentDetails?: string | null;
  channel?: string | null;
  consentGiven?: boolean;
}

export interface UploadedComplaintFile {
  originalname: string;
  filename: string;
  mimetype: string;
  size: number;
}

export interface ComplaintFilters {
  page?: string | number;
  limit?: string | number;
  status?: string;
  type?: string;
  governorateId?: string | number;
  districtId?: string | number;
  category?: string;
  priority?: string;
  slaStatus?: string;
  assignment?: string;
  search?: string;
  isSensitive?: string | boolean;
}

/**
 * Trusted complaint read scope, derived ONLY from authenticated RBAC data
 * (`req.user.permissions[].organizationId` / `.orgUnitId` and the authenticated user id).
 * It is never derived from query parameters, body, URL parameters or client headers.
 */
export interface ComplaintVisibility {
  /** `complaints.view_all` granted tenant-wide → every complaint of the tenant. */
  viewAll: boolean;
  /** `complaints.view_own` → complaints assigned directly to the authenticated user. */
  viewOwn: boolean;
  /** Distinct organization nodes carried by complaint read permissions → their assigned complaints. */
  allowedNodeIds: number[];
  /** Authenticated user id used by the `viewOwn` scope. */
  viewerUserId: number | null;
}

export interface ComplaintVisibilitySource {
  organizationId?: number | null;
  userId?: number | null;
  permissions?: Array<{
    code?: string;
    organizationId?: number;
    orgUnitId?: number | null;
  }> | null;
}

const VIEW_ALL_PERMISSION = 'complaints.view_all';
const VIEW_OWN_PERMISSION = 'complaints.view_own';

/** Never-matching predicate, used when the caller holds no applicable read scope. */
const NO_VISIBLE_COMPLAINT: Prisma.complaintsWhereInput = { id: { lt: 0 } };

const toScopeId = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;

/**
 * Builds the complaint read scope of the authenticated caller:
 * - `complaints.view_all` without a node → all tenant complaints;
 * - `complaints.view_all` / `complaints.view_own` with `organization_node_id = N` → the
 *   complaints assigned to node N (exact node only; no subtree traversal);
 * - `complaints.view_own` without a node → complaints assigned directly to the caller;
 * - unassigned complaints are never visible through node scope or `view_own`.
 * Permissions granted for another tenant never apply (the organization context is trusted).
 */
export const resolveComplaintVisibility = (source: ComplaintVisibilitySource): ComplaintVisibility => {
  const organizationId = toScopeId(source.organizationId);
  const visibility: ComplaintVisibility = {
    viewAll: false,
    viewOwn: false,
    allowedNodeIds: [],
    viewerUserId: toScopeId(source.userId),
  };
  if (organizationId === null) return visibility;

  const nodeIds = new Set<number>();
  for (const permission of source.permissions ?? []) {
    if (permission?.organizationId !== organizationId) continue;
    const nodeId = toScopeId(permission.orgUnitId);
    if (permission.code === VIEW_ALL_PERMISSION) {
      if (nodeId === null) visibility.viewAll = true;
      else nodeIds.add(nodeId);
      continue;
    }
    if (permission.code === VIEW_OWN_PERMISSION) {
      visibility.viewOwn = true;
      if (nodeId !== null) nodeIds.add(nodeId);
    }
  }

  visibility.allowedNodeIds = [...nodeIds].sort((left, right) => left - right);
  return visibility;
};

export interface PermissionGrant {
  code: string;
  orgUnitId: number | null;
}

export interface ComplaintActorScope {
  userId: number;
  tenantId: number;
  grants: PermissionGrant[];
}

export const assertComplaintActorScopeTenant = (
  parsedOrganizationId: number,
  actorScope: ComplaintActorScope | null | undefined
): void => {
  if (
    !Number.isSafeInteger(parsedOrganizationId) ||
    parsedOrganizationId <= 0 ||
    !actorScope ||
    typeof actorScope !== 'object' ||
    !Number.isSafeInteger(actorScope.userId) ||
    actorScope.userId <= 0 ||
    !Number.isSafeInteger(actorScope.tenantId) ||
    actorScope.tenantId <= 0 ||
    actorScope.tenantId !== parsedOrganizationId ||
    !Array.isArray(actorScope.grants)
  ) {
    throw new ApiError(403, 'غير مصرح: سياق المؤسسة والصلاحيات غير صالح');
  }
};

export const resolveComplaintActorScope = (
  tenantId: IdInput,
  user?: { id?: number; permissions?: Array<{ code?: string; organizationId?: number; orgUnitId?: number | null }> | null } | null
): ComplaintActorScope => {
  const parsedTenantId = requireOrganizationId(tenantId);
  const userId = toPositiveInteger(user?.id);
  if (!userId || !user?.permissions || !Array.isArray(user.permissions)) {
    throw new ApiError(403, 'غير مصرح: تعذر التحقق من هوية وسياق صلاحيات المستخدم');
  }

  const grants: PermissionGrant[] = [];
  for (const p of user.permissions) {
    if (p && p.organizationId === parsedTenantId && typeof p.code === 'string') {
      const orgUnitId = toScopeId(p.orgUnitId);
      grants.push({ code: p.code, orgUnitId });
    }
  }

  return {
    userId,
    tenantId: parsedTenantId,
    grants,
  };
};

export const hasNodePermission = (
  scope: ComplaintActorScope,
  permissionCode: string,
  nodeId: number | null
): boolean => {
  if (!scope || !scope.grants || !Array.isArray(scope.grants)) return false;

  if (nodeId === null) {
    return scope.grants.some((g) => g.code === permissionCode && g.orgUnitId === null);
  }

  return scope.grants.some(
    (g) => g.code === permissionCode && (g.orgUnitId === null || g.orgUnitId === nodeId)
  );
};

/**
 * Authorizes access to assignment candidates against the existing complaint, not only
 * against a client-supplied target organization node. Mirrors the source-scope gate used
 * by assignComplaint so a caller cannot enumerate staff by changing query parameters.
 */
export const assertComplaintAssignmentAccess = async (
  organizationId: IdInput,
  id: IdInput,
  actorScope: ComplaintActorScope,
  targetOrganizationNodeId?: unknown
): Promise<void> => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const parsedId = requireComplaintId(id);
  assertComplaintActorScopeTenant(parsedOrganizationId, actorScope);

  const hasTargetNodeId = targetOrganizationNodeId !== undefined && targetOrganizationNodeId !== null && targetOrganizationNodeId !== '';
  const targetNodeId = !hasTargetNodeId
    ? null
    : (typeof targetOrganizationNodeId === 'string' || typeof targetOrganizationNodeId === 'number')
      ? toPositiveInteger(targetOrganizationNodeId)
      : null;
  if (hasTargetNodeId && targetNodeId === null) {
    throw new ApiError(400, 'الوحدة التنظيمية المحددة غير صالحة');
  }

  const complaint = await prisma.complaints.findFirst({
    where: { id: parsedId, organization_id: parsedOrganizationId },
    select: { id: true, assigned_to_organization_id: true },
  });
  if (!complaint) throw new ApiError(404, NOT_FOUND_ERROR);

  const sourceNodeId = complaint.assigned_to_organization_id;
  // A node-assigned complaint with no target node is a return-to-central operation,
  // which clears the employee assignment. There are no employee candidates to enumerate.
  if (sourceNodeId !== null && targetNodeId === null) {
    throw new ApiError(404, NOT_FOUND_ERROR);
  }

  const hasTenantWideAssignment = hasNodePermission(actorScope, 'complaints.assign', null);
  let authorized = hasTenantWideAssignment;

  if (!authorized && sourceNodeId === null) {
    // An unassigned complaint can only be routed by a tenant-wide assignment grant.
    authorized = false;
  } else if (!authorized && sourceNodeId !== null && targetNodeId === sourceNodeId) {
    authorized = hasNodePermission(actorScope, 'complaints.assign', sourceNodeId);
  } else if (!authorized && sourceNodeId !== null) {
    // Cross-node transfer and return to central triage require transfer authority on the source.
    authorized = hasNodePermission(actorScope, 'complaints.transfer', sourceNodeId);
  }

  if (!authorized) throw new ApiError(404, NOT_FOUND_ERROR);
};

export const assertComplaintOperationalAuthority = (
  complaint: { id: number; assigned_to_organization_id: number | null },
  scope: ComplaintActorScope,
  requiredPermission: string = 'complaints.assign'
): void => {
  if (!scope || !scope.userId || !scope.tenantId) {
    throw new ApiError(403, 'غير مصرح: سياق الصلاحيات غير متوفر');
  }

  const isAuthorized = hasNodePermission(
    scope,
    requiredPermission,
    complaint.assigned_to_organization_id
  );

  if (!isAuthorized) {
    // Stage 9 existence-hiding security contract: out of operational scope yields 404
    throw new ApiError(404, NOT_FOUND_ERROR);
  }
};

/**
 * Translates a read scope into an additional Prisma predicate (OR between the applicable
 * scopes). `undefined` means "no read-scope enforcement" and preserves the tenant-wide
 * behaviour of internal/mutation callers.
 */
const buildComplaintVisibilityFilter = (
  visibility?: ComplaintVisibility
): Prisma.complaintsWhereInput | null => {
  if (!visibility) return null;
  if (visibility.viewAll) return null;

  const clauses: Prisma.complaintsWhereInput[] = [];
  if (visibility.viewOwn && visibility.viewerUserId !== null) {
    clauses.push({ assigned_to_user_id: visibility.viewerUserId });
  }
  if (visibility.allowedNodeIds.length > 0) {
    clauses.push({ assigned_to_organization_id: { in: [...visibility.allowedNodeIds] } });
  }
  if (clauses.length === 0) return NO_VISIBLE_COMPLAINT;
  return clauses.length === 1 ? clauses[0] : { OR: clauses };
};

const withComplaintVisibility = (
  where: Prisma.complaintsWhereInput,
  visibility?: ComplaintVisibility
): Prisma.complaintsWhereInput => {
  const visibilityFilter = buildComplaintVisibilityFilter(visibility);
  return visibilityFilter ? { AND: [where, visibilityFilter] } : where;
};

const REF_ITEM_SELECT = {
  id: true,
  code: true,
  label_ar: true,
  label_en: true,
} satisfies Prisma.reference_list_itemsSelect;

const BASE_COMPLAINT_SELECT = {
  id: true,
  reference_code: true,
  type: true,
  is_anonymous: true,
  governorate_id: true,
  district_id: true,
  village: true,
  is_sensitive: true,
  description: true,
  desired_resolution: true,
  status: true,
  consent_given: true,
  assigned_to_user_id: true,
  assigned_to_organization_id: true,
  sla_rule_id: true,
  sla_due_at: true,
  sla_first_response_due_at: true,
  sla_first_responded_at: true,
  sla_status: true,
  escalation_level: true,
  last_escalated_at: true,
  create_date: true,
  write_date: true,
  create_uid: true,
  write_uid: true,
  category_item_id: true,
  channel_item_id: true,
  priority_item_id: true,
  organization_id: true,
  complainant_id: true,
  tracking_pin_hash: true,
  project_reference_code: true,
  is_related_to_staff: true,
  related_staff_name: true,
  related_staff_position: true,
  staff_incident_details: true,
  workflow_state_id: true,
  complainants: {
    select: {
      id: true,
      organization_id: true,
      full_name: true,
      phone: true,
      email: true,
      gender_item_id: true,
      age_group_item_id: true,
      relationship_item_id: true,
      beneficiary_external_id: true,
      create_date: true,
      write_date: true,
      create_uid: true,
      write_uid: true,
    },
  },
  governorates: {
    select: { id: true, name_en: true, name_ar: true },
  },
  districts: {
    select: { id: true, name_en: true, name_ar: true },
  },
  complaint_attachments: true,
  users_complaints_assigned_to_user_idTousers: {
    select: { id: true, full_name: true, email: true },
  },
  organizations_complaints_assigned_to_organization_idToorganizations: {
    select: { id: true, legal_name: true, code: true, is_active: true, deleted_at: true },
  },
  reference_list_items_complaints_category_item_idToreference_list_items: {
    select: REF_ITEM_SELECT,
  },
  reference_list_items_complaints_channel_item_idToreference_list_items: {
    select: REF_ITEM_SELECT,
  },
  reference_list_items_complaints_priority_item_idToreference_list_items: {
    select: REF_ITEM_SELECT,
  },
} satisfies Prisma.complaintsSelect;

const DETAIL_COMPLAINT_SELECT = {
  ...BASE_COMPLAINT_SELECT,
  complaint_status_history: true,
  complaint_escalation_events: { orderBy: { created_at: 'asc' as const } },
} satisfies Prisma.complaintsSelect;

type BaseComplaint = Prisma.complaintsGetPayload<{ select: typeof BASE_COMPLAINT_SELECT }>;
type DetailComplaint = Prisma.complaintsGetPayload<{ select: typeof DETAIL_COMPLAINT_SELECT }>;
type ComplaintRecord = BaseComplaint | DetailComplaint;
type ReferenceItem = Prisma.reference_list_itemsGetPayload<{ select: typeof REF_ITEM_SELECT }>;

const CREATE_ERROR = 'تعذر توليد رقم مرجعي فريد، الرجاء المحاولة لاحقاً';
const NOT_FOUND_ERROR = 'الطلب غير موجود';
const INVALID_TRACKING_ERROR = 'رقم مرجعي أو رمز متابعة غير صحيح';
const INVALID_LOCATION_ERROR = 'المحافظة أو المديرية غير صالحة';
const WORKFLOW_CODE = 'complaint_default';
const INVALID_TRANSITION_ERROR = 'انتقال حالة الطلب غير مسموح ضمن سير العمل الحالي';
const RECLASSIFIABLE_STATUSES = ['new', 'in_review', 'resolved'] as const;
const REOPENABLE_STATUSES = ['resolved', 'closed'] as const;

export const isComplaintReopening = (previousStatus: string, nextStatus: string): boolean =>
  nextStatus === 'in_review' && (REOPENABLE_STATUSES as readonly string[]).includes(previousStatus);

export const assertReopeningReason = (previousStatus: string, nextStatus: string, reason: string | null): void => {
  if (isComplaintReopening(previousStatus, nextStatus) && (!reason || reason.trim() === '')) {
    throw new ApiError(422, 'سبب إعادة الفتح مطلوب ولا يمكن أن يكون فارغاً');
  }
};

type ReclassificationPayload = {
  category?: unknown;
  priority?: unknown;
};

const jsonDate = (value: Date | null | undefined): string | null => value ? value.toISOString() : null;

const nextWriteDate = (now: Date, previous: Date): Date =>
  new Date(Math.max(now.getTime(), previous.getTime() + 1));

const ruleSnapshot = (rule: {
  complaint_type: string | null;
  category_item_id: number | null;
  priority_item_id: number | null;
  is_sensitive: boolean | null;
  first_response_hours: number;
  resolution_hours: number;
  escalation_interval_hours: number;
  max_escalation_level: number;
  is_active: boolean;
}) => ({
  complaintType: rule.complaint_type,
  categoryItemId: rule.category_item_id,
  priorityItemId: rule.priority_item_id,
  isSensitive: rule.is_sensitive,
  firstResponseHours: rule.first_response_hours,
  resolutionHours: rule.resolution_hours,
  escalationIntervalHours: rule.escalation_interval_hours,
  maxEscalationLevel: rule.max_escalation_level,
  isActive: rule.is_active,
});

const complianceOutcome = (actual: Date | null, due: Date | null, asOf: Date): string | null => {
  if (!due) return null;
  if (actual) return actual.getTime() <= due.getTime() ? 'met' : 'breached';
  return asOf.getTime() <= due.getTime() ? 'pending' : 'breached';
};

const requiredComplianceOutcome = (actual: Date | null, due: Date, asOf: Date): string => {
  const outcome = complianceOutcome(actual, due, asOf);
  if (!outcome) throw new ApiError(500, 'تعذر حساب نتيجة مهلة الشكوى');
  return outcome;
};

const forcesSensitive = (meta: Prisma.JsonValue | null): boolean =>
  !!meta && typeof meta === 'object' && !Array.isArray(meta) && (meta as { forcesSensitive?: unknown }).forcesSensitive === true;

const getWorkflowState = async (client: DatabaseClient, stateCode: string) => {
  const definition = await client.workflow_definitions.findFirst({
    where: { code: WORKFLOW_CODE, organization_id: null, is_active: true },
    select: { id: true },
  });
  if (!definition) throw new ApiError(503, 'سير عمل الشكاوى غير مهيأ');

  const state = await client.workflow_states.findFirst({
    where: { workflow_definition_id: definition.id, code: stateCode },
    select: { id: true },
  });
  if (!state) throw new ApiError(500, `حالة سير العمل '${stateCode}' غير مهيأة`);
  return { definitionId: definition.id, stateId: state.id };
};

const toPositiveInteger = (value: IdInput): number | null => {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const requireOrganizationId = (value: IdInput): number => {
  const parsed = toPositiveInteger(value);
  if (parsed === null) {
    throw new ApiError(500, 'خطأ داخلي: لم يتم تحديد سياق المؤسسة قبل تنفيذ العملية');
  }
  return parsed;
};

const requireComplaintId = (value: IdInput): number => {
  const parsed = toPositiveInteger(value);
  if (parsed === null) throw new ApiError(404, NOT_FOUND_ERROR);
  return parsed;
};

const mapReferenceItem = (item: ReferenceItem | null) =>
  item
    ? {
        id: item.id,
        code: item.code,
        labelAr: item.label_ar,
        labelEn: item.label_en,
      }
    : null;

const collectComplainantReferenceIds = (complaints: ComplaintRecord[]): number[] => {
  const ids = complaints.flatMap((complaint) => {
    const complainant = complaint.complainants;
    return complainant
      ? [complainant.gender_item_id, complainant.age_group_item_id, complainant.relationship_item_id]
      : [];
  });
  return [...new Set(ids.filter((id): id is number => id !== null))];
};

const loadComplainantReferenceItems = async (
  complaints: ComplaintRecord[],
  client: DatabaseClient
): Promise<Map<number, ReferenceItem>> => {
  const ids = collectComplainantReferenceIds(complaints);
  if (ids.length === 0) return new Map();

  const items = await client.reference_list_items.findMany({
    where: { id: { in: ids } },
    select: REF_ITEM_SELECT,
  });
  return new Map(items.map((item) => [item.id, item]));
};

const mapComplainant = (
  complainant: BaseComplaint['complainants'],
  referenceItems: Map<number, ReferenceItem>
) => {
  if (!complainant) return null;
  return {
    id: complainant.id,
    organizationId: complainant.organization_id,
    fullName: complainant.full_name,
    phone: complainant.phone,
    email: complainant.email,
    genderItemId: complainant.gender_item_id,
    ageGroupItemId: complainant.age_group_item_id,
    relationshipItemId: complainant.relationship_item_id,
    beneficiaryExternalId: complainant.beneficiary_external_id,
    createDate: complainant.create_date,
    writeDate: complainant.write_date,
    createUid: complainant.create_uid,
    writeUid: complainant.write_uid,
    createdAt: complainant.create_date,
    updatedAt: complainant.write_date,
    genderItem: complainant.gender_item_id ? mapReferenceItem(referenceItems.get(complainant.gender_item_id) || null) : null,
    ageGroupItem: complainant.age_group_item_id
      ? mapReferenceItem(referenceItems.get(complainant.age_group_item_id) || null)
      : null,
    relationshipItem: complainant.relationship_item_id
      ? mapReferenceItem(referenceItems.get(complainant.relationship_item_id) || null)
      : null,
  };
};

const mapComplaint = (complaint: ComplaintRecord, referenceItems: Map<number, ReferenceItem>) => {
  const categoryItem = mapReferenceItem(
    complaint.reference_list_items_complaints_category_item_idToreference_list_items
  );
  const channelItem = mapReferenceItem(
    complaint.reference_list_items_complaints_channel_item_idToreference_list_items
  );
  const priorityItem = mapReferenceItem(
    complaint.reference_list_items_complaints_priority_item_idToreference_list_items
  );

  const result: Record<string, unknown> = {
    id: complaint.id,
    referenceCode: complaint.reference_code,
    organizationId: complaint.organization_id,
    complainantId: complaint.complainant_id,
    createUid: complaint.create_uid,
    writeUid: complaint.write_uid,
    createdByUserId: complaint.create_uid,
    type: complaint.type,
    isAnonymous: complaint.is_anonymous,
    trackingPinHash: complaint.tracking_pin_hash,
    governorateId: complaint.governorate_id,
    districtId: complaint.district_id,
    village: complaint.village,
    categoryItemId: complaint.category_item_id,
    priorityItemId: complaint.priority_item_id,
    isSensitive: complaint.is_sensitive,
    description: complaint.description,
    desiredResolution: complaint.desired_resolution,
    projectReferenceCode: complaint.project_reference_code,
    isRelatedToStaff: complaint.is_related_to_staff,
    relatedStaffName: complaint.related_staff_name,
    relatedStaffPosition: complaint.related_staff_position,
    staffIncidentDetails: complaint.staff_incident_details,
    channelItemId: complaint.channel_item_id,
    status: complaint.status,
    workflowStateId: complaint.workflow_state_id,
    consentGiven: complaint.consent_given,
    assignedToUserId: complaint.assigned_to_user_id,
    assignedToOrganizationId: complaint.assigned_to_organization_id,
    slaRuleId: complaint.sla_rule_id,
    slaDueAt: complaint.sla_due_at,
    slaFirstResponseDueAt: complaint.sla_first_response_due_at,
    slaFirstRespondedAt: complaint.sla_first_responded_at,
    slaStatus: complaint.sla_status,
    escalationLevel: complaint.escalation_level,
    lastEscalatedAt: complaint.last_escalated_at,
    createDate: complaint.create_date,
    writeDate: complaint.write_date,
    createdAt: complaint.create_date,
    updatedAt: complaint.write_date,
    complainant: mapComplainant(complaint.complainants, referenceItems),
    governorate: {
      id: complaint.governorates.id,
      nameEn: complaint.governorates.name_en,
      nameAr: complaint.governorates.name_ar,
    },
    district: {
      id: complaint.districts.id,
      nameEn: complaint.districts.name_en,
      nameAr: complaint.districts.name_ar,
    },
    attachments: complaint.complaint_attachments.map((attachment) => ({
      id: attachment.id,
      complaintId: attachment.complaint_id,
      originalName: attachment.original_name,
      storedFileName: attachment.stored_file_name,
      mimeType: attachment.mime_type,
      sizeBytes: attachment.size_bytes,
      createDate: attachment.create_date,
      writeDate: attachment.write_date,
      createUid: attachment.create_uid,
      writeUid: attachment.write_uid,
      createdAt: attachment.create_date,
      updatedAt: attachment.write_date,
    })),
    assignedTo: complaint.users_complaints_assigned_to_user_idTousers
      ? {
          id: complaint.users_complaints_assigned_to_user_idTousers.id,
          fullName: complaint.users_complaints_assigned_to_user_idTousers.full_name,
          email: complaint.users_complaints_assigned_to_user_idTousers.email,
        }
      : null,
    assignedToOrganization: complaint.organizations_complaints_assigned_to_organization_idToorganizations
      ? {
          id: complaint.organizations_complaints_assigned_to_organization_idToorganizations.id,
          name: complaint.organizations_complaints_assigned_to_organization_idToorganizations.legal_name,
          code: complaint.organizations_complaints_assigned_to_organization_idToorganizations.code,
        }
      : null,
    categoryItem,
    channelItem,
    priorityItem,
    category: categoryItem ? categoryItem.code : null,
    channel: channelItem ? channelItem.code : null,
    priority: priorityItem ? priorityItem.code : null,
  };

  if ('complaint_status_history' in complaint) {
    result.statusHistory = complaint.complaint_status_history.map((history) => ({
      id: history.id,
      complaintId: history.complaint_id,
      fromStatus: history.from_status,
      toStatus: history.to_status,
      note: history.note,
      changedByUserId: history.changed_by_user_id,
      createdAt: history.created_at,
    }));
  }

  if ('complaint_escalation_events' in complaint) {
    result.escalationEvents = complaint.complaint_escalation_events.map((event) => ({
      id: event.id,
      organizationId: event.organization_id,
      complaintId: event.complaint_id,
      slaRuleId: event.sla_rule_id,
      fromLevel: event.from_level,
      toLevel: event.to_level,
      reason: event.reason,
      note: event.note,
      triggeredByUserId: event.triggered_by_user_id,
      createdAt: event.created_at,
    }));
  }

  return result;
};

const resolveComplaintItems = async (payload: ComplaintPayload, organizationId: number) => {
  const [genderItem, ageGroupItem, relationshipItem, categoryItem, channelItem, priorityItem] = await Promise.all([
    payload.gender ? resolveActiveItem('gender', payload.gender, organizationId) : null,
    payload.ageGroup ? resolveActiveItem('age_group', payload.ageGroup, organizationId) : null,
    payload.relationship
      ? resolveActiveItem('complainant_relationship', payload.relationship, organizationId)
      : null,
    resolveActiveItem('complaint_category', payload.category, organizationId),
    resolveActiveItem('channel', payload.channel || 'website', organizationId),
    payload.priority
      ? resolveActiveItem('priority', payload.priority, organizationId)
      : prisma.reference_list_items.findFirst({
          where: {
            is_active: true,
            is_default: true,
            reference_lists: { key: 'priority', OR: [{ organization_id: null }, { organization_id: organizationId }] },
          },
        }),
  ]);
  return { genderItem, ageGroupItem, relationshipItem, categoryItem, channelItem, priorityItem };
};

export const createComplaint = async (
  organizationId: IdInput,
  payload: ComplaintPayload,
  files: UploadedComplaintFile[] = [],
  createdByUserId: IdInput = null
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const parsedCreatedByUserId = createdByUserId === null || createdByUserId === undefined
    ? null
    : toPositiveInteger(createdByUserId);

  const result = await prisma.$transaction(async (tx) => {
    const initialWorkflowState = await getWorkflowState(tx, 'new');
    await locationService.validateGovernorateDistrictPair(payload.governorateId, payload.districtId);
    const governorateId = toPositiveInteger(payload.governorateId);
    const districtId = toPositiveInteger(payload.districtId);
    if (governorateId === null || districtId === null) throw new ApiError(422, INVALID_LOCATION_ERROR);
    const { genderItem, ageGroupItem, relationshipItem, categoryItem, channelItem, priorityItem } = await resolveComplaintItems(
      payload,
      parsedOrganizationId
    );

    let complainantId: number | null = null;
    const hasIdentityData =
      !payload.isAnonymous && (payload.fullName || payload.phone || payload.email || payload.relationship);
    if (hasIdentityData) {
      const now = new Date();
      const complainant = await tx.complainants.create({
        data: {
          organization_id: parsedOrganizationId,
          full_name: payload.fullName || null,
          phone: payload.phone || null,
          email: payload.email || null,
          gender_item_id: genderItem ? genderItem.id : null,
          age_group_item_id: ageGroupItem ? ageGroupItem.id : null,
          relationship_item_id: relationshipItem ? relationshipItem.id : null,
          beneficiary_external_id: payload.beneficiaryExternalId || null,
          create_date: now,
          write_date: now,
          create_uid: parsedCreatedByUserId,
          write_uid: parsedCreatedByUserId,
        },
      });
      complainantId = complainant.id;
    }

    let referenceCode: string | undefined;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = generateReferenceCode();
      const existing = await tx.complaints.findUnique({
        where: { reference_code: candidate },
        select: { id: true },
      });
      if (!existing) {
        referenceCode = candidate;
        break;
      }
    }
    if (!referenceCode) throw new ApiError(500, CREATE_ERROR);

    const trackingPin = generatePin();
    const trackingPinHash = await hashPin(trackingPin);
    const now = new Date();
    const categoryMeta = categoryItem.meta;
    const categoryForcesSensitive =
      categoryMeta !== null &&
      typeof categoryMeta === 'object' &&
      !Array.isArray(categoryMeta) &&
      Boolean(categoryMeta.forcesSensitive);
    const isSensitive = !!payload.isSensitive || categoryForcesSensitive;
    const slaFields = await resolveComplaintSlaFields(tx, parsedOrganizationId, {
      type: payload.type,
      categoryItemId: categoryItem.id,
      priorityItemId: priorityItem ? priorityItem.id : null,
      isSensitive,
      createdAt: now,
    });
    const complaint = await tx.complaints.create({
      data: {
        reference_code: referenceCode,
        organization_id: parsedOrganizationId,
        complainant_id: complainantId,
        tracking_pin_hash: trackingPinHash,
        create_uid: parsedCreatedByUserId,
        write_uid: parsedCreatedByUserId,
        type: payload.type,
        is_anonymous: !!payload.isAnonymous,
        governorate_id: governorateId,
        district_id: districtId,
        village: payload.village || null,
        category_item_id: categoryItem.id,
        channel_item_id: channelItem.id,
        priority_item_id: priorityItem ? priorityItem.id : null,
        is_sensitive: isSensitive,
        description: payload.description,
        desired_resolution: payload.desiredResolution || null,
        project_reference_code: payload.projectReferenceCode || null,
        is_related_to_staff: !!payload.isRelatedToStaff,
        related_staff_name: payload.isRelatedToStaff ? payload.relatedStaffName || null : null,
        related_staff_position: payload.isRelatedToStaff ? payload.relatedStaffPosition || null : null,
        staff_incident_details: payload.isRelatedToStaff ? payload.staffIncidentDetails || null : null,
        consent_given: !!payload.consentGiven,
        status: 'new',
        workflow_state_id: initialWorkflowState.stateId,
        create_date: now,
        write_date: now,
        ...slaFields,
      },
      select: { id: true },
    });

    if (files.length > 0) {
      await tx.complaint_attachments.createMany({
        data: files.map((file) => {
          const attachmentNow = new Date();
          return {
            complaint_id: complaint.id,
            original_name: file.originalname,
            stored_file_name: file.filename,
            mime_type: file.mimetype,
            size_bytes: file.size,
            create_date: attachmentNow,
            write_date: attachmentNow,
            create_uid: parsedCreatedByUserId,
            write_uid: parsedCreatedByUserId,
          };
        }),
      });
    }

    await tx.complaint_status_history.create({
      data: {
        complaint_id: complaint.id,
        from_status: null,
        to_status: 'new',
        note: 'تم إنشاء الطلب',
        changed_by_user_id: parsedCreatedByUserId,
        created_at: new Date(),
      },
    });
    
    const creationAuditId = await recordAuditEvent(tx, {
      organizationId: parsedOrganizationId,
      actorUserId: parsedCreatedByUserId,
      action: 'complaint.created',
      entityType: 'complaint',
      entityId: complaint.id,
      metadata: { referenceCode, type: payload.type, status: 'new' },
    });

    const staffMembers = await tx.user_roles.findMany({
      where: {
        organization_id: parsedOrganizationId,
        users: {
          is_active: true,
          user_organizations: {
            some: { organization_id: parsedOrganizationId, is_active: true },
          },
        },
        roles: {
          is_active: true,
          OR: [{ organization_id: parsedOrganizationId }, { organization_id: null }],
          role_permissions: {
            some: {
              // A newly created complaint is unassigned, so only tenant-wide inbox viewers
              // are eligible; view_own alone cannot see it until assignment.
              permissions: { code: 'complaints.view_all' },
            },
          },
        },
      },
      select: { user_id: true },
    });
    const recipientIds = [...new Set(staffMembers.map((r) => r.user_id))];
    
    await Promise.all(
      recipientIds.map((userId) =>
        enqueueNotificationOutbox(tx, {
          organizationId: parsedOrganizationId,
          userId,
          complaintId: complaint.id,
          idempotencyKey: `complaint-created:${parsedOrganizationId}:${complaint.id}:${creationAuditId}:${userId}`,
          notificationType: 'complaint.created',
          title: payload.type === 'proposal' ? 'مقترح جديد' : 'شكوى جديدة',
          message: `تم استلام ${payload.type === 'proposal' ? 'مقترح جديد' : 'شكوى جديدة'} برقم مرجعي ${referenceCode}`,
          entityType: 'complaint',
          entityId: complaint.id,
          metadata: { referenceCode, type: payload.type, creationAuditId, recipientRole: 'complaint_inbox' },
        })
      )
    );

    const created = await tx.complaints.findUnique({
      where: { id: complaint.id },
      select: BASE_COMPLAINT_SELECT,
    });
    if (!created) throw new ApiError(500, 'تعذر قراءة الشكوى بعد إنشائها');
    const referenceItems = await loadComplainantReferenceItems([created], tx);
    return { 
      complaint: mapComplaint(created, referenceItems), 
      trackingPin, 
      referenceCode, 
      phone: payload.phone 
    };
  });

  // Safe async WhatsApp notification (fire and forget)
  if (result.phone && result.referenceCode) {
    sendComplaintReceipt(parsedOrganizationId, result.phone, result.referenceCode, result.trackingPin)
      .catch(() => console.error('[WhatsApp] Receipt delivery failed after dispatch.'));
  }

  return { complaint: result.complaint, trackingPin: result.trackingPin };
};

export const listComplaints = async (
  organizationId: IdInput,
  filters: ComplaintFilters = {},
  visibility?: ComplaintVisibility
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const page = Number.parseInt(String(filters.page || ''), 10) || 1;
  const limit = Number.parseInt(String(filters.limit || ''), 10) || 20;
  const where: Prisma.complaintsWhereInput = { organization_id: parsedOrganizationId };
  const compoundFilters: Prisma.complaintsWhereInput[] = [];

  if (filters.status) where.status = filters.status as Prisma.complaintsWhereInput['status'];
  if (filters.type) where.type = filters.type as Prisma.complaintsWhereInput['type'];
  if (filters.governorateId !== undefined) {
    const governorateId = toPositiveInteger(filters.governorateId);
    if (governorateId === null) throw new ApiError(422, INVALID_LOCATION_ERROR);
    where.governorate_id = governorateId;
  }
  if (filters.districtId !== undefined) {
    const districtId = toPositiveInteger(filters.districtId);
    if (districtId === null) throw new ApiError(422, INVALID_LOCATION_ERROR);
    where.district_id = districtId;
  }
  if (filters.category) {
    const categoryItem = await resolveActiveItem(
      'complaint_category',
      filters.category,
      parsedOrganizationId
    );
    where.category_item_id = categoryItem.id;
  }
  if (filters.priority) {
    const priorityItem = await resolveActiveItem(
      'priority',
      filters.priority,
      parsedOrganizationId
    );
    where.priority_item_id = priorityItem.id;
  }
  if (filters.slaStatus) where.sla_status = filters.slaStatus;
  if (filters.assignment === 'unassigned') {
    where.assigned_to_user_id = null;
    where.assigned_to_organization_id = null;
  } else if (filters.assignment === 'assigned') {
    compoundFilters.push({ OR: [
      { assigned_to_user_id: { not: null } },
      { assigned_to_organization_id: { not: null } },
    ] });
  } else if (filters.assignment === 'mine') {
    // A missing trusted actor must never broaden this filter to the whole tenant.
    where.assigned_to_user_id = visibility?.viewerUserId ?? -1;
  }
  if (filters.search) {
    const search = filters.search.trim();
    if (search) {
      compoundFilters.push({ OR: [
        { reference_code: { contains: search, mode: 'insensitive' } },
        { description: { contains: search, mode: 'insensitive' } },
        { complainants: { full_name: { contains: search, mode: 'insensitive' } } },
      ] });
    }
  }
  if (compoundFilters.length > 0) where.AND = compoundFilters;
  if (filters.isSensitive !== undefined) {
    where.is_sensitive = filters.isSensitive === 'true' || filters.isSensitive === true;
  }

  // Tenant scope + trusted read visibility (view_all | assigned to me | assigned to one of
  // my organization nodes). Existing filter semantics are untouched.
  const scopedWhere = withComplaintVisibility(where, visibility);

  const [rows, total] = await Promise.all([
    prisma.complaints.findMany({
      where: scopedWhere,
      select: BASE_COMPLAINT_SELECT,
      orderBy: { create_date: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.complaints.count({ where: scopedWhere }),
  ]);
  const referenceItems = await loadComplainantReferenceItems(rows, prisma);

  return {
    data: rows.map((row) => mapComplaint(row, referenceItems)),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
};

/**
 * Tenant + read-visibility scoped detail lookup.
 *
 * When `visibility` is provided, complaints outside the caller's trusted read scope are
 * treated exactly like complaints that do not exist → 404 `NOT_FOUND_ERROR` (never 403),
 * preserving the existence-hiding contract of `docs/TENANT_ISOLATION.md`.
 *
 * Callers that mutate or coordinate (e.g. returning the just-escalated complaint)
 * intentionally omit `visibility` and keep the previous tenant-wide behaviour; mutation
 * node scoping is a separate, not-yet-implemented concern (see docs/API_CONVENTIONS.md).
 */
export const getComplaintById = async (
  organizationId: IdInput,
  id: IdInput,
  visibility?: ComplaintVisibility
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const parsedId = requireComplaintId(id);
  const complaint = await prisma.complaints.findFirst({
    where: withComplaintVisibility(
      { id: parsedId, organization_id: parsedOrganizationId },
      visibility
    ),
    select: DETAIL_COMPLAINT_SELECT,
  });
  if (!complaint) throw new ApiError(404, NOT_FOUND_ERROR);
  const referenceItems = await loadComplainantReferenceItems([complaint], prisma);
  return mapComplaint(complaint, referenceItems);
};

export const getComplaintAttachmentForDownload = async (
  organizationId: IdInput,
  complaintId: IdInput,
  attachmentId: IdInput,
  visibility?: ComplaintVisibility
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const parsedComplaintId = requireComplaintId(complaintId);
  const parsedAttachmentId = requireComplaintId(attachmentId);

  const attachment = await prisma.complaint_attachments.findFirst({
    where: {
      id: parsedAttachmentId,
      complaint_id: parsedComplaintId,
      complaints: withComplaintVisibility({ organization_id: parsedOrganizationId }, visibility),
    },
    select: { original_name: true, stored_file_name: true, mime_type: true },
  });
  if (!attachment) throw new ApiError(404, NOT_FOUND_ERROR);

  const filePath = resolveStoredUploadPath(attachment.stored_file_name);
  if (!filePath) throw new ApiError(404, NOT_FOUND_ERROR);

  try {
    const fileStat = await fs.stat(filePath);
    if (!fileStat.isFile()) throw new Error('Attachment is not a regular file');
  } catch {
    throw new ApiError(404, NOT_FOUND_ERROR);
  }

  return {
    filePath,
    originalName: attachment.original_name,
    mimeType: attachment.mime_type,
  };
};

export const getComplaintTransitions = async (
  organizationId: IdInput,
  id: IdInput,
  actorScope: ComplaintActorScope
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const parsedId = requireComplaintId(id);
  assertComplaintActorScopeTenant(parsedOrganizationId, actorScope);
  const complaint = await prisma.complaints.findFirst({
    where: { id: parsedId, organization_id: parsedOrganizationId },
    select: { id: true, status: true, assigned_to_organization_id: true },
  });
  if (!complaint) throw new ApiError(404, NOT_FOUND_ERROR);

  assertComplaintOperationalAuthority(complaint, actorScope, 'complaints.assign');

  const currentWorkflowState = await getWorkflowState(prisma, complaint.status);
  const transitions = await prisma.workflow_transitions.findMany({
    where: {
      workflow_definition_id: currentWorkflowState.definitionId,
      from_state_id: currentWorkflowState.stateId,
    },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      code: true,
      name_ar: true,
      name_en: true,
      workflow_states_workflow_transitions_to_state_idToworkflow_states: {
        select: { code: true },
      },
    },
  });

  const canClose = hasNodePermission(actorScope, 'complaints.close', complaint.assigned_to_organization_id);

  return transitions
    .map((transition) => ({
      id: transition.id,
      code: transition.code,
      nameAr: transition.name_ar,
      nameEn: transition.name_en,
      toStatus: transition.workflow_states_workflow_transitions_to_state_idToworkflow_states.code,
    }))
    .filter((transition) => canClose || transition.toStatus !== 'closed');
};

export const updateComplaintStatus = async (
  organizationId: IdInput,
  id: IdInput,
  newStatus: string,
  note: string | null | undefined,
  changedByUserId: IdInput,
  actorScope: ComplaintActorScope
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const parsedId = requireComplaintId(id);
  const parsedChangedByUserId = toPositiveInteger(changedByUserId);
  assertComplaintActorScopeTenant(parsedOrganizationId, actorScope);

  return prisma.$transaction(async (tx) => {
    const complaint = await tx.complaints.findFirst({
      where: { id: parsedId, organization_id: parsedOrganizationId },
      select: {
        id: true,
        status: true,
        assigned_to_user_id: true,
        assigned_to_organization_id: true,
        sla_due_at: true,
        sla_first_responded_at: true,
        write_date: true,
      },
    });
    if (!complaint) throw new ApiError(404, NOT_FOUND_ERROR);

    assertComplaintOperationalAuthority(complaint, actorScope, 'complaints.assign');

    if (newStatus === 'closed') {
      const canClose = hasNodePermission(actorScope, 'complaints.close', complaint.assigned_to_organization_id);
      if (!canClose) {
        throw new ApiError(403, 'لا تملك صلاحية إغلاق الشكوى');
      }
    }

    const currentWorkflowState = await getWorkflowState(tx, complaint.status);
    const targetWorkflowState = await getWorkflowState(tx, newStatus);
    const transition = await tx.workflow_transitions.findFirst({
      where: {
        workflow_definition_id: currentWorkflowState.definitionId,
        from_state_id: currentWorkflowState.stateId,
        to_state_id: targetWorkflowState.stateId,
      },
      select: { id: true },
    });
    if (!transition) throw new ApiError(409, INVALID_TRANSITION_ERROR);

    const normalizedNote = typeof note === 'string' ? note.trim() : null;
    if (normalizedNote !== null && normalizedNote.length > 1000) {
      throw new ApiError(422, 'الملاحظة يجب ألا تتجاوز 1000 حرف');
    }
    if (newStatus === 'resolved' && (normalizedNote === null || normalizedNote === '')) {
      throw new ApiError(422, 'ملاحظة الحل مطلوبة عند حل الشكوى');
    }
    if (newStatus === 'rejected' && (normalizedNote === null || normalizedNote === '')) {
      throw new ApiError(422, 'سبب الرفض مطلوب عند رفض الشكوى');
    }
    const isReopening = isComplaintReopening(complaint.status, newStatus);
    assertReopeningReason(complaint.status, newStatus, normalizedNote);

    const statusChangedAt = new Date();
    const writeDate = nextWriteDate(statusChangedAt, complaint.write_date);
    const slaPatch = slaStatusForStatusChange({
      previousStatus: complaint.status,
      nextStatus: newStatus,
      slaDueAt: complaint.sla_due_at,
      slaFirstRespondedAt: complaint.sla_first_responded_at,
      now: statusChangedAt,
    });
    const updateResult = await tx.complaints.updateMany({
      where: {
        id: complaint.id,
        organization_id: parsedOrganizationId,
        status: complaint.status,
        write_date: complaint.write_date,
      },
      data: {
        status: newStatus as Prisma.complaintsUpdateInput['status'],
        workflow_state_id: targetWorkflowState.stateId,
        write_date: writeDate,
        write_uid: parsedChangedByUserId,
        ...slaPatch,
      },
    });
    if (updateResult.count !== 1) throw new ApiError(409, INVALID_TRANSITION_ERROR);
    await tx.complaint_status_history.create({
      data: {
        complaint_id: complaint.id,
        from_status: complaint.status,
        to_status: newStatus,
        note: normalizedNote || null,
        changed_by_user_id: parsedChangedByUserId,
        created_at: new Date(),
      },
    });
    const statusAuditId = await recordAuditEvent(tx, {
      organizationId: parsedOrganizationId,
      actorUserId: parsedChangedByUserId,
      action: 'complaint.status_changed',
      entityType: 'complaint',
      entityId: complaint.id,
      metadata: { fromStatus: complaint.status, toStatus: newStatus },
    });
    if (isReopening) {
      await recordAuditEvent(tx, {
        organizationId: parsedOrganizationId,
        actorUserId: parsedChangedByUserId,
        action: 'complaint.reopened',
        entityType: 'complaint',
        entityId: complaint.id,
        metadata: {
          previousStatus: complaint.status,
          nextStatus: newStatus,
          reason: normalizedNote,
          statusAuditId,
        },
      });
    }
    if (complaint.assigned_to_user_id !== null) {
      const assignedUser = await tx.users.findFirst({
        where: {
          id: complaint.assigned_to_user_id,
          is_active: true,
          user_organizations: {
            some: { organization_id: parsedOrganizationId, is_active: true },
          },
          user_roles: {
            some: {
              organization_id: parsedOrganizationId,
              OR: [
                { organization_node_id: complaint.assigned_to_organization_id ?? null },
                { organization_node_id: null },
              ],
              roles: {
                is_active: true,
                OR: [{ organization_id: parsedOrganizationId }, { organization_id: null }],
                role_permissions: {
                  some: {
                    permissions: { code: { in: ['complaints.view_own', 'complaints.view_all'] } },
                  },
                },
              },
            },
          },
        },
        select: { id: true },
      });
      if (assignedUser) {
        await enqueueNotificationOutbox(tx, {
          organizationId: parsedOrganizationId,
          userId: assignedUser.id,
          complaintId: complaint.id,
          idempotencyKey: `complaint-status:${parsedOrganizationId}:${complaint.id}:${statusAuditId}:${assignedUser.id}`,
          notificationType: 'complaint.status_changed',
          title: 'تحديث حالة الشكوى',
          message: `تم تغيير حالة الشكوى إلى ${newStatus}`,
          entityType: 'complaint',
          entityId: complaint.id,
          metadata: { fromStatus: complaint.status, toStatus: newStatus, statusAuditId, recipientRole: 'assignee' },
        });
      }
    }

    const updated = await tx.complaints.findFirst({
      where: { id: complaint.id, organization_id: parsedOrganizationId },
      select: DETAIL_COMPLAINT_SELECT,
    });
    if (!updated) throw new ApiError(404, NOT_FOUND_ERROR);
    const referenceItems = await loadComplainantReferenceItems([updated], tx);
    return mapComplaint(updated, referenceItems);
  });
};

export const reclassifyComplaint = async (
  organizationId: IdInput,
  id: IdInput,
  payload: ReclassificationPayload,
  actorUserId: IdInput,
  actorScope: ComplaintActorScope
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const parsedId = requireComplaintId(id);
  const parsedActorUserId = toPositiveInteger(actorUserId);
  assertComplaintActorScopeTenant(parsedOrganizationId, actorScope);

  const payloadKeys = Object.keys(payload || {});
  if (payloadKeys.some((key) => key !== 'category' && key !== 'priority') || payloadKeys.length === 0) {
    throw new ApiError(422, 'يجب تحديد التصنيف أو الأولوية فقط');
  }
  const hasCategory = Object.prototype.hasOwnProperty.call(payload, 'category');
  const hasPriority = Object.prototype.hasOwnProperty.call(payload, 'priority') && payload.priority !== undefined;
  if (!hasCategory && !hasPriority) throw new ApiError(422, 'يجب تحديد التصنيف أو الأولوية');
  if (hasCategory && (typeof payload.category !== 'string' || payload.category.trim() === '')) {
    throw new ApiError(422, 'تصنيف الشكوى غير صالح');
  }
  if (hasPriority && payload.priority !== null && (typeof payload.priority !== 'string' || payload.priority.trim() === '')) {
    throw new ApiError(422, 'أولوية الشكوى غير صالحة');
  }

  return prisma.$transaction(async (tx) => {
    const complaint = await tx.complaints.findFirst({
      where: { id: parsedId, organization_id: parsedOrganizationId },
      select: {
        id: true,
        type: true,
        status: true,
        category_item_id: true,
        priority_item_id: true,
        is_sensitive: true,
        create_date: true,
        write_date: true,
        sla_rule_id: true,
        sla_due_at: true,
        sla_first_response_due_at: true,
        sla_first_responded_at: true,
        sla_status: true,
        escalation_level: true,
        last_escalated_at: true,
        assigned_to_organization_id: true,
        reference_list_items_complaints_category_item_idToreference_list_items: {
          select: { id: true, code: true, meta: true },
        },
        reference_list_items_complaints_priority_item_idToreference_list_items: {
          select: { id: true, code: true },
        },
      },
    });
    if (!complaint) throw new ApiError(404, NOT_FOUND_ERROR);

    assertComplaintOperationalAuthority(complaint, actorScope, 'complaints.reclassify');
    if (!(RECLASSIFIABLE_STATUSES as readonly string[]).includes(complaint.status)) {
      throw new ApiError(409, 'لا يمكن إعادة تصنيف شكوى نهائية');
    }

    const categoryCode = hasCategory
      ? (payload.category as string).trim()
      : complaint.reference_list_items_complaints_category_item_idToreference_list_items.code;
    const priorityCode = hasPriority
      ? (payload.priority === null ? null : (payload.priority as string).trim())
      : complaint.reference_list_items_complaints_priority_item_idToreference_list_items?.code ?? null;

    const categoryItem = await resolveActiveItemWithClient(tx, 'complaint_category', categoryCode, parsedOrganizationId);
    const priorityItem = priorityCode === null
      ? null
      : await resolveActiveItemWithClient(tx, 'priority', priorityCode, parsedOrganizationId);

    if (categoryItem.id === complaint.category_item_id && (priorityItem?.id ?? null) === complaint.priority_item_id) {
      throw new ApiError(422, 'التصنيف والأولوية المحددان مطابقان للقيم الحالية');
    }

    const nextSensitive = complaint.is_sensitive || forcesSensitive(categoryItem.meta);
    const rule = await matchSlaRule(tx, parsedOrganizationId, {
      type: complaint.type,
      categoryItemId: categoryItem.id,
      priorityItemId: priorityItem?.id ?? null,
      isSensitive: nextSensitive,
      createdAt: complaint.create_date,
    });
    if (!rule) throw new ApiError(422, 'لا توجد قاعدة مهلة معالجة نشطة للتصنيف والأولوية المحددين');

    const now = new Date();
    const writeDate = nextWriteDate(now, complaint.write_date);
    const due = calculateDueDates(complaint.create_date, rule.first_response_hours, rule.resolution_hours);
    const resolvedHistory = await tx.complaint_status_history.findFirst({
      where: { complaint_id: complaint.id, to_status: 'resolved' },
      orderBy: { created_at: 'asc' },
      select: { created_at: true },
    });
    const actualResolutionAt = resolvedHistory?.created_at ?? null;
    if (complaint.status === 'resolved' && !actualResolutionAt) {
      throw new ApiError(409, 'لا يمكن إعادة تصنيف شكوى محلولة دون وقت حل موثوق');
    }
    const nextSlaStatus = complaint.status === 'resolved' && actualResolutionAt
      ? (actualResolutionAt.getTime() <= due.dueAt.getTime() ? 'met' : 'overdue')
      : computeSlaStatus({ slaDueAt: due.dueAt, status: complaint.status, now });
    const previousRule = complaint.sla_rule_id
      ? await tx.sla_rules.findUnique({
          where: { id: complaint.sla_rule_id },
          select: {
            complaint_type: true,
            category_item_id: true,
            priority_item_id: true,
            is_sensitive: true,
            first_response_hours: true,
            resolution_hours: true,
            escalation_interval_hours: true,
            max_escalation_level: true,
            is_active: true,
          },
        })
      : null;
    const previousFirstResponseOutcome = complianceOutcome(
      complaint.sla_first_responded_at,
      complaint.sla_first_response_due_at,
      now
    );
    const previousResolutionOutcome = complianceOutcome(actualResolutionAt, complaint.sla_due_at, now);
    const newFirstResponseOutcome = complaint.sla_first_responded_at
      ? 'not_recomputed'
      : requiredComplianceOutcome(null, due.firstResponseDueAt, now);
    const newResolutionOutcome = requiredComplianceOutcome(actualResolutionAt, due.dueAt, now);

    const updateResult = await tx.complaints.updateMany({
      where: {
        id: complaint.id,
        organization_id: parsedOrganizationId,
        status: complaint.status,
        category_item_id: complaint.category_item_id,
        priority_item_id: complaint.priority_item_id,
        write_date: complaint.write_date,
      },
      data: {
        category_item_id: categoryItem.id,
        priority_item_id: priorityItem?.id ?? null,
        is_sensitive: nextSensitive,
        sla_rule_id: rule.id,
        sla_due_at: due.dueAt,
        sla_first_response_due_at: due.firstResponseDueAt,
        sla_first_responded_at: complaint.sla_first_responded_at,
        sla_status: nextSlaStatus,
        escalation_level: complaint.escalation_level,
        last_escalated_at: complaint.last_escalated_at,
        write_date: writeDate,
        write_uid: parsedActorUserId,
      },
    });
    if (updateResult.count !== 1) throw new ApiError(409, 'تغيرت الشكوى أثناء العملية، أعد المحاولة');

    const previousRuleSnapshot = previousRule ? ruleSnapshot(previousRule) : undefined;
    const newRuleSnapshot = ruleSnapshot(rule);
    const history = await tx.complaint_sla_history.create({
      data: {
        organization_id: parsedOrganizationId,
        complaint_id: complaint.id,
        actor_user_id: parsedActorUserId,
        event_source: 'reclassification',
        recorded_at: now,
        original_cycle_start: complaint.create_date,
        previous_category_item_id: complaint.category_item_id,
        new_category_item_id: categoryItem.id,
        previous_category_code: complaint.reference_list_items_complaints_category_item_idToreference_list_items.code,
        new_category_code: categoryItem.code,
        previous_priority_item_id: complaint.priority_item_id,
        new_priority_item_id: priorityItem?.id ?? null,
        previous_priority_code: complaint.reference_list_items_complaints_priority_item_idToreference_list_items?.code ?? null,
        new_priority_code: priorityItem?.code ?? null,
        previous_is_sensitive: complaint.is_sensitive,
        new_is_sensitive: nextSensitive,
        previous_sla_rule_id: complaint.sla_rule_id,
        new_sla_rule_id: rule.id,
        previous_rule_snapshot: previousRuleSnapshot as Prisma.InputJsonValue | undefined,
        new_rule_snapshot: newRuleSnapshot as Prisma.InputJsonValue,
        previous_first_response_due_at: complaint.sla_first_response_due_at,
        new_first_response_due_at: due.firstResponseDueAt,
        previous_resolution_due_at: complaint.sla_due_at,
        new_resolution_due_at: due.dueAt,
        previous_sla_status: complaint.sla_status,
        new_sla_status: nextSlaStatus,
        actual_first_response_at: complaint.sla_first_responded_at,
        actual_resolution_at: actualResolutionAt,
        previous_first_response_outcome: previousFirstResponseOutcome,
        new_first_response_outcome: newFirstResponseOutcome,
        previous_resolution_outcome: previousResolutionOutcome,
        new_resolution_outcome: newResolutionOutcome,
        evidence_as_of: now,
        previous_escalation_level: complaint.escalation_level,
        new_escalation_level: complaint.escalation_level,
        previous_last_escalated_at: complaint.last_escalated_at,
        new_last_escalated_at: complaint.last_escalated_at,
      },
    });

    await recordAuditEvent(tx, {
      organizationId: parsedOrganizationId,
      actorUserId: parsedActorUserId,
      action: 'complaint.reclassified',
      entityType: 'complaint',
      entityId: complaint.id,
      metadata: {
        previousCategoryItemId: complaint.category_item_id,
        newCategoryItemId: categoryItem.id,
        previousCategoryCode: complaint.reference_list_items_complaints_category_item_idToreference_list_items.code,
        newCategoryCode: categoryItem.code,
        previousPriorityItemId: complaint.priority_item_id,
        newPriorityItemId: priorityItem?.id ?? null,
        previousPriorityCode: complaint.reference_list_items_complaints_priority_item_idToreference_list_items?.code ?? null,
        newPriorityCode: priorityItem?.code ?? null,
        previousIsSensitive: complaint.is_sensitive,
        newIsSensitive: nextSensitive,
        previousSlaRuleId: complaint.sla_rule_id,
        newSlaRuleId: rule.id,
        previousSlaDueAt: jsonDate(complaint.sla_due_at),
        newSlaDueAt: jsonDate(due.dueAt),
        previousSlaFirstResponseDueAt: jsonDate(complaint.sla_first_response_due_at),
        newSlaFirstResponseDueAt: jsonDate(due.firstResponseDueAt),
        previousFirstResponseOutcome,
        newFirstResponseOutcome,
        previousResolutionOutcome,
        newResolutionOutcome,
        previousSlaStatus: complaint.sla_status,
        newSlaStatus: nextSlaStatus,
        previousEscalationLevel: complaint.escalation_level,
        newEscalationLevel: complaint.escalation_level,
        previousLastEscalatedAt: jsonDate(complaint.last_escalated_at),
        newLastEscalatedAt: jsonDate(complaint.last_escalated_at),
        slaHistoryId: history.id,
        originalCycleStart: jsonDate(complaint.create_date),
        reclassifiedAt: jsonDate(now),
      } as Prisma.InputJsonValue,
    });

    const updated = await tx.complaints.findFirst({
      where: { id: complaint.id, organization_id: parsedOrganizationId },
      select: DETAIL_COMPLAINT_SELECT,
    });
    if (!updated) throw new ApiError(404, NOT_FOUND_ERROR);
    const referenceItems = await loadComplainantReferenceItems([updated], tx);
    return mapComplaint(updated, referenceItems);
  });
};

export interface ComplaintAssignmentInput {
  assigneeUserId?: IdInput;
  assigneeOrganizationId?: IdInput;
  reason?: string | null;
}

const parseOptionalAssigneeId = (value: IdInput, invalidMessage: string): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = toPositiveInteger(value);
  if (parsed === null) throw new ApiError(422, invalidMessage);
  return parsed;
};

type AssignmentAuditAction = 'complaint.assigned' | 'complaint.reassigned' | 'complaint.unassigned';

// Classifies the assignment audit event by comparing the persisted assignment before the update
// with the persisted assignment after it. Both assignment columns are fully overwritten on every
// call (omitted, null and '' inputs all resolve to null), so the parsed inputs are exactly the
// resulting persisted values.
// Returns null when the persisted assignment did not change (no assignment event).
const resolveAssignmentAuditAction = (
  previousUserId: number | null,
  previousOrganizationId: number | null,
  nextUserId: number | null,
  nextOrganizationId: number | null
): AssignmentAuditAction | null => {
  if (previousUserId === nextUserId && previousOrganizationId === nextOrganizationId) return null;
  if (nextUserId === null && nextOrganizationId === null) return 'complaint.unassigned';

  const replacedExistingUser = previousUserId !== null && nextUserId !== null && previousUserId !== nextUserId;
  const replacedExistingNode =
    previousOrganizationId !== null &&
    nextOrganizationId !== null &&
    previousOrganizationId !== nextOrganizationId;
  if (replacedExistingUser || replacedExistingNode) return 'complaint.reassigned';

  const clearedExistingUser = previousUserId !== null && nextUserId === null;
  const clearedExistingNode = previousOrganizationId !== null && nextOrganizationId === null;
  if (clearedExistingUser || clearedExistingNode) return 'complaint.unassigned';

  return 'complaint.assigned';
};

export const assignComplaint = async (
  organizationId: IdInput,
  id: IdInput,
  assignment: ComplaintAssignmentInput,
  assignedByUserId: IdInput,
  actorScope: ComplaintActorScope
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const parsedId = requireComplaintId(id);
  let parsedAssigneeUserId = parseOptionalAssigneeId(assignment?.assigneeUserId, 'المستخدم المعيّن غير صالح');
  const parsedAssigneeOrgNodeId = parseOptionalAssigneeId(
    assignment?.assigneeOrganizationId,
    'الوحدة التنظيمية المعيّنة غير صالحة'
  );
  const parsedAssignedByUserId = toPositiveInteger(assignedByUserId);
  assertComplaintActorScopeTenant(parsedOrganizationId, actorScope);

  return prisma.$transaction(async (tx) => {
    const complaint = await tx.complaints.findFirst({
      where: { id: parsedId, organization_id: parsedOrganizationId },
      select: { id: true, assigned_to_user_id: true, assigned_to_organization_id: true },
    });
    if (!complaint) throw new ApiError(404, NOT_FOUND_ERROR);

    const sourceNodeId = complaint.assigned_to_organization_id;

    // 1. Source complaint in-scope validation (existence-hiding contract)
    if (sourceNodeId === null) {
      if (!hasNodePermission(actorScope, 'complaints.assign', null)) {
        throw new ApiError(404, NOT_FOUND_ERROR);
      }
    } else {
      const hasSourceAccess =
        hasNodePermission(actorScope, 'complaints.assign', null) ||
        hasNodePermission(actorScope, 'complaints.assign', sourceNodeId) ||
        hasNodePermission(actorScope, 'complaints.transfer', sourceNodeId);
      if (!hasSourceAccess) {
        throw new ApiError(404, NOT_FOUND_ERROR);
      }
    }

    // 2. Operation-specific permission enforcement
    const isReturningToCentralTriage = sourceNodeId !== null && parsedAssigneeOrgNodeId === null;
    const isCrossNodeTransfer =
      sourceNodeId !== null &&
      parsedAssigneeOrgNodeId !== null &&
      sourceNodeId !== parsedAssigneeOrgNodeId;
    const isSameNodeAssignment =
      sourceNodeId !== null &&
      parsedAssigneeOrgNodeId !== null &&
      sourceNodeId === parsedAssigneeOrgNodeId;

    let returnReason: string | null = null;
    if (isReturningToCentralTriage) {
      const canReturnToCentral =
        hasNodePermission(actorScope, 'complaints.assign', null) ||
        hasNodePermission(actorScope, 'complaints.transfer', sourceNodeId);
      if (!canReturnToCentral) {
        throw new ApiError(403, 'لا تملك صلاحية إعادة الشكوى إلى فرز الشكاوى المركزي');
      }

      const trimmedReason = assignment?.reason?.trim();
      if (!trimmedReason) {
        throw new ApiError(422, 'سبب إعادة الشكوى إلى فرز الشكاوى المركزي مطلوب');
      }
      returnReason = trimmedReason;
      parsedAssigneeUserId = null;
    } else if (isCrossNodeTransfer) {
      const canTransfer =
        hasNodePermission(actorScope, 'complaints.assign', null) ||
        hasNodePermission(actorScope, 'complaints.transfer', sourceNodeId);
      if (!canTransfer) {
        throw new ApiError(403, 'لا تملك صلاحية تحويل الشكوى بين الوحدات التنظيمية');
      }
    } else if (isSameNodeAssignment) {
      const canAssignInNode =
        hasNodePermission(actorScope, 'complaints.assign', null) ||
        hasNodePermission(actorScope, 'complaints.assign', sourceNodeId);
      if (!canAssignInNode) {
        throw new ApiError(403, 'لا تملك صلاحية إسناد الشكاوى في هذه الوحدة التنظيمية');
      }
    }

    if (parsedAssigneeUserId !== null) {
      const assigneeNodeRoleScope = parsedAssigneeOrgNodeId === null
        ? { organization_node_id: null }
        : { OR: [{ organization_node_id: parsedAssigneeOrgNodeId }, { organization_node_id: null }] };
      const assignee = await tx.users.findFirst({
        where: {
          id: parsedAssigneeUserId,
          is_active: true,
          user_organizations: { some: { organization_id: parsedOrganizationId, is_active: true } },
          user_roles: {
            some: {
              organization_id: parsedOrganizationId,
              ...assigneeNodeRoleScope,
              roles: {
                is_active: true,
                OR: [{ organization_id: parsedOrganizationId }, { organization_id: null }],
                role_permissions: {
                  some: { permissions: { code: { in: ['complaints.view_own', 'complaints.view_all'] } } },
                },
              },
            },
          },
        },
        select: { id: true },
      });
      if (!assignee) {
        throw new ApiError(422, 'الموظف غير نشط أو لا يملك عضوية ودوراً فعالاً يتيح له الاطلاع على الشكاوى في نطاق التعيين المحدد');
      }
    }

    if (parsedAssigneeOrgNodeId !== null) {
      const orgNode = await tx.organizations.findFirst({
        where: {
          id: parsedAssigneeOrgNodeId,
          is_active: true,
          deleted_at: null,
          OR: [{ id: parsedOrganizationId }, { root_organization_id: parsedOrganizationId }],
        },
        select: { id: true },
      });
      if (!orgNode) {
        throw new ApiError(422, 'الوحدة التنظيمية المعيّنة غير نشطة أو لا تنتمي إلى مؤسستك');
      }
    }

    const assignmentChangedAt = new Date();
    const updated = await tx.complaints.updateMany({
      where: {
        id: complaint.id,
        organization_id: parsedOrganizationId,
        assigned_to_user_id: complaint.assigned_to_user_id,
        assigned_to_organization_id: complaint.assigned_to_organization_id,
      },
      data: {
        assigned_to_user_id: parsedAssigneeUserId,
        assigned_to_organization_id: parsedAssigneeOrgNodeId,
        write_date: assignmentChangedAt,
      },
    });
    if (updated.count !== 1) throw new ApiError(409, 'تغير تعيين الشكوى قبل إتمام العملية');

    const auditAction = resolveAssignmentAuditAction(
      complaint.assigned_to_user_id,
      complaint.assigned_to_organization_id,
      parsedAssigneeUserId,
      parsedAssigneeOrgNodeId
    );
    // No assignment audit event when the persisted assignment did not change.
    let assignmentAuditId: number | null = null;
    if (auditAction !== null) {
      const metadata: Record<string, any> = {
        previousAssigneeId: complaint.assigned_to_user_id,
        assigneeUserId: parsedAssigneeUserId,
        previousAssigneeOrganizationId: complaint.assigned_to_organization_id,
        assigneeOrganizationId: parsedAssigneeOrgNodeId,
      };
      if (returnReason) {
        metadata.reason = returnReason;
      } else if (assignment?.reason?.trim()) {
        metadata.reason = assignment.reason.trim();
      }

      assignmentAuditId = await recordAuditEvent(tx, {
        organizationId: parsedOrganizationId,
        actorUserId: parsedAssignedByUserId,
        action: auditAction,
        entityType: 'complaint',
        entityId: complaint.id,
        metadata,
      });
    }

    if (auditAction !== null && parsedAssigneeUserId !== null && assignmentAuditId !== null) {
      await enqueueNotificationOutbox(tx, {
        organizationId: parsedOrganizationId,
        userId: parsedAssigneeUserId,
        complaintId: complaint.id,
        idempotencyKey: `complaint-assignment:${parsedOrganizationId}:${complaint.id}:${assignmentAuditId}:${parsedAssigneeUserId}`,
        notificationType: 'complaint.assigned',
        title: 'تم تعيين شكوى لك',
        message: 'تم تعيين شكوى جديدة لك للمتابعة',
        entityType: 'complaint',
        entityId: complaint.id,
        metadata: {
          previousAssigneeId: complaint.assigned_to_user_id,
          previousAssigneeOrganizationId: complaint.assigned_to_organization_id,
          assigneeOrganizationId: parsedAssigneeOrgNodeId,
          assignmentAuditId,
          recipientRole: 'assignee',
        },
      });
    }

    if (isReturningToCentralTriage && auditAction !== null && assignmentAuditId !== null) {
      const adminAssignments = await tx.user_roles.findMany({
        where: {
          organization_id: parsedOrganizationId,
          organization_node_id: null,
          roles: {
            code: 'admin',
            is_active: true,
            scope: 'tenant',
          },
          users: {
            is_active: true,
            user_organizations: {
              some: {
                organization_id: parsedOrganizationId,
                is_active: true,
              },
            },
          },
        },
        select: { user_id: true },
      });
      const recipientUserIds = [...new Set(adminAssignments.map((a) => a.user_id))];
      for (const recipientUserId of recipientUserIds) {
        await enqueueNotificationOutbox(tx, {
          organizationId: parsedOrganizationId,
          userId: recipientUserId,
          complaintId: complaint.id,
          idempotencyKey: `complaint-assignment:${parsedOrganizationId}:${complaint.id}:${assignmentAuditId}:${recipientUserId}`,
          notificationType: 'complaint.assigned',
          title: 'إعادة شكوى إلى فرز الشكاوى المركزي',
          message: 'تمت إعادة شكوى إلى فرز الشكاوى المركزي للمتابعة',
          entityType: 'complaint',
          entityId: complaint.id,
          metadata: {
            previousAssigneeId: complaint.assigned_to_user_id,
            previousAssigneeOrganizationId: complaint.assigned_to_organization_id,
            reason: returnReason,
            assignmentAuditId,
            recipientRole: 'central_triage',
          },
        });
      }
    }

    const result = await tx.complaints.findFirst({
      where: { id: complaint.id, organization_id: parsedOrganizationId },
      select: DETAIL_COMPLAINT_SELECT,
    });
    if (!result) throw new ApiError(404, NOT_FOUND_ERROR);
    const referenceItems = await loadComplainantReferenceItems([result], tx);
    return mapComplaint(result, referenceItems);
  });
};

export const regenerateTrackingPin = async (
  organizationId: IdInput,
  id: IdInput,
  regeneratedByUserId: IdInput,
  actorScope: ComplaintActorScope
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const parsedId = requireComplaintId(id);
  const parsedRegeneratedByUserId = toPositiveInteger(regeneratedByUserId);
  assertComplaintActorScopeTenant(parsedOrganizationId, actorScope);

  // Fail closed before reading or mutating the complaint. The current
  // provider layer does not implement tracking-PIN delivery, so rotating the
  // stored hash would strand the complainant with an unusable new PIN.
  void parsedId;
  void parsedRegeneratedByUserId;
  assertTrackingPinDeliveryAvailable();
};

const SIMPLIFIED_STATUS_MAP: Record<string, string> = {
  new: 'تم استلام الشكوى',
  in_review: 'قيد المراجعة',
  resolved: 'تم الحل',
  closed: 'أُغلقت',
  rejected: 'تم رفض الطلب',
};

export const trackComplaint = async (organizationId: IdInput, referenceCode: string, pin: string) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const complaint = await prisma.complaints.findFirst({
    where: { organization_id: parsedOrganizationId, reference_code: referenceCode },
    select: {
      id: true,
      reference_code: true,
      status: true,
      tracking_pin_hash: true,
      create_date: true,
      write_date: true,
    },
  });
  if (!complaint || !complaint.tracking_pin_hash) throw new ApiError(404, INVALID_TRACKING_ERROR);

  const isValidPin = await verifyPin(pin, complaint.tracking_pin_hash);
  if (!isValidPin) throw new ApiError(404, INVALID_TRACKING_ERROR);

  const statusHistory = await prisma.complaint_status_history.findMany({
    where: { complaint_id: complaint.id },
    orderBy: { created_at: 'asc' },
    select: { from_status: true, to_status: true, created_at: true },
  });

  return {
    referenceCode: complaint.reference_code,
    status: complaint.status,
    statusLabel: SIMPLIFIED_STATUS_MAP[complaint.status] || complaint.status,
    createDate: complaint.create_date,
    writeDate: complaint.write_date,
    submittedAt: complaint.create_date,
    lastUpdatedAt: complaint.write_date,
    statusHistory: statusHistory.map((entry) => ({
      fromStatus: entry.from_status,
      toStatus: entry.to_status,
      createdAt: entry.created_at,
    })),
  };
};

/**
 * GAP-02 / PADR-02: Post-creation attachment upload.
 *
 * Adds one or more files to an existing complaint. A tenant-filtered lookup is followed by
 * explicit read-scope and node-aware assignment authorization, ensuring the caller can only attach
 * files to complaints within their permitted scope. On DB failure the newly written disk files
 * are removed; pre-existing files on the complaint are never touched.
 *
 * Authorization: complaints.assign OR complaints.view_own (enforced at route layer).
 * Tenant isolation: organizationId is always derived server-side, never from the client.
 * No audit action string is emitted (PADR-02 prohibits inventing new audit actions).
 */
export const addComplaintAttachments = async (
  organizationId: IdInput,
  complaintId: IdInput,
  files: UploadedComplaintFile[] | Express.Multer.File[] | unknown,
  visibility: ComplaintVisibility,
  actorScope: ComplaintActorScope,
  uploadedByUserId: IdInput
): Promise<{ id: number; complaintId: number; originalName: string; storedFileName: string; mimeType: string; sizeBytes: number; createDate: Date; writeDate: Date; createdAt: Date }[]> => {
  const uploadedFiles = Array.isArray(files) ? (files as UploadedComplaintFile[]) : [];
  if (uploadedFiles.length === 0) throw new ApiError(400, 'يجب تحديد ملف واحد على الأقل');
  let created: Awaited<ReturnType<typeof prisma.complaint_attachments.create>>[] = [];

  try {
    const parsedOrganizationId = requireOrganizationId(organizationId);
    const parsedComplaintId = requireComplaintId(complaintId);
    const parsedUploadedByUserId = uploadedByUserId === null || uploadedByUserId === undefined
      ? null
      : toPositiveInteger(uploadedByUserId);
    assertComplaintActorScopeTenant(parsedOrganizationId, actorScope);

    // Query only within the trusted tenant, then apply either read visibility or the
    // node-scoped assignment authority. Out-of-scope records remain indistinguishable from
    // nonexistent records and return 404.
    const complaint = await prisma.complaints.findFirst({
      where: { id: parsedComplaintId, organization_id: parsedOrganizationId },
      select: { id: true, assigned_to_user_id: true, assigned_to_organization_id: true },
    });
    if (!complaint) throw new ApiError(404, NOT_FOUND_ERROR);

    const visibleByReadScope = visibility.viewAll
      || (visibility.viewOwn && visibility.viewerUserId === complaint.assigned_to_user_id)
      || (complaint.assigned_to_organization_id !== null
        && visibility.allowedNodeIds.includes(complaint.assigned_to_organization_id));
    const authorizedByAssignment = hasNodePermission(
      actorScope,
      'complaints.assign',
      complaint.assigned_to_organization_id
    );
    if (!visibleByReadScope && !authorizedByAssignment) throw new ApiError(404, NOT_FOUND_ERROR);

    const now = new Date();
    created = await prisma.$transaction(async (tx) => {
      const rows = await Promise.all(
        uploadedFiles.map((file) =>
          tx.complaint_attachments.create({
            data: {
              complaint_id: complaint.id,
              original_name: file.originalname,
              stored_file_name: file.filename,
              mime_type: file.mimetype,
              size_bytes: file.size,
              create_date: now,
              write_date: now,
              create_uid: parsedUploadedByUserId,
              write_uid: parsedUploadedByUserId,
            },
          })
        )
      );

      await tx.complaints.update({
        where: { id: complaint.id },
        data: { write_date: now, write_uid: parsedUploadedByUserId },
      });

      return rows;
    });
  } catch (err) {
    // Clean up only files created by this request; the helper is idempotent across service and route cleanup.
    await cleanupUploadedFiles(uploadedFiles);
    throw err;
  }

  return created.map((attachment) => ({
    id: attachment.id,
    complaintId: attachment.complaint_id,
    originalName: attachment.original_name,
    storedFileName: attachment.stored_file_name,
    mimeType: attachment.mime_type,
    sizeBytes: attachment.size_bytes,
    createDate: attachment.create_date,
    writeDate: attachment.write_date,
    createdAt: attachment.create_date,
  }));
};
