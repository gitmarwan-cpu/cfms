import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';

export interface ComplaintReportFilters {
  from?: string;
  to?: string;
  organizationNodeId?: string | number;
}

const isRealIsoDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};

const parseDate = (value: string | undefined, endOfDay = false): Date | undefined => {
  if (!value) return undefined;
  if (!isRealIsoDate(value)) throw new ApiError(400, 'تاريخ التقرير غير صالح');
  return new Date(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`);
};

const toIsoDate = (value: Date | undefined): string | null => (value ? value.toISOString() : null);

const toPositiveInteger = (value: string | number | undefined): number | null => {
  if (value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const toNumber = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const toNullableRoundedNumber = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 10) / 10 : null;
};

export interface ComplaintReportScope {
  deniedNodeIds?: number[];
}

export const getComplaintSummary = async (
  organizationId: number,
  filters: ComplaintReportFilters = {},
  scope: ComplaintReportScope = {}
) => {
  const from = parseDate(filters.from);
  const to = parseDate(filters.to, true);
  if (from && to && from.getTime() > to.getTime()) {
    throw new ApiError(400, 'تاريخ النهاية يجب أن يكون في يوم البداية أو بعده');
  }
  const organizationNodeId = toPositiveInteger(filters.organizationNodeId);
  if (filters.organizationNodeId !== undefined && organizationNodeId === null) {
    throw new ApiError(422, 'الوحدة التنظيمية المحددة غير صالحة');
  }

  const tenant = await prisma.organizations.findUnique({
    where: { id: organizationId },
    select: { id: true, root_organization_id: true },
  });
  const rootOrganizationId = tenant?.root_organization_id ?? tenant?.id;
  if (organizationNodeId !== null) {
    const node = rootOrganizationId
      ? await prisma.organizations.findFirst({
          where: {
            id: organizationNodeId,
            deleted_at: null,
            OR: [{ id: rootOrganizationId }, { root_organization_id: rootOrganizationId }],
          },
          select: { id: true },
        })
      : null;
    if (!node) throw new ApiError(404, 'الوحدة التنظيمية غير موجودة ضمن المؤسسة الحالية');
  }
  const createDate: Prisma.DateTimeFilter = {};
  if (from) createDate.gte = from;
  if (to) createDate.lte = to;

  const deniedNodeIds = [...new Set((scope.deniedNodeIds ?? []).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (organizationNodeId !== null && deniedNodeIds.includes(organizationNodeId)) {
    throw new ApiError(403, 'لا تملك صلاحية الوصول لهذا المورد ضمن هذه المؤسسة');
  }
  const applyDeniedFilter = organizationNodeId === null && deniedNodeIds.length > 0;
  const deniedSqlFilter = applyDeniedFilter
    ? Prisma.sql`AND (c.assigned_to_organization_id IS NULL OR c.assigned_to_organization_id NOT IN (${Prisma.join(deniedNodeIds)}))`
    : Prisma.empty;
  const deniedMonthlySqlFilter = applyDeniedFilter
    ? Prisma.sql`AND (assigned_to_organization_id IS NULL OR assigned_to_organization_id NOT IN (${Prisma.join(deniedNodeIds)}))`
    : Prisma.empty;

  const where: Prisma.complaintsWhereInput = {
    organization_id: organizationId,
    ...(Object.keys(createDate).length ? { create_date: createDate } : {}),
    ...(organizationNodeId !== null
      ? { assigned_to_organization_id: organizationNodeId }
      : applyDeniedFilter
        ? { OR: [{ assigned_to_organization_id: null }, { assigned_to_organization_id: { notIn: deniedNodeIds } }] }
        : {}),
  };

  const [metricRows, assigned, assignedToUser, assignedToOrganization, sensitive, statusGroups, typeGroups, priorityGroups, categoryGroups, unitGroups, monthRows] = await Promise.all([
    prisma.$queryRaw<Array<{
      total: bigint;
      open: bigint;
      overdue: bigint;
      escalated: bigint;
      first_response_count: bigint;
      avg_first_response_minutes: number | string | null;
      resolution_count: bigint;
      avg_resolution_minutes: number | string | null;
      sla_evaluated: bigint;
      sla_met: bigint;
    }>>(Prisma.sql`
      SELECT
        COUNT(*)::bigint AS total,
        COUNT(*) FILTER (WHERE c.status IN ('new', 'in_review'))::bigint AS open,
        COUNT(*) FILTER (WHERE c.status IN ('new', 'in_review') AND c.sla_status = 'overdue')::bigint AS overdue,
        COUNT(*) FILTER (WHERE c.escalation_level > 0)::bigint AS escalated,
        COUNT(c.sla_first_responded_at)::bigint AS first_response_count,
        AVG(EXTRACT(EPOCH FROM (c.sla_first_responded_at - c.create_date)) / 60.0)
          FILTER (WHERE c.sla_first_responded_at IS NOT NULL) AS avg_first_response_minutes,
        COUNT(resolved.resolved_at)::bigint AS resolution_count,
        AVG(EXTRACT(EPOCH FROM (resolved.resolved_at - c.create_date)) / 60.0)
          FILTER (WHERE resolved.resolved_at IS NOT NULL) AS avg_resolution_minutes,
        COUNT(*) FILTER (WHERE c.status IN ('resolved', 'closed', 'rejected') AND c.sla_status IN ('met', 'overdue'))::bigint AS sla_evaluated,
        COUNT(*) FILTER (WHERE c.status IN ('resolved', 'closed', 'rejected') AND c.sla_status = 'met')::bigint AS sla_met
      FROM complaints c
      LEFT JOIN LATERAL (
        SELECT MIN(created_at) AS resolved_at
        FROM complaint_status_history
        WHERE complaint_id = c.id AND to_status = 'resolved'
      ) resolved ON TRUE
      WHERE c.organization_id = ${organizationId}
        ${from ? Prisma.sql`AND c.create_date >= ${from}` : Prisma.empty}
        ${to ? Prisma.sql`AND c.create_date <= ${to}` : Prisma.empty}
        ${organizationNodeId !== null ? Prisma.sql`AND c.assigned_to_organization_id = ${organizationNodeId}` : Prisma.empty}
        ${deniedSqlFilter}
    `),
    prisma.complaints.count({
      where: {
        ...where,
        OR: [
          { assigned_to_user_id: { not: null } },
          { assigned_to_organization_id: { not: null } },
        ],
      },
    }),
    prisma.complaints.count({ where: { ...where, assigned_to_user_id: { not: null } } }),
    prisma.complaints.count({ where: { ...where, assigned_to_organization_id: { not: null } } }),
    prisma.complaints.count({ where: { ...where, is_sensitive: true } }),
    prisma.complaints.groupBy({ by: ['status'], where, _count: { _all: true } }),
    prisma.complaints.groupBy({ by: ['type'], where, _count: { _all: true } }),
    prisma.complaints.groupBy({ by: ['priority_item_id'], where, _count: { _all: true } }),
    prisma.complaints.groupBy({ by: ['category_item_id'], where, _count: { _all: true } }),
    prisma.complaints.groupBy({ by: ['assigned_to_organization_id'], where: { ...where, assigned_to_organization_id: organizationNodeId ?? { not: null } }, _count: { _all: true } }),
    prisma.$queryRaw<Array<{ period: Date; total: bigint }>>(Prisma.sql`
      SELECT date_trunc('month', create_date) AS period, COUNT(*)::bigint AS total
      FROM complaints
      WHERE organization_id = ${organizationId}
        ${from ? Prisma.sql`AND create_date >= ${from}` : Prisma.empty}
        ${to ? Prisma.sql`AND create_date <= ${to}` : Prisma.empty}
        ${organizationNodeId !== null ? Prisma.sql`AND assigned_to_organization_id = ${organizationNodeId}` : Prisma.empty}
        ${deniedMonthlySqlFilter}
      GROUP BY date_trunc('month', create_date)
      ORDER BY period ASC
    `),
  ]);

  const categoryIds = categoryGroups.map((group) => group.category_item_id);
  const priorityIds = priorityGroups.map((group) => group.priority_item_id).filter((id): id is number => id !== null);
  const unitIds = unitGroups.map((group) => group.assigned_to_organization_id).filter((id): id is number => id !== null);
  const referenceIds = [...new Set([...categoryIds, ...priorityIds])];
  const referenceItems = referenceIds.length
    ? await prisma.reference_list_items.findMany({
        where: { id: { in: referenceIds } },
        select: { id: true, code: true, label_ar: true, label_en: true },
      })
    : [];
  const referenceById = new Map(referenceItems.map((item) => [item.id, item]));
  const units = unitIds.length
    ? await prisma.organizations.findMany({
        where: {
          id: { in: unitIds },
          deleted_at: null,
          ...(rootOrganizationId
            ? { OR: [{ id: rootOrganizationId }, { root_organization_id: rootOrganizationId }] }
            : {}),
        },
        select: { id: true, legal_name: true, code: true },
      })
    : [];
  const unitsById = new Map(units.map((unit) => [unit.id, unit]));
  const metrics = metricRows[0] ?? {
    total: 0n,
    open: 0n,
    overdue: 0n,
    escalated: 0n,
    first_response_count: 0n,
    avg_first_response_minutes: null,
    resolution_count: 0n,
    avg_resolution_minutes: null,
    sla_evaluated: 0n,
    sla_met: 0n,
  };
  const total = toNumber(metrics.total);
  const slaEvaluated = toNumber(metrics.sla_evaluated);
  const slaMet = toNumber(metrics.sla_met);

  return {
    period: { from: toIsoDate(from), to: toIsoDate(to), organizationNodeId },
    summary: {
      total,
      open: toNumber(metrics.open),
      overdue: toNumber(metrics.overdue),
      escalated: toNumber(metrics.escalated),
      assigned,
      assignedToUser,
      assignedToOrganization,
      unassigned: total - assigned,
      sensitive,
      averageFirstResponseMinutes: toNullableRoundedNumber(metrics.avg_first_response_minutes),
      averageResolutionMinutes: toNullableRoundedNumber(metrics.avg_resolution_minutes),
      firstResponseMeasured: toNumber(metrics.first_response_count),
      resolutionMeasured: toNumber(metrics.resolution_count),
      slaEvaluated,
      slaMet,
      slaComplianceRate: slaEvaluated > 0 ? Math.round((slaMet / slaEvaluated) * 1000) / 10 : null,
    },
    byStatus: statusGroups.map((group) => ({ status: group.status, total: group._count._all })),
    byType: typeGroups.map((group) => ({ type: group.type, total: group._count._all })),
    byPriority: priorityGroups.map((group) => {
      const item = group.priority_item_id === null ? null : referenceById.get(group.priority_item_id);
      return {
        itemId: group.priority_item_id,
        code: item?.code || null,
        labelAr: item?.label_ar || 'غير محددة',
        labelEn: item?.label_en || null,
        total: group._count._all,
      };
    }),
    byCategory: categoryGroups.map((group) => {
      const category = referenceById.get(group.category_item_id);
      return {
        itemId: group.category_item_id,
        code: category?.code || null,
        labelAr: category?.label_ar || null,
        labelEn: category?.label_en || null,
        total: group._count._all,
      };
    }),
    byOrganizationUnit: unitGroups.map((group) => {
      const unit = group.assigned_to_organization_id === null ? null : unitsById.get(group.assigned_to_organization_id);
      return {
        organizationId: group.assigned_to_organization_id,
        name: unit?.legal_name || 'وحدة غير معروفة',
        code: unit?.code || null,
        total: group._count._all,
      };
    }),
    byMonth: monthRows.map((row) => ({ period: row.period, total: Number(row.total) })),
  };
};
