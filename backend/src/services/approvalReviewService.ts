import prisma from '../prisma/client';
import { sanitizeApprovalPayloadSnapshot } from './approvalService';
import { getRoleTemplateForReview } from './tenantRoleTemplateService';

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
  targetSummary: {
    entityType: string;
    entityId: number | null;
    titleAr: string;
    titleEn: string;
    subtitle?: string | null;
    currentStatusLabelAr?: string | null;
    currentStatusLabelEn?: string | null;
  };
  expectedImpactAr: string;
  expectedImpactEn: string;
  fieldChanges: ReviewFieldChange[];
  policyChanges: ReviewPolicyItem[];
  permissionDiff: ReviewPermissionDiff | null;
}

export interface ApprovalRowForReview {
  id: number;
  action: string;
  organization_id: number | null;
  entity_type: string;
  entity_id: number | null;
  payload_snapshot: unknown;
  reason: string | null;
  status: string;
}

const TEMPLATE_CATEGORY_META: Record<string, { labelAr: string; labelEn: string }> = {
  governance: { labelAr: 'الحوكمة والإدارة العليا', labelEn: 'Governance & Executive Oversight' },
  operations: { labelAr: 'العمليات ومعالجة الشكاوى', labelEn: 'Operations & Case Handling' },
  supervision: { labelAr: 'الإشراف التنظيمي', labelEn: 'Organizational Supervision' },
  oversight: { labelAr: 'الرقابة والتدقيق', labelEn: 'Audit & Compliance' },
  reporting: { labelAr: 'التقارير والمؤشرات', labelEn: 'Reporting & Analytics' },
  general: { labelAr: 'عام', labelEn: 'General' },
};

const TEMPLATE_SCOPE_META: Record<string, { labelAr: string; labelEn: string; explanationAr: string; explanationEn: string }> = {
  all: {
    labelAr: 'كامل المؤسسة',
    labelEn: 'Tenant-wide (All Units)',
    explanationAr: 'يُقترح إسناد الدور على مستوى المؤسسة كاملة عند التبنّي ما لم يُقيّد بوحدة تنظيمية.',
    explanationEn: 'Recommended for tenant-wide assignment across all organization units unless scoped to a specific unit.',
  },
  department: {
    labelAr: 'القسم / الوحدة التنظيمية',
    labelEn: 'Department / Organization Node',
    explanationAr: 'نطاق مقترح لوحدة تنظيمية أو فرع محدد داخل الهيكل التنظيمي للمؤسسة.',
    explanationEn: 'Recommended for assignment at a specific department or branch node within the organization.',
  },
  assigned: {
    labelAr: 'الحالات المسندة فقط',
    labelEn: 'Assigned Cases Only',
    explanationAr: 'نطاق مقيد بالشكاوى والحالات المسندة للموظف فقط دون صلاحية الاطلاع على باقي الحالات.',
    explanationEn: 'Restricted to complaints explicitly assigned to the user without tenant-wide visibility.',
  },
};

const TEMPLATE_UPDATE_POLICY_META: Record<string, { labelAr: string; labelEn: string; explanationAr: string; explanationEn: string }> = {
  manual_opt_in: {
    labelAr: 'تبنّي يدوي من المؤسسة',
    labelEn: 'Manual Opt-In',
    explanationAr: 'تظهر النسخة المحدّثة كقالب معياري للمؤسسات لاعتماده يدوياً كدور مخصص جديد دون تغيير الأدوار القائمة تلقائياً.',
    explanationEn: 'Updates are offered as a catalog template for tenants to adopt manually without mutating existing custom roles.',
  },
  auto_sync_new_tenants: {
    labelAr: 'تطبيق تلقائي على المؤسسات الجديدة',
    labelEn: 'Auto-Sync New Tenants',
    explanationAr: 'يُطبَّق القالب تلقائياً عند تهيئة المؤسسات الجديدة (Provisioning) دون تعديل الأدوار المخصصة القائمة.',
    explanationEn: 'Automatically provisioned into newly created tenants without modifying existing custom tenant roles.',
  },
  sync_system_role: {
    labelAr: 'مزامنة الدور النظامي المرتبط',
    labelEn: 'Sync System Role',
    explanationAr: 'عند نشر القالب مع المزامنة، تُحدَّث صلاحيات الدور النظامي العام وتُبطل جلسات المستخدمين المتأثرين.',
    explanationEn: 'When published with sync enabled, updates the linked global system role permissions and revokes affected sessions.',
  },
};

const LIFECYCLE_LABELS: Record<string, { ar: string; en: string }> = {
  provisioning: { ar: 'قيد التهيئة', en: 'Provisioning' },
  active: { ar: 'نشطة', en: 'Active' },
  suspended: { ar: 'موقوفة مؤقتاً', en: 'Suspended' },
  deactivated: { ar: 'معطّلة', en: 'Deactivated' },
  archived: { ar: 'مؤرشفة', en: 'Archived' },
};

const hasOwn = (obj: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;

const toPositiveInt = (value: unknown): number | null => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const mapPermission = (p: { id: number; code: string; module: string; description_ar: string | null }): ReviewPermissionItem => ({
  id: p.id,
  code: p.code,
  module: p.module,
  descriptionAr: p.description_ar ?? null,
});

const fetchPermissionsByIds = async (ids: number[]): Promise<ReviewPermissionItem[]> => {
  if (ids.length === 0 || typeof (prisma as any).permissions?.findMany !== 'function') return [];
  const rows = await prisma.permissions.findMany({
    where: { id: { in: ids } },
    select: { id: true, code: true, module: true, description_ar: true },
  });
  return Array.isArray(rows) ? rows.map(mapPermission) : [];
};

const computePermissionDiff = (
  previousPermissions: ReviewPermissionItem[],
  requestedIds: number[] | null,
  resolvedRequestedPermissions: ReviewPermissionItem[]
): ReviewPermissionDiff => {
  if (requestedIds === null) {
    return {
      added: [],
      removed: [],
      unchanged: previousPermissions,
      omitted: true,
    };
  }

  const prevById = new Map(previousPermissions.map((p) => [p.id, p]));
  const nextById = new Map(resolvedRequestedPermissions.map((p) => [p.id, p]));

  const added: ReviewPermissionItem[] = [];
  const unchanged: ReviewPermissionItem[] = [];
  const removed: ReviewPermissionItem[] = [];

  for (const id of requestedIds) {
    const nextPerm = nextById.get(id) ?? {
      id,
      code: `permission#${id}`,
      module: 'unknown',
      descriptionAr: null,
    };
    if (prevById.has(id)) {
      unchanged.push(prevById.get(id)!);
    } else {
      added.push(nextPerm);
    }
  }

  for (const prev of previousPermissions) {
    if (!nextById.has(prev.id)) {
      removed.push(prev);
    }
  }

  return { added, removed, unchanged, omitted: false };
};

const buildTextFieldDiff = (
  key: string,
  labelAr: string,
  labelEn: string,
  previousRaw: string | null | undefined,
  snapshot: Record<string, unknown>,
  dir: 'rtl' | 'ltr' = 'rtl'
): ReviewFieldChange => {
  const prev = previousRaw === undefined ? null : previousRaw;
  if (!hasOwn(snapshot, key)) {
    return {
      key,
      labelAr,
      labelEn,
      previousValue: prev,
      newValue: null,
      status: 'omitted',
      dir,
    };
  }
  const nextVal = snapshot[key] === null ? null : String(snapshot[key]);
  return {
    key,
    labelAr,
    labelEn,
    previousValue: prev,
    newValue: nextVal,
    status: prev === nextVal ? 'unchanged' : 'changed',
    dir,
  };
};

const buildPlatformRoleReviewSummary = async (
  row: ApprovalRowForReview,
  snapshot: Record<string, unknown>
): Promise<ApprovalReviewSummary> => {
  const roleId = toPositiveInt(row.entity_id);
  const existingRole =
    roleId && typeof (prisma as any).roles?.findUnique === 'function'
      ? await prisma.roles.findUnique({
          where: { id: roleId },
          select: {
            id: true,
            code: true,
            name_ar: true,
            name_en: true,
            description: true,
            is_active: true,
            is_system: true,
            role_permissions: {
              select: {
                permissions: {
                  select: { id: true, code: true, module: true, description_ar: true },
                },
              },
            },
          },
        })
      : null;

  const previousPermissions = existingRole?.role_permissions?.map((rp) => mapPermission(rp.permissions)) ?? [];
  const requestedPermIds = Array.isArray(snapshot.permissionIds)
    ? snapshot.permissionIds.map(toPositiveInt).filter((id): id is number => id !== null)
    : null;
  const resolvedNextPermissions = requestedPermIds ? await fetchPermissionsByIds(requestedPermIds) : [];
  const permissionDiff = computePermissionDiff(previousPermissions, requestedPermIds, resolvedNextPermissions);

  const prevActive = existingRole ? (existingRole.is_active ? 'نشط (Active)' : 'معطّل (Inactive)') : null;
  const isActiveField: ReviewFieldChange = hasOwn(snapshot, 'isActive')
    ? {
        key: 'isActive',
        labelAr: 'حالة الدور',
        labelEn: 'Role Status',
        previousValue: prevActive,
        newValue: snapshot.isActive ? 'نشط (Active)' : 'معطّل (Inactive)',
        status:
          existingRole && Boolean(existingRole.is_active) === Boolean(snapshot.isActive) ? 'unchanged' : 'changed',
      }
    : {
        key: 'isActive',
        labelAr: 'حالة الدور',
        labelEn: 'Role Status',
        previousValue: prevActive,
        newValue: null,
        status: 'omitted',
      };

  const fieldChanges: ReviewFieldChange[] = [
    buildTextFieldDiff('nameAr', 'الاسم بالعربية', 'Arabic Name', existingRole?.name_ar ?? null, snapshot, 'rtl'),
    buildTextFieldDiff('nameEn', 'الاسم بالإنجليزية', 'English Name', existingRole?.name_en ?? null, snapshot, 'ltr'),
    buildTextFieldDiff('description', 'الوصف', 'Description', existingRole?.description ?? null, snapshot, 'rtl'),
    isActiveField,
  ];

  const impactPartsAr: string[] = [];
  const impactPartsEn: string[] = [];
  if (permissionDiff.added.length > 0 || permissionDiff.removed.length > 0) {
    impactPartsAr.push(
      `تعديل صلاحيات دور المنصة (+${permissionDiff.added.length} مضافة، -${permissionDiff.removed.length} مسحوبة)`
    );
    impactPartsEn.push(
      `Update platform role permissions (+${permissionDiff.added.length} added, -${permissionDiff.removed.length} removed)`
    );
  }
  if (isActiveField.status === 'changed') {
    impactPartsAr.push(snapshot.isActive ? 'تفعيل الدور وإتاحة إسناده' : 'تعطيل الدور وإيقاف صلاحياته');
    impactPartsEn.push(snapshot.isActive ? 'Activate role' : 'Deactivate role');
  }
  impactPartsAr.push('تُبطل جلسات مستخدمي المنصة المرتبطين بهذا الدور عند التنفيذ لضمان سريان الصلاحيات فوراً.');
  impactPartsEn.push('Active sessions of affected platform role holders will be revoked upon execution.');

  return {
    action: row.action,
    operationMode: 'update',
    actionTitleAr: 'تعديل دور منصة حساس',
    actionTitleEn: 'Update Sensitive Platform Role',
    targetSummary: {
      entityType: row.entity_type,
      entityId: row.entity_id,
      titleAr: existingRole ? `${existingRole.name_ar} (${existingRole.code})` : `دور منصة #${row.entity_id ?? ''}`,
      titleEn: existingRole ? `${existingRole.name_en ?? existingRole.code}` : `Platform Role #${row.entity_id ?? ''}`,
      subtitle: existingRole?.is_system ? 'دور نظامي للمنصة (System Platform Role)' : 'دور منصة مخصص',
      currentStatusLabelAr: prevActive,
      currentStatusLabelEn: existingRole ? (existingRole.is_active ? 'Active' : 'Inactive') : null,
    },
    expectedImpactAr: impactPartsAr.join(' · '),
    expectedImpactEn: impactPartsEn.join(' · '),
    fieldChanges,
    policyChanges: [],
    permissionDiff,
  };
};

const buildRoleTemplateReviewSummary = async (
  row: ApprovalRowForReview,
  snapshot: Record<string, unknown>
): Promise<ApprovalReviewSummary> => {
  const key = typeof snapshot.key === 'string' ? snapshot.key.trim().toLowerCase() : '';
  let existingTemplate: Awaited<ReturnType<typeof getRoleTemplateForReview>> = null;
  if (key && typeof (prisma as any).platform_settings?.findUnique === 'function') {
    try {
      existingTemplate = await getRoleTemplateForReview(key);
    } catch {
      existingTemplate = null;
    }
  }

  const previousPermissions: ReviewPermissionItem[] = (existingTemplate?.permissions ?? []).map((p) => ({
    id: p.id,
    code: p.code,
    module: p.module,
    descriptionAr: p.descriptionAr ?? null,
  }));
  const requestedPermIds = Array.isArray(snapshot.permissionIds)
    ? snapshot.permissionIds.map(toPositiveInt).filter((id): id is number => id !== null)
    : null;
  const resolvedNextPermissions = requestedPermIds ? await fetchPermissionsByIds(requestedPermIds) : [];
  const permissionDiff = computePermissionDiff(previousPermissions, requestedPermIds, resolvedNextPermissions);

  const prevCategory = existingTemplate?.category ?? null;
  const nextCategory = hasOwn(snapshot, 'category') ? String(snapshot.category) : null;
  const prevScope = existingTemplate?.recommendedScope ?? null;
  const nextScope = hasOwn(snapshot, 'recommendedScope') ? String(snapshot.recommendedScope) : null;
  const prevPolicy = existingTemplate?.updatePolicy ?? null;
  const nextPolicy = hasOwn(snapshot, 'updatePolicy') ? String(snapshot.updatePolicy) : null;

  const policyChanges: ReviewPolicyItem[] = [
    {
      key: 'category',
      labelAr: 'تصنيف القالب',
      labelEn: 'Template Category',
      previousCode: prevCategory,
      previousLabelAr: prevCategory ? (TEMPLATE_CATEGORY_META[prevCategory]?.labelAr ?? prevCategory) : null,
      previousLabelEn: prevCategory ? (TEMPLATE_CATEGORY_META[prevCategory]?.labelEn ?? prevCategory) : null,
      newCode: nextCategory,
      newLabelAr: nextCategory ? (TEMPLATE_CATEGORY_META[nextCategory]?.labelAr ?? nextCategory) : null,
      newLabelEn: nextCategory ? (TEMPLATE_CATEGORY_META[nextCategory]?.labelEn ?? nextCategory) : null,
      explanationAr: 'يحدد التصنيف التنظيمي للقالب داخل كتالوج القوالب المعيارية للمؤسسات.',
      explanationEn: 'Classifies the standard role template within the tenant catalog.',
      changed: Boolean(nextCategory && prevCategory !== nextCategory),
      omitted: !hasOwn(snapshot, 'category'),
    },
    {
      key: 'recommendedScope',
      labelAr: 'النطاق المقترح',
      labelEn: 'Recommended Scope',
      previousCode: prevScope,
      previousLabelAr: prevScope ? (TEMPLATE_SCOPE_META[prevScope]?.labelAr ?? prevScope) : null,
      previousLabelEn: prevScope ? (TEMPLATE_SCOPE_META[prevScope]?.labelEn ?? prevScope) : null,
      newCode: nextScope,
      newLabelAr: nextScope ? (TEMPLATE_SCOPE_META[nextScope]?.labelAr ?? nextScope) : null,
      newLabelEn: nextScope ? (TEMPLATE_SCOPE_META[nextScope]?.labelEn ?? nextScope) : null,
      explanationAr: (nextScope ? TEMPLATE_SCOPE_META[nextScope]?.explanationAr : prevScope ? TEMPLATE_SCOPE_META[prevScope]?.explanationAr : null)
        ?? 'يوضح نطاق الإسناد الموصى به عند اعتماد القالب داخل المؤسسة.',
      explanationEn: (nextScope ? TEMPLATE_SCOPE_META[nextScope]?.explanationEn : prevScope ? TEMPLATE_SCOPE_META[prevScope]?.explanationEn : null)
        ?? 'Indicates the recommended assignment scope inside a tenant.',
      changed: Boolean(nextScope && prevScope !== nextScope),
      omitted: !hasOwn(snapshot, 'recommendedScope'),
    },
    {
      key: 'updatePolicy',
      labelAr: 'آلية التحديث والنشر',
      labelEn: 'Update & Sync Policy',
      previousCode: prevPolicy,
      previousLabelAr: prevPolicy ? (TEMPLATE_UPDATE_POLICY_META[prevPolicy]?.labelAr ?? prevPolicy) : null,
      previousLabelEn: prevPolicy ? (TEMPLATE_UPDATE_POLICY_META[prevPolicy]?.labelEn ?? prevPolicy) : null,
      newCode: nextPolicy,
      newLabelAr: nextPolicy ? (TEMPLATE_UPDATE_POLICY_META[nextPolicy]?.labelAr ?? nextPolicy) : null,
      newLabelEn: nextPolicy ? (TEMPLATE_UPDATE_POLICY_META[nextPolicy]?.labelEn ?? nextPolicy) : null,
      explanationAr: (nextPolicy ? TEMPLATE_UPDATE_POLICY_META[nextPolicy]?.explanationAr : prevPolicy ? TEMPLATE_UPDATE_POLICY_META[prevPolicy]?.explanationAr : null)
        ?? 'يحدد كيفية وصول تحديثات القالب إلى المؤسسات والأدوار النظامية.',
      explanationEn: (nextPolicy ? TEMPLATE_UPDATE_POLICY_META[nextPolicy]?.explanationEn : prevPolicy ? TEMPLATE_UPDATE_POLICY_META[prevPolicy]?.explanationEn : null)
        ?? 'Defines how template updates propagate to tenants or linked system roles.',
      changed: Boolean(nextPolicy && prevPolicy !== nextPolicy),
      omitted: !hasOwn(snapshot, 'updatePolicy'),
    },
  ];

  const fieldChanges: ReviewFieldChange[] = [
    {
      key: 'key',
      labelAr: 'المعرّف البرمجي للقالب',
      labelEn: 'Template Key',
      previousValue: existingTemplate?.key ?? key,
      newValue: key || null,
      status: 'info',
      dir: 'ltr',
    },
    buildTextFieldDiff('nameAr', 'الاسم بالعربية', 'Arabic Name', existingTemplate?.nameAr ?? null, snapshot, 'rtl'),
    buildTextFieldDiff('nameEn', 'الاسم بالإنجليزية', 'English Name', existingTemplate?.nameEn ?? null, snapshot, 'ltr'),
    buildTextFieldDiff('description', 'الوصف', 'Description', existingTemplate?.description ?? null, snapshot, 'rtl'),
    {
      key: 'changeNote',
      labelAr: 'ملاحظة التغيير',
      labelEn: 'Change Note',
      previousValue: null,
      newValue: hasOwn(snapshot, 'changeNote') ? (snapshot.changeNote === null ? null : String(snapshot.changeNote)) : null,
      status: hasOwn(snapshot, 'changeNote') ? 'added' : 'omitted',
    },
  ];

  return {
    action: row.action,
    operationMode: 'update',
    actionTitleAr: 'تعديل قالب دور معياري للمؤسسات',
    actionTitleEn: 'Update Standard Tenant Role Template',
    targetSummary: {
      entityType: row.entity_type,
      entityId: row.entity_id,
      titleAr: existingTemplate ? `${existingTemplate.nameAr} (${existingTemplate.key})` : (key || 'قالب دور معياري'),
      titleEn: existingTemplate ? `${existingTemplate.nameEn ?? existingTemplate.key}` : (key || 'Standard Role Template'),
      subtitle: existingTemplate ? `الإصدار الحالي v${existingTemplate.version} · الحالة: ${existingTemplate.status}` : null,
      currentStatusLabelAr: existingTemplate?.status ?? null,
      currentStatusLabelEn: existingTemplate?.status ?? null,
    },
    expectedImpactAr:
      'سيتم تحديث تعريف القالب القياسي؛ ولا تتأثر الأدوار المخصصة للمؤسسات القائمة إلا إذا اعتمدت التحديث يدوياً أو كان القالب مضبوطاً على مزامنة الدور النظامي عند النشر.',
    expectedImpactEn:
      'Updates the standard catalog template; existing tenant custom roles remain unaffected unless manually adopted or synced on publish.',
    fieldChanges,
    policyChanges,
    permissionDiff,
  };
};

const buildSuperAdminStatusReviewSummary = async (
  row: ApprovalRowForReview,
  snapshot: Record<string, unknown>
): Promise<ApprovalReviewSummary> => {
  const userId = toPositiveInt(row.entity_id);
  const targetUser =
    userId && typeof (prisma as any).users?.findUnique === 'function'
      ? await prisma.users.findUnique({
          where: { id: userId },
          select: { id: true, full_name: true, email: true, is_active: true, is_super_admin: true },
        })
      : null;

  const targetIsSuperAdmin = Boolean(snapshot.isSuperAdmin);
  const prevSuper = targetUser ? (targetUser.is_super_admin ? 'مدير أعلى للمنصة (Super Admin)' : 'حساب عادي (بدون Super Admin)') : null;
  const nextSuper = targetIsSuperAdmin ? 'مدير أعلى للمنصة (Super Admin)' : 'حساب عادي (إلغاء صفة Super Admin)';

  return {
    action: row.action,
    operationMode: 'state_change',
    actionTitleAr: 'تغيير صفة المدير الأعلى للمنصة (Super Admin)',
    actionTitleEn: 'Change Super Admin Status',
    targetSummary: {
      entityType: row.entity_type,
      entityId: row.entity_id,
      titleAr: targetUser ? `${targetUser.full_name} (${targetUser.email})` : `مستخدم #${row.entity_id ?? ''}`,
      titleEn: targetUser ? `${targetUser.full_name} (${targetUser.email})` : `User #${row.entity_id ?? ''}`,
      currentStatusLabelAr: prevSuper,
      currentStatusLabelEn: targetUser ? (targetUser.is_super_admin ? 'Super Admin' : 'Standard') : null,
    },
    expectedImpactAr: targetIsSuperAdmin
      ? 'منح صلاحية Super Admin الكاملة على مستوى المنصة وإتاحة مراجعة واعتماد طلبات الموافقة المزدوجة (دون أي صلاحيات على بيانات الشكاوى الفردية للمؤسسات).'
      : 'سحب صفة Super Admin من الحساب وإبطال جميع جلساته النشطة فوراً.',
    expectedImpactEn: targetIsSuperAdmin
      ? 'Grants platform-level Super Admin authority and Four-Eyes review eligibility (strictly isolated from tenant complaint records).'
      : 'Revokes Super Admin status and invalidates all active sessions immediately.',
    fieldChanges: [
      {
        key: 'isSuperAdmin',
        labelAr: 'صفة المدير الأعلى للمنصة',
        labelEn: 'Super Admin Flag',
        previousValue: prevSuper,
        newValue: nextSuper,
        status: targetUser && Boolean(targetUser.is_super_admin) === targetIsSuperAdmin ? 'unchanged' : 'changed',
      },
    ],
    policyChanges: [],
    permissionDiff: null,
  };
};

const buildPlatformUserRoleChangeSummary = async (
  row: ApprovalRowForReview,
  snapshot: Record<string, unknown>
): Promise<ApprovalReviewSummary> => {
  const userId = toPositiveInt(row.entity_id);
  const roleId = toPositiveInt(snapshot.roleId);
  const operation = snapshot.operation === 'revoke' ? 'revoke' : 'assign';

  const [targetUser, targetRole, existingAssignment] = await Promise.all([
    userId && typeof (prisma as any).users?.findUnique === 'function'
      ? prisma.users.findUnique({
          where: { id: userId },
          select: { id: true, full_name: true, email: true, is_active: true },
        })
      : Promise.resolve(null),
    roleId && typeof (prisma as any).roles?.findUnique === 'function'
      ? prisma.roles.findUnique({
          where: { id: roleId },
          select: {
            id: true,
            code: true,
            name_ar: true,
            name_en: true,
            is_active: true,
            role_permissions: {
              select: {
                permissions: {
                  select: { id: true, code: true, module: true, description_ar: true },
                },
              },
            },
          },
        })
      : Promise.resolve(null),
    userId && roleId && typeof (prisma as any).user_platform_roles?.findFirst === 'function'
      ? prisma.user_platform_roles.findFirst({
          where: { user_id: userId, role_id: roleId },
          select: { id: true },
        })
      : Promise.resolve(null),
  ]);

  const rolePermissions = targetRole?.role_permissions?.map((rp) => mapPermission(rp.permissions)) ?? [];
  const roleLabel = targetRole ? `${targetRole.name_ar} (${targetRole.code})` : `دور منصة #${roleId ?? ''}`;

  return {
    action: row.action,
    operationMode: 'update',
    actionTitleAr: operation === 'assign' ? 'إسناد دور منصة لمستخدم' : 'سحب دور منصة من مستخدم',
    actionTitleEn: operation === 'assign' ? 'Assign Platform Role to User' : 'Revoke Platform Role from User',
    targetSummary: {
      entityType: row.entity_type,
      entityId: row.entity_id,
      titleAr: targetUser ? `${targetUser.full_name} (${targetUser.email})` : `مستخدم #${row.entity_id ?? ''}`,
      titleEn: targetUser ? `${targetUser.full_name} (${targetUser.email})` : `User #${row.entity_id ?? ''}`,
      subtitle: roleLabel,
      currentStatusLabelAr: existingAssignment ? 'الدور مسند حالياً' : 'الدور غير مسند حالياً',
      currentStatusLabelEn: existingAssignment ? 'Currently Assigned' : 'Not Currently Assigned',
    },
    expectedImpactAr:
      operation === 'assign'
        ? `سيُمنح المستخدم دور «${roleLabel}» بصلاحياته الموضحة أدناه، وتُبطل جلساته لإعادة احتساب الصلاحيات.`
        : `سيُسحب دور «${roleLabel}» من المستخدم، وتُبطل جميع جلساته النشطة فوراً.`,
    expectedImpactEn:
      operation === 'assign'
        ? `Assigns platform role "${targetRole?.name_en ?? targetRole?.code ?? roleId}" and revokes active sessions.`
        : `Revokes platform role "${targetRole?.name_en ?? targetRole?.code ?? roleId}" and invalidates active sessions.`,
    fieldChanges: [
      {
        key: 'operation',
        labelAr: 'نوع العملية',
        labelEn: 'Operation',
        previousValue: existingAssignment ? 'الدور مسند للمستخدم' : 'الدور غير مسند للمستخدم',
        newValue: operation === 'assign' ? 'إسناد الدور للمستخدم' : 'سحب الدور من المستخدم',
        status: 'changed',
      },
      {
        key: 'role',
        labelAr: 'دور المنصة',
        labelEn: 'Platform Role',
        previousValue: roleLabel,
        newValue: roleLabel,
        status: 'info',
      },
    ],
    policyChanges: [],
    permissionDiff:
      rolePermissions.length > 0
        ? operation === 'assign'
          ? { added: rolePermissions, removed: [], unchanged: [], omitted: false }
          : { added: [], removed: rolePermissions, unchanged: [], omitted: false }
        : null,
  };
};

const buildTenantArchiveReviewSummary = async (
  row: ApprovalRowForReview,
  snapshot: Record<string, unknown>
): Promise<ApprovalReviewSummary> => {
  const orgId = toPositiveInt(row.entity_id ?? row.organization_id);
  const org =
    orgId && typeof (prisma as any).organizations?.findUnique === 'function'
      ? await prisma.organizations.findUnique({
          where: { id: orgId },
          select: { id: true, legal_name: true, short_name: true, slug: true, lifecycle_status: true, is_active: true },
        })
      : null;

  const currentLifecycle = org?.lifecycle_status ?? null;
  const currentLabelAr = currentLifecycle ? (LIFECYCLE_LABELS[currentLifecycle]?.ar ?? currentLifecycle) : null;
  const currentLabelEn = currentLifecycle ? (LIFECYCLE_LABELS[currentLifecycle]?.en ?? currentLifecycle) : null;

  return {
    action: row.action,
    operationMode: 'state_change',
    actionTitleAr: 'أرشفة مؤسسة (إنهاء دورة التشغيل)',
    actionTitleEn: 'Archive Tenant Organization',
    targetSummary: {
      entityType: row.entity_type,
      entityId: orgId,
      titleAr: org ? `${org.legal_name} (${org.slug})` : `مؤسسة #${orgId ?? ''}`,
      titleEn: org ? `${org.short_name ?? org.legal_name} (${org.slug})` : `Organization #${orgId ?? ''}`,
      currentStatusLabelAr: currentLabelAr,
      currentStatusLabelEn: currentLabelEn,
    },
    expectedImpactAr: 'نقل المؤسسة إلى حالة «مؤرشفة» وإيقاف الوصول التشغيلي إليها مع الاحتفاظ ببياناتها وسجلات التدقيق وفق سياسة الاحتفاظ.',
    expectedImpactEn: 'Transitions organization to archived lifecycle status, blocking operational access while retaining records per retention policy.',
    fieldChanges: [
      {
        key: 'lifecycleStatus',
        labelAr: 'حالة دورة الحياة',
        labelEn: 'Lifecycle Status',
        previousValue: currentLabelAr ? `${currentLabelAr} (${currentLifecycle})` : null,
        newValue: 'مؤرشفة (archived)',
        status: currentLifecycle === 'archived' ? 'unchanged' : 'changed',
      },
      buildTextFieldDiff('reason', 'سبب الأرشفة', 'Archive Reason', null, snapshot, 'rtl'),
    ],
    policyChanges: [],
    permissionDiff: null,
  };
};

const buildUserMfaResetReviewSummary = async (
  row: ApprovalRowForReview,
  snapshot: Record<string, unknown>
): Promise<ApprovalReviewSummary> => {
  const userId = toPositiveInt(row.entity_id);
  const targetUser =
    userId && typeof (prisma as any).users?.findUnique === 'function'
      ? await prisma.users.findUnique({
          where: { id: userId },
          select: { id: true, full_name: true, email: true, mfa_enabled: true, mfa_enrolled_at: true },
        })
      : null;

  const prevMfa = targetUser ? (targetUser.mfa_enabled ? 'مفعّلة (Enabled)' : 'غير مفعّلة (Disabled)') : null;

  return {
    action: row.action,
    operationMode: 'action',
    actionTitleAr: 'إعادة تعيين المصادقة متعددة العوامل (MFA)',
    actionTitleEn: 'Administrative MFA Reset',
    targetSummary: {
      entityType: row.entity_type,
      entityId: row.entity_id,
      titleAr: targetUser ? `${targetUser.full_name} (${targetUser.email})` : `مستخدم #${row.entity_id ?? ''}`,
      titleEn: targetUser ? `${targetUser.full_name} (${targetUser.email})` : `User #${row.entity_id ?? ''}`,
      currentStatusLabelAr: prevMfa,
      currentStatusLabelEn: targetUser ? (targetUser.mfa_enabled ? 'Enabled' : 'Disabled') : null,
    },
    expectedImpactAr: 'مسح سر المصادقة متعددة العوامل (TOTP) ورموز الاسترداد وإبطال جميع الجلسات النشطة للمستخدم لإعادة التسجيل الأمني.',
    expectedImpactEn: 'Clears TOTP secret and recovery codes, and revokes all active user sessions.',
    fieldChanges: [
      {
        key: 'mfaEnabled',
        labelAr: 'حالة المصادقة متعددة العوامل',
        labelEn: 'MFA Status',
        previousValue: prevMfa,
        newValue: 'معطّلة حتى إعادة التفعيل (Reset)',
        status: 'changed',
      },
      buildTextFieldDiff('reason', 'سبب إعادة التعيين', 'Reset Reason', null, snapshot, 'rtl'),
    ],
    policyChanges: [],
    permissionDiff: null,
  };
};

export const buildApprovalReviewSummary = async (row: ApprovalRowForReview): Promise<ApprovalReviewSummary> => {
  const snapshot = sanitizeApprovalPayloadSnapshot(row.action, row.payload_snapshot) ?? {};

  switch (row.action) {
    case 'platform_role.update':
      return buildPlatformRoleReviewSummary(row, snapshot);
    case 'role_template.update':
      return buildRoleTemplateReviewSummary(row, snapshot);
    case 'super_admin.status_change':
      return buildSuperAdminStatusReviewSummary(row, snapshot);
    case 'platform_user.role_change':
      return buildPlatformUserRoleChangeSummary(row, snapshot);
    case 'tenant.archive':
      return buildTenantArchiveReviewSummary(row, snapshot);
    case 'user.mfa_reset':
      return buildUserMfaResetReviewSummary(row, snapshot);
    default:
      return {
        action: row.action,
        operationMode: 'action',
        actionTitleAr: row.action,
        actionTitleEn: row.action,
        targetSummary: {
          entityType: row.entity_type,
          entityId: row.entity_id,
          titleAr: `${row.entity_type}${row.entity_id !== null ? ` #${row.entity_id}` : ''}`,
          titleEn: `${row.entity_type}${row.entity_id !== null ? ` #${row.entity_id}` : ''}`,
        },
        expectedImpactAr: 'تنفيذ العملية الحساسة المعتمدة ضمن ضوابط الموافقة المزدوجة.',
        expectedImpactEn: 'Executes the approved sensitive operation under Four-Eyes governance.',
        fieldChanges: Object.entries(snapshot).map(([key, value]) => ({
          key,
          labelAr: key,
          labelEn: key,
          previousValue: null,
          newValue: value === null ? null : Array.isArray(value) ? `${value.length} عنصر` : String(value),
          status: 'info',
        })),
        policyChanges: [],
        permissionDiff: null,
      };
  }
};
