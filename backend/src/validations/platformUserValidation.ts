import { body, param, query } from 'express-validator';
import { passwordPolicyBodyValidation } from './passwordPolicy';
const platformUserIdParamValidation = [
  param('userId').isInt({ min: 1 }).withMessage('معرّف المستخدم غير صالح'),
];

const platformOrganizationUserParams = [
  param('organizationId').isInt({ min: 1 }).withMessage('معرّف المؤسسة غير صالح'),
  ...platformUserIdParamValidation,
];

const listPlatformUsersValidation = [
  query('page').optional().isInt({ min: 1 }).withMessage('رقم الصفحة يجب أن يكون عدداً صحيحاً موجباً'),
  query('limit').optional().isInt({ min: 1, max: 100 }).withMessage('الحد الأقصى للنتائج يجب أن يكون بين 1 و 100'),
  query('search').optional().isString().isLength({ max: 150 }).withMessage('نص البحث طويل جداً'),
  query('isActive').optional().isIn(['true', 'false']).withMessage('قيمة isActive يجب أن تكون true أو false'),
];

const listMembershipUserOptionsValidation = [
  query('page').optional().isInt({ min: 1 }).withMessage('رقم الصفحة يجب أن يكون عدداً صحيحاً موجباً'),
  query('limit').optional().isInt({ min: 1, max: 100 }).withMessage('الحد الأقصى للنتائج يجب أن يكون بين 1 و 100'),
  query('search').optional().isString().isLength({ max: 150 }).withMessage('نص البحث طويل جداً'),
];

const createPlatformUserValidation = [
  body('fullName').isString().isLength({ min: 2, max: 150 }).withMessage('الاسم الكامل يجب أن يكون بين 2 و 150 حرفاً'),
  body('email').isEmail().withMessage('البريد الإلكتروني غير صالح'),
  passwordPolicyBodyValidation('password'),
];

const provisionPlatformUserValidation = [
  ...createPlatformUserValidation,
  body('roleId').isInt({ min: 1 }).withMessage('معرّف الدور مطلوب'),
];

const provisionSecondarySuperAdminValidation = [
  ...createPlatformUserValidation,
  body('reason')
    .isString()
    .trim()
    .isLength({ min: 10, max: 500 })
    .withMessage('سبب إنشاء حساب المدير الأعلى الثاني مطلوب (10-500 حرف)'),
];

const platformRoleAssignmentValidation = [
  ...platformOrganizationUserParams,
  body('roleId').isInt({ min: 1 }).withMessage('معرّف الدور مطلوب'),
  body('organizationNodeId').optional({ nullable: true }).isInt({ min: 1 }).withMessage('معرّف العقدة التنظيمية غير صالح'),
];

const platformRoleChangeValidation = [
  ...platformRoleAssignmentValidation,
  param('userRoleId').isInt({ min: 1 }).withMessage('معرّف تعيين الدور غير صالح'),
];

const platformUserRoleAssignmentValidation = [
  ...platformUserIdParamValidation,
  body('roleId').isInt({ min: 1 }).withMessage('معرّف الدور مطلوب'),
  body('approvalRequestId').optional({ nullable: true }).isInt({ min: 1 }).withMessage('معرّف طلب الموافقة المزدوجة غير صالح'),
];

const platformUserRoleRevocationValidation = [
  ...platformUserIdParamValidation,
  param('roleId').isInt({ min: 1 }).withMessage('معرّف الدور غير صالح'),
  body('approvalRequestId').optional({ nullable: true }).isInt({ min: 1 }).withMessage('معرّف طلب الموافقة المزدوجة غير صالح'),
  query('approvalRequestId').optional().isInt({ min: 1 }).withMessage('معرّف طلب الموافقة المزدوجة غير صالح'),
];

const updatePlatformUserValidation = [
  ...platformUserIdParamValidation,
  body('fullName').optional().isString().isLength({ min: 2, max: 150 }).withMessage('الاسم الكامل يجب أن يكون بين 2 و 150 حرفاً'),
  body('email').optional().isEmail().withMessage('البريد الإلكتروني غير صالح'),
];

const platformSuperAdminStatusValidation = [
  ...platformUserIdParamValidation,
  body('isSuperAdmin')
    .isBoolean({ strict: true })
    .withMessage('قيمة isSuperAdmin يجب أن تكون true أو false'),
  body('approvalRequestId').optional({ nullable: true }).isInt({ min: 1 }).withMessage('معرّف طلب الموافقة المزدوجة غير صالح'),
];

const platformUserMfaResetValidation = [
  ...platformUserIdParamValidation,
  body('reason')
    .optional({ nullable: true })
    .isString()
    .isLength({ max: 500 })
    .withMessage('سبب إعادة تعيين المصادقة متعددة العوامل يجب ألا يتجاوز 500 حرف'),
  body('approvalRequestId')
    .optional({ nullable: true })
    .isInt({ min: 1 })
    .withMessage('معرّف طلب الموافقة المزدوجة غير صالح'),
];

export {
  platformUserIdParamValidation,
  platformOrganizationUserParams,
  listPlatformUsersValidation,
  listMembershipUserOptionsValidation,
  createPlatformUserValidation,
  provisionPlatformUserValidation,
  provisionSecondarySuperAdminValidation,
  updatePlatformUserValidation,
  platformSuperAdminStatusValidation,
  platformUserMfaResetValidation,
  platformRoleAssignmentValidation,
  platformRoleChangeValidation,
  platformUserRoleAssignmentValidation,
  platformUserRoleRevocationValidation,
};
