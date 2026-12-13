import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { recordAuditEvent } from './auditService';
import { enqueueNotificationOutbox } from './notificationService';
import { runWithRlsContext } from '../utils/rlsContext';
import { findTenantWideUsersWithPermissions, userHasEffectiveTenantPermissionAtScope } from './rbacService';
import { parseSlaEscalationPolicy, mergeNotificationSettings, SLA_ESCALATION_POLICY_KEY } from './slaEscalationPolicy';
import { assertComplaintActorScopeTenant, ComplaintActorScope, hasNodePermission } from './complaintService';

type DatabaseClient = typeof prisma | Prisma.TransactionClient;
type IdInput = string | number | null | undefined;

export const MS_PER_HOUR = 60 * 60 * 1000;
export const TERMINAL_STATUSES = ['resolved', 'closed', 'rejected'] as const;
export const OPEN_STATUSES = ['new', 'in_review'] as const;
export const DEFAULT_MAX_ESCALATION_LEVEL = 3;

const nextWriteDate = (now: Date, previous: Date): Date =>
  new Date(Math.max(now.getTime(), previous.getTime() + 1));

export type SlaStatus = 'none' | 'on_track' | 'overdue' | 'met';
export type EscalationReason = 'overdue' | 'manual';

export interface SlaRulePayload {
  name: string;
  complaintType?: 'complaint' | 'proposal' | null;
  categoryItemId?: IdInput;
  priorityItemId?: IdInput;
  isSensitive?: boolean | null;
  firstResponseHours: number;
  resolutionHours: number;
  escalationIntervalHours: number;
  maxEscalationLevel?: number;
  escalationTargetUserId?: IdInput;
  escalationTargetOrganizationId?: IdInput;
  isActive?: boolean;
}

export interface SlaRuleUpdatePayload {
  name?: string;
  complaintType?: 'complaint' | 'proposal' | null;
  categoryItemId?: IdInput;
  priorityItemId?: IdInput;
  isSensitive?: boolean | null;
  firstResponseHours?: number;
  resolutionHours?: number;
  escalationIntervalHours?: number;
  maxEscalationLevel?: number;
  escalationTargetUserId?: IdInput;
  escalationTargetOrganizationId?: IdInput;
  isActive?: boolean;
}

export interface ComplaintSlaMatchInput {
  type: 'complaint' | 'proposal';
  categoryItemId: number;
  priorityItemId?: number | null;
  isSensitive: boolean;
  createdAt: Date;
}

const SLA_RULE_SELECT = {
  id: true,
  organization_id: true,
  name: true,
  complaint_type: true,
  category_item_id: true,
  priority_item_id: true,
  is_sensitive: true,
  first_response_hours: true,
  resolution_hours: true,
  escalation_interval_hours: true,
  max_escalation_level: true,
  escalation_target_user_id: true,
  escalation_target_organization_id: true,
  is_active: true,
  create_date: true,
  write_date: true,
  create_uid: true,
  write_uid: true,
} satisfies Prisma.sla_rulesSelect;

type SlaRuleRecord = Prisma.sla_rulesGetPayload<{ select: typeof SLA_RULE_SELECT }>;

const toPositiveInteger = (value: IdInput): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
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

const requireRuleId = (value: IdInput): number => {
  const parsed = toPositiveInteger(value);
  if (parsed === null) throw new ApiError(404, 'قاعدة مهلة المعالجة غير موجودة');
  return parsed;
};

const requireComplaintId = (value: IdInput): number => {
  const parsed = toPositiveInteger(value);
  if (parsed === null) throw new ApiError(404, 'الطلب غير موجود');
  return parsed;
};

const optionalNullableInt = (value: IdInput): number | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const parsed = toPositiveInteger(value);
  if (parsed === null) throw new ApiError(422, 'معرّف التصنيف أو الأولوية غير صالح');
  return parsed;
};

const isUniqueConflict = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

export const addHoursUtc = (from: Date, hours: number): Date => new Date(from.getTime() + hours * MS_PER_HOUR);

export const calculateDueDates = (createdAt: Date, firstResponseHours: number, resolutionHours: number) => ({
  firstResponseDueAt: addHoursUtc(createdAt, firstResponseHours),
  dueAt: addHoursUtc(createdAt, resolutionHours),
});

export const computeSlaStatus = ({
  slaDueAt,
  status,
  now,
}: {
  slaDueAt: Date | null;
  status: string;
  now: Date;
}): SlaStatus => {
  if (!slaDueAt) return 'none';
  if ((TERMINAL_STATUSES as readonly string[]).includes(status)) {
    return now.getTime() <= slaDueAt.getTime() ? 'met' : 'overdue';
  }
  if (now.getTime() >= slaDueAt.getTime()) return 'overdue';
  return 'on_track';
};

export const computeEscalationLevel = ({
  slaDueAt,
  status,
  now,
  currentLevel,
  intervalHours,
  maxLevel,
}: {
  slaDueAt: Date | null;
  status: string;
  now: Date;
  currentLevel: number;
  intervalHours: number;
  maxLevel: number;
}): number => {
  if (!slaDueAt || (TERMINAL_STATUSES as readonly string[]).includes(status)) return currentLevel;
  if (now.getTime() < slaDueAt.getTime()) return currentLevel;
  const elapsed = now.getTime() - slaDueAt.getTime();
  const computed = 1 + Math.floor(elapsed / (intervalHours * MS_PER_HOUR));
  return Math.max(currentLevel, Math.min(maxLevel, computed));
};

const mapSlaRule = (rule: SlaRuleRecord) => ({
  id: rule.id,
  organizationId: rule.organization_id,
  name: rule.name,
  complaintType: rule.complaint_type,
  categoryItemId: rule.category_item_id,
  priorityItemId: rule.priority_item_id,
  isSensitive: rule.is_sensitive,
  firstResponseHours: rule.first_response_hours,
  resolutionHours: rule.resolution_hours,
  escalationIntervalHours: rule.escalation_interval_hours,
  maxEscalationLevel: rule.max_escalation_level,
  escalationTargetUserId: rule.escalation_target_user_id ?? null,
  escalationTargetOrganizationId: rule.escalation_target_organization_id ?? null,
  isActive: rule.is_active,
  createDate: rule.create_date,
  writeDate: rule.write_date,
  createUid: rule.create_uid,
  writeUid: rule.write_uid,
  createdAt: rule.create_date,
  updatedAt: rule.write_date,
});

const assertHours = (firstResponseHours: number, resolutionHours: number, escalationIntervalHours: number) => {
  if (!Number.isInteger(firstResponseHours) || firstResponseHours < 1 || firstResponseHours > 8760) {
    throw new ApiError(422, 'ساعات الاستجابة الأولى غير صالحة');
  }
  if (!Number.isInteger(resolutionHours) || resolutionHours < 1 || resolutionHours > 8760) {
    throw new ApiError(422, 'ساعات الحل غير صالحة');
  }
  if (resolutionHours < firstResponseHours) {
    throw new ApiError(422, 'ساعات الحل يجب ألا تقل عن ساعات الاستجابة الأولى');
  }
  if (!Number.isInteger(escalationIntervalHours) || escalationIntervalHours < 1 || escalationIntervalHours > 8760) {
    throw new ApiError(422, 'فترة التصعيد بالساعات غير صالحة');
  }
};

const assertMaxLevel = (maxEscalationLevel: number) => {
  if (!Number.isInteger(maxEscalationLevel) || maxEscalationLevel < 1 || maxEscalationLevel > 10) {
    throw new ApiError(422, 'الحد الأقصى لمستوى التصعيد غير صالح');
  }
};

const matchKeyEquals = (
  left: { complaint_type: string | null; category_item_id: number | null; priority_item_id: number | null; is_sensitive: boolean | null },
  right: { complaintType: string | null; categoryItemId: number | null; priorityItemId: number | null; isSensitive: boolean | null }
) =>
  left.complaint_type === right.complaintType &&
  left.category_item_id === right.categoryItemId &&
  left.priority_item_id === right.priorityItemId &&
  left.is_sensitive === right.isSensitive;

const assertNoActiveMatchConflict = async (
  client: DatabaseClient,
  organizationId: number,
  match: { complaintType: string | null; categoryItemId: number | null; priorityItemId: number | null; isSensitive: boolean | null },
  excludeId?: number
) => {
  const existing = await client.sla_rules.findMany({
    where: { organization_id: organizationId, is_active: true, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { id: true, complaint_type: true, category_item_id: true, priority_item_id: true, is_sensitive: true },
  });
  if (existing.some((rule) => matchKeyEquals(rule, match))) {
    throw new ApiError(409, 'توجد قاعدة مهلة معالجة نشطة بنفس معايير المطابقة');
  }
};

const validateCategoryItem = async (client: DatabaseClient, organizationId: number, categoryItemId: number) => {
  const item = await client.reference_list_items.findFirst({
    where: {
      id: categoryItemId,
      is_active: true,
      reference_lists: {
        key: 'complaint_category',
        OR: [{ organization_id: null }, { organization_id: organizationId }],
      },
    },
    select: { id: true },
  });
  if (!item) throw new ApiError(422, 'تصنيف الشكوى غير صالح لهذه المؤسسة');
};

const validatePriorityItem = async (client: DatabaseClient, organizationId: number, priorityItemId: number) => {
  const item = await client.reference_list_items.findFirst({
    where: {
      id: priorityItemId,
      is_active: true,
      reference_lists: {
        key: 'priority',
        OR: [{ organization_id: null }, { organization_id: organizationId }],
      },
    },
    select: { id: true },
  });
  if (!item) throw new ApiError(422, 'أولوية الشكوى غير صالحة لهذه المؤسسة');
};

const normalizeMatchFields = async (
  client: DatabaseClient,
  organizationId: number,
  payload: {
    complaintType?: 'complaint' | 'proposal' | null;
    categoryItemId?: IdInput;
    priorityItemId?: IdInput;
    isSensitive?: boolean | null;
  }
) => {
  const complaintType = payload.complaintType === undefined ? null : payload.complaintType;
  const categoryItemId = payload.categoryItemId === undefined ? null : optionalNullableInt(payload.categoryItemId);
  const priorityItemId = payload.priorityItemId === undefined ? null : optionalNullableInt(payload.priorityItemId);
  const isSensitive = payload.isSensitive === undefined ? null : payload.isSensitive;
  if (categoryItemId) await validateCategoryItem(client, organizationId, categoryItemId);
  if (priorityItemId) await validatePriorityItem(client, organizationId, priorityItemId);
  return {
    complaintType: complaintType as 'complaint' | 'proposal' | null,
    categoryItemId: categoryItemId ?? null,
    priorityItemId: priorityItemId ?? null,
    isSensitive,
  };
};

const ruleMatchesComplaint = (rule: SlaRuleRecord, complaint: ComplaintSlaMatchInput): boolean => {
  if (rule.complaint_type && rule.complaint_type !== complaint.type) return false;
  if (rule.category_item_id !== null && rule.category_item_id !== complaint.categoryItemId) return false;
  if (rule.priority_item_id !== null && rule.priority_item_id !== (complaint.priorityItemId ?? null)) return false;
  if (rule.is_sensitive !== null && rule.is_sensitive !== complaint.isSensitive) return false;
  return true;
};

const specificity = (rule: SlaRuleRecord): number => {
  let score = 0;
  if (rule.complaint_type) score += 8;
  if (rule.category_item_id !== null) score += 4;
  if (rule.priority_item_id !== null) score += 2;
  if (rule.is_sensitive !== null) score += 1;
  return score;
};

export const matchSlaRule = async (
  client: DatabaseClient,
  organizationId: number,
  complaint: ComplaintSlaMatchInput
): Promise<SlaRuleRecord | null> => {
  const rules = await client.sla_rules.findMany({
    where: { organization_id: organizationId, is_active: true },
    select: SLA_RULE_SELECT,
    orderBy: { id: 'asc' },
  });
  const matches = rules.filter((rule) => ruleMatchesComplaint(rule, complaint));
  if (matches.length === 0) return null;
  return matches.reduce((best, rule) => {
    const bestScore = specificity(best);
    const score = specificity(rule);
    if (score > bestScore) return rule;
    if (score === bestScore && rule.id < best.id) return rule;
    return best;
  });
};

export const resolveComplaintSlaFields = async (
  client: DatabaseClient,
  organizationId: number,
  complaint: ComplaintSlaMatchInput
) => {
  const rule = await matchSlaRule(client, organizationId, complaint);
  if (!rule) {
    return {
      sla_rule_id: null,
      sla_due_at: null,
      sla_first_response_due_at: null,
      sla_first_responded_at: null,
      sla_status: 'none' as SlaStatus,
      escalation_level: 0,
      last_escalated_at: null,
    };
  }
  const due = calculateDueDates(complaint.createdAt, rule.first_response_hours, rule.resolution_hours);
  return {
    sla_rule_id: rule.id,
    sla_due_at: due.dueAt,
    sla_first_response_due_at: due.firstResponseDueAt,
    sla_first_responded_at: null,
    sla_status: 'on_track' as SlaStatus,
    escalation_level: 0,
    last_escalated_at: null,
  };
};

const optionalNullablePositiveId = (value: IdInput, label: string): number | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const parsed = toPositiveInteger(value);
  if (parsed === null) throw new ApiError(422, `${label} غير صالح`);
  return parsed;
};

const validateEscalationDestinationAndActorScope = async (
  client: DatabaseClient,
  organizationId: number,
  targetUserId: number | null,
  targetOrganizationId: number | null,
  actorScope?: ComplaintActorScope
): Promise<void> => {
  if (actorScope) {
    assertComplaintActorScopeTenant(organizationId, actorScope);
    if (!hasNodePermission(actorScope, 'complaints.escalation.manage', targetOrganizationId)) {
      throw new ApiError(403, 'لا تملك صلاحية إدارة إعدادات التصعيد ضمن نطاق هذه الوجهة');
    }
  }

  if (targetOrganizationId !== null) {
    const node = await client.organizations.findFirst({
      where: {
        id: targetOrganizationId,
        is_active: true,
        deleted_at: null,
        OR: [{ id: organizationId }, { root_organization_id: organizationId }],
      },
      select: { id: true },
    });
    if (!node) {
      throw new ApiError(422, 'الوحدة التنظيمية لوجهة التصعيد غير موجودة أو غير مفعّلة ضمن مؤسستك');
    }
  }

  if (targetUserId !== null) {
    const user = await client.users.findFirst({
      where: {
        id: targetUserId,
        is_active: true,
        is_super_admin: false,
        user_organizations: {
          some: { organization_id: organizationId, is_active: true },
        },
        user_platform_roles: {
          none: { roles: { is_active: true, scope: 'platform' } },
        },
      },
      select: { id: true },
    });
    if (!user) {
      throw new ApiError(422, 'الموظف المحدد كوجهة للتصعيد غير نشط أو لا ينتمي إلى هذه المؤسسة');
    }

    const eligible = await userHasEffectiveTenantPermissionAtScope(
      client,
      organizationId,
      targetUserId,
      ['complaints.view_own', 'complaints.view_all', 'complaints.assign'],
      targetOrganizationId
    );
    if (!eligible) {
      throw new ApiError(422, 'الموظف المحدد كوجهة للتصعيد لا يملك صلاحية معالجة أو استلام الشكاوى ضمن هذا النطاق');
    }
  }
};

export const listSlaRules = async (organizationId: IdInput, actorScope?: ComplaintActorScope) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const rules = await prisma.sla_rules.findMany({
    where: { organization_id: parsedOrganizationId },
    select: SLA_RULE_SELECT,
    orderBy: [{ is_active: 'desc' }, { id: 'asc' }],
  });

  if (
    actorScope
    && !hasNodePermission(actorScope, 'complaints.escalation.manage', null)
    && !hasNodePermission(actorScope, 'organization.view', null)
  ) {
    const scopedRules = rules.filter((rule) =>
      hasNodePermission(actorScope, 'complaints.escalation.manage', rule.escalation_target_organization_id ?? null)
      || hasNodePermission(actorScope, 'organization.view', rule.escalation_target_organization_id ?? null)
    );
    return scopedRules.map(mapSlaRule);
  }

  return rules.map(mapSlaRule);
};

export const createSlaRule = async (
  organizationId: IdInput,
  payload: SlaRulePayload,
  actorUserId: IdInput,
  actorScope?: ComplaintActorScope
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const parsedActorUserId = toPositiveInteger(actorUserId);
  assertHours(payload.firstResponseHours, payload.resolutionHours, payload.escalationIntervalHours);
  const maxEscalationLevel = payload.maxEscalationLevel ?? DEFAULT_MAX_ESCALATION_LEVEL;
  assertMaxLevel(maxEscalationLevel);
  const targetUserId = optionalNullablePositiveId(payload.escalationTargetUserId, 'معرّف موظف وجهة التصعيد') ?? null;
  const targetOrganizationId = optionalNullablePositiveId(
    payload.escalationTargetOrganizationId,
    'معرّف الوحدة التنظيمية لوجهة التصعيد'
  ) ?? null;

  return prisma.$transaction(async (tx) => {
    await validateEscalationDestinationAndActorScope(
      tx,
      parsedOrganizationId,
      targetUserId,
      targetOrganizationId,
      actorScope
    );
    const match = await normalizeMatchFields(tx, parsedOrganizationId, payload);
    await assertNoActiveMatchConflict(tx, parsedOrganizationId, match);
    const now = new Date();
    try {
      const created = await tx.sla_rules.create({
        data: {
          organization_id: parsedOrganizationId,
          name: payload.name.trim(),
          complaint_type: match.complaintType,
          category_item_id: match.categoryItemId,
          priority_item_id: match.priorityItemId,
          is_sensitive: match.isSensitive,
          first_response_hours: payload.firstResponseHours,
          resolution_hours: payload.resolutionHours,
          escalation_interval_hours: payload.escalationIntervalHours,
          max_escalation_level: maxEscalationLevel,
          escalation_target_user_id: targetUserId,
          escalation_target_organization_id: targetOrganizationId,
          is_active: payload.isActive !== false,
          create_date: now,
          write_date: now,
          create_uid: parsedActorUserId,
          write_uid: parsedActorUserId,
        },
        select: SLA_RULE_SELECT,
      });
      await recordAuditEvent(tx, {
        organizationId: parsedOrganizationId,
        actorUserId: parsedActorUserId,
        action: 'sla_rule.created',
        entityType: 'sla_rule',
        entityId: created.id,
        metadata: {
          name: created.name,
          firstResponseHours: created.first_response_hours,
          resolutionHours: created.resolution_hours,
          escalationTargetUserId: created.escalation_target_user_id,
          escalationTargetOrganizationId: created.escalation_target_organization_id,
        },
      });
      return mapSlaRule(created);
    } catch (error) {
      if (isUniqueConflict(error)) throw new ApiError(409, 'توجد قاعدة مهلة معالجة نشطة بنفس معايير المطابقة');
      throw error;
    }
  });
};

export const updateSlaRule = async (
  organizationId: IdInput,
  id: IdInput,
  payload: SlaRuleUpdatePayload,
  actorUserId: IdInput,
  actorScope?: ComplaintActorScope
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const parsedId = requireRuleId(id);
  const parsedActorUserId = toPositiveInteger(actorUserId);

  return prisma.$transaction(async (tx) => {
    const existing = await tx.sla_rules.findFirst({
      where: { id: parsedId, organization_id: parsedOrganizationId },
      select: SLA_RULE_SELECT,
    });
    if (!existing) throw new ApiError(404, 'قاعدة مهلة المعالجة غير موجودة');

    if (actorScope) {
      assertComplaintActorScopeTenant(parsedOrganizationId, actorScope);
      if (
        !hasNodePermission(
          actorScope,
          'complaints.escalation.manage',
          existing.escalation_target_organization_id ?? null
        )
      ) {
        throw new ApiError(403, 'لا تملك صلاحية تعديل قاعدة تصعيد خارج نطاق تفويضك');
      }
    }

    const firstResponseHours = payload.firstResponseHours ?? existing.first_response_hours;
    const resolutionHours = payload.resolutionHours ?? existing.resolution_hours;
    const escalationIntervalHours = payload.escalationIntervalHours ?? existing.escalation_interval_hours;
    const maxEscalationLevel = payload.maxEscalationLevel ?? existing.max_escalation_level;
    assertHours(firstResponseHours, resolutionHours, escalationIntervalHours);
    assertMaxLevel(maxEscalationLevel);

    const nextTargetUserId = payload.escalationTargetUserId === undefined
      ? existing.escalation_target_user_id
      : (optionalNullablePositiveId(payload.escalationTargetUserId, 'معرّف موظف وجهة التصعيد') ?? null);
    const nextTargetOrganizationId = payload.escalationTargetOrganizationId === undefined
      ? existing.escalation_target_organization_id
      : (optionalNullablePositiveId(payload.escalationTargetOrganizationId, 'معرّف الوحدة التنظيمية لوجهة التصعيد') ?? null);

    await validateEscalationDestinationAndActorScope(
      tx,
      parsedOrganizationId,
      nextTargetUserId,
      nextTargetOrganizationId,
      actorScope
    );

    const match = await normalizeMatchFields(tx, parsedOrganizationId, {
      complaintType: payload.complaintType === undefined ? existing.complaint_type : payload.complaintType,
      categoryItemId: payload.categoryItemId === undefined ? existing.category_item_id : payload.categoryItemId,
      priorityItemId: payload.priorityItemId === undefined ? existing.priority_item_id : payload.priorityItemId,
      isSensitive: payload.isSensitive === undefined ? existing.is_sensitive : payload.isSensitive,
    });
    const nextActive = payload.isActive ?? existing.is_active;
    if (nextActive) await assertNoActiveMatchConflict(tx, parsedOrganizationId, match, existing.id);

    try {
      const updated = await tx.sla_rules.update({
        where: { id: existing.id },
        data: {
          name: payload.name !== undefined ? payload.name.trim() : existing.name,
          complaint_type: match.complaintType,
          category_item_id: match.categoryItemId,
          priority_item_id: match.priorityItemId,
          is_sensitive: match.isSensitive,
          first_response_hours: firstResponseHours,
          resolution_hours: resolutionHours,
          escalation_interval_hours: escalationIntervalHours,
          max_escalation_level: maxEscalationLevel,
          escalation_target_user_id: nextTargetUserId,
          escalation_target_organization_id: nextTargetOrganizationId,
          is_active: nextActive,
          write_date: new Date(),
          write_uid: parsedActorUserId,
        },
        select: SLA_RULE_SELECT,
      });
      await recordAuditEvent(tx, {
        organizationId: parsedOrganizationId,
        actorUserId: parsedActorUserId,
        action: existing.is_active && !updated.is_active ? 'sla_rule.disabled' : 'sla_rule.updated',
        entityType: 'sla_rule',
        entityId: updated.id,
        metadata: {
          isActive: updated.is_active,
          firstResponseHours: updated.first_response_hours,
          resolutionHours: updated.resolution_hours,
          escalationTargetUserId: updated.escalation_target_user_id,
          escalationTargetOrganizationId: updated.escalation_target_organization_id,
        },
      });
      return mapSlaRule(updated);
    } catch (error) {
      if (isUniqueConflict(error)) throw new ApiError(409, 'توجد قاعدة مهلة معالجة نشطة بنفس معايير المطابقة');
      throw error;
    }
  });
};

export const getSlaEscalationPolicy = async (organizationId: IdInput) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const organization = await prisma.organizations.findUnique({
    where: { id: parsedOrganizationId },
    select: { notification_settings: true },
  });
  if (!organization) throw new ApiError(404, 'المؤسسة غير موجودة');
  const settings = organization.notification_settings;
  const policyValue = settings && typeof settings === 'object' && !Array.isArray(settings)
    ? (settings as Record<string, unknown>)[SLA_ESCALATION_POLICY_KEY]
    : undefined;
  return { slaEscalation: policyValue ?? null };
};

export const updateSlaEscalationPolicy = async (
  organizationId: IdInput,
  policyValue: unknown,
  actorUserId: IdInput,
  actorScope?: ComplaintActorScope
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const parsedActorUserId = toPositiveInteger(actorUserId);
  if (actorScope) {
    assertComplaintActorScopeTenant(parsedOrganizationId, actorScope);
    if (!hasNodePermission(actorScope, 'complaints.escalation.manage', null)) {
      throw new ApiError(403, 'يتطلب تعديل سياسة التصعيد صلاحية إدارة إعدادات التصعيد على مستوى المؤسسة');
    }
  }

  if (policyValue !== null) {
    const parsed = parseSlaEscalationPolicy(policyValue);
    if (parsed.kind === 'missing') {
      throw new ApiError(422, 'إعداد سياسة تصعيد مهلة المعالجة مطلوب');
    }
    if (parsed.kind === 'invalid') {
      throw new ApiError(422, `إعداد سياسة تصعيد مهلة المعالجة غير صالح: ${parsed.reason}`);
    }
    const permissionRows = await prisma.permissions.findMany({
      where: { code: { in: parsed.policy.permissionCodes } },
      select: { code: true, module: true },
    });
    const validCodes = new Set(
      permissionRows
        .filter((permission) => permission.module !== 'platform' && !permission.code.startsWith('platform.'))
        .map((permission) => permission.code)
    );
    if (validCodes.size !== parsed.policy.permissionCodes.length) {
      throw new ApiError(422, 'تحتوي سياسة تصعيد مهلة المعالجة على صلاحية غير معروفة أو خاصة بالمنصة');
    }
  }

  return prisma.$transaction(async (tx) => {
    const org = await tx.organizations.findUnique({
      where: { id: parsedOrganizationId },
      select: { id: true, notification_settings: true },
    });
    if (!org) throw new ApiError(404, 'المؤسسة غير موجودة');

    const merged = mergeNotificationSettings(org.notification_settings, {
      [SLA_ESCALATION_POLICY_KEY]: policyValue as Prisma.InputJsonValue,
    } as Prisma.InputJsonValue);

    await tx.organizations.update({
      where: { id: parsedOrganizationId },
      data: {
        notification_settings: merged,
        write_date: new Date(),
        write_uid: parsedActorUserId,
      },
      select: { id: true },
    });

    await recordAuditEvent(tx, {
      organizationId: parsedOrganizationId,
      actorUserId: parsedActorUserId,
      action: 'sla_escalation_policy.updated',
      entityType: 'organization',
      entityId: parsedOrganizationId,
      metadata: {
        slaEscalation: (merged[SLA_ESCALATION_POLICY_KEY] ?? null) as Prisma.InputJsonValue,
      },
    });

    return { slaEscalation: merged[SLA_ESCALATION_POLICY_KEY] ?? null };
  });
};

export const notifyEscalation = async (
  client: DatabaseClient,
  organizationId: number,
  complaint: {
    id: number;
    assigned_to_user_id: number | null;
    assigned_to_organization_id?: number | null;
    sla_rules?: {
      escalation_target_user_id?: number | null;
      escalation_target_organization_id?: number | null;
    } | null;
  },
  toLevel: number,
  reason: EscalationReason,
  actorUserId: number | null
) => {
  let assignedRecipientId: number | null = null;
  let assignedUnresolvedReason: string | null = null;
  let actorRecipientId: number | null = null;
  let actorUnresolvedReason: string | null = null;
  let destinationRecipientId: number | null = null;
  let policyRecipientIds: number[] = [];
  let policyUnresolvedReason: string | null = null;

  const targetNodeId = complaint.assigned_to_organization_id ?? null;
  const ruleTargetUserId = complaint.sla_rules?.escalation_target_user_id ?? null;
  const ruleTargetOrgId = complaint.sla_rules?.escalation_target_organization_id ?? null;

  if (ruleTargetUserId !== null) {
    const isDestEligible = await userHasEffectiveTenantPermissionAtScope(
      client,
      organizationId,
      ruleTargetUserId,
      ['complaints.view_own', 'complaints.view_all', 'complaints.assign'],
      ruleTargetOrgId ?? targetNodeId
    );
    if (isDestEligible) destinationRecipientId = ruleTargetUserId;
  }

  if (complaint.assigned_to_user_id !== null) {
    const isAssignedEligible = await userHasEffectiveTenantPermissionAtScope(
      client,
      organizationId,
      complaint.assigned_to_user_id,
      ['complaints.view_own', 'complaints.view_all'],
      targetNodeId
    );
    if (isAssignedEligible) assignedRecipientId = complaint.assigned_to_user_id;
    else assignedUnresolvedReason = 'assigned_user_ineligible';
  } else {
    assignedUnresolvedReason = 'no_assigned_user';
  }

  if (actorUserId !== null) {
    const isActorEligible = await userHasEffectiveTenantPermissionAtScope(
      client,
      organizationId,
      actorUserId,
      ['complaints.escalate'],
      targetNodeId
    );
    if (isActorEligible) actorRecipientId = actorUserId;
    else actorUnresolvedReason = 'escalation_actor_ineligible';
  } else {
    actorUnresolvedReason = 'escalation_actor_missing';
  }

  // Existing behavior uses the configured policy recipient set as a fallback
  // when no eligible assigned employee exists. It is not the escalation actor.
  if (assignedRecipientId === null && destinationRecipientId === null) {
    const organization = await client.organizations.findUnique({
      where: { id: organizationId },
      select: { notification_settings: true },
    });
    const settings = organization?.notification_settings;
    const policyValue = settings && typeof settings === 'object' && !Array.isArray(settings)
      ? (settings as Record<string, unknown>).slaEscalation
      : undefined;
    const policyResult = parseSlaEscalationPolicy(policyValue);

    if (policyResult.kind === 'missing') policyUnresolvedReason = 'policy_missing';
    else if (policyResult.kind === 'invalid') policyUnresolvedReason = 'policy_invalid';
    else if (!policyResult.policy.enabled) policyUnresolvedReason = 'policy_disabled';
    else {
      policyRecipientIds = await findTenantWideUsersWithPermissions(
        client,
        organizationId,
        policyResult.policy.permissionCodes,
        policyResult.policy.matchMode
      );
      if (policyRecipientIds.length === 0) policyUnresolvedReason = 'no_eligible_policy_recipients';
    }
  }

  const recipientUserIds = [...new Set([
    ...(assignedRecipientId === null ? [] : [assignedRecipientId]),
    ...(destinationRecipientId === null ? [] : [destinationRecipientId]),
    ...(actorRecipientId === null ? [] : [actorRecipientId]),
    ...policyRecipientIds,
  ])];
  const unresolvedReason = assignedUnresolvedReason || actorUnresolvedReason || policyUnresolvedReason
    ? [assignedUnresolvedReason, actorUnresolvedReason, policyUnresolvedReason].filter(Boolean).join(':')
    : null;

  if (unresolvedReason) {
    await recordAuditEvent(client, {
      organizationId,
      actorUserId,
      action: 'complaint.escalation_recipient_unresolved',
      entityType: 'complaint',
      entityId: complaint.id,
      metadata: {
        escalationLevel: toLevel,
        reason,
        unresolvedReason,
        recipientIssues: {
          assignedEmployee: assignedUnresolvedReason,
          escalationActor: actorUnresolvedReason,
          policyRecipients: policyUnresolvedReason,
        },
        recipientUserIds,
      },
    });
  }

  if (recipientUserIds.length === 0) {
    return;
  }

  for (const userId of [...new Set(recipientUserIds)]) {
    const isAssignedRecipient = assignedRecipientId === userId;
    const isDestinationRecipient = destinationRecipientId === userId;
    const isActorRecipient = actorRecipientId === userId;
    const isPolicyRecipient = policyRecipientIds.includes(userId);
    await enqueueNotificationOutbox(client, {
      organizationId,
      userId,
      complaintId: complaint.id,
      idempotencyKey: `sla-escalation:${organizationId}:${complaint.id}:${toLevel}:${userId}`,
      notificationType: 'complaint.escalated',
      title: 'تصعيد شكوى',
      message: `تم تصعيد الشكوى إلى المستوى ${toLevel}`,
      entityType: 'complaint',
      entityId: complaint.id,
      metadata: {
        escalationLevel: toLevel,
        reason,
        recipientRole: isAssignedRecipient && isActorRecipient
          ? 'assigned_and_escalation_actor'
          : isDestinationRecipient && !isAssignedRecipient && !isActorRecipient
            ? 'escalation_destination_user'
            : isActorRecipient && isPolicyRecipient
              ? 'escalation_actor_and_policy_recipient'
              : isActorRecipient
                ? 'escalation_actor'
                : isAssignedRecipient
                  ? 'assigned_employee'
                  : 'escalation_policy_recipient',
      },
    });
  }
};

const persistEscalation = async (
  client: DatabaseClient,
  organizationId: number,
  complaint: {
    id: number;
    sla_rule_id: number | null;
    write_date: Date;
    assigned_to_user_id: number | null;
    assigned_to_organization_id: number | null;
    sla_rules?: {
      escalation_target_user_id?: number | null;
      escalation_target_organization_id?: number | null;
    } | null;
  },
  fromLevel: number,
  toLevel: number,
  reason: EscalationReason,
  note: string | null,
  actorUserId: number | null,
  slaStatus: SlaStatus,
  now: Date
) => {
  const updated = await client.complaints.updateMany({
    where: {
      id: complaint.id,
      organization_id: organizationId,
      escalation_level: { lt: toLevel },
      write_date: complaint.write_date,
    },
    data: {
      escalation_level: toLevel,
      last_escalated_at: now,
      sla_status: slaStatus,
      write_date: nextWriteDate(now, complaint.write_date),
    },
  });
  if (updated.count === 0) return false;
  const effectiveTargetUserId = complaint.assigned_to_user_id ?? complaint.sla_rules?.escalation_target_user_id ?? null;
  const effectiveTargetOrgId = complaint.assigned_to_organization_id ?? complaint.sla_rules?.escalation_target_organization_id ?? null;
  await client.complaint_escalation_events.create({
    data: {
      organization_id: organizationId,
      complaint_id: complaint.id,
      sla_rule_id: complaint.sla_rule_id,
      from_level: fromLevel,
      to_level: toLevel,
      reason,
      note,
      triggered_by_user_id: actorUserId,
      assigned_to_user_id: effectiveTargetUserId,
      assigned_to_organization_id: effectiveTargetOrgId,
      created_at: now,
    },
  });
  await recordAuditEvent(client, {
    organizationId,
    actorUserId,
    action: 'complaint.escalated',
    entityType: 'complaint',
    entityId: complaint.id,
    metadata: {
      fromLevel,
      toLevel,
      reason,
      escalationTargetUserId: effectiveTargetUserId,
      escalationTargetOrganizationId: effectiveTargetOrgId,
    },
  });
  await notifyEscalation(client, organizationId, complaint, toLevel, reason, actorUserId);
  return true;
};

export const evaluateOrganizationSla = async (
  organizationId: IdInput,
  options: { now?: Date; actorUserId?: IdInput } = {}
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const now = options.now || new Date();
  const actorUserId = toPositiveInteger(options.actorUserId);

  return runWithRlsContext({ mode: 'tenant', organizationId: parsedOrganizationId }, () =>
    prisma.$transaction(async (tx) => {
    const complaints = await tx.complaints.findMany({
      where: {
        organization_id: parsedOrganizationId,
        status: { in: [...OPEN_STATUSES] },
        sla_due_at: { not: null },
      },
      select: {
        id: true,
        status: true,
        write_date: true,
        sla_rule_id: true,
        sla_due_at: true,
        sla_status: true,
        escalation_level: true,
        assigned_to_user_id: true,
        assigned_to_organization_id: true,
        sla_rules: {
          select: {
            escalation_interval_hours: true,
            max_escalation_level: true,
            escalation_target_user_id: true,
            escalation_target_organization_id: true,
          },
        },
      },
    });

    let overdue = 0;
    let escalated = 0;
    const results: Array<{ id: number; slaStatus: SlaStatus; escalationLevel: number }> = [];

    for (const complaint of complaints) {
      const slaStatus = computeSlaStatus({ slaDueAt: complaint.sla_due_at, status: complaint.status, now });
      const intervalHours = complaint.sla_rules?.escalation_interval_hours ?? 24;
      const maxLevel = complaint.sla_rules?.max_escalation_level ?? DEFAULT_MAX_ESCALATION_LEVEL;
      const nextLevel = computeEscalationLevel({
        slaDueAt: complaint.sla_due_at,
        status: complaint.status,
        now,
        currentLevel: complaint.escalation_level,
        intervalHours,
        maxLevel,
      });

      if (nextLevel > complaint.escalation_level) {
        const persisted = await persistEscalation(
          tx,
          parsedOrganizationId,
          complaint,
          complaint.escalation_level,
          nextLevel,
          'overdue',
          null,
          actorUserId,
          slaStatus,
          now
        );
        if (!persisted) continue;
        if (slaStatus === 'overdue') overdue += 1;
        escalated += 1;
        results.push({ id: complaint.id, slaStatus, escalationLevel: nextLevel });
        continue;
      }

      if (complaint.sla_status !== slaStatus) {
        const updated = await tx.complaints.updateMany({
          where: {
            id: complaint.id,
            organization_id: parsedOrganizationId,
            write_date: complaint.write_date,
          },
          data: { sla_status: slaStatus, write_date: nextWriteDate(now, complaint.write_date) },
        });
        if (updated.count !== 1) continue;
        if (slaStatus === 'overdue') overdue += 1;
        if (slaStatus === 'overdue') {
          await recordAuditEvent(tx, {
            organizationId: parsedOrganizationId,
            actorUserId,
            action: 'complaint.sla_overdue',
            entityType: 'complaint',
            entityId: complaint.id,
            metadata: { slaStatus, escalationLevel: complaint.escalation_level },
          });
        }
      } else if (slaStatus === 'overdue') overdue += 1;
      results.push({ id: complaint.id, slaStatus, escalationLevel: complaint.escalation_level });
    }

    return { evaluated: complaints.length, overdue, escalated, complaints: results };
    })
  );
};

export const escalateComplaint = async (
  organizationId: IdInput,
  id: IdInput,
  payload: { note?: string | null } = {},
  actorUserId: IdInput,
  actorScope: ComplaintActorScope
) => {
  const parsedOrganizationId = requireOrganizationId(organizationId);
  const parsedId = requireComplaintId(id);
  const parsedActorUserId = toPositiveInteger(actorUserId);
  assertComplaintActorScopeTenant(parsedOrganizationId, actorScope);
  const now = new Date();

  return prisma.$transaction(async (tx) => {
    const complaint = await tx.complaints.findFirst({
      where: { id: parsedId, organization_id: parsedOrganizationId },
      select: {
        id: true,
        status: true,
        write_date: true,
        sla_rule_id: true,
        sla_due_at: true,
        sla_status: true,
        escalation_level: true,
        assigned_to_user_id: true,
        assigned_to_organization_id: true,
        sla_rules: {
          select: {
            max_escalation_level: true,
            escalation_target_user_id: true,
            escalation_target_organization_id: true,
          },
        },
      },
    });
    if (!complaint) throw new ApiError(404, 'الطلب غير موجود');

    if (!hasNodePermission(actorScope, 'complaints.escalate', complaint.assigned_to_organization_id)) {
      throw new ApiError(404, 'الطلب غير موجود');
    }

    if ((TERMINAL_STATUSES as readonly string[]).includes(complaint.status)) {
      throw new ApiError(409, 'لا يمكن تصعيد طلب مغلق');
    }

    const maxLevel = complaint.sla_rules?.max_escalation_level ?? DEFAULT_MAX_ESCALATION_LEVEL;
    const nextLevel = complaint.escalation_level + 1;
    if (nextLevel > maxLevel) throw new ApiError(409, 'بلغت الشكوى الحد الأقصى لمستوى التصعيد');

    const slaStatus = computeSlaStatus({ slaDueAt: complaint.sla_due_at, status: complaint.status, now });
    const persisted = await persistEscalation(
      tx,
      parsedOrganizationId,
      complaint,
      complaint.escalation_level,
      nextLevel,
      'manual',
      payload.note || null,
      parsedActorUserId,
      slaStatus,
      now
    );
    if (!persisted) throw new ApiError(409, 'تغيرت الشكوى أثناء التصعيد، أعد المحاولة');

    return {
      id: complaint.id,
      slaStatus,
      escalationLevel: nextLevel,
    };
  });
};

export const slaStatusForStatusChange = ({
  previousStatus,
  nextStatus,
  slaDueAt,
  slaFirstRespondedAt,
  now,
}: {
  previousStatus: string;
  nextStatus: string;
  slaDueAt: Date | null;
  slaFirstRespondedAt: Date | null;
  now: Date;
}) => {
  const firstRespondedAt =
    slaFirstRespondedAt || (previousStatus === 'new' && nextStatus !== 'new' ? now : slaFirstRespondedAt);
  return {
    sla_first_responded_at: firstRespondedAt,
    sla_status: computeSlaStatus({ slaDueAt, status: nextStatus, now }),
  };
};

export const evaluateAllOrganizationsSla = async (options: { now?: Date; actorUserId?: IdInput } = {}) => {
  const activeOrganizations = await prisma.organizations.findMany({
    where: { is_active: true, parent_id: null, root_organization_id: null, org_unit_type_id: null },
    select: { id: true },
  });

  let totalEvaluated = 0;
  let totalOverdue = 0;
  let totalEscalated = 0;

  for (const org of activeOrganizations) {
    const res = await evaluateOrganizationSla(org.id, options);
    totalEvaluated += res.evaluated;
    totalOverdue += res.overdue;
    totalEscalated += res.escalated;
  }

  return {
    organizationsEvaluated: activeOrganizations.length,
    evaluated: totalEvaluated,
    overdue: totalOverdue,
    escalated: totalEscalated,
  };
};
