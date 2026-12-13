import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import jwt from 'jsonwebtoken';
import {
  getEffectivePermissionProfile,
  getEffectivePlatformPermissions,
  getEffectivePlatformRoleCodes,
  getEffectiveRoleCodes,
} from '../services/rbacService';
import { validateSession } from '../services/sessionService';
import { runWithRlsContext } from '../utils/rlsContext';

const INVALID_SESSION_MESSAGE = 'الجلسة غير صالحة أو منتهية، الرجاء تسجيل الدخول مجدداً';
const MIN_RUNTIME_JWT_SECRET_LENGTH = 32;

export const getValidatedJwtSecret = (): string => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is required');
  if (process.env.NODE_ENV !== 'test' && secret.length < MIN_RUNTIME_JWT_SECRET_LENGTH) {
    throw new Error('JWT_SECRET must be at least 32 characters outside test');
  }
  return secret;
};

const toSafeInteger = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

const mapUser = (user: {
  id: number;
  full_name: string;
  email: string;
  is_active: boolean;
  is_super_admin?: boolean;
  create_date: Date;
  write_date: Date;
  create_uid?: number | null;
  write_uid?: number | null;
  primary_organization_node_id?: number | null;
  default_organization_id: number | null;
}) => ({
  id: user.id,
  fullName: user.full_name,
  email: user.email,
  isActive: user.is_active,
  isSuperAdmin: Boolean(user.is_super_admin),
  createDate: user.create_date,
  writeDate: user.write_date,
  createUid: user.create_uid ?? null,
  writeUid: user.write_uid ?? null,
  createdAt: user.create_date,
  updatedAt: user.write_date,
  primaryOrganizationNodeId: user.primary_organization_node_id ?? null,
  defaultOrganizationId: user.default_organization_id,
});

const getJwtPayload = (token: string): { sub?: unknown; jti?: unknown } => {
  return jwt.verify(token, getValidatedJwtSecret()) as { sub?: unknown; jti?: unknown };
};

export const authenticate = async (req: any, res: any, next: (error?: unknown) => void): Promise<void> => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new ApiError(401, 'مطلوب تسجيل الدخول للوصول لهذا المورد');
    }

    const token = authHeader.split(' ')[1];
    const payload = getJwtPayload(token);
    const userId = Number(payload.sub);

    if (!Number.isSafeInteger(userId) || userId <= 0) {
      throw new ApiError(401, INVALID_SESSION_MESSAGE);
    }
    await validateSession(payload.jti, userId);

    const user = await prisma.users.findUnique({
          where: { id: userId },
          select: {
            id: true,
            full_name: true,
            email: true,
            is_active: true,
            is_super_admin: true,
            create_date: true,
            write_date: true,
            create_uid: true,
            write_uid: true,
            primary_organization_node_id: true,
            default_organization_id: true,
          },
        });

    if (!user || !user.is_active) {
      throw new ApiError(401, 'المستخدم غير موجود أو غير مفعّل');
    }

    await runWithRlsContext({ mode: 'auth_user', userId: user.id }, async () => {
      const [roleCodes, permissionProfile, platformRoleCodes, platformPermissions] = await Promise.all([
        getEffectiveRoleCodes(user.id),
        getEffectivePermissionProfile(user.id),
        getEffectivePlatformRoleCodes(user.id),
        getEffectivePlatformPermissions(user.id),
      ]);

      req.sessionId = payload.jti as string;
      req.user = {
        ...mapUser(user),
        roleCodes,
        permissions: permissionProfile.permissions,
        permissionDenials: permissionProfile.denials,
        platformRoleCodes,
        platformPermissions: platformPermissions.map(({ code }) => code),
      };
      next();
    });
  } catch (error: any) {
    if (error?.name === 'JsonWebTokenError' || error?.name === 'TokenExpiredError') {
      next(new ApiError(401, INVALID_SESSION_MESSAGE));
      return;
    }
    next(error);
  }
};

export const authorize = (...allowedRoles: string[]) => (req: any, res: any, next: (error?: unknown) => void): void => {
  if (!req.user || !req.user.roleCodes?.some((code: string) => allowedRoles.includes(code))) {
    next(new ApiError(403, 'لا تملك صلاحية الوصول لهذا المورد'));
    return;
  }
  next();
};

const isLegacyParentCoveringChild = (parentCode: string, childCode: string): boolean => {
  if (parentCode === 'users.manage') {
    return childCode.startsWith('users.') || childCode === 'roles.assign'
      || childCode === 'permissions.assign' || childCode.startsWith('sessions.');
  }
  if (parentCode === 'roles.manage') return childCode.startsWith('roles.');
  if (parentCode === 'audit.view') return childCode.startsWith('audit_logs.');
  return false;
};

const hasBlockingDenial = (
  req: any,
  targetCode: string,
  orgUnitId: number | null,
  anyScope: boolean = false
): boolean =>
  Boolean(
    req.user?.permissionDenials?.some((denial: any) => {
      if (denial.organizationId !== req.organizationId || denial.code !== targetCode) return false;
      if (denial.orgUnitId === null) return true;
      if (anyScope) return false;
      if (orgUnitId === null) return true;
      return denial.orgUnitId === orgUnitId;
    })
  );

const isLegacyFallbackBlockedByChildDenial = (
  req: any,
  candidateCode: string,
  requestedCodes: readonly string[],
  orgUnitId: number | null,
  anyScope: boolean = false
): boolean =>
  requestedCodes.some(
    (childCode) =>
      childCode !== candidateCode
      && isLegacyParentCoveringChild(candidateCode, childCode)
      && hasBlockingDenial(req, childCode, orgUnitId, anyScope)
  );

/**
 * Tenant-scoped permission match: the code must have been granted for the effective
 * organization, and — when a node scope is supplied — either the grant is tenant-wide
 * (`organization_node_id IS NULL`) or it covers that exact node.
 */
const matchesTenantPermission = (
  req: any,
  permissionCode: string,
  orgUnitId: number | null
): boolean =>
  !hasBlockingDenial(req, permissionCode, orgUnitId)
  && Boolean(
    req.user?.permissions?.some((permission: any) => {
      if (permission.code !== permissionCode) return false;
      if (permission.organizationId !== req.organizationId) return false;
      if (orgUnitId === null) {
        return permission.orgUnitId === null && (permission.deniedOrgUnitIds?.length ?? 0) === 0;
      }
      if (permission.deniedOrgUnitIds?.includes(orgUnitId)) return false;
      return permission.orgUnitId === null || permission.orgUnitId === orgUnitId;
    })
  );

export const authorizePermission = (
  permissionCode: string,
  resolveOrgUnitId: ((req: any) => unknown) | null = null
) => (req: any, res: any, next: (error?: unknown) => void): void => {
  if (!req.user) {
    next(new ApiError(401, 'مطلوب تسجيل الدخول للوصول لهذا المورد'));
    return;
  }
  if (!req.organizationId) {
    next(new ApiError(500, 'خطأ داخلي: لم يتم تحديد سياق المؤسسة قبل التحقق من الصلاحية'));
    return;
  }

  const orgUnitId = resolveOrgUnitId ? Number(resolveOrgUnitId(req)) || null : null;
  if (!matchesTenantPermission(req, permissionCode, orgUnitId)) {
    next(new ApiError(403, 'لا تملك صلاحية الوصول لهذا المورد ضمن هذه المؤسسة'));
    return;
  }
  next();
};

/**
 * Reports may be tenant-wide or scoped to one organizational node. A node-scoped
 * grant is never allowed to silently become a tenant-wide report when no node filter
 * is supplied.
 */
export const authorizeTenantWideOrNodePermission = (
  permissionCode: string,
  resolveOrgUnitId: (req: any) => unknown
) => (req: any, res: any, next: (error?: unknown) => void): void => {
  if (!req.user) {
    next(new ApiError(401, 'مطلوب تسجيل الدخول للوصول لهذا المورد'));
    return;
  }
  if (!req.organizationId) {
    next(new ApiError(500, 'خطأ داخلي: لم يتم تحديد سياق المؤسسة قبل التحقق من الصلاحية'));
    return;
  }

  const rawNodeId = resolveOrgUnitId(req);
  const nodeId = rawNodeId === undefined || rawNodeId === null || rawNodeId === ''
    ? null
    : Number(rawNodeId);
  const hasPermission = req.user.permissions?.some((permission: any) =>
    permission.code === permissionCode &&
    permission.organizationId === req.organizationId &&
    (nodeId === null
      ? permission.orgUnitId === null
      : !permission.deniedOrgUnitIds?.includes(nodeId)
        && (permission.orgUnitId === null || permission.orgUnitId === nodeId))
  );

  if (!hasPermission) {
    next(new ApiError(403, 'لا تملك صلاحية الوصول لهذا المورد ضمن هذه المؤسسة'));
    return;
  }
  next();
};

/**
 * Authorizes when the active tenant grants at least one of `permissionCodes`, using the
 * exact same tenant-scoped matching as `authorizePermission` with no node resolver.
 *
 * Used by read endpoints that accept alternative permission codes for the same resource
 * (e.g. tenant-wide `complaints.view_all` OR own-scoped `complaints.view_own`). The
 * per-record data scope (organization node / assignee) is NOT resolved here: it is
 * enforced in the service layer from trusted RBAC data only — never from query, body,
 * URL parameters or client headers.
 */
export const authorizeAnyPermission = (...permissionCodes: readonly string[]) => (
  req: any,
  res: any,
  next: (error?: unknown) => void
): void => {
  if (!req.user) {
    next(new ApiError(401, 'مطلوب تسجيل الدخول للوصول لهذا المورد'));
    return;
  }
  if (!req.organizationId) {
    next(new ApiError(500, 'خطأ داخلي: لم يتم تحديد سياق المؤسسة قبل التحقق من الصلاحية'));
    return;
  }

  if (
    !permissionCodes.some(
      (permissionCode) =>
        matchesTenantPermission(req, permissionCode, null)
        && !isLegacyFallbackBlockedByChildDenial(req, permissionCode, permissionCodes, null)
    )
  ) {
    next(new ApiError(403, 'لا تملك صلاحية الوصول لهذا المورد ضمن هذه المؤسسة'));
    return;
  }
  next();
};

/**
 * Confirms a tenant permission exists at any organizational-node scope.  Use
 * this only when the service subsequently resolves the target node from a
 * trusted record or validates it against the caller's grants.  It avoids
 * treating a node-scoped grant as a tenant-wide grant at the route layer.
 */
export const authorizeAnyPermissionAtAnyScope = (...permissionCodes: readonly string[]) => (
  req: any,
  _res: any,
  next: (error?: unknown) => void
): void => {
  if (!req.user) return next(new ApiError(401, 'مطلوب تسجيل الدخول للوصول لهذا المورد'));
  if (!req.organizationId) return next(new ApiError(500, 'خطأ داخلي: لم يتم تحديد سياق المؤسسة قبل التحقق من الصلاحية'));
  const allowed = req.user.permissions?.some((permission: any) => {
    if (!permissionCodes.includes(permission.code) || permission.organizationId !== req.organizationId) {
      return false;
    }
    const grantNodeId = typeof permission.orgUnitId === 'number' ? permission.orgUnitId : null;
    if (hasBlockingDenial(req, permission.code, grantNodeId, grantNodeId === null)) {
      return false;
    }
    return !isLegacyFallbackBlockedByChildDenial(
      req,
      permission.code,
      permissionCodes,
      grantNodeId,
      grantNodeId === null
    );
  });
  if (!allowed) return next(new ApiError(403, 'لا تملك صلاحية الوصول لهذا المورد ضمن هذه المؤسسة'));
  next();
};

/**
 * Applies `permissionCode` only when the request body field `field` equals one of `values`.
 * Used to layer an additive, state-specific permission requirement on top of a base route
 * permission (e.g. closing a complaint) while reusing the exact same tenant-scoped check.
 * Requests that do not target one of `values` pass through unchanged.
 */
export const authorizePermissionForBodyValue = (
  field: string,
  values: readonly string[],
  permissionCode: string,
  allowNodeScope: boolean = false
) => (req: any, res: any, next: (error?: unknown) => void): void => {
  const rawValue = req.body?.[field];
  if (typeof rawValue !== 'string' || !values.includes(rawValue)) {
    next();
    return;
  }
  if (allowNodeScope) {
    authorizeAnyPermissionAtAnyScope(permissionCode)(req, res, next);
    return;
  }
  authorizePermission(permissionCode)(req, res, next);
};

/**
 * Authorizes only platform-scoped permissions. This intentionally does not
 * consult tenant membership, tenant roles, or tenant permissions.
 */
const hasPlatformPermission = (req: any, permissionCodes: string[]): boolean =>
  (req.user?.isActive !== false && req.user?.isSuperAdmin === true)
  || permissionCodes.some((permissionCode) => req.user?.platformPermissions?.includes(permissionCode));

export const authorizePlatformPermission = (permissionCode: string) => (
  req: any,
  res: any,
  next: (error?: unknown) => void
): void => {
  if (!req.user) {
    next(new ApiError(401, 'مطلوب تسجيل الدخول للوصول لهذا المورد'));
    return;
  }
  if (!hasPlatformPermission(req, [permissionCode])) {
    next(new ApiError(403, 'لا تملك صلاحية إدارة المنصة'));
    return;
  }
  runWithRlsContext({ mode: 'platform_admin' }, () => next());
};

export const authorizeAnyPlatformPermission = (...permissionCodes: string[]) => (
  req: any,
  res: any,
  next: (error?: unknown) => void
): void => {
  if (!req.user) {
    next(new ApiError(401, 'مطلوب تسجيل الدخول للوصول لهذا المورد'));
    return;
  }
  if (!hasPlatformPermission(req, permissionCodes)) {
    next(new ApiError(403, 'لا تملك صلاحية إدارة المنصة'));
    return;
  }
  runWithRlsContext({ mode: 'platform_admin' }, () => next());
};

export const authorizeSuperAdmin = (
  req: any,
  _res: any,
  next: (error?: unknown) => void
): void => {
  if (!req.user) {
    next(new ApiError(401, 'مطلوب تسجيل الدخول للوصول لهذا المورد'));
    return;
  }
  if (req.user.isActive === false || req.user.isSuperAdmin !== true) {
    next(
      new ApiError(403, 'هذه العملية محصورة بالمدير الأعلى النشط للمنصة', {
        code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
      })
    );
    return;
  }
  runWithRlsContext({ mode: 'platform_admin' }, () => next());
};
