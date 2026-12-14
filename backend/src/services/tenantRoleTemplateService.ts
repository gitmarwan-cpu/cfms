import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { recordAuditEvent } from './auditService';
import { consumeApprovedRequest } from './approvalService';
import { isPlatformPermission } from './rbacService';
import { revokeAllSessionsForUsers } from './sessionService';

const ROLE_TEMPLATES_SETTINGS_CATEGORY = 'tenant_role_templates';
const RESERVED_TEMPLATE_KEYS = new Set(['staff', 'platform_admin']);
export const ROLE_TEMPLATE_KEY_PATTERN = /^[a-z][a-z0-9_]{1,58}$/;
export const isReservedTemplateKey = (key: string): boolean =>
  RESERVED_TEMPLATE_KEYS.has(key) || key === 'admin' || key.startsWith('platform');

export const TEMPLATE_CATEGORIES = [
  'governance',
  'operations',
  'supervision',
  'oversight',
  'reporting',
  'general',
] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

export const TEMPLATE_STATUSES = ['draft', 'published', 'archived'] as const;
export type TemplateStatus = (typeof TEMPLATE_STATUSES)[number];

export const TEMPLATE_UPDATE_POLICIES = [
  'manual_opt_in',
  'auto_sync_new_tenants',
  'sync_system_role',
] as const;
export type TemplateUpdatePolicy = (typeof TEMPLATE_UPDATE_POLICIES)[number];

export const TEMPLATE_RECOMMENDED_SCOPES = ['all', 'department', 'assigned'] as const;
export type TemplateRecommendedScope = (typeof TEMPLATE_RECOMMENDED_SCOPES)[number];

export interface RoleTemplateVersionSnapshot {
  version: number;
  publishedAt: string;
  publishedByUserId: number | null;
  permissionCodes: string[];
  changeNote: string | null;
}

export interface StoredRoleTemplate {
  key: string;
  nameAr: string;
  nameEn: string | null;
  description: string | null;
  category: TemplateCategory;
  recommendedScope: TemplateRecommendedScope;
  permissionCodes: string[];
  version: number;
  status: TemplateStatus;
  updatePolicy: TemplateUpdatePolicy;
  publishedScope: 'all_tenants' | 'selected_tenants';
  targetOrganizationIds: number[];
  isBuiltIn: boolean;
  syncedGlobalRoleId: number | null;
  publishedAt: string | null;
  publishedByUserId: number | null;
  updatedAt: string;
  updatedByUserId: number | null;
  versionHistory: RoleTemplateVersionSnapshot[];
}

export interface TenantRoleTemplateInput {
  key?: string;
  nameAr: string;
  nameEn?: string | null;
  description?: string | null;
  category?: TemplateCategory;
  recommendedScope?: TemplateRecommendedScope;
  permissionIds?: Array<string | number>;
  updatePolicy?: TemplateUpdatePolicy;
  changeNote?: string | null;
}

export interface RoleTemplateUpdatePayload {
  nameAr?: string;
  nameEn?: string | null;
  description?: string | null;
  category?: TemplateCategory;
  recommendedScope?: TemplateRecommendedScope;
  permissionIds?: Array<string | number>;
  updatePolicy?: TemplateUpdatePolicy;
  changeNote?: string | null;
}

export interface RoleTemplateUpdateApprovalOptions {
  requireApproval?: boolean;
  approvalRequestId?: unknown;
  sessionId?: string | null;
}

export interface PublishRoleTemplateInput {
  publishedScope?: 'all_tenants' | 'selected_tenants';
  targetOrganizationIds?: Array<string | number>;
  syncGlobalRole?: boolean;
  changeNote?: string | null;
}

const DEFAULT_TEMPLATES: readonly Omit<StoredRoleTemplate, 'updatedAt' | 'updatedByUserId'>[] = [
  {
    key: 'tenant_owner',
    nameAr: 'مالك المؤسسة',
    nameEn: 'Tenant Owner',
    description: 'إشراف كامل على المؤسسة وإداراتها وصلاحياتها وسجلات التدقيق',
    category: 'governance',
    recommendedScope: 'all',
    permissionCodes: [
      'organization.view',
      'organization.manage',
      'reference_data.view',
      'reference_data.manage',
      'org_structure.view',
      'org_structure.manage',
      'users.view',
      'users.manage',
      'users.create',
      'users.update',
      'users.delete',
      'users.export',
      'roles.view',
      'roles.manage',
      'roles.create',
      'roles.update',
      'roles.delete',
      'roles.assign',
      'permissions.assign',
      'sessions.view',
      'sessions.revoke',
      'complaints.view_all',
      'complaints.view_own',
      'complaints.create',
      'complaints.assign',
      'complaints.transfer',
      'complaints.close',
      'complaints.reclassify',
      'complaints.escalate',
      'complaints.escalation.manage',
      'audit_logs.view',
      'audit_logs.export',
      'audit.view',
      'notifications.outbox.view',
    ],
    version: 1,
    status: 'published',
    updatePolicy: 'manual_opt_in',
    publishedScope: 'all_tenants',
    targetOrganizationIds: [],
    isBuiltIn: true,
    syncedGlobalRoleId: null,
    publishedAt: null,
    publishedByUserId: null,
    versionHistory: [],
  },
  {
    key: 'tenant_admin',
    nameAr: 'مدير المؤسسة',
    nameEn: 'Tenant Admin',
    description: 'إدارة المستخدمين والأدوار والهيكل التنظيمي والقوائم وإعدادات التصعيد',
    category: 'governance',
    recommendedScope: 'all',
    permissionCodes: [
      'organization.view',
      'organization.manage',
      'reference_data.view',
      'reference_data.manage',
      'org_structure.view',
      'org_structure.manage',
      'users.view',
      'users.create',
      'users.update',
      'users.delete',
      'roles.view',
      'roles.create',
      'roles.update',
      'roles.delete',
      'roles.assign',
      'permissions.assign',
      'sessions.view',
      'sessions.revoke',
      'complaints.view_all',
      'complaints.create',
      'complaints.assign',
      'complaints.transfer',
      'complaints.close',
      'complaints.reclassify',
      'complaints.escalate',
      'complaints.escalation.manage',
      'audit_logs.view',
      'notifications.outbox.view',
    ],
    version: 1,
    status: 'published',
    updatePolicy: 'manual_opt_in',
    publishedScope: 'all_tenants',
    targetOrganizationIds: [],
    isBuiltIn: true,
    syncedGlobalRoleId: null,
    publishedAt: null,
    publishedByUserId: null,
    versionHistory: [],
  },
  {
    key: 'complaints_manager',
    nameAr: 'مدير الشكاوى',
    nameEn: 'Complaints Manager',
    description: 'متابعة جميع الشكاوى وتوزيعها وإسنادها وإغلاقها والتصعيد',
    category: 'operations',
    recommendedScope: 'all',
    permissionCodes: [
      'organization.view',
      'reference_data.view',
      'org_structure.view',
      'complaints.view_all',
      'complaints.create',
      'complaints.assign',
      'complaints.transfer',
      'complaints.close',
      'complaints.reclassify',
      'complaints.escalate',
      'complaints.escalation.manage',
    ],
    version: 1,
    status: 'published',
    updatePolicy: 'manual_opt_in',
    publishedScope: 'all_tenants',
    targetOrganizationIds: [],
    isBuiltIn: true,
    syncedGlobalRoleId: null,
    publishedAt: null,
    publishedByUserId: null,
    versionHistory: [],
  },
  {
    key: 'department_supervisor',
    nameAr: 'مشرف القسم',
    nameEn: 'Department Supervisor',
    description: 'الإشراف على الحالات ضمن الوحدة التنظيمية المفوضة وتوزيعها ومراجعتها',
    category: 'supervision',
    recommendedScope: 'department',
    permissionCodes: [
      'organization.view',
      'reference_data.view',
      'org_structure.view',
      'complaints.view_all',
      'complaints.create',
      'complaints.assign',
      'complaints.transfer',
      'complaints.close',
      'complaints.escalate',
    ],
    version: 1,
    status: 'published',
    updatePolicy: 'manual_opt_in',
    publishedScope: 'all_tenants',
    targetOrganizationIds: [],
    isBuiltIn: true,
    syncedGlobalRoleId: null,
    publishedAt: null,
    publishedByUserId: null,
    versionHistory: [],
  },
  {
    key: 'agent',
    nameAr: 'موظف معالجة',
    nameEn: 'Agent',
    description: 'معالجة الحالات المسندة إليه والرد عليها وتحديثها ضمن نطاقه',
    category: 'operations',
    recommendedScope: 'assigned',
    permissionCodes: [
      'organization.view',
      'reference_data.view',
      'org_structure.view',
      'complaints.view_own',
      'complaints.create',
    ],
    version: 1,
    status: 'published',
    updatePolicy: 'manual_opt_in',
    publishedScope: 'all_tenants',
    targetOrganizationIds: [],
    isBuiltIn: true,
    syncedGlobalRoleId: null,
    publishedAt: null,
    publishedByUserId: null,
    versionHistory: [],
  },
  {
    key: 'auditor',
    nameAr: 'مراقب / مدقق',
    nameEn: 'Auditor',
    description: 'اطلاع رقابي للقراءة فقط على سجلات التدقيق والإعدادات دون صلاحية التعديل أو التصدير التلقائي',
    category: 'oversight',
    recommendedScope: 'all',
    permissionCodes: [
      'organization.view',
      'reference_data.view',
      'org_structure.view',
      'users.view',
      'roles.view',
      'audit_logs.view',
      'notifications.outbox.view',
    ],
    version: 1,
    status: 'published',
    updatePolicy: 'manual_opt_in',
    publishedScope: 'all_tenants',
    targetOrganizationIds: [],
    isBuiltIn: true,
    syncedGlobalRoleId: null,
    publishedAt: null,
    publishedByUserId: null,
    versionHistory: [],
  },
  {
    key: 'reports_viewer',
    nameAr: 'عارض التقارير',
    nameEn: 'Reports Viewer',
    description: 'قالب مبدئي للوحات المؤشرات دون كشف محتوى الحالات الفردية',
    category: 'reporting',
    recommendedScope: 'all',
    permissionCodes: [
      'organization.view',
      'reference_data.view',
      'org_structure.view',
    ],
    version: 1,
    status: 'published',
    updatePolicy: 'manual_opt_in',
    publishedScope: 'all_tenants',
    targetOrganizationIds: [],
    isBuiltIn: true,
    syncedGlobalRoleId: null,
    publishedAt: null,
    publishedByUserId: null,
    versionHistory: [],
  },
];

type DbClient = typeof prisma | Prisma.TransactionClient;

const toSafePositiveInt = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
};

const defaultStoredCatalog = (): StoredRoleTemplate[] => {
  const nowIso = new Date().toISOString();
  return DEFAULT_TEMPLATES.map((tpl) => ({
    ...tpl,
    permissionCodes: [...tpl.permissionCodes],
    targetOrganizationIds: [...tpl.targetOrganizationIds],
    versionHistory: [...tpl.versionHistory],
    publishedAt: tpl.status === 'published' ? nowIso : null,
    updatedAt: nowIso,
    updatedByUserId: null,
  }));
};

const readCatalog = async (client: DbClient = prisma): Promise<StoredRoleTemplate[]> => {
  const row = await client.platform_settings.findUnique({
    where: { category: ROLE_TEMPLATES_SETTINGS_CATEGORY },
    select: { settings: true },
  });

  const rawTemplates = (row?.settings as { templates?: unknown } | null)?.templates;
  if (!Array.isArray(rawTemplates) || rawTemplates.length === 0) {
    return defaultStoredCatalog();
  }

  return rawTemplates as StoredRoleTemplate[];
};

const writeCatalog = async (client: DbClient, templates: StoredRoleTemplate[]): Promise<void> => {
  const payload = { templates } as unknown as Prisma.InputJsonValue;
  await client.platform_settings.upsert({
    where: { category: ROLE_TEMPLATES_SETTINGS_CATEGORY },
    update: { settings: payload },
    create: { category: ROLE_TEMPLATES_SETTINGS_CATEGORY, settings: payload },
  });
};

const validateAndResolveTenantPermissions = async (
  client: DbClient,
  rawPermissionIds: unknown
): Promise<{ ids: number[]; codes: string[] }> => {
  if (!Array.isArray(rawPermissionIds)) {
    throw new ApiError(422, 'قائمة الصلاحيات يجب أن تكون مصفوفة');
  }
  const ids = rawPermissionIds.map(toSafePositiveInt);
  if (ids.some((id) => id === null) || new Set(ids).size !== ids.length) {
    throw new ApiError(422, 'تحتوي قائمة الصلاحيات على معرّف غير صالح أو مكرر');
  }
  const uniqueIds = ids as number[];
  if (uniqueIds.length === 0) return { ids: [], codes: [] };

  const permissions = await client.permissions.findMany({
    where: { id: { in: uniqueIds } },
    select: { id: true, code: true, module: true },
  });
  if (permissions.length !== uniqueIds.length) {
    throw new ApiError(422, 'بعض الصلاحيات المحددة غير موجودة');
  }
  if (permissions.some(isPlatformPermission)) {
    throw new ApiError(403, 'لا يجوز تضمين صلاحيات المنصة (platform.*) داخل قوالب أدوار المؤسسات');
  }

  return {
    ids: permissions.map((p) => p.id),
    codes: permissions.map((p) => p.code),
  };
};

const listTenantPermissionsMap = async (client: DbClient = prisma) => {
  const rows = await client.permissions.findMany({
    where: {
      AND: [
        { module: { not: 'platform' } },
        { code: { not: { startsWith: 'platform.' } } },
      ],
    },
    orderBy: [{ module: 'asc' }, { code: 'asc' }],
  });
  return new Map(
    rows.map((p) => [
      p.code,
      {
        id: p.id,
        code: p.code,
        module: p.module,
        descriptionAr: p.description_ar,
        createDate: p.create_date,
        writeDate: p.write_date,
        createUid: p.create_uid,
        writeUid: p.write_uid,
        createdAt: p.create_date,
        updatedAt: p.write_date,
      },
    ])
  );
};

const hydrateTemplate = (
  template: StoredRoleTemplate,
  permissionsByCode: Awaited<ReturnType<typeof listTenantPermissionsMap>>
) => {
  const permissions = template.permissionCodes
    .map((code) => permissionsByCode.get(code))
    .filter((p): p is NonNullable<typeof p> => Boolean(p));
  return {
    ...template,
    permissionIds: permissions.map((p) => p.id),
    permissions,
  };
};

const syncGlobalSystemRoleForTemplate = async (
  tx: Prisma.TransactionClient,
  template: StoredRoleTemplate,
  actorUserId: number
): Promise<number | null> => {
  if (RESERVED_TEMPLATE_KEYS.has(template.key) || template.key === 'admin') {
    return null;
  }

  const now = new Date();
  const permissionRows = await tx.permissions.findMany({
    where: {
      code: { in: template.permissionCodes },
      module: { not: 'platform' },
      NOT: { code: { startsWith: 'platform.' } },
    },
    select: { id: true },
  });
  const permissionIds = permissionRows.map((p) => p.id);

  let existingRole = await tx.roles.findFirst({
    where: { code: template.key, organization_id: null },
    select: { id: true, scope: true, is_system: true },
  });

  if (existingRole && existingRole.scope !== 'tenant') {
    throw new ApiError(409, 'يتعارض رمز القالب مع دور منصة موجود');
  }

  if (!existingRole) {
    existingRole = await tx.roles.create({
      data: {
        code: template.key,
        name_ar: template.nameAr,
        name_en: template.nameEn,
        description: template.description,
        is_system: true,
        is_active: template.status === 'published',
        scope: 'tenant',
        organization_id: null,
        create_date: now,
        write_date: now,
        create_uid: actorUserId,
        write_uid: actorUserId,
      },
      select: { id: true, scope: true, is_system: true },
    });
  } else {
    await tx.roles.update({
      where: { id: existingRole.id },
      data: {
        name_ar: template.nameAr,
        name_en: template.nameEn,
        description: template.description,
        is_system: true,
        is_active: template.status === 'published',
        write_date: now,
        write_uid: actorUserId,
      },
    });
  }

  await tx.role_permissions.deleteMany({ where: { role_id: existingRole.id } });
  if (permissionIds.length > 0) {
    await tx.role_permissions.createMany({
      data: permissionIds.map((permission_id) => ({
        role_id: existingRole!.id,
        permission_id,
        created_at: now,
      })),
      skipDuplicates: true,
    });
  }

  const affected = await tx.user_roles.findMany({
    where: { role_id: existingRole.id },
    select: { user_id: true },
  });
  if (affected.length > 0) {
    await revokeAllSessionsForUsers(
      tx,
      affected.map((entry) => entry.user_id),
      actorUserId,
      'role_template_synced'
    );
  }

  return existingRole.id;
};

export const getRoleTemplateForReview = async (keyParam: string) => {
  const key = String(keyParam || '').trim().toLowerCase();
  const [catalog, permissionsByCode] = await Promise.all([
    readCatalog(),
    listTenantPermissionsMap(),
  ]);
  const found = catalog.find((item) => item.key === key);
  return found ? hydrateTemplate(found, permissionsByCode) : null;
};

export const listAdminRoleTemplates = async () => {
  const [catalog, permissionsByCode, tenants] = await Promise.all([
    readCatalog(),
    listTenantPermissionsMap(),
    prisma.organizations.findMany({
      where: { parent_id: null, root_organization_id: null, org_unit_type_id: null, deleted_at: null },
      orderBy: { legal_name: 'asc' },
      select: { id: true, legal_name: true, slug: true, lifecycle_status: true },
    }),
  ]);

  return {
    templates: catalog.map((tpl) => hydrateTemplate(tpl, permissionsByCode)),
    tenants: tenants.map((t) => ({
      id: t.id,
      legalName: t.legal_name,
      slug: t.slug,
      lifecycleStatus: t.lifecycle_status,
    })),
  };
};

export const listPublishedTemplatesForTenant = async (organizationId?: number | null) => {
  const [catalog, permissionsByCode] = await Promise.all([
    readCatalog(),
    listTenantPermissionsMap(),
  ]);

  return catalog
    .filter((tpl) => {
      if (tpl.status !== 'published') return false;
      if (tpl.publishedScope === 'all_tenants') return true;
      return typeof organizationId === 'number' && tpl.targetOrganizationIds.includes(organizationId);
    })
    .map((tpl) => hydrateTemplate(tpl, permissionsByCode));
};

export const createRoleTemplate = async (
  input: TenantRoleTemplateInput,
  actorUserId: number
) => {
  const key = (input.key ?? '').trim().toLowerCase();
  if (!ROLE_TEMPLATE_KEY_PATTERN.test(key)) {
    throw new ApiError(422, 'رمز القالب غير صالح (أحرف إنجليزية صغيرة وأرقام وشرطة سفلية فقط)');
  }
  if (isReservedTemplateKey(key)) {
    throw new ApiError(422, 'هذا الرمز محجوز ولا يمكن استخدامه لقالب دور مؤسسة');
  }

  const nameAr = (input.nameAr ?? '').trim();
  if (nameAr.length < 2 || nameAr.length > 100) {
    throw new ApiError(422, 'الاسم العربي للقالب مطلوب (2-100 حرف)');
  }

  const category = input.category ?? 'operations';
  if (!TEMPLATE_CATEGORIES.includes(category)) {
    throw new ApiError(422, 'تصنيف القالب غير صالح');
  }

  const recommendedScope = input.recommendedScope ?? 'all';
  if (!TEMPLATE_RECOMMENDED_SCOPES.includes(recommendedScope)) {
    throw new ApiError(422, 'النطاق المقترح غير صالح');
  }

  const updatePolicy = input.updatePolicy ?? 'manual_opt_in';
  if (!TEMPLATE_UPDATE_POLICIES.includes(updatePolicy)) {
    throw new ApiError(422, 'آلية التحديث غير صالحة');
  }

  const created = await prisma.$transaction(async (tx) => {
    const catalog = await readCatalog(tx);
    if (catalog.some((t) => t.key === key)) {
      throw new ApiError(409, 'يوجد قالب دور بنفس الرمز مسبقاً');
    }

    const { codes } = await validateAndResolveTenantPermissions(tx, input.permissionIds ?? []);
    const nowIso = new Date().toISOString();

    const newTemplate: StoredRoleTemplate = {
      key,
      nameAr,
      nameEn: input.nameEn?.trim() || null,
      description: input.description?.trim() || null,
      category,
      recommendedScope,
      permissionCodes: codes,
      version: 1,
      status: 'draft',
      updatePolicy,
      publishedScope: 'all_tenants',
      targetOrganizationIds: [],
      isBuiltIn: false,
      syncedGlobalRoleId: null,
      publishedAt: null,
      publishedByUserId: null,
      updatedAt: nowIso,
      updatedByUserId: actorUserId,
      versionHistory: [],
    };

    const nextCatalog = [...catalog, newTemplate];
    await writeCatalog(tx, nextCatalog);

    await recordAuditEvent(tx, {
      organizationId: null,
      actorUserId,
      action: 'role_template.created',
      entityType: 'role_template',
      entityId: null,
      metadata: {
        source: 'platform',
        templateKey: key,
        category,
        version: 1,
        permissionCount: codes.length,
      },
    });

    return newTemplate;
  });

  const permissionsByCode = await listTenantPermissionsMap();
  return hydrateTemplate(created, permissionsByCode);
};

export const buildRoleTemplateUpdateApprovalPayload = (
  keyParam: string,
  input: RoleTemplateUpdatePayload
) => {
  const key = keyParam.trim().toLowerCase();
  const normalizedIds = input.permissionIds !== undefined
    ? input.permissionIds
        .map(toSafePositiveInt)
        .filter((id): id is number => id !== null)
    : undefined;

  return {
    key,
    ...(input.nameAr !== undefined ? { nameAr: input.nameAr.trim() } : {}),
    ...(input.nameEn !== undefined ? { nameEn: input.nameEn?.trim() || null } : {}),
    ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
    ...(input.category !== undefined ? { category: input.category } : {}),
    ...(input.recommendedScope !== undefined ? { recommendedScope: input.recommendedScope } : {}),
    ...(input.updatePolicy !== undefined ? { updatePolicy: input.updatePolicy } : {}),
    ...(normalizedIds !== undefined ? { permissionIds: normalizedIds } : {}),
    ...(input.changeNote !== undefined ? { changeNote: input.changeNote?.trim() || null } : {}),
  };
};

export const updateRoleTemplateInTransaction = async (
  tx: Prisma.TransactionClient,
  keyParam: string,
  input: RoleTemplateUpdatePayload,
  actorUserId: number
): Promise<StoredRoleTemplate> => {
  const key = keyParam.trim().toLowerCase();
  if (!key || !ROLE_TEMPLATE_KEY_PATTERN.test(key)) {
    throw new ApiError(422, 'رمز القالب غير صالح');
  }
  if (isReservedTemplateKey(key)) {
    throw new ApiError(422, 'هذا الرمز محجوز ولا يمكن تعديله كقالب دور مؤسسة');
  }

  const catalog = await readCatalog(tx);
  const index = catalog.findIndex((t) => t.key === key);
  if (index === -1) throw new ApiError(404, 'قالب الدور غير موجود');

  const current = catalog[index];
  if (current.status === 'archived') {
    throw new ApiError(409, 'لا يمكن تعديل قالب مؤرشف؛ يرجى إعادة نشره أولاً');
  }

  const nameAr = input.nameAr !== undefined ? input.nameAr.trim() : current.nameAr;
  if (nameAr.length < 2 || nameAr.length > 100) {
    throw new ApiError(422, 'الاسم العربي للقالب مطلوب (2-100 حرف)');
  }

  const category = input.category ?? current.category;
  if (!TEMPLATE_CATEGORIES.includes(category)) {
    throw new ApiError(422, 'تصنيف القالب غير صالح');
  }

  const recommendedScope = input.recommendedScope ?? current.recommendedScope;
  if (!TEMPLATE_RECOMMENDED_SCOPES.includes(recommendedScope)) {
    throw new ApiError(422, 'النطاق المقترح غير صالح');
  }

  const updatePolicy = input.updatePolicy ?? current.updatePolicy;
  if (!TEMPLATE_UPDATE_POLICIES.includes(updatePolicy)) {
    throw new ApiError(422, 'آلية التحديث غير صالحة');
  }

  const nextCodes = input.permissionIds !== undefined
    ? (await validateAndResolveTenantPermissions(tx, input.permissionIds)).codes
    : current.permissionCodes;

  const nowIso = new Date().toISOString();
  const shouldBumpVersion = current.status === 'published' && (
    JSON.stringify([...current.permissionCodes].sort()) !== JSON.stringify([...nextCodes].sort())
    || current.recommendedScope !== recommendedScope
    || current.nameAr !== nameAr
  );

  const nextVersion = shouldBumpVersion ? current.version + 1 : current.version;
  const nextHistory = shouldBumpVersion
    ? [
        {
          version: current.version,
          publishedAt: current.publishedAt ?? current.updatedAt,
          publishedByUserId: current.publishedByUserId ?? current.updatedByUserId,
          permissionCodes: current.permissionCodes,
          changeNote: input.changeNote?.trim() || null,
        },
        ...current.versionHistory,
      ].slice(0, 20)
    : current.versionHistory;

  let nextTemplate: StoredRoleTemplate = {
    ...current,
    nameAr,
    nameEn: input.nameEn !== undefined ? (input.nameEn?.trim() || null) : current.nameEn,
    description: input.description !== undefined ? (input.description?.trim() || null) : current.description,
    category,
    recommendedScope,
    permissionCodes: nextCodes,
    updatePolicy,
    version: nextVersion,
    updatedAt: nowIso,
    updatedByUserId: actorUserId,
    versionHistory: nextHistory,
  };

  if (
    nextTemplate.status === 'published'
    && nextTemplate.updatePolicy === 'sync_system_role'
    && nextTemplate.publishedScope === 'all_tenants'
  ) {
    const syncedId = await syncGlobalSystemRoleForTemplate(tx, nextTemplate, actorUserId);
    if (syncedId) nextTemplate = { ...nextTemplate, syncedGlobalRoleId: syncedId };
  }

  const nextCatalog = [...catalog];
  nextCatalog[index] = nextTemplate;
  await writeCatalog(tx, nextCatalog);

  await recordAuditEvent(tx, {
    organizationId: null,
    actorUserId,
    action: 'role_template.updated',
    entityType: 'role_template',
    entityId: null,
    metadata: {
      source: 'platform',
      templateKey: key,
      version: nextTemplate.version,
      updatePolicy: nextTemplate.updatePolicy,
      permissionCount: nextCodes.length,
    },
  });

  return nextTemplate;
};

export const updateRoleTemplate = async (
  keyParam: string,
  input: RoleTemplateUpdatePayload,
  actorUserId: number,
  approvalOptions?: RoleTemplateUpdateApprovalOptions
) => {
  const key = keyParam.trim().toLowerCase();
  if (!key || !ROLE_TEMPLATE_KEY_PATTERN.test(key)) {
    throw new ApiError(422, 'رمز القالب غير صالح');
  }
  if (isReservedTemplateKey(key)) {
    throw new ApiError(422, 'هذا الرمز محجوز ولا يمكن تعديله كقالب دور مؤسسة');
  }
  if (input.nameAr !== undefined) {
    const trimmed = input.nameAr.trim();
    if (trimmed.length < 2 || trimmed.length > 100) {
      throw new ApiError(422, 'الاسم العربي للقالب مطلوب (2-100 حرف)');
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    if (approvalOptions?.requireApproval) {
      await consumeApprovedRequest(tx, {
        approvalRequestId: approvalOptions.approvalRequestId,
        expectedAction: 'role_template.update',
        expectedEntityType: 'role_template',
        expectedEntityId: null,
        expectedPayload: buildRoleTemplateUpdateApprovalPayload(key, input),
        executorUserId: actorUserId,
        sessionId: approvalOptions.sessionId,
      });
    }
    return updateRoleTemplateInTransaction(tx, key, input, actorUserId);
  });

  const permissionsByCode = await listTenantPermissionsMap();
  return hydrateTemplate(updated, permissionsByCode);
};

export const syncAutoProvisionedTemplatesForTenant = async (
  tx: Prisma.TransactionClient,
  organizationId: number,
  actorUserId: number
): Promise<number> => {
  if (typeof (tx as any).platform_settings?.findUnique !== 'function') {
    return 0;
  }

  const catalog = await readCatalog(tx);
  const autoSyncTemplates = catalog.filter(
    (tpl) =>
      tpl.status === 'published'
      && tpl.publishedScope === 'all_tenants'
      && tpl.updatePolicy === 'auto_sync_new_tenants'
      && !isReservedTemplateKey(tpl.key)
  );

  if (autoSyncTemplates.length === 0) return 0;

  const now = new Date();
  let createdCount = 0;

  for (const tpl of autoSyncTemplates) {
    const existing = await tx.roles.findFirst({
      where: { code: tpl.key, organization_id: organizationId },
      select: { id: true },
    });
    if (existing) continue;

    const permissionRows = await tx.permissions.findMany({
      where: {
        code: { in: tpl.permissionCodes },
        module: { not: 'platform' },
        NOT: { code: { startsWith: 'platform.' } },
      },
      select: { id: true },
    });

    const role = await tx.roles.create({
      data: {
        code: tpl.key,
        name_ar: tpl.nameAr,
        name_en: tpl.nameEn,
        description: tpl.description,
        is_system: false,
        is_active: true,
        scope: 'tenant',
        organization_id: organizationId,
        create_date: now,
        write_date: now,
        create_uid: actorUserId,
        write_uid: actorUserId,
      },
      select: { id: true, code: true },
    });

    if (permissionRows.length > 0) {
      await tx.role_permissions.createMany({
        data: permissionRows.map((p) => ({
          role_id: role.id,
          permission_id: p.id,
          created_at: now,
        })),
        skipDuplicates: true,
      });
    }

    await recordAuditEvent(tx, {
      organizationId,
      actorUserId,
      action: 'role.created',
      entityType: 'role',
      entityId: role.id,
      metadata: {
        code: role.code,
        templateKey: tpl.key,
        templateVersion: tpl.version,
        source: 'auto_sync_new_tenants',
      },
    });
    createdCount += 1;
  }

  return createdCount;
};

export const publishRoleTemplate = async (
  keyParam: string,
  input: PublishRoleTemplateInput,
  actorUserId: number
) => {
  const key = keyParam.trim().toLowerCase();
  const publishedScope = input.publishedScope === 'selected_tenants' ? 'selected_tenants' : 'all_tenants';

  const targetOrganizationIds = publishedScope === 'selected_tenants'
    ? (input.targetOrganizationIds ?? [])
        .map(toSafePositiveInt)
        .filter((id): id is number => id !== null)
    : [];

  if (publishedScope === 'selected_tenants' && targetOrganizationIds.length === 0) {
    throw new ApiError(422, 'يجب تحديد مؤسسة واحدة على الأقل عند النشر لمؤسسات محددة');
  }

  const published = await prisma.$transaction(async (tx) => {
    const catalog = await readCatalog(tx);
    const index = catalog.findIndex((t) => t.key === key);
    if (index === -1) throw new ApiError(404, 'قالب الدور غير موجود');

    if (targetOrganizationIds.length > 0) {
      const foundCount = await tx.organizations.count({
        where: {
          id: { in: targetOrganizationIds },
          parent_id: null,
          root_organization_id: null,
          org_unit_type_id: null,
          deleted_at: null,
        },
      });
      if (foundCount !== new Set(targetOrganizationIds).size) {
        throw new ApiError(422, 'بعض المؤسسات المحددة غير موجودة');
      }
    }

    const current = catalog[index];
    const nowIso = new Date().toISOString();
    const nextVersion = current.status === 'published' ? current.version + 1 : current.version;
    const nextHistory = current.status === 'published'
      ? [
          {
            version: current.version,
            publishedAt: current.publishedAt ?? current.updatedAt,
            publishedByUserId: current.publishedByUserId,
            permissionCodes: current.permissionCodes,
            changeNote: input.changeNote?.trim() || null,
          },
          ...current.versionHistory,
        ].slice(0, 20)
      : current.versionHistory;

    let nextTemplate: StoredRoleTemplate = {
      ...current,
      status: 'published',
      version: nextVersion,
      publishedScope,
      targetOrganizationIds: [...new Set(targetOrganizationIds)],
      publishedAt: nowIso,
      publishedByUserId: actorUserId,
      updatedAt: nowIso,
      updatedByUserId: actorUserId,
      versionHistory: nextHistory,
    };

    if (
      (input.syncGlobalRole === true || nextTemplate.updatePolicy === 'sync_system_role')
      && publishedScope === 'all_tenants'
    ) {
      const syncedId = await syncGlobalSystemRoleForTemplate(tx, nextTemplate, actorUserId);
      if (syncedId) nextTemplate = { ...nextTemplate, syncedGlobalRoleId: syncedId };
    }

    const nextCatalog = [...catalog];
    nextCatalog[index] = nextTemplate;
    await writeCatalog(tx, nextCatalog);

    await recordAuditEvent(tx, {
      organizationId: null,
      actorUserId,
      action: 'role_template.published',
      entityType: 'role_template',
      entityId: null,
      metadata: {
        source: 'platform',
        templateKey: key,
        version: nextTemplate.version,
        publishedScope,
        targetOrganizationIds: nextTemplate.targetOrganizationIds,
        syncedGlobalRoleId: nextTemplate.syncedGlobalRoleId,
      },
    });

    return nextTemplate;
  });

  const permissionsByCode = await listTenantPermissionsMap();
  return hydrateTemplate(published, permissionsByCode);
};

export const archiveRoleTemplate = async (keyParam: string, actorUserId: number) => {
  const key = keyParam.trim().toLowerCase();

  const archived = await prisma.$transaction(async (tx) => {
    const catalog = await readCatalog(tx);
    const index = catalog.findIndex((t) => t.key === key);
    if (index === -1) throw new ApiError(404, 'قالب الدور غير موجود');

    const current = catalog[index];
    const nowIso = new Date().toISOString();

    if (current.syncedGlobalRoleId && !RESERVED_TEMPLATE_KEYS.has(key) && key !== 'admin') {
      await tx.roles.updateMany({
        where: { id: current.syncedGlobalRoleId, organization_id: null, scope: 'tenant' },
        data: { is_active: false, write_date: new Date(), write_uid: actorUserId },
      });
    }

    const nextTemplate: StoredRoleTemplate = {
      ...current,
      status: 'archived',
      updatedAt: nowIso,
      updatedByUserId: actorUserId,
    };

    const nextCatalog = [...catalog];
    nextCatalog[index] = nextTemplate;
    await writeCatalog(tx, nextCatalog);

    await recordAuditEvent(tx, {
      organizationId: null,
      actorUserId,
      action: 'role_template.archived',
      entityType: 'role_template',
      entityId: null,
      metadata: { source: 'platform', templateKey: key, version: current.version },
    });

    return nextTemplate;
  });

  const permissionsByCode = await listTenantPermissionsMap();
  return hydrateTemplate(archived, permissionsByCode);
};
