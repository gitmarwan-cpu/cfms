import type { LucideIcon } from 'lucide-react';
import {
  LayoutDashboard,
  MessageSquareWarning,
  Users,
  ShieldCheck,
  Building2,
  Network,
  Database,
  Timer,
  ScrollText,
  Bell,
  Mail,
  Activity,
} from 'lucide-react';
import type { AuthUser } from '../../api/authApi';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /** NavLink end-matching (Dashboard must not match every /admin/* route). */
  end?: boolean;
  /** Tenant-scoped visibility check. Route authorization remains authoritative. */
  tenantPermission?: string;
  /** Platform-scoped visibility check; tenant items remain unchanged. */
  platformPermission?: string;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

/**
 * Grouped admin navigation — single source for Sidebar, MobileNav and
 * CommandMenu. Only items with an explicit tenantPermission are hidden by
 * tenant permission; route authorization remains authoritative.
 */
export const NAV_GROUPS: NavGroup[] = [
  {
    label: 'العمليات',
    items: [
      { to: '/admin', label: 'لوحة التحكم', icon: LayoutDashboard, end: true },
      { to: '/admin/complaints', label: 'الشكاوى', icon: MessageSquareWarning },
    ],
  },
  {
    label: 'الإدارة',
    items: [
      { to: '/admin/users', label: 'المستخدمون', icon: Users },
      { to: '/admin/roles', label: 'الأدوار والصلاحيات', icon: ShieldCheck },
      { to: '/admin/organization', label: 'المؤسسة', icon: Building2 },
      { to: '/admin/org-structure', label: 'الهيكل التنظيمي', icon: Network },
      { to: '/admin/reference-data', label: 'البيانات المرجعية', icon: Database },
      { to: '/admin/sla', label: 'قواعد SLA', icon: Timer },
    ],
  },
  {
    label: 'الرقابة',
    items: [
      { to: '/admin/audit', label: 'سجل التدقيق', icon: ScrollText, tenantPermission: 'audit.view' },
      { to: '/admin/notification-outbox', label: 'صحة صندوق الإشعارات', icon: Activity, tenantPermission: 'notifications.outbox.view' },
      { to: '/admin/notifications', label: 'الإشعارات', icon: Bell },
    ],
  },
  {
    label: 'إدارة المنصة',
    items: [
      { to: '/admin/platform/users', label: 'مستخدمو المنصة', icon: Users, platformPermission: 'platform.users.manage' },
      { to: '/admin/platform/tenants', label: 'دليل المستأجرين', icon: Building2, platformPermission: 'platform.tenant.lifecycle' },
      { to: '/admin/platform/tenants/new', label: 'تهيئة مستأجر', icon: Building2, platformPermission: 'platform.tenant.create' },
      { to: '/admin/platform/memberships-roles', label: 'العضويات والأدوار', icon: ShieldCheck, platformPermission: 'platform.memberships.manage' },
      { to: '/admin/platform/audit', label: 'سجل تدقيق المنصة', icon: ScrollText, platformPermission: 'platform.audit.view' },
    ],
  },
  {
    label: 'إعدادات المنصة',
    items: [
      {
        to: '/admin/platform/settings/email',
        label: 'البريد والإشعارات',
        icon: Mail,
        platformPermission: 'platform.settings.manage',
      },
    ],
  },
];

export const getVisibleNavGroups = (
  user: AuthUser | null,
  currentOrganizationId: number | null,
  tenantPermissionsReady: boolean
): NavGroup[] =>
  // Tenant navigation is meaningful only when /auth/me confirms at least one
  // active tenant membership. Platform permissions alone do not imply tenant access.
  (user?.organizations?.length ? NAV_GROUPS : NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => item.platformPermission),
  })))
    .map((group) => ({
      ...group,
      items: group.items.filter((item) =>
        (!item.platformPermission || user?.platformPermissions.includes(item.platformPermission))
        && (
          !item.tenantPermission
          || (
            tenantPermissionsReady
            && currentOrganizationId !== null
            && user?.permissions?.some(
              (permission) => permission.code === item.tenantPermission
                && permission.organizationId === currentOrganizationId
            )
          )
        )
      ),
    }))
    .filter((group) => group.items.length > 0);
