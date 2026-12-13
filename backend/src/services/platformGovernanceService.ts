import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { recordAuditEvent } from './auditService';

/**
 * Minimum cell size for Super Admin aggregated breakdowns (v1.2 §3.3).
 * Groups with 0 < count < threshold are suppressed to reduce re-identification risk.
 */
export const SMALL_GROUP_SUPPRESSION_THRESHOLD = 5;

/**
 * Default soft-delete retention period before permanent deletion (v1.2 §16).
 */
export const DEFAULT_RETENTION_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface AggregatedGroupBucket {
  key: string;
  count: number | null;
  suppressed: boolean;
}

export const suppressSmallGroups = (
  buckets: ReadonlyArray<{ key: string; count: number }>,
  threshold: number = SMALL_GROUP_SUPPRESSION_THRESHOLD
): AggregatedGroupBucket[] =>
  buckets.map((bucket) => {
    if (bucket.count > 0 && bucket.count < threshold) {
      return { key: bucket.key, count: null, suppressed: true };
    }
    return { key: bucket.key, count: bucket.count, suppressed: false };
  });

/**
 * Platform-level aggregated metrics for Super Admin / authorized platform
 * operators. Never exposes individual complaint records, complainant PII,
 * attachments, or individual identifiers (v1.2 §3.3).
 */
export const getPlatformAggregatedMetrics = async (actorUserId: number) => {
  const [orgCounts, userCounts, activeTenantCount] = await Promise.all([
    prisma.organizations.groupBy({
      by: ['lifecycle_status'],
      where: { parent_id: null, root_organization_id: null, org_unit_type_id: null },
      _count: { _all: true },
    }),
    prisma.users.aggregate({
      _count: { _all: true },
      where: { is_active: true },
    }),
    prisma.organizations.count({
      where: {
        parent_id: null,
        root_organization_id: null,
        org_unit_type_id: null,
        lifecycle_status: 'active',
        is_active: true,
        deleted_at: null,
      },
    }),
  ]);

  const lifecycleBreakdown = suppressSmallGroups(
    orgCounts.map((row) => ({
      key: row.lifecycle_status,
      count: row._count._all,
    }))
  );

  await recordAuditEvent(prisma, {
    organizationId: null,
    actorUserId,
    action: 'platform.metrics.viewed',
    entityType: 'platform_metrics',
    entityId: null,
    metadata: {
      source: 'platform',
      suppressionThreshold: SMALL_GROUP_SUPPRESSION_THRESHOLD,
    },
  });

  return {
    privacyPolicy: {
      aggregationOnly: true,
      smallGroupSuppressionThreshold: SMALL_GROUP_SUPPRESSION_THRESHOLD,
    },
    organizations: {
      activeCount: activeTenantCount,
      byLifecycleStatus: lifecycleBreakdown,
    },
    users: {
      activeUsersCount: userCounts._count._all,
    },
  };
};

/**
 * Verifies that an archived/soft-deleted organization has satisfied the
 * retention window (default 30 days) before permanent deletion (v1.2 §3.4 & §16).
 */
export const assertTenantRetentionElapsedForHardDelete = (
  organization: {
    lifecycle_status: string;
    deleted_at: Date | null;
    status_changed_at: Date;
  },
  retentionDays: number = DEFAULT_RETENTION_DAYS,
  now: Date = new Date()
): void => {
  if (organization.lifecycle_status !== 'archived') {
    throw new ApiError(409, 'يجب أرشفة المؤسسة أولاً قبل بدء فترة الاحتفاظ للحذف النهائي', {
      code: 'TENANT_NOT_ARCHIVED',
    });
  }

  const archivedAt = organization.deleted_at ?? organization.status_changed_at;
  const elapsedMs = now.getTime() - archivedAt.getTime();
  const requiredMs = retentionDays * MS_PER_DAY;
  if (elapsedMs < requiredMs) {
    throw new ApiError(
      409,
      `لا يمكن تنفيذ الحذف النهائي قبل انقضاء فترة الاحتفاظ (${retentionDays} يوماً)`,
      { code: 'TENANT_RETENTION_PERIOD_ACTIVE' }
    );
  }
};

export interface TenantFeatureEntitlement {
  planCode: string;
  enabledFeatures: readonly string[];
}

export const isFeatureEnabledForEntitlement = (
  entitlement: TenantFeatureEntitlement | null | undefined,
  featureKey: string
): boolean => {
  if (!entitlement) return true; // Backward-compatible until plan subscriptions are bound
  return entitlement.enabledFeatures.includes(featureKey);
};
