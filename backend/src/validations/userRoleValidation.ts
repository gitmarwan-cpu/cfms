import { param, body, query } from 'express-validator';
const userIdParamValidation = [param('userId').isInt({ min: 1 }).withMessage('معرّف المستخدم غير صالح')];
const userRoleIdParamValidation = [param('userRoleId').isInt({ min: 1 }).withMessage('معرّف التعيين غير صالح')];
const assignRoleValidation = [
  ...userIdParamValidation,
  body('roleId').isInt({ min: 1 }).withMessage('معرّف الدور مطلوب'),
  body('organizationNodeId').optional({ checkFalsy: true }).isInt({ min: 1 }).withMessage('معرّف العقدة التنظيمية غير صالح'),
];
const sessionIdParamValidation = [param('sessionId').isUUID().withMessage('معرّف الجلسة غير صالح')];
const listSessionsValidation = [
  ...userIdParamValidation,
  query('page').optional().isInt({ min: 1 }).withMessage('رقم الصفحة يجب أن يكون عدداً صحيحاً موجباً'),
  query('limit').optional().isInt({ min: 1, max: 100 }).withMessage('الحد الأقصى للنتائج يجب أن يكون بين 1 و 100'),
];
export { userIdParamValidation, userRoleIdParamValidation, assignRoleValidation, sessionIdParamValidation, listSessionsValidation };
