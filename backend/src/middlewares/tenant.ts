import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import { runWithRlsContext } from '../utils/rlsContext';

const mapOrganization = (organization: any) => ({
  id: organization.id,
  legalName: organization.legal_name,
  shortName: organization.short_name,
  logoUrl: organization.logo_url,
  faviconUrl: organization.favicon_url,
  description: organization.description,
  vision: organization.vision,
  mission: organization.mission,
  phone: organization.phone,
  email: organization.email,
  website: organization.website,
  country: organization.country,
  governorateId: organization.governorate_id,
  city: organization.city,
  address: organization.address,
  latitude: organization.latitude,
  longitude: organization.longitude,
  defaultLanguage: organization.default_language,
  timezone: organization.timezone,
  dateFormat: organization.date_format,
  primaryColor: organization.primary_color,
  secondaryColor: organization.secondary_color,
  accentColor: organization.accent_color,
  anonymousComplaintsPolicy: organization.anonymous_complaints_policy,
  notificationSettings: organization.notification_settings,
  isActive: organization.is_active,
  lifecycleStatus: organization.lifecycle_status,
  statusChangedAt: organization.status_changed_at,
  statusReason: organization.status_reason,
  createdAt: organization.create_date,
  updatedAt: organization.write_date,
  createUid: organization.create_uid,
  writeUid: organization.write_uid,
  slug: organization.slug,
});

const ORGANIZATION_SELECT = {
  id: true,
  legal_name: true,
  short_name: true,
  logo_url: true,
  favicon_url: true,
  description: true,
  vision: true,
  mission: true,
  phone: true,
  email: true,
  website: true,
  country: true,
  governorate_id: true,
  city: true,
  address: true,
  latitude: true,
  longitude: true,
  default_language: true,
  timezone: true,
  date_format: true,
  primary_color: true,
  secondary_color: true,
  accent_color: true,
  anonymous_complaints_policy: true,
  notification_settings: true,
  is_active: true,
  lifecycle_status: true,
  status_changed_at: true,
  status_reason: true,
  create_date: true,
  write_date: true,
  create_uid: true,
  write_uid: true,
  slug: true,
} as const;

const toPositiveInteger = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

export const resolvePublicTenant = async (req: any, res: any, next: (error?: unknown) => void): Promise<void> => {
  try {
    const slug = req.params.orgSlug;
    if (!slug) throw new ApiError(400, 'معرّف المؤسسة (orgSlug) مطلوب في الرابط');

    const organization = await prisma.organizations.findFirst({
      where: {
        slug,
        is_active: true,
        deleted_at: null,
        parent_id: null,
        root_organization_id: null,
        org_unit_type_id: null,
        lifecycle_status: 'active',
      },
      select: ORGANIZATION_SELECT,
    });
    if (!organization) throw new ApiError(404, 'المؤسسة غير موجودة أو غير مفعّلة');

    req.organizationId = organization.id;
    req.organization = mapOrganization(organization);
    runWithRlsContext({ mode: 'tenant', organizationId: organization.id }, () => next());
  } catch (error) {
    next(error);
  }
};

export const resolveAuthenticatedTenant = async (
  req: any,
  res: any,
  next: (error?: unknown) => void
): Promise<void> => {
  try {
    if (!req.user) throw new ApiError(401, 'مطلوب تسجيل الدخول أولاً');

    const requestedOrgId = Array.isArray(req.headers['x-organization-id'])
      ? req.headers['x-organization-id'][0]
      : req.headers['x-organization-id'];
    let organizationId: number | null;

    if (requestedOrgId) {
      organizationId = toPositiveInteger(requestedOrgId);
      const membership = organizationId
        ? await prisma.user_organizations.findFirst({
            where: {
              user_id: req.user.id,
              organization_id: organizationId,
              is_active: true,
              organizations: {
                is_active: true,
                deleted_at: null,
                parent_id: null,
                root_organization_id: null,
                org_unit_type_id: null,
                lifecycle_status: 'active',
              },
            },
            select: { organization_id: true },
          })
        : null;
      if (!membership) throw new ApiError(403, 'لا تملك عضوية في هذه المؤسسة');
      req.organizationId = membership.organization_id;
      runWithRlsContext({ mode: 'tenant', organizationId: membership.organization_id }, () => next());
      return;
    }

    const defaultOrganizationId = toPositiveInteger(req.user.defaultOrganizationId);
    if (!defaultOrganizationId) throw new ApiError(403, 'لا تنتمي إلى أي مؤسسة افتراضية على المنصة');

    const membership = await prisma.user_organizations.findFirst({
      where: {
        user_id: req.user.id,
        organization_id: defaultOrganizationId,
        is_active: true,
        organizations: {
          is_active: true,
          deleted_at: null,
          parent_id: null,
          root_organization_id: null,
          org_unit_type_id: null,
          lifecycle_status: 'active',
        },
      },
      select: { organization_id: true },
    });
    if (!membership) throw new ApiError(403, 'المؤسسة الافتراضية لم تعد فعّالة لهذا المستخدم');

    req.organizationId = membership.organization_id;
    runWithRlsContext({ mode: 'tenant', organizationId: membership.organization_id }, () => next());
  } catch (error) {
    next(error);
  }
};

/**
 * Re-establishes the already-verified tenant RLS context in AsyncLocalStorage
 * after stream-parsing middleware (e.g. Multer) breaks async context propagation.
 * Uses only server-verified `req.organizationId` set by `resolveAuthenticatedTenant`
 * or `resolvePublicTenant`; never reads client headers, params, or body.
 */
export const rebindVerifiedTenantRlsContext = (
  req: any,
  _res: any,
  next: (error?: unknown) => void
): void => {
  const organizationId = toPositiveInteger(req.organizationId);
  if (!organizationId) {
    next(new ApiError(500, 'خطأ داخلي: لم يتم تحديد سياق المؤسسة قبل تنفيذ العملية'));
    return;
  }
  runWithRlsContext({ mode: 'tenant', organizationId }, () => next());
};
