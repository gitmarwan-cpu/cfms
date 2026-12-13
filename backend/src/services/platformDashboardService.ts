import prisma from '../prisma/client';
import { listPlatformAuditLogs, recordAuditEvent } from './auditService';
import { SMALL_GROUP_SUPPRESSION_THRESHOLD, suppressSmallGroups } from './platformGovernanceService';

export interface PlatformAlert {
  id: string;
  severity: 'info' | 'warning' | 'danger';
  title: string;
  description: string;
  count: number;
  to: string;
}

const TENANT_ROOT_WHERE = {
  parent_id: null,
  root_organization_id: null,
  org_unit_type_id: null,
} as const;

export const getPlatformDashboardData = async (actorUserId: number) => {
  const now = new Date();
  const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const [
    orgByLifecycle,
    totalRootTenants,
    tenantsCreatedLast30Days,
    totalOrgNodes,
    totalUsers,
    activeUsers,
    activeSuperAdmins,
    superAdminsWithoutMfa,
    activeMemberships,
    totalMemberships,
    activeTenantAdminRows,
    platformOperatorRows,
    platformRolesCount,
    customTenantRolesCount,
    standardTenantRolesCount,
    activeSessionsCount,
    sessionsLast24h,
    pendingApprovalsCount,
    approvedPendingExecutionCount,
    authFailures24h,
    recentAudit,
  ] = await Promise.all([
    prisma.organizations.groupBy({
      by: ['lifecycle_status'],
      where: TENANT_ROOT_WHERE,
      _count: { _all: true },
    }),
    prisma.organizations.count({ where: TENANT_ROOT_WHERE }),
    prisma.organizations.count({
      where: { ...TENANT_ROOT_WHERE, create_date: { gte: thirtyDaysAgo } },
    }),
    prisma.organizations.count({
      where: { root_organization_id: { not: null }, deleted_at: null },
    }),
    prisma.users.count(),
    prisma.users.count({ where: { is_active: true } }),
    prisma.users.count({ where: { is_active: true, is_super_admin: true } }),
    prisma.users.count({ where: { is_active: true, is_super_admin: true, mfa_enabled: false } }),
    prisma.user_organizations.count({ where: { is_active: true } }),
    prisma.user_organizations.count(),
    prisma.user_roles.findMany({
      where: {
        roles: {
          scope: 'tenant',
          is_active: true,
          code: { in: ['admin', 'tenant_owner', 'tenant_admin'] },
        },
        users: {
          is_active: true,
          is_super_admin: false,
        },
      },
      distinct: ['user_id'],
      select: { user_id: true },
    }),
    prisma.user_platform_roles.findMany({
      where: {
        users: { is_active: true },
        roles: { scope: 'platform', is_active: true, organization_id: null },
      },
      distinct: ['user_id'],
      select: { user_id: true },
    }),
    prisma.roles.count({ where: { scope: 'platform', organization_id: null } }),
    prisma.roles.count({ where: { scope: 'tenant', organization_id: { not: null } } }),
    prisma.roles.count({ where: { scope: 'tenant', organization_id: null } }),
    prisma.user_sessions.count({
      where: { revoked_at: null, expires_at: { gt: now } },
    }),
    prisma.user_sessions.count({
      where: { created_at: { gte: twentyFourHoursAgo } },
    }),
    prisma.approval_requests.count({
      where: { status: 'pending', expires_at: { gt: now } },
    }),
    prisma.approval_requests.count({
      where: { status: 'approved', expires_at: { gt: now } },
    }),
    prisma.audit_logs.count({
      where: {
        action: 'auth.login.failed',
        created_at: { gte: twentyFourHoursAgo },
      },
    }),
    listPlatformAuditLogs({ page: 1, limit: 12 }),
  ]);

  const lifecycleMap: Record<string, number> = {
    provisioning: 0,
    active: 0,
    suspended: 0,
    deactivated: 0,
    archived: 0,
  };
  for (const row of orgByLifecycle) {
    lifecycleMap[row.lifecycle_status] = row._count._all;
  }

  const suppressedLifecycle = suppressSmallGroups(
    Object.entries(lifecycleMap).map(([key, count]) => ({ key, count }))
  );

  const alerts: PlatformAlert[] = [];
  if (pendingApprovalsCount > 0) {
    alerts.push({
      id: 'pending_approvals',
      severity: 'warning',
      title: 'طلبات موافقة مزدوجة معلقة',
      description: 'توجد طلبات حساسة بانتظار مراجعة واعتماد شخص ثانٍ (Four-Eyes).',
      count: pendingApprovalsCount,
      to: '/admin/platform#approvals',
    });
  }
  if (superAdminsWithoutMfa > 0) {
    alerts.push({
      id: 'super_admin_mfa_missing',
      severity: 'danger',
      title: 'حسابات Super Admin بدون MFA مفعّل',
      description: 'تتطلب السياسة الأمنية تفعيل المصادقة متعددة العوامل لحسابات الإدارة العليا.',
      count: superAdminsWithoutMfa,
      to: '/admin/platform/users',
    });
  }
  if (lifecycleMap.suspended > 0) {
    alerts.push({
      id: 'suspended_tenants',
      severity: 'warning',
      title: 'مؤسسات في حالة إيقاف مؤقت',
      description: 'مؤسسات معلّقة حالياً ولا يمكن لمستخدميها الوصول حتى إعادة التفعيل.',
      count: lifecycleMap.suspended,
      to: '/admin/platform/tenants?lifecycleStatus=suspended',
    });
  }
  if (lifecycleMap.provisioning > 0) {
    alerts.push({
      id: 'provisioning_tenants',
      severity: 'info',
      title: 'مؤسسات قيد التهيئة',
      description: 'مؤسسات لم يتم تفعيلها النهائي بعد وتحتاج مراجعة التهيئة.',
      count: lifecycleMap.provisioning,
      to: '/admin/platform/tenants?lifecycleStatus=provisioning',
    });
  }
  if (authFailures24h >= 5) {
    alerts.push({
      id: 'auth_failures_24h',
      severity: 'danger',
      title: 'محاولات تسجيل دخول فاشلة خلال 24 ساعة',
      description: 'رُصدت محاولات دخول فاشلة متكررة في سجل التدقيق الأمني.',
      count: authFailures24h,
      to: '/admin/platform/audit',
    });
  }

  await recordAuditEvent(prisma, {
    organizationId: null,
    actorUserId,
    action: 'platform.metrics.viewed',
    entityType: 'platform_dashboard',
    entityId: null,
    metadata: {
      source: 'platform',
      suppressionThreshold: SMALL_GROUP_SUPPRESSION_THRESHOLD,
    },
  });

  return {
    privacyPolicy: {
      aggregationOnly: true,
      complaintContentExposed: false,
      smallGroupSuppressionThreshold: SMALL_GROUP_SUPPRESSION_THRESHOLD,
    },
    organizations: {
      total: totalRootTenants,
      createdLast30Days: tenantsCreatedLast30Days,
      totalOrgNodes,
      byStatus: lifecycleMap,
      suppressedByStatus: suppressedLifecycle,
    },
    administrators: {
      activeTenantAdmins: activeTenantAdminRows.length,
      platformOperators: platformOperatorRows.length,
      activeSuperAdmins,
      superAdminsWithoutMfa,
    },
    users: {
      total: totalUsers,
      active: activeUsers,
      inactive: Math.max(0, totalUsers - activeUsers),
      totalMemberships,
      activeMemberships,
    },
    roles: {
      platformRoles: platformRolesCount,
      standardTenantRoles: standardTenantRolesCount,
      customTenantRoles: customTenantRolesCount,
    },
    usage: {
      activeSessions: activeSessionsCount,
      sessionsLast24h,
      pendingApprovals: pendingApprovalsCount,
      approvedPendingExecution: approvedPendingExecutionCount,
      authFailures24h,
    },
    alerts,
    recentActivities: recentAudit.data,
  };
};
