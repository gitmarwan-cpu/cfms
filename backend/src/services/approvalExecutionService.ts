import { Prisma } from '@prisma/client';
import prisma from '../prisma/client';
import ApiError from '../utils/ApiError';
import {
  consumeApprovedRequest,
  persistExpiredApprovalRequest,
  type ApprovalOperationOptions,
  type FourEyesAction,
} from './approvalService';
import {
  assertActorCanExecutePolicy,
  type GovernanceAction,
  type GovernanceActorProfile,
} from './governancePolicyRegistry';
import { normalizeMfaResetReason, resetUserMfaInTransaction } from './mfaService';
import { lockSuperAdminInvariant } from './superAdminInvariant';
import { transitionTenantLifecycle } from './tenantLifecycleService';
import {
  assignPlatformRoleInTransaction,
  revokePlatformRoleInTransaction,
  updateSuperAdminStatusInTransaction,
} from './platformUserService';
import {
  buildPlatformRoleUpdateApprovalPayload,
  updatePlatformRoleInTransaction,
  type RoleUpdatePayload,
} from './roleService';
import {
  buildRoleTemplateUpdateApprovalPayload,
  isReservedTemplateKey,
  ROLE_TEMPLATE_KEY_PATTERN,
  TEMPLATE_CATEGORIES,
  TEMPLATE_RECOMMENDED_SCOPES,
  TEMPLATE_UPDATE_POLICIES,
  updateRoleTemplateInTransaction,
  type RoleTemplateUpdatePayload,
  type TemplateCategory,
  type TemplateRecommendedScope,
  type TemplateUpdatePolicy,
} from './tenantRoleTemplateService';

const toPositiveInt = (value: unknown): number | null => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const extractRoleUpdatePayload = (snapshot: Record<string, unknown>): RoleUpdatePayload => {
  const payload: RoleUpdatePayload = {};
  if (typeof snapshot.nameAr === 'string') payload.nameAr = snapshot.nameAr;
  if (snapshot.nameEn === null || typeof snapshot.nameEn === 'string') payload.nameEn = snapshot.nameEn;
  if (snapshot.description === null || typeof snapshot.description === 'string') payload.description = snapshot.description;
  if (typeof snapshot.isActive === 'boolean') payload.isActive = snapshot.isActive;
  if (Array.isArray(snapshot.permissionIds)) payload.permissionIds = snapshot.permissionIds as Array<string | number>;
  return payload;
};

type BoundExecutionTarget =
  | {
      kind: 'tenant.archive';
      expectedEntityType: 'organization';
      expectedEntityId: number;
      expectedPayload: { reason: string | null };
      reason: string | null;
    }
  | {
      kind: 'super_admin.status_change';
      expectedEntityType: 'user';
      expectedEntityId: number;
      expectedPayload: { isSuperAdmin: boolean };
      isSuperAdmin: boolean;
    }
  | {
      kind: 'platform_user.role_change';
      expectedEntityType: 'user';
      expectedEntityId: number;
      expectedPayload: { operation: 'assign' | 'revoke'; roleId: number };
      operation: 'assign' | 'revoke';
      roleId: number;
    }
  | {
      kind: 'platform_role.update';
      expectedEntityType: 'role';
      expectedEntityId: number;
      expectedPayload: ReturnType<typeof buildPlatformRoleUpdateApprovalPayload>;
      payload: RoleUpdatePayload;
    }
  | {
      kind: 'role_template.update';
      expectedEntityType: 'role_template';
      expectedEntityId: null;
      expectedPayload: ReturnType<typeof buildRoleTemplateUpdateApprovalPayload>;
      templateKey: string;
      payload: RoleTemplateUpdatePayload;
    }
  | {
      kind: 'user.mfa_reset';
      expectedEntityType: 'user';
      expectedEntityId: number;
      expectedPayload: { reason: string | null };
      reason: string | null;
    };

const resolveBoundExecutionTarget = (existing: {
  action: string;
  organization_id: number | null;
  entity_type: string;
  entity_id: number | null;
  payload_snapshot: unknown;
  reason: string | null;
}): BoundExecutionTarget => {
  const snapshot = existing.payload_snapshot;

  switch (existing.action) {
    case 'tenant.archive': {
      const targetOrganizationId = toPositiveInt(existing.entity_id ?? existing.organization_id);
      if (
        existing.entity_type !== 'organization'
        || !targetOrganizationId
        || (existing.organization_id !== null && existing.organization_id !== targetOrganizationId)
      ) {
        throw new ApiError(403, 'طلب أرشفة المؤسسة لا يطابق الكيان المعتمد', {
          code: 'FOUR_EYES_BINDING_MISMATCH',
        });
      }
      if (!isPlainObject(snapshot)) {
        throw new ApiError(403, 'بيانات طلب الأرشفة غير صالحة أو غير مطابقة', {
          code: 'FOUR_EYES_BINDING_MISMATCH',
        });
      }
      const rawReason = snapshot.reason;
      const reason =
        typeof rawReason === 'string'
          ? (rawReason.trim() || null)
          : rawReason === null || rawReason === undefined
            ? null
            : (() => {
                throw new ApiError(403, 'سبب الأرشفة في الطلب غير صالح', {
                  code: 'FOUR_EYES_BINDING_MISMATCH',
                });
              })();
      return {
        kind: 'tenant.archive',
        expectedEntityType: 'organization',
        expectedEntityId: targetOrganizationId,
        expectedPayload: { reason },
        reason,
      };
    }

    case 'super_admin.status_change': {
      const targetUserId = toPositiveInt(existing.entity_id);
      if (existing.entity_type !== 'user' || !targetUserId || !isPlainObject(snapshot) || typeof snapshot.isSuperAdmin !== 'boolean') {
        throw new ApiError(403, 'بيانات طلب تغيير حالة المدير الأعلى غير مطابقة', {
          code: 'FOUR_EYES_BINDING_MISMATCH',
        });
      }
      return {
        kind: 'super_admin.status_change',
        expectedEntityType: 'user',
        expectedEntityId: targetUserId,
        expectedPayload: { isSuperAdmin: snapshot.isSuperAdmin },
        isSuperAdmin: snapshot.isSuperAdmin,
      };
    }

    case 'platform_user.role_change': {
      const targetUserId = toPositiveInt(existing.entity_id);
      const roleId = isPlainObject(snapshot) ? toPositiveInt(snapshot.roleId) : null;
      const operation = isPlainObject(snapshot) ? snapshot.operation : null;
      if (
        existing.entity_type !== 'user'
        || !targetUserId
        || !roleId
        || (operation !== 'assign' && operation !== 'revoke')
      ) {
        throw new ApiError(403, 'بيانات طلب تعديل دور المنصة غير مطابقة', {
          code: 'FOUR_EYES_BINDING_MISMATCH',
        });
      }
      return {
        kind: 'platform_user.role_change',
        expectedEntityType: 'user',
        expectedEntityId: targetUserId,
        expectedPayload: { operation, roleId },
        operation,
        roleId,
      };
    }

    case 'platform_role.update': {
      const targetRoleId = toPositiveInt(existing.entity_id);
      if (existing.entity_type !== 'role' || !targetRoleId || !isPlainObject(snapshot)) {
        throw new ApiError(403, 'بيانات طلب تحديث دور المنصة غير مطابقة', {
          code: 'FOUR_EYES_BINDING_MISMATCH',
        });
      }
      const payload = extractRoleUpdatePayload(snapshot);
      if (Object.keys(payload).length === 0) {
        throw new ApiError(403, 'طلب تحديث دور المنصة لا يتضمن أي حقول صالحة', {
          code: 'FOUR_EYES_BINDING_MISMATCH',
        });
      }
      return {
        kind: 'platform_role.update',
        expectedEntityType: 'role',
        expectedEntityId: targetRoleId,
        expectedPayload: buildPlatformRoleUpdateApprovalPayload(payload),
        payload,
      };
    }

    case 'role_template.update': {
      const rawKey = isPlainObject(snapshot) && typeof snapshot.key === 'string'
        ? snapshot.key.trim().toLowerCase()
        : '';
      if (
        existing.entity_type !== 'role_template'
        || existing.entity_id !== null
        || existing.organization_id !== null
        || !isPlainObject(snapshot)
        || !ROLE_TEMPLATE_KEY_PATTERN.test(rawKey)
        || isReservedTemplateKey(rawKey)
      ) {
        throw new ApiError(403, 'بيانات طلب تحديث قالب الدور المعياري غير مطابقة', {
          code: 'FOUR_EYES_BINDING_MISMATCH',
        });
      }
      const payload: RoleTemplateUpdatePayload = {};
      if (typeof snapshot.nameAr === 'string') payload.nameAr = snapshot.nameAr;
      if (snapshot.nameEn === null || typeof snapshot.nameEn === 'string') payload.nameEn = snapshot.nameEn;
      if (snapshot.description === null || typeof snapshot.description === 'string') payload.description = snapshot.description;
      if (
        typeof snapshot.category === 'string'
        && (TEMPLATE_CATEGORIES as readonly string[]).includes(snapshot.category)
      ) {
        payload.category = snapshot.category as TemplateCategory;
      }
      if (
        typeof snapshot.recommendedScope === 'string'
        && (TEMPLATE_RECOMMENDED_SCOPES as readonly string[]).includes(snapshot.recommendedScope)
      ) {
        payload.recommendedScope = snapshot.recommendedScope as TemplateRecommendedScope;
      }
      if (
        typeof snapshot.updatePolicy === 'string'
        && (TEMPLATE_UPDATE_POLICIES as readonly string[]).includes(snapshot.updatePolicy)
      ) {
        payload.updatePolicy = snapshot.updatePolicy as TemplateUpdatePolicy;
      }
      if (Array.isArray(snapshot.permissionIds)) {
        payload.permissionIds = snapshot.permissionIds as Array<string | number>;
      }
      if (snapshot.changeNote === null || typeof snapshot.changeNote === 'string') {
        payload.changeNote = snapshot.changeNote;
      }
      if (Object.keys(payload).length === 0) {
        throw new ApiError(403, 'طلب تحديث قالب الدور لا يتضمن حقول تعديل صالحة', {
          code: 'FOUR_EYES_BINDING_MISMATCH',
        });
      }
      return {
        kind: 'role_template.update',
        expectedEntityType: 'role_template',
        expectedEntityId: null,
        expectedPayload: buildRoleTemplateUpdateApprovalPayload(rawKey, payload),
        templateKey: rawKey,
        payload,
      };
    }

    case 'user.mfa_reset': {
      const targetUserId = toPositiveInt(existing.entity_id);
      if (
        existing.entity_type !== 'user'
        || !targetUserId
        || existing.organization_id !== null
        || !isPlainObject(snapshot)
      ) {
        throw new ApiError(403, 'بيانات طلب إعادة تعيين المصادقة متعددة العوامل غير مطابقة', {
          code: 'FOUR_EYES_BINDING_MISMATCH',
        });
      }
      for (const key of Object.keys(snapshot)) {
        if (key !== 'reason') {
          throw new ApiError(403, 'طلب إعادة تعيين المصادقة متعددة العوامل يحتوي على حقول غير مسموحة', {
            code: 'FOUR_EYES_BINDING_MISMATCH',
          });
        }
      }
      let reason: string | null = null;
      try {
        reason = normalizeMfaResetReason(snapshot.reason);
      } catch {
        throw new ApiError(403, 'سبب إعادة تعيين المصادقة متعددة العوامل في الطلب غير صالح', {
          code: 'FOUR_EYES_BINDING_MISMATCH',
        });
      }
      return {
        kind: 'user.mfa_reset',
        expectedEntityType: 'user',
        expectedEntityId: targetUserId,
        expectedPayload: { reason },
        reason,
      };
    }

    default:
      throw new ApiError(501, 'التنفيذ الآلي لهذا النوع من الطلبات غير مفعّل في هذه المرحلة', {
        code: 'FOUR_EYES_EXECUTION_NOT_IMPLEMENTED',
      });
  }
};

/**
 * Atomically consumes an independently approved Four-Eyes request and executes
 * its bound protected operation inside a single database transaction.
 * If validation, binding, or the target operation fails, the transaction rolls back
 * so the approval request is never marked `executed` without completing its effect.
 */
export const executeApprovalRequest = async (
  requestIdInput: unknown,
  executorUserId: number,
  options: ApprovalOperationOptions = {}
) => {
  const requestId = toPositiveInt(requestIdInput);
  const parsedExecutorId = toPositiveInt(executorUserId);
  if (!requestId) throw new ApiError(404, 'طلب الموافقة غير موجود');
  if (!parsedExecutorId) throw new ApiError(403, 'المنفّذ غير صالح');

  try {
    return await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await lockSuperAdminInvariant(tx);
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`SELECT id FROM approval_requests WHERE id = ${requestId} FOR UPDATE`;
      }

      let executorProfile: GovernanceActorProfile | null = null;
      if (typeof (tx as any).users?.findUnique === 'function') {
        const executor = await (tx as any).users.findUnique({
          where: { id: parsedExecutorId },
          select: { id: true, is_active: true, is_super_admin: true },
        });
        if (!executor || !executor.is_active || !Boolean(executor.is_super_admin)) {
          throw new ApiError(403, 'فقط المدير الأعلى النشط للمنصة يملك صلاحية تنفيذ طلبات الموافقة المزدوجة', {
            code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
          });
        }
        executorProfile = {
          id: executor.id,
          isActive: true,
          isSuperAdmin: true,
          platformPermissions: new Set<string>(),
        };
      }

      const existing = await tx.approval_requests.findUnique({ where: { id: requestId } });
      if (!existing) {
        throw new ApiError(404, 'طلب الموافقة المزدوجة غير موجود', { code: 'FOUR_EYES_NOT_FOUND' });
      }

      if (executorProfile) {
        assertActorCanExecutePolicy(executorProfile, existing.action as GovernanceAction);
      }

      const now = new Date();
      if (existing.status === 'pending' && existing.expires_at <= now) {
        await tx.approval_requests.updateMany({
          where: { id: existing.id, status: 'pending' },
          data: { status: 'expired', resolved_at: now, updated_at: now },
        });
        throw new ApiError(410, 'انتهت صلاحية طلب الموافقة المزدوجة', { code: 'FOUR_EYES_EXPIRED' });
      }
      if (existing.status === 'approved' && existing.expires_at <= now) {
        await tx.approval_requests.updateMany({
          where: { id: existing.id, status: 'approved' },
          data: { status: 'expired', updated_at: now },
        });
        throw new ApiError(410, 'انتهت صلاحية طلب الموافقة المزدوجة', { code: 'FOUR_EYES_EXPIRED' });
      }

      if (existing.status !== 'approved') {
        throw new ApiError(409, 'طلب الموافقة المزدوجة غير معتمد أو تمت معالجته مسبقاً', {
          code: 'FOUR_EYES_INVALID_STATE',
        });
      }

      const boundTarget = resolveBoundExecutionTarget(existing);
      if (boundTarget.kind === 'user.mfa_reset' && boundTarget.expectedEntityId === parsedExecutorId) {
        throw new ApiError(403, 'لا يمكنك تنفيذ طلب إعادة تعيين المصادقة متعددة العوامل لحسابك بنفسك', {
          code: 'SELF_MFA_RESET_FORBIDDEN',
        });
      }

      await consumeApprovedRequest(tx, {
        approvalRequestId: existing.id,
        expectedAction: existing.action as FourEyesAction,
        expectedEntityType: boundTarget.expectedEntityType,
        expectedEntityId: boundTarget.expectedEntityId,
        expectedPayload: boundTarget.expectedPayload,
        executorUserId: parsedExecutorId,
        sessionId: options.sessionId,
      });

      switch (boundTarget.kind) {
        case 'tenant.archive':
          await transitionTenantLifecycle(
            boundTarget.expectedEntityId,
            'archived',
            parsedExecutorId,
            boundTarget.reason,
            tx
          );
          break;

        case 'super_admin.status_change':
          await updateSuperAdminStatusInTransaction(
            tx,
            boundTarget.expectedEntityId,
            boundTarget.isSuperAdmin,
            parsedExecutorId
          );
          break;

        case 'platform_user.role_change':
          if (boundTarget.operation === 'assign') {
            await assignPlatformRoleInTransaction(
              tx,
              boundTarget.expectedEntityId,
              boundTarget.roleId,
              parsedExecutorId
            );
          } else {
            await revokePlatformRoleInTransaction(
              tx,
              boundTarget.expectedEntityId,
              boundTarget.roleId,
              parsedExecutorId
            );
          }
          break;

        case 'platform_role.update':
          await updatePlatformRoleInTransaction(
            tx,
            boundTarget.expectedEntityId,
            boundTarget.payload,
            parsedExecutorId
          );
          break;

        case 'role_template.update':
          await updateRoleTemplateInTransaction(
            tx,
            boundTarget.templateKey,
            boundTarget.payload,
            parsedExecutorId
          );
          break;

        case 'user.mfa_reset':
          await resetUserMfaInTransaction(tx, boundTarget.expectedEntityId, parsedExecutorId, {
            reason: boundTarget.reason,
            approvalRequestId: existing.id,
          });
          break;
      }

      return tx.approval_requests.findUnique({ where: { id: requestId } });
    });
  } catch (error) {
    if ((error as ApiError)?.details && ((error as ApiError).details as { code?: string }).code === 'FOUR_EYES_EXPIRED') {
      await persistExpiredApprovalRequest(requestId);
    }
    throw error;
  }
};
