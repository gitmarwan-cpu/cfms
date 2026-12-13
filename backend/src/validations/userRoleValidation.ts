import { param, body, query } from 'express-validator';

const optionalPositiveNodeIdValidation = body('organizationNodeId')
  .optional({ nullable: true })
  .custom((value: unknown) => {
    if (value === null || value === '') return true;
    if (typeof value === 'boolean') throw new Error('معرّف العقدة التنظيمية غير صالح');
    if (typeof value === 'number') {
      if (Number.isSafeInteger(value) && value >= 1) return true;
      throw new Error('معرّف العقدة التنظيمية غير صالح');
    }
    if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return true;
    throw new Error('معرّف العقدة التنظيمية غير صالح');
  });

const userIdParamValidation = [param('userId').isInt({ min: 1 }).withMessage('معرّف المستخدم غير صالح')];
const userRoleIdParamValidation = [param('userRoleId').isInt({ min: 1 }).withMessage('معرّف التعيين غير صالح')];
const assignRoleValidation = [
  ...userIdParamValidation,
  body('roleId').isInt({ min: 1 }).withMessage('معرّف الدور مطلوب'),
  optionalPositiveNodeIdValidation,
];
const userPermissionOverrideValidation = [
  ...userIdParamValidation,
  body('permissionId').isInt({ min: 1 }).withMessage('معرّف الصلاحية مطلوب'),
  body('effect').isIn(['grant', 'deny']).withMessage('نوع الصلاحية الفردية غير صالح'),
  optionalPositiveNodeIdValidation,
  body('expiresAt').optional({ nullable: true }).isISO8601().withMessage('تاريخ انتهاء الصلاحية غير صالح'),
];
const overrideIdParamValidation = [param('overrideId').isInt({ min: 1 }).withMessage('معرّف الصلاحية الفردية غير صالح')];
const sessionIdParamValidation = [param('sessionId').isUUID().withMessage('معرّف الجلسة غير صالح')];
const listSessionsValidation = [
  ...userIdParamValidation,
  query('page').optional().isInt({ min: 1 }).withMessage('رقم الصفحة يجب أن يكون عدداً صحيحاً موجباً'),
  query('limit').optional().isInt({ min: 1, max: 100 }).withMessage('الحد الأقصى للنتائج يجب أن يكون بين 1 و 100'),
];
export { userIdParamValidation, userRoleIdParamValidation, assignRoleValidation, userPermissionOverrideValidation, overrideIdParamValidation, sessionIdParamValidation, listSessionsValidation };
