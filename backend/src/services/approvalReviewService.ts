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

export interface ApprovalRowForReview {
  id: number;
  action: string;
  organization_id: number | null;
  entity_type: string;
  entity_id: number | null;
  payload_snapshot: unknown;
  reason: string | null;
  approval_mode?: string | null;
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
  const prev = previousRaw === undefined || previousRaw === '' ? null : previousRaw;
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
  const rawNext = snapshot[key];
  const nextVal = rawNext === null || rawNext === '' ? null : String(rawNext);
  const changed = prev !== nextVal;
  return {
    key,
    labelAr,
    labelEn,
    previousValue: prev,
    newValue: nextVal,
    isEmptyCleared: changed && nextVal === null,
    status: changed ? 'changed' : 'unchanged',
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

  const prevActiveAr = existingRole ? (existingRole.is_active ? 'نشط' : 'معطّل') : null;
  const prevActiveEn = existingRole ? (existingRole.is_active ? 'Active' : 'Inactive') : null;
  const nextActiveAr = snapshot.isActive ? 'نشط' : 'معطّل';
  const nextActiveEn = snapshot.isActive ? 'Active' : 'Inactive';
  const isActiveField: ReviewFieldChange = hasOwn(snapshot, 'isActive')
    ? {
        key: 'isActive',
        labelAr: 'حالة الدور',
        labelEn: 'Role Status',
        previousValue: prevActiveAr,
        newValue: nextActiveAr,
        previousValueAr: prevActiveAr,
        previousValueEn: prevActiveEn,
        newValueAr: nextActiveAr,
        newValueEn: nextActiveEn,
        status:
          existingRole && Boolean(existingRole.is_active) === Boolean(snapshot.isActive) ? 'unchanged' : 'changed',
      }
    : {
        key: 'isActive',
        labelAr: 'حالة الدور',
        labelEn: 'Role Status',
        previousValue: prevActiveAr,
        newValue: null,
        previousValueAr: prevActiveAr,
        previousValueEn: prevActiveEn,
        status: 'omitted',
      };

  const fieldChanges: ReviewFieldChange[] = [
    buildTextFieldDiff('nameAr', 'الاسم بالعربية', 'Arabic Name', existingRole?.name_ar ?? null, snapshot, 'rtl'),
    buildTextFieldDiff('nameEn', 'الاسم بالإنجليزية', 'English Name', existingRole?.name_en ?? null, snapshot, 'ltr'),
    buildTextFieldDiff('description', 'الوصف', 'Description', existingRole?.description ?? null, snapshot, 'rtl'),
    isActiveField,
  ];

  const changedFieldCount = fieldChanges.filter((f) => f.status === 'changed' || f.status === 'added' || f.status === 'removed').length;
  const roleNameAr = existingRole?.name_ar ?? `دور منصة #${row.entity_id ?? ''}`;
  const roleNameEn = existingRole ? (existingRole.name_en ?? existingRole.name_ar) : `Platform Role #${row.entity_id ?? ''}`;

  const summaryPartsAr: string[] = [];
  const summaryPartsEn: string[] = [];
  if (permissionDiff.added.length > 0 || permissionDiff.removed.length > 0) {
    summaryPartsAr.push(`تعديل الصلاحيات (+${permissionDiff.added.length} إضافة، -${permissionDiff.removed.length} سحب)`);
    summaryPartsEn.push(`Permission changes (+${permissionDiff.added.length} added, -${permissionDiff.removed.length} removed)`);
  }
  if (changedFieldCount > 0) {
    summaryPartsAr.push(`تحديث ${changedFieldCount} من بيانات الدور`);
    summaryPartsEn.push(`${changedFieldCount} field update(s)`);
  }

  return {
    action: row.action,
    operationMode: 'update',
    actionTitleAr: 'تعديل دور منصة',
    actionTitleEn: 'Update Platform Role',
    decisionSummaryAr:
      summaryPartsAr.length > 0
        ? `تعديل دور «${roleNameAr}»: ${summaryPartsAr.join('، ')}.`
        : `تحديث بيانات دور «${roleNameAr}».`,
    decisionSummaryEn:
      summaryPartsEn.length > 0
        ? `Update platform role "${roleNameEn}": ${summaryPartsEn.join(', ')}.`
        : `Update platform role "${roleNameEn}".`,
    targetSummary: {
      entityType: row.entity_type,
      entityId: row.entity_id,
      titleAr: roleNameAr,
      titleEn: roleNameEn,
      subtitle: existingRole?.is_system ? 'دور منصة نظامي' : 'دور منصة مخصص',
      subtitleEn: existingRole?.is_system ? 'System Platform Role' : 'Custom Platform Role',
      currentStatusLabelAr: prevActiveAr,
      currentStatusLabelEn: prevActiveEn,
    },
    expectedImpactAr: 'تسري التعديلات فوراً مع إنهاء الجلسات النشطة لمستخدمي هذا الدور.',
    expectedImpactEn: 'Changes take effect immediately and active sessions of role holders are revoked.',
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

  const TEMPLATE_STATUS_AR: Record<string, string> = {
    draft: 'مسودة',
    published: 'منشور',
    archived: 'مؤرشف',
  };
  const TEMPLATE_STATUS_EN: Record<string, string> = {
    draft: 'Draft',
    published: 'Published',
    archived: 'Archived',
  };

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
      shortImpactAr: 'يحدد تصنيف القالب في كتالوج الأدوار.',
      shortImpactEn: 'Sets the template category in the role catalog.',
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
      shortImpactAr: (nextScope ?? prevScope) ? (TEMPLATE_SCOPE_META[nextScope ?? prevScope!]?.labelAr ?? 'نطاق إسناد مقترح') : undefined,
      shortImpactEn: (nextScope ?? prevScope) ? (TEMPLATE_SCOPE_META[nextScope ?? prevScope!]?.labelEn ?? 'Recommended assignment scope') : undefined,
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
      shortImpactAr:
        (nextPolicy ?? prevPolicy) === 'sync_system_role'
          ? 'يزامن الدور النظامي ويبطل جلسات المتأثرين عند النشر.'
          : (nextPolicy ?? prevPolicy) === 'auto_sync_new_tenants'
            ? 'يُطبّق تلقائياً على المؤسسات الجديدة فقط.'
            : 'يتاح للمؤسسات للتبنّي اليدوي دون تعديل الأدوار القائمة.',
      shortImpactEn:
        (nextPolicy ?? prevPolicy) === 'sync_system_role'
          ? 'Syncs the linked system role and revokes affected sessions on publish.'
          : (nextPolicy ?? prevPolicy) === 'auto_sync_new_tenants'
            ? 'Applies automatically to newly provisioned tenants only.'
            : 'Available for manual tenant adoption without mutating existing roles.',
      explanationAr: (nextPolicy ? TEMPLATE_UPDATE_POLICY_META[nextPolicy]?.explanationAr : prevPolicy ? TEMPLATE_UPDATE_POLICY_META[prevPolicy]?.explanationAr : null)
        ?? 'يحدد كيفية وصول تحديثات القالب إلى المؤسسات والأدوار النظامية.',
      explanationEn: (nextPolicy ? TEMPLATE_UPDATE_POLICY_META[nextPolicy]?.explanationEn : prevPolicy ? TEMPLATE_UPDATE_POLICY_META[prevPolicy]?.explanationEn : null)
        ?? 'Defines how template updates propagate to tenants or linked system roles.',
      changed: Boolean(nextPolicy && prevPolicy !== nextPolicy),
      omitted: !hasOwn(snapshot, 'updatePolicy'),
    },
  ];

  const fieldChanges: ReviewFieldChange[] = [
    buildTextFieldDiff('nameAr', 'الاسم بالعربية', 'Arabic Name', existingTemplate?.nameAr ?? null, snapshot, 'rtl'),
    buildTextFieldDiff('nameEn', 'الاسم بالإنجليزية', 'English Name', existingTemplate?.nameEn ?? null, snapshot, 'ltr'),
    buildTextFieldDiff('description', 'الوصف', 'Description', existingTemplate?.description ?? null, snapshot, 'rtl'),
    {
      key: 'changeNote',
      labelAr: 'ملاحظة التغيير',
      labelEn: 'Change Note',
      previousValue: null,
      newValue: hasOwn(snapshot, 'changeNote') ? (snapshot.changeNote === null || snapshot.changeNote === '' ? null : String(snapshot.changeNote)) : null,
      status: hasOwn(snapshot, 'changeNote') && snapshot.changeNote !== null && snapshot.changeNote !== '' ? 'added' : 'omitted',
    },
  ];

  const templateTitleAr = existingTemplate ? existingTemplate.nameAr : (key || 'قالب دور معياري');
  const templateTitleEn = existingTemplate ? (existingTemplate.nameEn ?? existingTemplate.nameAr) : (key || 'Standard Role Template');
  const activePolicy = nextPolicy ?? prevPolicy;
  const changedFieldCount = fieldChanges.filter((f) => f.status === 'changed' || f.status === 'added' || f.status === 'removed').length;
  const changedPolicyCount = policyChanges.filter((p) => p.changed).length;

  const tplHighlightsAr: string[] = [];
  const tplHighlightsEn: string[] = [];
  if (permissionDiff.added.length > 0 || permissionDiff.removed.length > 0) {
    tplHighlightsAr.push(`تعديل الصلاحيات (+${permissionDiff.added.length} إضافة، -${permissionDiff.removed.length} سحب)`);
    tplHighlightsEn.push(`Permissions (+${permissionDiff.added.length} added, -${permissionDiff.removed.length} removed)`);
  }
  if (changedPolicyCount > 0) {
    tplHighlightsAr.push(`تحديث ${changedPolicyCount} من السياسات`);
    tplHighlightsEn.push(`${changedPolicyCount} policy update(s)`);
  }
  if (changedFieldCount > 0) {
    tplHighlightsAr.push(`تعديل ${changedFieldCount} حقول`);
    tplHighlightsEn.push(`${changedFieldCount} field update(s)`);
  }

  return {
    action: row.action,
    operationMode: 'update',
    actionTitleAr: 'تعديل قالب دور معياري',
    actionTitleEn: 'Update Role Template',
    decisionSummaryAr:
      tplHighlightsAr.length > 0
        ? `تحديث قالب «${templateTitleAr}»: ${tplHighlightsAr.join('، ')}.`
        : `تحديث تعريف قالب «${templateTitleAr}».`,
    decisionSummaryEn:
      tplHighlightsEn.length > 0
        ? `Update role template "${templateTitleEn}": ${tplHighlightsEn.join(', ')}.`
        : `Update role template "${templateTitleEn}".`,
    targetSummary: {
      entityType: row.entity_type,
      entityId: row.entity_id,
      titleAr: templateTitleAr,
      titleEn: templateTitleEn,
      subtitle: existingTemplate
        ? `الإصدار ${existingTemplate.version} · ${TEMPLATE_STATUS_AR[existingTemplate.status] ?? existingTemplate.status}`
        : null,
      subtitleEn: existingTemplate
        ? `Version ${existingTemplate.version} · ${TEMPLATE_STATUS_EN[existingTemplate.status] ?? existingTemplate.status}`
        : null,
      currentStatusLabelAr: existingTemplate ? (TEMPLATE_STATUS_AR[existingTemplate.status] ?? existingTemplate.status) : null,
      currentStatusLabelEn: existingTemplate ? (TEMPLATE_STATUS_EN[existingTemplate.status] ?? existingTemplate.status) : null,
    },
    expectedImpactAr:
      activePolicy === 'sync_system_role'
        ? 'يُحدّث تعريف القالب ويمكن مزامنة الدور النظامي المرتبط عند النشر دون مساس بالأدوار المخصصة.'
        : 'يُحدّث تعريف القالب في الكتالوج القياسي دون تعديل تلقائي للأدوار المخصصة القائمة.',
    expectedImpactEn:
      activePolicy === 'sync_system_role'
        ? 'Updates the catalog template and syncs the linked system role on publish without altering custom roles.'
        : 'Updates the standard catalog template without automatically mutating existing custom roles.',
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
  const prevSuperAr = targetUser ? (targetUser.is_super_admin ? 'مدير أعلى للمنصة' : 'حساب منصة عادي') : null;
  const prevSuperEn = targetUser ? (targetUser.is_super_admin ? 'Platform Super Admin' : 'Standard Account') : null;
  const nextSuperAr = targetIsSuperAdmin ? 'مدير أعلى للمنصة' : 'حساب منصة عادي';
  const nextSuperEn = targetIsSuperAdmin ? 'Platform Super Admin' : 'Standard Account';
  const userName = targetUser ? targetUser.full_name : `مستخدم #${row.entity_id ?? ''}`;
  const userNameEn = targetUser ? targetUser.full_name : `User #${row.entity_id ?? ''}`;

  return {
    action: row.action,
    operationMode: 'state_change',
    actionTitleAr: targetIsSuperAdmin ? 'ترقية إلى مدير أعلى للمنصة' : 'إلغاء صفة المدير الأعلى للمنصة',
    actionTitleEn: targetIsSuperAdmin ? 'Grant Super Admin Authority' : 'Revoke Super Admin Authority',
    decisionSummaryAr: targetIsSuperAdmin
      ? `منح «${userName}» صلاحية المدير الأعلى للمنصة وإتاحة مراجعة الطلبات الحساسة.`
      : `سحب صفة المدير الأعلى من «${userName}» وإنهاء جلساته النشطة فوراً.`,
    decisionSummaryEn: targetIsSuperAdmin
      ? `Grant Platform Super Admin authority and Four-Eyes review access to ${userNameEn}.`
      : `Revoke Super Admin authority from ${userNameEn} and terminate active sessions immediately.`,
    targetSummary: {
      entityType: row.entity_type,
      entityId: row.entity_id,
      titleAr: userName,
      titleEn: userNameEn,
      subtitle: targetUser?.email ?? null,
      subtitleEn: targetUser?.email ?? null,
      currentStatusLabelAr: prevSuperAr,
      currentStatusLabelEn: prevSuperEn,
    },
    expectedImpactAr: targetIsSuperAdmin
      ? 'يمنح صلاحيات إدارة المنصة والاعتماد المزدوج، دون أي وصول لبيانات شكاوى المؤسسات.'
      : 'يوقف جميع صلاحيات المدير الأعلى ويُلغي الجلسات النشطة فور التنفيذ.',
    expectedImpactEn: targetIsSuperAdmin
      ? 'Grants full platform administration and Four-Eyes review rights, isolated from tenant complaint data.'
      : 'Removes Super Admin privileges and invalidates active sessions upon execution.',
    fieldChanges: [
      {
        key: 'isSuperAdmin',
        labelAr: 'صفة المدير الأعلى',
        labelEn: 'Super Admin Status',
        previousValue: prevSuperAr,
        newValue: nextSuperAr,
        previousValueAr: prevSuperAr,
        previousValueEn: prevSuperEn,
        newValueAr: nextSuperAr,
        newValueEn: nextSuperEn,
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
  const roleLabelAr = targetRole ? targetRole.name_ar : `دور منصة #${roleId ?? ''}`;
  const roleLabelEn = targetRole ? (targetRole.name_en ?? targetRole.name_ar) : `Platform Role #${roleId ?? ''}`;
  const userName = targetUser ? targetUser.full_name : `مستخدم #${row.entity_id ?? ''}`;
  const userNameEn = targetUser ? targetUser.full_name : `User #${row.entity_id ?? ''}`;
  const prevStateAr = existingAssignment ? 'مسند حالياً' : 'غير مسند';
  const prevStateEn = existingAssignment ? 'Assigned' : 'Not assigned';
  const nextStateAr = operation === 'assign' ? 'مسند للمستخدم' : 'مسحوب من المستخدم';
  const nextStateEn = operation === 'assign' ? 'Assigned' : 'Revoked';
  const isSelfAdministrative = row.approval_mode === 'self_administrative';
  const governanceModeAr = isSelfAdministrative
    ? 'اعتماد إداري ذاتي استثنائي (self_administrative) لعدم توفر مراجع مستقل'
    : 'موافقة مزدوجة (four_eyes) عبر مراجع مستقل';
  const governanceModeEn = isSelfAdministrative
    ? 'Exceptional self-administrative approval (no independent reviewer available)'
    : 'Four-Eyes approval by an independent reviewer';

  return {
    action: row.action,
    operationMode: 'state_change',
    actionTitleAr: operation === 'assign' ? 'إسناد دور منصة لمستخدم' : 'سحب دور منصة من مستخدم',
    actionTitleEn: operation === 'assign' ? 'Assign Platform Role to User' : 'Revoke Platform Role from User',
    decisionSummaryAr:
      operation === 'assign'
        ? `منح «${userName}» دور «${roleLabelAr}» مع تفعيل صلاحياته وإنهاء الجلسات لإعادة الاحتساب.`
        : `سحب دور «${roleLabelAr}» من «${userName}» وإيقاف صلاحياته فوراً.`,
    decisionSummaryEn:
      operation === 'assign'
        ? `Assign platform role "${roleLabelEn}" to ${userNameEn} and refresh sessions.`
        : `Revoke platform role "${roleLabelEn}" from ${userNameEn} and terminate active sessions.`,
    targetSummary: {
      entityType: row.entity_type,
      entityId: row.entity_id,
      titleAr: userName,
      titleEn: userNameEn,
      subtitle: targetUser?.email ? `${targetUser.email} · ${roleLabelAr}` : roleLabelAr,
      subtitleEn: targetUser?.email ? `${targetUser.email} · ${roleLabelEn}` : roleLabelEn,
      currentStatusLabelAr: prevStateAr,
      currentStatusLabelEn: prevStateEn,
    },
    expectedImpactAr:
      operation === 'assign'
        ? `سيُمنح المستخدم صلاحيات دور «${roleLabelAr}» وتُنهى جلساته الحالية.`
        : `تُسحب صلاحيات دور «${roleLabelAr}» وتُنهى جميع جلساته النشطة فوراً.`,
    expectedImpactEn:
      operation === 'assign'
        ? `Grants "${roleLabelEn}" permissions and refreshes active user sessions.`
        : `Revokes "${roleLabelEn}" permissions and terminates active sessions immediately.`,
    fieldChanges: [
      {
        key: 'operation',
        labelAr: 'حالة إسناد الدور',
        labelEn: 'Role Assignment',
        previousValue: prevStateAr,
        newValue: nextStateAr,
        previousValueAr: prevStateAr,
        previousValueEn: prevStateEn,
        newValueAr: nextStateAr,
        newValueEn: nextStateEn,
        status: operation === 'revoke' ? 'removed' : 'added',
      },
      {
        key: 'role',
        labelAr: 'الدور المستهدف',
        labelEn: 'Target Role',
        previousValue: roleLabelAr,
        newValue: roleLabelAr,
        previousValueAr: roleLabelAr,
        previousValueEn: roleLabelEn,
        newValueAr: roleLabelAr,
        newValueEn: roleLabelEn,
        status: 'info',
      },
      {
        key: 'approvalMode',
        labelAr: 'نمط الحوكمة المطبق',
        labelEn: 'Governance Mode',
        previousValue: governanceModeAr,
        newValue: governanceModeAr,
        previousValueAr: governanceModeAr,
        previousValueEn: governanceModeEn,
        newValueAr: governanceModeAr,
        newValueEn: governanceModeEn,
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
  const orgTitleAr = org ? org.legal_name : `مؤسسة #${orgId ?? ''}`;
  const orgTitleEn = org ? (org.short_name ?? org.legal_name) : `Organization #${orgId ?? ''}`;

  return {
    action: row.action,
    operationMode: 'state_change',
    actionTitleAr: 'أرشفة مؤسسة',
    actionTitleEn: 'Archive Organization',
    decisionSummaryAr: `نقل مؤسسة «${orgTitleAr}» إلى حالة الأرشفة وإيقاف دخول أعضائها مع الاحتفاظ ببياناتها.`,
    decisionSummaryEn: `Move "${orgTitleEn}" to archived status, blocking member access while retaining data.`,
    targetSummary: {
      entityType: row.entity_type,
      entityId: orgId,
      titleAr: org ? `${org.legal_name} (${org.slug})` : orgTitleAr,
      titleEn: org ? `${orgTitleEn} (${org.slug})` : orgTitleEn,
      currentStatusLabelAr: currentLabelAr,
      currentStatusLabelEn: currentLabelEn,
    },
    expectedImpactAr: 'يتوقف الوصول التشغيلي للمؤسسة مع الاحتفاظ بسجلاتها وفق سياسة الاحتفاظ.',
    expectedImpactEn: 'Blocks operational access while preserving records under the retention policy.',
    fieldChanges: [
      {
        key: 'lifecycleStatus',
        labelAr: 'حالة المؤسسة',
        labelEn: 'Organization Status',
        previousValue: currentLabelAr,
        newValue: 'مؤرشفة',
        previousValueAr: currentLabelAr,
        previousValueEn: currentLabelEn,
        newValueAr: 'مؤرشفة',
        newValueEn: 'Archived',
        status: currentLifecycle === 'archived' ? 'unchanged' : 'changed',
      },
      buildTextFieldDiff('reason', 'سبب الأرشفة المرفق', 'Archive Reason', null, snapshot, 'rtl'),
    ],
    policyChanges: [],
    permissionDiff: null,
  };
};

const buildTenantDeleteReviewSummary = async (
  row: ApprovalRowForReview,
  snapshot: Record<string, unknown>
): Promise<ApprovalReviewSummary> => {
  const orgId = toPositiveInt(row.entity_id ?? row.organization_id);
  const org =
    orgId && typeof (prisma as any).organizations?.findUnique === 'function'
      ? await prisma.organizations.findUnique({
          where: { id: orgId },
          select: { id: true, legal_name: true, short_name: true, slug: true, lifecycle_status: true, deleted_at: true },
        })
      : null;

  const currentLifecycle = org?.lifecycle_status ?? null;
  const currentLabelAr = org?.deleted_at ? 'محذوفة' : currentLifecycle ? (LIFECYCLE_LABELS[currentLifecycle]?.ar ?? currentLifecycle) : null;
  const currentLabelEn = org?.deleted_at ? 'Deleted' : currentLifecycle ? (LIFECYCLE_LABELS[currentLifecycle]?.en ?? currentLifecycle) : null;
  const orgTitleAr = org ? org.legal_name : `مؤسسة #${orgId ?? ''}`;
  const orgTitleEn = org ? (org.short_name ?? org.legal_name) : `Organization #${orgId ?? ''}`;

  return {
    action: row.action,
    operationMode: 'state_change',
    actionTitleAr: 'حذف مؤسسة نهائياً',
    actionTitleEn: 'Delete Organization',
    decisionSummaryAr: `إنهاء وجود مؤسسة «${orgTitleAr}» تشغيلياً وتعليق وصول جميع مستخدميها بشكل دائم.`,
    decisionSummaryEn: `Permanently delete "${orgTitleEn}" and revoke access for all its members.`,
    targetSummary: {
      entityType: row.entity_type,
      entityId: orgId,
      titleAr: org ? `${org.legal_name} (${org.slug})` : orgTitleAr,
      titleEn: org ? `${orgTitleEn} (${org.slug})` : orgTitleEn,
      currentStatusLabelAr: currentLabelAr,
      currentStatusLabelEn: currentLabelEn,
    },
    expectedImpactAr: 'إلغاء وصول جميع أعضاء المؤسسة وإزالة المؤسسة من التشغيل النشط مع بقاء أثر التدقيق.',
    expectedImpactEn: 'Revokes all member access and removes the tenant from active operation while retaining audit logs.',
    fieldChanges: [
      {
        key: 'deletionState',
        labelAr: 'حالة المؤسسة',
        labelEn: 'Organization Status',
        previousValue: currentLabelAr,
        newValue: 'محذوفة نهائياً',
        previousValueAr: currentLabelAr,
        previousValueEn: currentLabelEn,
        newValueAr: 'محذوفة نهائياً',
        newValueEn: 'Deleted',
        status: org?.deleted_at ? 'unchanged' : 'removed',
      },
      buildTextFieldDiff('reason', 'سبب الحذف المرفق', 'Deletion Reason', null, snapshot, 'rtl'),
    ],
    policyChanges: [],
    permissionDiff: null,
  };
};

const EXPORT_SCOPE_LABELS: Record<string, { ar: string; en: string }> = {
  full: { ar: 'كامل بيانات المؤسسة', en: 'Full Tenant Data' },
  metadata: { ar: 'البيانات الوصفية والإعدادات فقط', en: 'Metadata & Settings Only' },
  audit: { ar: 'سجلات التدقيق', en: 'Audit Logs' },
  complaints: { ar: 'الشكاوى والملاحظات', en: 'Complaints & Feedback' },
};

const buildTenantDataExportReviewSummary = async (
  row: ApprovalRowForReview,
  snapshot: Record<string, unknown>
): Promise<ApprovalReviewSummary> => {
  const orgId = toPositiveInt(row.entity_id ?? row.organization_id);
  const org =
    orgId && typeof (prisma as any).organizations?.findUnique === 'function'
      ? await prisma.organizations.findUnique({
          where: { id: orgId },
          select: { id: true, legal_name: true, short_name: true, slug: true, lifecycle_status: true },
        })
      : null;

  const orgTitleAr = org ? org.legal_name : `مؤسسة #${orgId ?? ''}`;
  const orgTitleEn = org ? (org.short_name ?? org.legal_name) : `Organization #${orgId ?? ''}`;
  const rawFormat = hasOwn(snapshot, 'format') ? String(snapshot.format).toUpperCase() : null;
  const rawScope = hasOwn(snapshot, 'scope') ? String(snapshot.scope) : null;
  const scopeAr = rawScope ? (EXPORT_SCOPE_LABELS[rawScope]?.ar ?? rawScope) : null;
  const scopeEn = rawScope ? (EXPORT_SCOPE_LABELS[rawScope]?.en ?? rawScope) : null;

  return {
    action: row.action,
    operationMode: 'action',
    actionTitleAr: 'تصدير بيانات مؤسسة',
    actionTitleEn: 'Export Tenant Data',
    decisionSummaryAr: `السماح باستخراج نسخة تصدير لبيانات «${orgTitleAr}»${rawFormat ? ` بصيغة ${rawFormat}` : ''}.`,
    decisionSummaryEn: `Authorize exporting data package for "${orgTitleEn}"${rawFormat ? ` (${rawFormat})` : ''}.`,
    targetSummary: {
      entityType: row.entity_type,
      entityId: orgId,
      titleAr: org ? `${org.legal_name} (${org.slug})` : orgTitleAr,
      titleEn: org ? `${orgTitleEn} (${org.slug})` : orgTitleEn,
      currentStatusLabelAr: org?.lifecycle_status ? (LIFECYCLE_LABELS[org.lifecycle_status]?.ar ?? org.lifecycle_status) : null,
      currentStatusLabelEn: org?.lifecycle_status ? (LIFECYCLE_LABELS[org.lifecycle_status]?.en ?? org.lifecycle_status) : null,
    },
    expectedImpactAr: 'إنشاء حزمة تصدير مخوّلة وتسجيل عملية الوصول والتصدير في سجل التدقيق الأمني.',
    expectedImpactEn: 'Generates an authorized data export bundle and records the action in the audit log.',
    fieldChanges: [
      {
        key: 'format',
        labelAr: 'صيغة الملف',
        labelEn: 'Export Format',
        previousValue: null,
        newValue: rawFormat,
        status: rawFormat ? 'info' : 'omitted',
        dir: 'ltr',
      },
      {
        key: 'scope',
        labelAr: 'نطاق البيانات',
        labelEn: 'Data Scope',
        previousValue: null,
        newValue: scopeAr,
        newValueAr: scopeAr,
        newValueEn: scopeEn,
        status: scopeAr ? 'info' : 'omitted',
      },
      buildTextFieldDiff('reason', 'سبب التصدير المرفق', 'Export Reason', null, snapshot, 'rtl'),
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

  const prevMfaAr = targetUser ? (targetUser.mfa_enabled ? 'مفعّلة' : 'غير مفعّلة') : null;
  const prevMfaEn = targetUser ? (targetUser.mfa_enabled ? 'Enabled' : 'Disabled') : null;
  const userName = targetUser ? targetUser.full_name : `مستخدم #${row.entity_id ?? ''}`;
  const userNameEn = targetUser ? targetUser.full_name : `User #${row.entity_id ?? ''}`;

  return {
    action: row.action,
    operationMode: 'action',
    actionTitleAr: 'إعادة تعيين المصادقة متعددة العوامل',
    actionTitleEn: 'Administrative MFA Reset',
    decisionSummaryAr: `إلغاء إعدادات التحقق بخطوتين لحساب «${userName}» وإنهاء جلساته النشطة ليُعيد التسجيل.`,
    decisionSummaryEn: `Reset multi-factor authentication for ${userNameEn} and revoke active sessions.`,
    targetSummary: {
      entityType: row.entity_type,
      entityId: row.entity_id,
      titleAr: userName,
      titleEn: userNameEn,
      subtitle: targetUser?.email ?? null,
      subtitleEn: targetUser?.email ?? null,
      currentStatusLabelAr: prevMfaAr,
      currentStatusLabelEn: prevMfaEn,
    },
    expectedImpactAr: 'يمسح مفاتيح التحقق ورموز الاسترداد ويُنهي جميع الجلسات النشطة للمستخدم فوراً.',
    expectedImpactEn: 'Clears TOTP credentials and recovery codes, and invalidates all active sessions.',
    fieldChanges: [
      {
        key: 'mfaEnabled',
        labelAr: 'المصادقة متعددة العوامل',
        labelEn: 'Multi-Factor Auth',
        previousValue: prevMfaAr,
        newValue: 'إعادة التعيين (يلزم التفعيل مجدداً)',
        previousValueAr: prevMfaAr,
        previousValueEn: prevMfaEn,
        newValueAr: 'إعادة التعيين (يلزم التفعيل مجدداً)',
        newValueEn: 'Reset (re-enrollment required)',
        status: 'changed',
      },
      buildTextFieldDiff('reason', 'سبب إعادة التعيين المرفق', 'Reset Reason', null, snapshot, 'rtl'),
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
    case 'tenant.delete':
      return buildTenantDeleteReviewSummary(row, snapshot);
    case 'tenant.data_export':
      return buildTenantDataExportReviewSummary(row, snapshot);
    case 'user.mfa_reset':
      return buildUserMfaResetReviewSummary(row, snapshot);
    default:
      return {
        action: row.action,
        operationMode: 'action',
        actionTitleAr: 'تنفيذ عملية موافقة مزدوجة',
        actionTitleEn: 'Four-Eyes Sensitive Operation',
        decisionSummaryAr: 'طلب تنفيذ عملية إدارية حساسة تتطلب اعتماد مدير أعلى ثانٍ.',
        decisionSummaryEn: 'Sensitive administrative action requiring second Super Admin approval.',
        targetSummary: {
          entityType: row.entity_type,
          entityId: row.entity_id,
          titleAr: row.entity_id !== null ? `سجل رقم ${row.entity_id}` : 'عملية منصة',
          titleEn: row.entity_id !== null ? `Record #${row.entity_id}` : 'Platform Operation',
        },
        expectedImpactAr: 'تنفيذ العملية المعتمدة وتوثيق القرار في سجل التدقيق.',
        expectedImpactEn: 'Executes the approved operation and records the decision in the audit log.',
        fieldChanges: Object.entries(snapshot).map(([key, value]) => ({
          key,
          labelAr: key === 'reason' ? 'السبب المرفق' : key,
          labelEn: key === 'reason' ? 'Reason' : key,
          previousValue: null,
          newValue: value === null ? null : Array.isArray(value) ? `${value.length} عنصر` : String(value),
          status: value === null ? 'omitted' : 'info',
        })),
        policyChanges: [],
        permissionDiff: null,
      };
  }
};
