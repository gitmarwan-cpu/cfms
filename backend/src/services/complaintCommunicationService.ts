import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { recordAuditEvent } from './auditService';
import { verifyPin } from '../utils/pin';
import type { ComplaintActorScope, ComplaintVisibility } from './complaintService';

type IdInput = string | number | null | undefined;

export const COMMUNICATION_ACTIONS = {
  internalNote: 'complaint.internal_note_added',
  externalMessage: 'complaint.complainant_message_sent',
  informationRequest: 'complaint.additional_information_requested',
  informationResponse: 'complaint.complainant_information_received',
} as const;

export const COMMUNICATION_OUTCOMES = [
  'contact_successful',
  'no_answer',
  'details_unavailable',
  'follow_up_required',
  'further_contact_requested',
  'other',
] as const;

export const COMMUNICATION_CHANNELS = [
  'phone',
  'email',
  'whatsapp',
  'in_person',
  'other',
] as const;

export const COMMUNICATION_OUTCOME_AUDIT_ACTION = 'complaint.communication_outcome_recorded' as const;

const COMMUNICATION_ACTION_VALUES = Object.values(COMMUNICATION_ACTIONS);
const PUBLIC_COMMUNICATION_ACTIONS = new Set<string>([
  COMMUNICATION_ACTIONS.externalMessage,
  COMMUNICATION_ACTIONS.informationRequest,
  COMMUNICATION_ACTIONS.informationResponse,
]);
const STAFF_TIMELINE_AUDIT_ACTIONS = [
  ...COMMUNICATION_ACTION_VALUES,
  'complaint.assigned',
  'complaint.reassigned',
  'complaint.unassigned',
  'complaint.reclassified',
] as const;
const COMPLAINT_ENTITY = 'complaint';
// The checked-in/generated Prisma client can lag behind a prepared migration.
// Keep the schema-extension boundary local until the deployment pipeline runs
// Prisma generate against the updated schema.
type CommunicationOutcomeStoreRecord = {
  id: number;
  channel: string | null;
  outcome: string;
  note: string | null;
  idempotency_key?: string | null;
  recorded_at: Date;
  recorded_by_user?: { id: number; full_name: string; email: string } | null;
};
type CommunicationOutcomeStore = {
  findFirst: (args: unknown) => Promise<CommunicationOutcomeStoreRecord | null>;
  create: (args: unknown) => Promise<CommunicationOutcomeStoreRecord>;
  findMany: (args: unknown) => Promise<CommunicationOutcomeStoreRecord[]>;
};
type PrismaClientWithCommunicationOutcomeStore = {
  complaint_communication_outcomes: CommunicationOutcomeStore;
};
const getCommunicationOutcomeStore = (client: unknown = prisma): CommunicationOutcomeStore =>
  (client as PrismaClientWithCommunicationOutcomeStore).complaint_communication_outcomes;
const MAX_CONTENT_LENGTH = 5000;
const MAX_DEADLINE_DAYS = 3650;

const toPositiveInteger = (value: IdInput): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const requireId = (value: IdInput, message: string): number => {
  const parsed = toPositiveInteger(value);
  if (!parsed) throw new ApiError(400, message);
  return parsed;
};

const requireContent = (value: unknown, message: string): string => {
  if (typeof value !== 'string') throw new ApiError(400, message);
  const content = value.trim();
  if (!content || content.length > MAX_CONTENT_LENGTH) throw new ApiError(400, message);
  return content;
};

const normalizeIdempotencyKey = (value: unknown): string | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new ApiError(400, 'مفتاح منع التكرار غير صالح');
  const key = value.trim();
  if (!key || key.length > 255) throw new ApiError(400, 'مفتاح منع التكرار غير صالح');
  return key;
};

const requireIdempotencyKey = (value: unknown): string => {
  const key = normalizeIdempotencyKey(value);
  if (!key) throw new ApiError(422, 'مفتاح منع التكرار مطلوب لتسجيل نتيجة التواصل');
  return key;
};

const normalizeDeadline = (value: unknown): Date | null => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' && !(value instanceof Date)) {
    throw new ApiError(400, 'موعد الاستجابة غير صالح');
  }
  const deadline = new Date(value);
  if (Number.isNaN(deadline.getTime())) throw new ApiError(400, 'موعد الاستجابة غير صالح');
  const now = Date.now();
  if (deadline.getTime() < now || deadline.getTime() > now + MAX_DEADLINE_DAYS * 86400000) {
    throw new ApiError(400, 'موعد الاستجابة يجب أن يكون مستقبلياً وضمن المدة المسموحة');
  }
  return deadline;
};

const complaintScopeWhere = (
  organizationId: number,
  complaintId: number,
  visibility?: ComplaintVisibility
): Prisma.complaintsWhereInput => {
  const base: Prisma.complaintsWhereInput = { id: complaintId, organization_id: organizationId };
  if (!visibility || visibility.viewAll) return base;
  const clauses: Prisma.complaintsWhereInput[] = [];
  if (visibility.viewOwn && visibility.viewerUserId !== null) {
    clauses.push({ assigned_to_user_id: visibility.viewerUserId });
  }
  if (visibility.allowedNodeIds.length > 0) {
    clauses.push({ assigned_to_organization_id: { in: visibility.allowedNodeIds } });
  }
  return clauses.length > 0 ? { AND: [base, { OR: clauses }] } : { id: { lt: 0 } };
};

const assertActorScope = (organizationId: number, actorScope: ComplaintActorScope): void => {
  if (!actorScope || actorScope.tenantId !== organizationId || !Number.isSafeInteger(actorScope.userId)) {
    throw new ApiError(403, 'غير مصرح: سياق المؤسسة والصلاحيات غير صالح');
  }
};

const hasPermission = (scope: ComplaintActorScope, code: string, nodeId: number | null): boolean =>
  scope.grants.some((grant) => grant.code === code && (grant.orgUnitId === null || grant.orgUnitId === nodeId));

const loadAccessibleComplaint = async (
  organizationId: IdInput,
  complaintId: IdInput,
  visibility?: ComplaintVisibility,
  actorScope?: ComplaintActorScope,
) => {
  const parsedOrganizationId = requireId(organizationId, 'معرّف المؤسسة غير صالح');
  const parsedComplaintId = requireId(complaintId, 'معرّف الشكوى غير صالح');
  if (actorScope) assertActorScope(parsedOrganizationId, actorScope);
  const complaint = await prisma.complaints.findFirst({
    where: complaintScopeWhere(parsedOrganizationId, parsedComplaintId, visibility),
    select: { id: true, organization_id: true, assigned_to_organization_id: true, reference_code: true, tracking_pin_hash: true },
  });
  if (!complaint) throw new ApiError(404, 'الطلب غير موجود');
  if (actorScope && !hasPermission(actorScope, 'complaints.assign', complaint.assigned_to_organization_id)) {
    throw new ApiError(404, 'الطلب غير موجود');
  }
  return complaint;
};

const findExistingByKey = async (
  organizationId: number,
  complaintId: number,
  action: string,
  idempotencyKey: string | null,
) => {
  if (!idempotencyKey) return null;
  return prisma.audit_logs.findFirst({
    where: {
      organization_id: organizationId,
      entity_type: COMPLAINT_ENTITY,
      entity_id: complaintId,
      action,
      metadata: { path: ['idempotencyKey'], equals: idempotencyKey },
    },
    select: { id: true, metadata: true, created_at: true },
  });
};

const findExistingOutcomeByKey = async (
  organizationId: number,
  complaintId: number,
  actorUserId: number,
  idempotencyKey: string,
) => getCommunicationOutcomeStore().findFirst({
  where: {
    organization_id: organizationId,
    complaint_id: complaintId,
    recorded_by_user_id: actorUserId,
    idempotency_key: idempotencyKey,
  },
  select: { id: true, channel: true, outcome: true, note: true, idempotency_key: true, recorded_at: true },
});

const IDEMPOTENCY_UNIQUE_CONSTRAINT = 'complaint_communication_outcomes_idempotency_unique';
const IDEMPOTENCY_UNIQUE_FIELDS = [
  'organization_id',
  'complaint_id',
  'recorded_by_user_id',
  'idempotency_key',
] as const;

const isOutcomeIdempotencyConflict = (error: unknown): boolean => {
  if (!error || typeof error !== 'object' || (error as { code?: unknown }).code !== 'P2002') return false;
  const meta = (error as { meta?: { modelName?: unknown; target?: unknown; constraint?: unknown } }).meta;
  const target = meta?.target ?? meta?.constraint;
  if (target === IDEMPOTENCY_UNIQUE_CONSTRAINT) return true;
  if (Array.isArray(target)) {
    return target.length === IDEMPOTENCY_UNIQUE_FIELDS.length
      && IDEMPOTENCY_UNIQUE_FIELDS.every((field) => target.includes(field));
  }
  // Prisma/PostgreSQL omits meta.target (reports null) for this unique constraint in concurrent races;
  // allow verifying against the committed idempotency key while rejecting explicit mismatched targets/models.
  return (target === undefined || target === null)
    && (meta?.modelName === undefined || meta?.modelName === null || meta.modelName === 'complaint_communication_outcomes');
};

const auditMetadata = (metadata: Record<string, unknown>): Prisma.InputJsonValue => metadata as Prisma.InputJsonValue;

export const createInternalNote = async (
  organizationId: IdInput,
  complaintId: IdInput,
  content: unknown,
  actorScope: ComplaintActorScope,
  idempotencyKey?: unknown,
) => {
  const parsedOrganizationId = requireId(organizationId, 'معرّف المؤسسة غير صالح');
  const parsedComplaintId = requireId(complaintId, 'معرّف الشكوى غير صالح');
  const complaint = await loadAccessibleComplaint(parsedOrganizationId, parsedComplaintId, undefined, actorScope);
  const note = requireContent(content, 'الملاحظة الداخلية مطلوبة ولا تتجاوز 5000 حرف');
  const key = normalizeIdempotencyKey(idempotencyKey);
  const existing = await findExistingByKey(parsedOrganizationId, complaint.id, COMMUNICATION_ACTIONS.internalNote, key);
  if (existing) return { id: existing.id, createdAt: existing.created_at, duplicate: true };
  const id = await recordAuditEvent(prisma, {
    organizationId: parsedOrganizationId,
    actorUserId: actorScope.userId,
    action: COMMUNICATION_ACTIONS.internalNote,
    entityType: COMPLAINT_ENTITY,
    entityId: complaint.id,
    metadata: auditMetadata({ note, idempotencyKey: key }),
  });
  return { id, createdAt: new Date(), duplicate: false };
};

export const createComplainantMessage = async (
  organizationId: IdInput,
  complaintId: IdInput,
  content: unknown,
  actorScope: ComplaintActorScope,
  idempotencyKey?: unknown,
) => {
  const parsedOrganizationId = requireId(organizationId, 'معرّف المؤسسة غير صالح');
  const parsedComplaintId = requireId(complaintId, 'معرّف الشكوى غير صالح');
  const complaint = await loadAccessibleComplaint(parsedOrganizationId, parsedComplaintId, undefined, actorScope);
  const message = requireContent(content, 'رسالة المشتكي مطلوبة ولا تتجاوز 5000 حرف');
  const key = normalizeIdempotencyKey(idempotencyKey);
  const existing = await findExistingByKey(parsedOrganizationId, complaint.id, COMMUNICATION_ACTIONS.externalMessage, key);
  if (existing) return { id: existing.id, createdAt: existing.created_at, deliveryStatus: 'available_in_tracking', duplicate: true };
  const id = await recordAuditEvent(prisma, {
    organizationId: parsedOrganizationId,
    actorUserId: actorScope.userId,
    action: COMMUNICATION_ACTIONS.externalMessage,
    entityType: COMPLAINT_ENTITY,
    entityId: complaint.id,
    metadata: auditMetadata({
      message,
      recipient: 'complainant',
      channel: 'public_tracking',
      deliveryStatus: 'available_in_tracking',
      idempotencyKey: key,
    }),
  });
  return { id, createdAt: new Date(), deliveryStatus: 'available_in_tracking', duplicate: false };
};

export const createInformationRequest = async (
  organizationId: IdInput,
  complaintId: IdInput,
  content: unknown,
  responseDeadline: unknown,
  actorScope: ComplaintActorScope,
  idempotencyKey?: unknown,
) => {
  const parsedOrganizationId = requireId(organizationId, 'معرّف المؤسسة غير صالح');
  const parsedComplaintId = requireId(complaintId, 'معرّف الشكوى غير صالح');
  const complaint = await loadAccessibleComplaint(parsedOrganizationId, parsedComplaintId, undefined, actorScope);
  const request = requireContent(content, 'تفاصيل المعلومات المطلوبة مطلوبة ولا تتجاوز 5000 حرف');
  const deadline = normalizeDeadline(responseDeadline);
  const key = normalizeIdempotencyKey(idempotencyKey);
  const existing = await findExistingByKey(parsedOrganizationId, complaint.id, COMMUNICATION_ACTIONS.informationRequest, key);
  if (existing) return { id: existing.id, createdAt: existing.created_at, responseDeadline: (existing.metadata as any)?.responseDeadline ?? null, status: 'pending', duplicate: true };
  const id = await recordAuditEvent(prisma, {
    organizationId: parsedOrganizationId,
    actorUserId: actorScope.userId,
    action: COMMUNICATION_ACTIONS.informationRequest,
    entityType: COMPLAINT_ENTITY,
    entityId: complaint.id,
    metadata: auditMetadata({
      request,
      recipient: 'complainant',
      responseDeadline: deadline?.toISOString() ?? null,
      status: 'pending',
      channel: 'public_tracking',
      idempotencyKey: key,
    }),
  });
  return { id, createdAt: new Date(), responseDeadline: deadline?.toISOString() ?? null, status: 'pending', duplicate: false };
};

export const createCommunicationOutcome = async (
  organizationId: IdInput,
  complaintId: IdInput,
  channel: unknown,
  outcome: unknown,
  note: unknown,
  actorScope: ComplaintActorScope,
  idempotencyKey?: unknown,
) => {
  const parsedOrganizationId = requireId(organizationId, 'معرّف المؤسسة غير صالح');
  const parsedComplaintId = requireId(complaintId, 'معرّف الشكوى غير صالح');
  const complaint = await loadAccessibleComplaint(parsedOrganizationId, parsedComplaintId, undefined, actorScope);
  if (typeof channel !== 'string' || !(COMMUNICATION_CHANNELS as readonly string[]).includes(channel)) {
    throw new ApiError(422, 'قناة التواصل غير صالحة');
  }
  if (typeof outcome !== 'string' || !(COMMUNICATION_OUTCOMES as readonly string[]).includes(outcome)) {
    throw new ApiError(422, 'نتيجة محاولة التواصل غير صالحة');
  }
  const normalizedNote = note === undefined || note === null || note === '' ? null : requireContent(note, 'ملاحظة التواصل غير صالحة ولا تتجاوز 1000 حرف');
  if (normalizedNote && normalizedNote.length > 1000) throw new ApiError(422, 'ملاحظة التواصل غير صالحة ولا تتجاوز 1000 حرف');
  const key = requireIdempotencyKey(idempotencyKey);
  const existing = await findExistingOutcomeByKey(parsedOrganizationId, complaint.id, actorScope.userId, key);
  const samePayload = (record: { channel: string | null; outcome: string; note: string | null }) =>
    record.channel === channel && record.outcome === outcome && record.note === normalizedNote;
  const resolveExisting = (record: typeof existing) => {
    if (!record) return null;
    if (!samePayload(record)) throw new ApiError(409, 'مفتاح منع التكرار مستخدم مع بيانات مختلفة');
    return { id: record.id, channel: record.channel, outcome: record.outcome, note: record.note, createdAt: record.recorded_at, duplicate: true };
  };
  const duplicate = resolveExisting(existing);
  if (duplicate) return duplicate;

  try {
    const created = await prisma.$transaction(async (tx) => {
      const outcomeRecord = await getCommunicationOutcomeStore(tx).create({
        data: {
          organization_id: parsedOrganizationId,
          complaint_id: complaint.id,
          recorded_by_user_id: actorScope.userId,
          channel,
          outcome,
          note: normalizedNote,
          idempotency_key: key,
          recorded_at: new Date(),
        },
        select: { id: true, channel: true, outcome: true, note: true, recorded_at: true },
      });
      await recordAuditEvent(tx, {
        organizationId: parsedOrganizationId,
        actorUserId: actorScope.userId,
        action: COMMUNICATION_OUTCOME_AUDIT_ACTION,
        entityType: COMPLAINT_ENTITY,
        entityId: complaint.id,
        metadata: {
          complaintId: complaint.id,
          communicationOutcomeId: outcomeRecord.id,
          channel,
          outcome,
        },
      });
      return outcomeRecord;
    });
    return { id: created.id, channel: created.channel, outcome: created.outcome, note: created.note, createdAt: created.recorded_at, duplicate: false };
  } catch (error) {
    if (!isOutcomeIdempotencyConflict(error)) throw error;
    const concurrent = await findExistingOutcomeByKey(parsedOrganizationId, complaint.id, actorScope.userId, key);
    const resolved = resolveExisting(concurrent);
    if (resolved) return resolved;
    throw error;
  }
};

const toMetadata = (value: Prisma.JsonValue | null): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};

const mapAuditEntry = (row: any, responseByRequestId: Map<number, any>) => {
  const metadata = toMetadata(row.metadata);
  if (row.action === COMMUNICATION_ACTIONS.internalNote) {
    return { id: row.id, type: 'internal_note', visibility: 'internal', content: metadata.note ?? '', author: row.users ? { id: row.users.id, fullName: row.users.full_name, email: row.users.email } : null, createdAt: row.created_at };
  }
  if (row.action === COMMUNICATION_ACTIONS.externalMessage) {
    return { id: row.id, type: 'complainant_message', visibility: 'external', content: metadata.message ?? '', deliveryStatus: metadata.deliveryStatus ?? 'recorded', author: row.users ? { id: row.users.id, fullName: row.users.full_name, email: row.users.email } : null, createdAt: row.created_at };
  }
  if (row.action === COMMUNICATION_ACTIONS.informationRequest) {
    const response = responseByRequestId.get(row.id);
    const deadline = typeof metadata.responseDeadline === 'string' ? metadata.responseDeadline : null;
    const status = response ? 'responded' : deadline && new Date(deadline).getTime() < Date.now() ? 'overdue' : 'pending';
    return { id: row.id, type: 'information_request', visibility: 'external', content: metadata.request ?? '', responseDeadline: deadline, status, author: row.users ? { id: row.users.id, fullName: row.users.full_name, email: row.users.email } : null, createdAt: row.created_at };
  }
  if (row.action === 'complaint.assigned' || row.action === 'complaint.reassigned' || row.action === 'complaint.unassigned') {
    const label = row.action === 'complaint.assigned'
      ? 'تم تعيين الشكوى'
      : row.action === 'complaint.reassigned'
        ? 'تم تحويل الشكوى'
        : 'تم إلغاء تعيين الشكوى';
    const reason = typeof metadata.reason === 'string' && metadata.reason.trim() ? ` — ${metadata.reason.trim()}` : '';
    return { id: row.id, type: 'assignment_change', visibility: 'internal', content: `${label}${reason}`, author: row.users ? { id: row.users.id, fullName: row.users.full_name, email: row.users.email } : null, createdAt: row.created_at };
  }
  if (row.action === 'complaint.reclassified') {
    const categoryChange = metadata.previousCategoryCode !== metadata.newCategoryCode
      ? `التصنيف: ${metadata.previousCategoryCode ?? 'غير محدد'} ← ${metadata.newCategoryCode ?? 'غير محدد'}`
      : '';
    const priorityChange = metadata.previousPriorityCode !== metadata.newPriorityCode
      ? `الأولوية: ${metadata.previousPriorityCode ?? 'بدون أولوية'} ← ${metadata.newPriorityCode ?? 'بدون أولوية'}`
      : '';
    return { id: row.id, type: 'reclassification', visibility: 'internal', content: [categoryChange, priorityChange].filter(Boolean).join('؛ ') || 'تم تحديث تصنيف الشكوى', author: row.users ? { id: row.users.id, fullName: row.users.full_name, email: row.users.email } : null, createdAt: row.created_at };
  }
  const requestId = toPositiveInteger(metadata.requestId);
  return { id: row.id, type: 'information_response', visibility: 'external', content: metadata.response ?? '', requestId, author: row.users ? { id: row.users.id, fullName: row.users.full_name, email: row.users.email } : null, createdAt: row.created_at };
};

const fetchAuditRows = async (organizationId: number, complaintId: number) => prisma.audit_logs.findMany({
  where: { organization_id: organizationId, entity_type: COMPLAINT_ENTITY, entity_id: complaintId, action: { in: [...STAFF_TIMELINE_AUDIT_ACTIONS] } },
  orderBy: { created_at: 'asc' },
  select: { id: true, action: true, metadata: true, actor_user_id: true, created_at: true, users: { select: { id: true, full_name: true, email: true } } },
});

type CommunicationOutcomeTimelineRow = {
  id: number;
  channel: string | null;
  outcome: string;
  note: string | null;
  recorded_at: Date;
  recorded_by_user: { id: number; full_name: string; email: string } | null;
};

const fetchCommunicationOutcomes = async (organizationId: number, complaintId: number): Promise<CommunicationOutcomeTimelineRow[]> => getCommunicationOutcomeStore().findMany({
  where: { organization_id: organizationId, complaint_id: complaintId },
  orderBy: { recorded_at: 'asc' },
  select: { id: true, channel: true, outcome: true, note: true, recorded_at: true, recorded_by_user: { select: { id: true, full_name: true, email: true } } },
}) as Promise<CommunicationOutcomeTimelineRow[]>;

export const listComplaintTimeline = async (
  organizationId: IdInput,
  complaintId: IdInput,
  visibility: ComplaintVisibility,
) => {
  const parsedOrganizationId = requireId(organizationId, 'معرّف المؤسسة غير صالح');
  const parsedComplaintId = requireId(complaintId, 'معرّف الشكوى غير صالح');
  const complaint = await loadAccessibleComplaint(parsedOrganizationId, parsedComplaintId, visibility);
  const [statusHistory, auditRows, communicationOutcomes, feedback] = await Promise.all([
    prisma.complaint_status_history.findMany({
      where: { complaint_id: complaint.id },
      orderBy: { created_at: 'asc' },
      select: { id: true, from_status: true, to_status: true, note: true, changed_by_user_id: true, created_at: true, users: { select: { id: true, full_name: true, email: true } } },
    }),
    fetchAuditRows(parsedOrganizationId, complaint.id),
    fetchCommunicationOutcomes(parsedOrganizationId, complaint.id),
    prisma.complaint_feedback.findUnique({ where: { complaint_id: complaint.id }, select: { id: true, rating: true, comment: true, submitted_at: true } }),
  ]);
  const responseByRequestId = new Map<number, any>();
  for (const row of auditRows) {
    if (row.action === COMMUNICATION_ACTIONS.informationResponse) {
      const requestId = toPositiveInteger(toMetadata(row.metadata).requestId);
      if (requestId) responseByRequestId.set(requestId, row);
    }
  }
  const timeline = [
    ...statusHistory.map((entry) => ({
      id: `status-${entry.id}`,
      type: 'status_change',
      visibility: 'internal',
      fromStatus: entry.from_status,
      toStatus: entry.to_status,
      content: entry.note,
      author: entry.users ? { id: entry.users.id, fullName: entry.users.full_name, email: entry.users.email } : null,
      createdAt: entry.created_at,
    })),
    ...auditRows.map((row) => mapAuditEntry(row, responseByRequestId)),
    ...communicationOutcomes.map((entry) => ({
      id: `communication-outcome-${entry.id}`,
      type: 'communication_outcome',
      visibility: 'internal',
      channel: entry.channel,
      outcome: entry.outcome,
      content: entry.note,
      author: entry.recorded_by_user ? { id: entry.recorded_by_user.id, fullName: entry.recorded_by_user.full_name, email: entry.recorded_by_user.email } : null,
      createdAt: entry.recorded_at,
    })),
    ...(feedback ? [{
      id: `feedback-${feedback.id}`,
      type: 'satisfaction_feedback',
      visibility: 'internal',
      rating: feedback.rating,
      content: feedback.comment,
      author: null,
      createdAt: feedback.submitted_at,
    }] : []),
  ].sort((left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime());
  return timeline;
};

const verifyTrackedComplaint = async (organizationId: IdInput, referenceCode: unknown, pin: unknown) => {
  const parsedOrganizationId = requireId(organizationId, 'معرّف المؤسسة غير صالح');
  if (typeof referenceCode !== 'string' || typeof pin !== 'string') throw new ApiError(404, 'رقم مرجعي أو رمز متابعة غير صحيح');
  const complaint = await prisma.complaints.findFirst({
    where: { organization_id: parsedOrganizationId, reference_code: referenceCode.trim() },
    select: { id: true, tracking_pin_hash: true },
  });
  if (!complaint?.tracking_pin_hash || !(await verifyPin(pin.trim(), complaint.tracking_pin_hash))) {
    throw new ApiError(404, 'رقم مرجعي أو رمز متابعة غير صحيح');
  }
  return { organizationId: parsedOrganizationId, complaintId: complaint.id };
};

export const verifyTrackedComplaintForPublic = verifyTrackedComplaint;

export const listPublicCommunication = async (organizationId: IdInput, referenceCode: unknown, pin: unknown) => {
  const verified = await verifyTrackedComplaint(organizationId, referenceCode, pin);
  const rows = await fetchAuditRows(verified.organizationId, verified.complaintId);
  const responseByRequestId = new Map<number, any>();
  for (const row of rows) {
    const requestId = toPositiveInteger(toMetadata(row.metadata).requestId);
    if (row.action === COMMUNICATION_ACTIONS.informationResponse && requestId) responseByRequestId.set(requestId, row);
  }
  return rows
    .filter((row) => PUBLIC_COMMUNICATION_ACTIONS.has(row.action))
    .map((row) => {
      const entry = mapAuditEntry(row, responseByRequestId);
      return { id: entry.id, type: entry.type, content: entry.content, deliveryStatus: entry.deliveryStatus, responseDeadline: entry.responseDeadline, status: entry.status, requestId: entry.requestId, createdAt: entry.createdAt };
    });
};

export const respondToInformationRequest = async (
  organizationId: IdInput,
  referenceCode: unknown,
  pin: unknown,
  requestId: IdInput,
  content: unknown,
) => {
  const verified = await verifyTrackedComplaint(organizationId, referenceCode, pin);
  const parsedRequestId = requireId(requestId, 'معرّف طلب المعلومات غير صالح');
  const response = requireContent(content, 'الاستجابة مطلوبة ولا تتجاوز 5000 حرف');
  const request = await prisma.audit_logs.findFirst({
    where: { id: parsedRequestId, organization_id: verified.organizationId, entity_type: COMPLAINT_ENTITY, entity_id: verified.complaintId, action: COMMUNICATION_ACTIONS.informationRequest },
    select: { id: true },
  });
  if (!request) throw new ApiError(404, 'طلب المعلومات غير موجود');
  const existing = await prisma.audit_logs.findFirst({
    where: { organization_id: verified.organizationId, entity_type: COMPLAINT_ENTITY, entity_id: verified.complaintId, action: COMMUNICATION_ACTIONS.informationResponse, metadata: { path: ['requestId'], equals: parsedRequestId } },
    select: { id: true, created_at: true },
  });
  if (existing) return { id: existing.id, createdAt: existing.created_at, duplicate: true };
  const id = await recordAuditEvent(prisma, {
    organizationId: verified.organizationId,
    actorUserId: null,
    action: COMMUNICATION_ACTIONS.informationResponse,
    entityType: COMPLAINT_ENTITY,
    entityId: verified.complaintId,
    metadata: auditMetadata({ requestId: parsedRequestId, response, recipient: 'internal_case_team', channel: 'public_tracking' }),
  });
  return { id, createdAt: new Date(), duplicate: false };
};

export const __test = { complaintScopeWhere, mapAuditEntry, normalizeDeadline };
