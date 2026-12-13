import bcrypt from 'bcryptjs';
import { Prisma, enum_organizations_anonymous_complaints_policy, enum_organizations_lifecycle_status } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { recordAuditEvent } from './auditService';
import { parseNullableLocationId, validateLocationCombination } from './organizationService';
import { validatePasswordPolicy } from '../validations/passwordPolicy';
import { assertNotSuperAdminForTenantOperation, extractErrorCode, lockSuperAdminInvariant } from './superAdminInvariant';

export interface PlatformTenantListFilters {
  page?: string | number;
  limit?: string | number;
  search?: string;
  lifecycleStatus?: string;
}

const LIFECYCLE_STATUSES = [
  'provisioning',
  'active',
  'suspended',
  'deactivated',
  'archived',
] as const satisfies readonly enum_organizations_lifecycle_status[];

const TENANT_DIRECTORY_FIELDS = {
  id: true,
  legal_name: true,
  short_name: true,
  slug: true,
  country_id: true,
  governorate_id: true,
  district_id: true,
  is_active: true,
  lifecycle_status: true,
  status_changed_at: true,
  status_reason: true,
  create_date: true,
} as const;

const TENANT_DETAIL_FIELDS = {
  ...TENANT_DIRECTORY_FIELDS,
  description: true,
  phone: true,
  email: true,
  website: true,
  default_language: true,
  timezone: true,
  anonymous_complaints_policy: true,
  write_date: true,
  status_changed_by_user_id: true,
  deleted_at: true,
  parent_id: true,
  root_organization_id: true,
  org_unit_type_id: true,
  country_ref: {
    select: {
      id: true,
      name_ar: true,
      name_en: true,
    },
  },
  governorates: {
    select: {
      id: true,
      name_ar: true,
      name_en: true,
    },
  },
  districts: {
    select: {
      id: true,
      name_ar: true,
      name_en: true,
    },
  },
  status_changed_by: {
    select: {
      id: true,
      full_name: true,
      email: true,
    },
  },
} as const;

type TenantDirectoryRecord = Prisma.organizationsGetPayload<{ select: typeof TENANT_DIRECTORY_FIELDS }>;
type TenantDetailRecord = Prisma.organizationsGetPayload<{ select: typeof TENANT_DETAIL_FIELDS }>;

const toPositiveInteger = (value: unknown, fieldName: string): number => {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new ApiError(422, `${fieldName} غير صالح`);
  return parsed;
};

const parsePage = (value: unknown): number => {
  if (value === undefined || value === null || value === '') return 1;
  return toPositiveInteger(value, 'رقم الصفحة');
};

const parseLimit = (value: unknown): number => {
  if (value === undefined || value === null || value === '') return 20;
  const parsed = toPositiveInteger(value, 'الحد الأقصى للنتائج');
  if (parsed > 100) throw new ApiError(422, 'الحد الأقصى للنتائج يجب ألا يتجاوز 100');
  return parsed;
};

const parseLifecycleStatus = (value: unknown): enum_organizations_lifecycle_status | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !LIFECYCLE_STATUSES.includes(value as typeof LIFECYCLE_STATUSES[number])) {
    throw new ApiError(422, 'حالة دورة الحياة غير صالحة');
  }
  return value as enum_organizations_lifecycle_status;
};

const mapDirectoryTenant = (organization: TenantDirectoryRecord) => ({
  id: organization.id,
  legalName: organization.legal_name,
  shortName: organization.short_name,
  slug: organization.slug,
  countryId: organization.country_id,
  governorateId: organization.governorate_id,
  districtId: organization.district_id,
  isActive: organization.is_active,
  lifecycleStatus: organization.lifecycle_status,
  statusChangedAt: organization.status_changed_at,
  statusReason: organization.status_reason,
  createdAt: organization.create_date,
});

const mapDetailTenant = (organization: TenantDetailRecord) => ({
  ...mapDirectoryTenant(organization),
  description: organization.description,
  phone: organization.phone,
  email: organization.email,
  website: organization.website,
  defaultLanguage: organization.default_language,
  timezone: organization.timezone,
  anonymousComplaintsPolicy: organization.anonymous_complaints_policy,
  writeDate: organization.write_date,
  statusChangedByUserId: organization.status_changed_by_user_id,
  deletedAt: organization.deleted_at,
  parentId: organization.parent_id,
  rootOrganizationId: organization.root_organization_id,
  orgUnitTypeId: organization.org_unit_type_id,
  country: organization.country_ref
    ? {
        id: organization.country_ref.id,
        nameAr: organization.country_ref.name_ar,
        nameEn: organization.country_ref.name_en ?? null,
      }
    : null,
  governorate: organization.governorates
    ? {
        id: organization.governorates.id,
        nameAr: organization.governorates.name_ar,
        nameEn: organization.governorates.name_en ?? null,
      }
    : null,
  district: organization.districts
    ? {
        id: organization.districts.id,
        nameAr: organization.districts.name_ar,
        nameEn: organization.districts.name_en ?? null,
      }
    : null,
  statusChangedByUser: organization.status_changed_by
    ? {
        id: organization.status_changed_by.id,
        fullName: organization.status_changed_by.full_name,
        email: organization.status_changed_by.email,
      }
    : null,
});

const buildRootTenantWhere = (filters: PlatformTenantListFilters): Prisma.organizationsWhereInput => {
  const where: Prisma.organizationsWhereInput = {
    parent_id: null,
    root_organization_id: null,
    org_unit_type_id: null,
  };
  const lifecycleStatus = parseLifecycleStatus(filters.lifecycleStatus);
  if (lifecycleStatus) where.lifecycle_status = lifecycleStatus;

  const search = typeof filters.search === 'string' ? filters.search.trim() : '';
  if (search) {
    where.OR = [
      { legal_name: { contains: search, mode: 'insensitive' } },
      { short_name: { contains: search, mode: 'insensitive' } },
      { slug: { contains: search, mode: 'insensitive' } },
    ];
  }

  return where;
};

export const listTenants = async (filters: PlatformTenantListFilters = {}) => {
  const page = parsePage(filters.page);
  const limit = parseLimit(filters.limit);
  const where = buildRootTenantWhere(filters);

  const [rows, total] = await Promise.all([
    prisma.organizations.findMany({
      where,
      select: TENANT_DIRECTORY_FIELDS,
      orderBy: [{ create_date: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.organizations.count({ where }),
  ]);

  return {
    data: rows.map(mapDirectoryTenant),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
};

export const getTenant = async (organizationId: unknown) => {
  const parsedOrganizationId = toPositiveInteger(organizationId, 'معرّف المؤسسة');
  const organization = await prisma.organizations.findFirst({
    where: {
      id: parsedOrganizationId,
      parent_id: null,
      root_organization_id: null,
      org_unit_type_id: null,
    },
    select: TENANT_DETAIL_FIELDS,
  });

  if (!organization) throw new ApiError(404, 'المؤسسة غير موجودة');
  return mapDetailTenant(organization);
};

export interface UpdatePlatformTenantPayload {
  legalName?: string;
  shortName?: string | null;
  description?: string | null;
  phone?: string | null;
  email?: string | null;
  website?: string | null;
  countryId?: number | string | null;
  governorateId?: number | string | null;
  districtId?: number | string | null;
  defaultLanguage?: string;
  timezone?: string;
  anonymousComplaintsPolicy?: enum_organizations_anonymous_complaints_policy;
}

const ANONYMOUS_POLICIES: readonly enum_organizations_anonymous_complaints_policy[] = [
  'allowed',
  'optional',
  'not_allowed',
];

export const updateTenant = async (
  organizationId: unknown,
  payload: UpdatePlatformTenantPayload,
  actorUserId: number
) => {
  const parsedOrganizationId = toPositiveInteger(organizationId, 'معرّف المؤسسة');
  const existing = await prisma.organizations.findFirst({
    where: {
      id: parsedOrganizationId,
      parent_id: null,
      root_organization_id: null,
      org_unit_type_id: null,
    },
    select: {
      id: true,
      country_id: true,
      governorate_id: true,
      district_id: true,
      lifecycle_status: true,
    },
  });
  if (!existing) throw new ApiError(404, 'المؤسسة غير موجودة');
  if (existing.lifecycle_status === 'archived') {
    throw new ApiError(409, 'لا يمكن تعديل إعدادات مؤسسة مؤرشفة');
  }

  const data: Record<string, unknown> = {
    write_date: new Date(),
    write_uid: actorUserId,
  };
  const updatedFields: string[] = [];

  if (payload.legalName !== undefined) {
    const legalName = payload.legalName.trim();
    if (legalName.length < 2 || legalName.length > 200) {
      throw new ApiError(422, 'اسم المؤسسة مطلوب (2-200 حرف)');
    }
    data.legal_name = legalName;
    updatedFields.push('legalName');
  }
  if (payload.shortName !== undefined) {
    const shortName = payload.shortName?.trim() || null;
    if (shortName && shortName.length > 80) throw new ApiError(422, 'الاسم المختصر يجب ألا يتجاوز 80 حرفاً');
    data.short_name = shortName;
    updatedFields.push('shortName');
  }
  if (payload.description !== undefined) {
    data.description = payload.description?.trim() || null;
    updatedFields.push('description');
  }
  if (payload.phone !== undefined) {
    const phone = payload.phone?.trim() || null;
    if (phone && phone.length > 30) throw new ApiError(422, 'رقم الهاتف يجب ألا يتجاوز 30 حرفاً');
    data.phone = phone;
    updatedFields.push('phone');
  }
  if (payload.email !== undefined) {
    const email = payload.email?.trim() || null;
    if (email && !/^\S+@\S+\.\S+$/.test(email)) throw new ApiError(422, 'البريد الإلكتروني غير صالح');
    data.email = email;
    updatedFields.push('email');
  }
  if (payload.website !== undefined) {
    const website = payload.website?.trim() || null;
    if (website && !/^https?:\/\//i.test(website)) throw new ApiError(422, 'رابط الموقع يجب أن يبدأ بـ http:// أو https://');
    data.website = website;
    updatedFields.push('website');
  }
  if (payload.defaultLanguage !== undefined) {
    const lang = payload.defaultLanguage.trim();
    if (!['ar', 'en'].includes(lang)) throw new ApiError(422, 'اللغة الافتراضية يجب أن تكون ar أو en');
    data.default_language = lang;
    updatedFields.push('defaultLanguage');
  }
  if (payload.timezone !== undefined) {
    const tz = payload.timezone.trim();
    if (!tz || tz.length > 60) throw new ApiError(422, 'المنطقة الزمنية غير صالحة');
    data.timezone = tz;
    updatedFields.push('timezone');
  }
  if (payload.anonymousComplaintsPolicy !== undefined) {
    if (!ANONYMOUS_POLICIES.includes(payload.anonymousComplaintsPolicy)) {
      throw new ApiError(422, 'سياسة الشكاوى المجهولة غير صالحة');
    }
    data.anonymous_complaints_policy = payload.anonymousComplaintsPolicy;
    updatedFields.push('anonymousComplaintsPolicy');
  }

  if (
    payload.countryId !== undefined
    || payload.governorateId !== undefined
    || payload.districtId !== undefined
  ) {
    const nextCountryId = payload.countryId !== undefined
      ? parseNullableLocationId(payload.countryId, 'الدولة')
      : existing.country_id;
    const nextGovernorateId = payload.governorateId !== undefined
      ? parseNullableLocationId(payload.governorateId, 'المحافظة')
      : existing.governorate_id;
    const nextDistrictId = payload.districtId !== undefined
      ? parseNullableLocationId(payload.districtId, 'المديرية')
      : existing.district_id;
    await validateLocationCombination(nextCountryId, nextGovernorateId, nextDistrictId);
    data.country_id = nextCountryId;
    data.governorate_id = nextGovernorateId;
    data.district_id = nextDistrictId;
    updatedFields.push('location');
  }

  if (updatedFields.length === 0) {
    throw new ApiError(422, 'لم يتم إرسال أي حقول صالحة للتحديث');
  }

  await prisma.$transaction(async (tx) => {
    await tx.organizations.update({
      where: { id: parsedOrganizationId },
      data: data as any,
    });
    await recordAuditEvent(tx, {
      organizationId: parsedOrganizationId,
      actorUserId,
      action: 'organization.updated',
      entityType: 'organization',
      entityId: parsedOrganizationId,
      metadata: {
        source: 'platform',
        fields: updatedFields,
      },
    });
  });

  return getTenant(parsedOrganizationId);
};

export const getTenantOperationsSummary = async (organizationId: unknown) => {
  const parsedOrganizationId = toPositiveInteger(organizationId, 'معرّف المؤسسة');
  const organization = await prisma.organizations.findFirst({
    where: {
      id: parsedOrganizationId,
      parent_id: null,
      root_organization_id: null,
      org_unit_type_id: null,
    },
    select: { id: true },
  });
  if (!organization) throw new ApiError(404, 'المؤسسة غير موجودة');

  const [totalMemberships, activeMemberships, orgNodesCount, customRolesCount, adminAssignments] =
    await Promise.all([
      prisma.user_organizations.count({ where: { organization_id: parsedOrganizationId } }),
      prisma.user_organizations.count({ where: { organization_id: parsedOrganizationId, is_active: true } }),
      prisma.organizations.count({
        where: { root_organization_id: parsedOrganizationId, deleted_at: null, is_active: true },
      }),
      prisma.roles.count({
        where: { organization_id: parsedOrganizationId, scope: 'tenant', is_system: false },
      }),
      prisma.user_roles.findMany({
        where: {
          organization_id: parsedOrganizationId,
          roles: {
            scope: 'tenant',
            code: { in: ['admin', 'tenant_owner', 'tenant_admin'] },
          },
        },
        select: {
          id: true,
          role_id: true,
          organization_node_id: true,
          roles: { select: { code: true, name_ar: true, is_active: true } },
          users: {
            select: {
              id: true,
              full_name: true,
              email: true,
              is_active: true,
              user_organizations: {
                where: { organization_id: parsedOrganizationId },
                select: { id: true, is_active: true, is_primary: true },
              },
              user_sessions: {
                orderBy: { created_at: 'desc' },
                take: 1,
                select: { created_at: true },
              },
            },
          },
        },
        orderBy: { id: 'asc' },
      }),
    ]);

  const byUserId = new Map<number, {
    id: number;
    fullName: string;
    email: string;
    isActive: boolean;
    membershipActive: boolean;
    isPrimary: boolean;
    lastLoginAt: Date | null;
    roles: Array<{ id: number; code: string; nameAr: string; isActive: boolean }>;
  }>();

  for (const row of adminAssignments) {
    const u = row.users;
    const membership = u.user_organizations[0];
    const existing = byUserId.get(u.id) ?? {
      id: u.id,
      fullName: u.full_name,
      email: u.email,
      isActive: u.is_active,
      membershipActive: Boolean(membership?.is_active),
      isPrimary: Boolean(membership?.is_primary),
      lastLoginAt: u.user_sessions[0]?.created_at ?? null,
      roles: [],
    };
    existing.roles.push({
      id: row.role_id,
      code: row.roles.code,
      nameAr: row.roles.name_ar,
      isActive: row.roles.is_active,
    });
    byUserId.set(u.id, existing);
  }

  const administrators = [...byUserId.values()];
  const activeAdminsCount = administrators.filter((a) => a.isActive && a.membershipActive).length;

  return {
    metrics: {
      totalMemberships,
      activeMemberships,
      orgNodesCount,
      customRolesCount,
      activeAdminsCount,
    },
    administrators,
  };
};

export interface ProvisionTenantAdminInput {
  mode: 'new_user' | 'existing_user';
  userId?: number | string;
  fullName?: string;
  email?: string;
  password?: string;
  roleCode?: 'admin' | 'tenant_owner' | 'tenant_admin';
}

export const assignOrCreateTenantAdmin = async (
  organizationId: unknown,
  input: ProvisionTenantAdminInput,
  actorUserId: number
) => {
  const parsedOrganizationId = toPositiveInteger(organizationId, 'معرّف المؤسسة');
  const mode = input.mode === 'existing_user' ? 'existing_user' : 'new_user';
  const targetRoleCode = input.roleCode && ['admin', 'tenant_owner', 'tenant_admin'].includes(input.roleCode)
    ? input.roleCode
    : 'admin';

  let newPasswordHash: string | null = null;
  let normalizedFullName = '';
  let normalizedEmail = '';

  if (mode === 'new_user') {
    normalizedFullName = input.fullName?.trim() ?? '';
    normalizedEmail = input.email?.trim().toLowerCase() ?? '';
    if (normalizedFullName.length < 2 || normalizedFullName.length > 150) {
      throw new ApiError(422, 'الاسم الكامل مطلوب (2-150 حرف)');
    }
    if (!/^\S+@\S+\.\S+$/.test(normalizedEmail)) {
      throw new ApiError(422, 'البريد الإلكتروني غير صالح');
    }
    const pwdCheck = validatePasswordPolicy(input.password ?? '');
    if (!pwdCheck.valid) {
      throw new ApiError(422, pwdCheck.message ?? 'كلمة المرور غير صالحة');
    }
    newPasswordHash = await bcrypt.hash(input.password!, 10);
  }

  try {
    return await prisma.$transaction(async (tx) => {
      const org = await tx.organizations.findFirst({
        where: {
          id: parsedOrganizationId,
          parent_id: null,
          root_organization_id: null,
          org_unit_type_id: null,
        },
        select: { id: true, lifecycle_status: true, deleted_at: true },
      });
      if (!org || org.deleted_at !== null) throw new ApiError(404, 'المؤسسة غير موجودة');
      if (!['active', 'provisioning'].includes(org.lifecycle_status)) {
        throw new ApiError(409, 'لا يمكن تعيين مسؤولين لمؤسسة موقوفة أو معطّلة أو مؤرشفة');
      }

      const role = await tx.roles.findFirst({
        where: {
          code: targetRoleCode,
          scope: 'tenant',
          is_active: true,
          OR: [{ organization_id: null }, { organization_id: parsedOrganizationId }],
        },
        select: { id: true, code: true, name_ar: true },
      }) ?? await tx.roles.findFirst({
        where: { code: 'admin', scope: 'tenant', organization_id: null, is_active: true },
        select: { id: true, code: true, name_ar: true },
      });
      if (!role) throw new ApiError(500, 'دور مسؤول المؤسسة النظامي غير متاح');

      const now = new Date();
      let targetUser: { id: number; full_name: string; email: string; is_active: boolean; is_super_admin: boolean };

      if (mode === 'new_user') {
        const collision = await tx.users.findFirst({
          where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
          select: { id: true },
        });
        if (collision) {
          throw new ApiError(409, 'البريد الإلكتروني مسجل مسبقاً؛ استخدم خيار تعيين مستخدم حالي');
        }
        targetUser = await tx.users.create({
          data: {
            full_name: normalizedFullName,
            email: normalizedEmail,
            password_hash: newPasswordHash!,
            is_active: true,
            is_super_admin: false,
            default_organization_id: parsedOrganizationId,
            primary_organization_node_id: null,
            create_date: now,
            write_date: now,
            create_uid: actorUserId,
            write_uid: actorUserId,
          },
          select: { id: true, full_name: true, email: true, is_active: true, is_super_admin: true },
        });
      } else {
        const parsedUserId = toPositiveInteger(input.userId, 'معرّف المستخدم');
        await lockSuperAdminInvariant(tx);
        const found = await tx.users.findUnique({
          where: { id: parsedUserId },
          select: { id: true, full_name: true, email: true, is_active: true, is_super_admin: true },
        });
        if (!found) throw new ApiError(404, 'المستخدم غير موجود');
        await assertNotSuperAdminForTenantOperation(tx, found.id, {
          code: 'SUPER_ADMIN_TENANT_FORBIDDEN',
        });
        if (!found.is_active) {
          throw new ApiError(409, 'الحساب معطّل؛ يجب تفعيله أولاً قبل تعيينه كمسؤول مؤسسة');
        }
        const hasPlatformRoles = await tx.user_platform_roles.count({ where: { user_id: found.id } });
        if (hasPlatformRoles > 0) {
          throw new ApiError(403, 'لا يمكن إسناد عضوية أو دور مؤسسة لحساب يملك أدوار منصة');
        }
        targetUser = found;
      }

      const existingMembership = await tx.user_organizations.findFirst({
        where: { user_id: targetUser.id, organization_id: parsedOrganizationId },
        select: { id: true, is_active: true, is_primary: true },
      });
      if (!existingMembership) {
        const hasOtherMembership = await tx.user_organizations.count({
          where: { user_id: targetUser.id, is_active: true },
        });
        await tx.user_organizations.create({
          data: {
            user_id: targetUser.id,
            organization_id: parsedOrganizationId,
            is_primary: hasOtherMembership === 0,
            is_active: true,
            create_date: now,
            write_date: now,
            create_uid: actorUserId,
            write_uid: actorUserId,
          },
        });
      } else if (!existingMembership.is_active) {
        await tx.user_organizations.update({
          where: { id: existingMembership.id },
          data: { is_active: true, write_date: now, write_uid: actorUserId },
        });
      }

      const existingRole = await tx.user_roles.findFirst({
        where: {
          user_id: targetUser.id,
          organization_id: parsedOrganizationId,
          role_id: role.id,
          organization_node_id: null,
        },
        select: { id: true },
      });
      if (!existingRole) {
        await tx.user_roles.create({
          data: {
            user_id: targetUser.id,
            organization_id: parsedOrganizationId,
            role_id: role.id,
            organization_node_id: null,
            create_date: now,
            write_date: now,
            create_uid: actorUserId,
            write_uid: actorUserId,
          },
        });
      }

      await recordAuditEvent(tx, {
        organizationId: parsedOrganizationId,
        actorUserId,
        action: 'tenant.admin_assigned',
        entityType: 'user',
        entityId: targetUser.id,
        metadata: {
          source: 'platform',
          mode,
          roleCode: role.code,
          targetUserId: targetUser.id,
        },
      });

      return {
        id: targetUser.id,
        fullName: targetUser.full_name,
        email: targetUser.email,
        roleCode: role.code,
      };
    });
  } catch (error) {
    if (extractErrorCode(error) === '23505') {
      throw new ApiError(409, 'تضارب في البيانات أثناء تعيين مسؤول المؤسسة');
    }
    throw error;
  }
};

export { LIFECYCLE_STATUSES };
