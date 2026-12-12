/**
 * Canonical read-only system & reference catalog specification required inside
 * versioned isolated PostgreSQL test templates (`cfms_test_template_*`).
 *
 * Intentionally excludes mutable tenant organizations (`test-org`), users, or
 * sample complaints so every test suite creates and owns its own isolated
 * organization and fixtures at runtime.
 */

export const TEMPLATE_COUNTRY_YE = Object.freeze({
  iso2: 'YE',
  iso3: 'YEM',
  name_ar: 'اليمن',
  name_en: 'Yemen',
});

export const TEMPLATE_GOVERNORATES = Object.freeze([
  { name_en: 'Ibb', name_ar: 'إب' },
  { name_en: 'Abyan', name_ar: 'أبين' },
  { name_en: 'Sanaa', name_ar: 'صنعاء' },
]);

export const TEMPLATE_DISTRICTS = Object.freeze([
  { governorate_en: 'Ibb', name_en: 'Al Qafr', name_ar: 'القفر' },
  { governorate_en: 'Ibb', name_en: 'Yarim', name_ar: 'يريم' },
  { governorate_en: 'Abyan', name_en: 'Ahwar', name_ar: 'أحور' },
  { governorate_en: 'Sanaa', name_en: 'Maain', name_ar: 'معين' },
]);

export const TEMPLATE_REFERENCE_LISTS = Object.freeze([
  {
    key: 'gender',
    nameAr: 'الجنس',
    items: [
      { code: 'male', labelAr: 'ذكر' },
      { code: 'female', labelAr: 'أنثى' },
    ],
  },
  {
    key: 'age_group',
    nameAr: 'الفئة العمرية',
    items: [
      { code: 'under_18', labelAr: 'أقل من 18' },
      { code: '18_30', labelAr: '18 - 30' },
      { code: '31_45', labelAr: '31 - 45' },
      { code: '46_60', labelAr: '46 - 60' },
      { code: 'above_60', labelAr: 'أكثر من 60' },
    ],
  },
  {
    key: 'complaint_category',
    nameAr: 'تصنيف الشكوى',
    items: [
      { code: 'service_quality', labelAr: 'جودة الخدمة' },
      { code: 'staff_behavior', labelAr: 'سلوك موظف' },
      { code: 'corruption_fraud', labelAr: 'فساد / احتيال' },
      { code: 'distribution_issue', labelAr: 'مشكلة في التوزيع' },
      { code: 'protection_gbv', labelAr: 'حماية / عنف قائم على النوع الاجتماعي' },
      { code: 'suggestion', labelAr: 'مقترح تحسين' },
      { code: 'other', labelAr: 'أخرى' },
    ],
  },
  {
    key: 'channel',
    nameAr: 'قناة الاستلام',
    items: [
      { code: 'website', labelAr: 'الموقع الإلكتروني', isDefault: true },
      { code: 'in_person', labelAr: 'حضوري' },
      { code: 'hotline', labelAr: 'الخط الساخن' },
      { code: 'suggestion_box', labelAr: 'صندوق الاقتراحات' },
      { code: 'email', labelAr: 'البريد الإلكتروني' },
      { code: 'field_visit', labelAr: 'زيارة ميدانية' },
    ],
  },
  {
    key: 'complainant_relationship',
    nameAr: 'علاقة مقدّم الطلب بالمؤسسة',
    items: [
      { code: 'beneficiary', labelAr: 'مستفيد', isDefault: true },
      { code: 'community_member', labelAr: 'فرد من المجتمع' },
      { code: 'visitor', labelAr: 'زائر' },
      { code: 'employee', labelAr: 'موظف' },
      { code: 'contractor', labelAr: 'مقاول' },
      { code: 'service_provider', labelAr: 'مقدّم خدمة' },
      { code: 'partner', labelAr: 'شريك' },
      { code: 'other', labelAr: 'أخرى' },
    ],
  },
  {
    key: 'priority',
    nameAr: 'أولوية الشكوى',
    items: [
      { code: 'low', labelAr: 'منخفضة' },
      { code: 'medium', labelAr: 'متوسطة', isDefault: true },
      { code: 'normal', labelAr: 'عادية' },
      { code: 'high', labelAr: 'حرجة' },
      { code: 'urgent', labelAr: 'حرجة / عاجلة' },
    ],
  },
]);

export const TEMPLATE_TENANT_ADMIN_PERMISSION_CODES = Object.freeze([
  'organization.view',
  'organization.manage',
  'reference_data.view',
  'reference_data.manage',
  'org_structure.view',
  'org_structure.manage',
  'users.view',
  'users.manage',
  'roles.view',
  'roles.manage',
  'complaints.view_own',
  'complaints.view_all',
  'complaints.create',
  'complaints.assign',
  'complaints.transfer',
  'complaints.close',
  'complaints.reclassify',
  'complaints.escalate',
  'audit.view',
  'notifications.outbox.view',
]);

export const TEMPLATE_EXTRA_CATALOG_PERMISSIONS = Object.freeze([
  ['users.create', 'users'],
  ['users.update', 'users'],
  ['users.delete', 'users'],
  ['users.export', 'users'],
  ['roles.create', 'roles'],
  ['roles.update', 'roles'],
  ['roles.delete', 'roles'],
  ['roles.assign', 'roles'],
  ['audit_logs.view', 'audit'],
  ['audit_logs.export', 'audit'],
  ['sessions.view', 'sessions'],
  ['sessions.revoke', 'sessions'],
  ['permissions.assign', 'permissions'],
  ['complaints.escalation.manage', 'complaints'],
] as const);

export const TEMPLATE_PLATFORM_PERMISSION_CODES = Object.freeze([
  'platform.tenant.create',
  'platform.tenant.lifecycle',
  'platform.users.manage',
  'platform.users.view_tenant_roles',
  'platform.memberships.manage',
  'platform.audit.view',
  'platform.settings.manage',
]);

// At M27 (commit 670bfb7e), permissions.create/roles.create did not exist yet;
// migration 20261125100000 introduces them and fails preflight if pre-seeded without description_ar.
export const TEMPLATE_HISTORICAL_M27_EXTRA_CATALOG_PERMISSIONS = Object.freeze([] as ReadonlyArray<readonly [string, string]>);

export const TEMPLATE_HISTORICAL_M27_PLATFORM_PERMISSION_CODES = Object.freeze([
  'platform.tenant.create',
  'platform.tenant.lifecycle',
  'platform.users.manage',
  'platform.memberships.manage',
  'platform.audit.view',
  'platform.settings.manage',
]);

export const TEMPLATE_SYSTEM_ROLES = Object.freeze([
  { code: 'admin', nameAr: 'مدير النظام', nameEn: null, scope: 'tenant' as const },
  { code: 'staff', nameAr: 'موظف', nameEn: null, scope: 'tenant' as const },
  { code: 'platform_admin', nameAr: 'مدير المنصة', nameEn: 'Platform Admin', scope: 'platform' as const },
]);

export const TEMPLATE_DEFAULT_WORKFLOW = Object.freeze({
  code: 'complaint_default',
  nameAr: 'سير عمل الشكاوى الافتراضي',
  nameEn: 'Default Complaint Workflow',
  entityType: 'complaint',
  states: [
    ['new', 'جديد', 'New', true, false, 1],
    ['in_review', 'قيد المراجعة', 'In Review', false, false, 2],
    ['resolved', 'تم الحل', 'Resolved', false, false, 3],
    ['closed', 'مغلقة', 'Closed', false, true, 4],
    ['rejected', 'مرفوضة', 'Rejected', false, true, 5],
  ] as const,
  transitions: [
    ['start_review', 'new', 'in_review'],
    ['resolve', 'in_review', 'resolved'],
    ['close', 'resolved', 'closed'],
    ['reject_new', 'new', 'rejected'],
    ['reject_in_review', 'in_review', 'rejected'],
    ['reopen_resolved', 'resolved', 'in_review'],
    ['reopen_closed', 'closed', 'in_review'],
  ] as const,
});
