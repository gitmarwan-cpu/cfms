import { param, body } from 'express-validator';
const roleIdParamValidation = [param('id').isInt({ min: 1 }).withMessage('معرّف الدور غير صالح')];
const createRoleValidation = [
  body('code').trim().isLength({ min: 2, max: 60 }).withMessage('كود الدور مطلوب').matches(/^[a-z0-9_]+$/).withMessage('كود الدور يجب أن يحتوي أحرفاً إنجليزية صغيرة وأرقاماً و _ فقط'),
  body('nameAr').trim().isLength({ min: 2, max: 100 }).withMessage('الاسم بالعربية مطلوب'),
  body('nameEn').optional({ checkFalsy: true }).isLength({ max: 100 }),
  body('description').optional({ checkFalsy: true }).isLength({ max: 1000 }),
  body('permissionIds').optional().isArray().withMessage('يجب أن تكون قائمة معرّفات صلاحيات'),
  body('permissionIds.*').optional().isInt({ min: 1 }),
];
const updateRoleValidation = [
  ...roleIdParamValidation,
  body('nameAr').optional().trim().isLength({ min: 2, max: 100 }),
  body('nameEn').optional({ checkFalsy: true }).isLength({ max: 100 }),
  body('description').optional({ checkFalsy: true }).isLength({ max: 1000 }),
  body('isActive').optional().isBoolean().toBoolean(),
  body('permissionIds').optional().isArray().withMessage('يجب أن تكون قائمة معرّفات صلاحيات'),
  body('permissionIds.*').optional().isInt({ min: 1 }),
  body('approvalRequestId').optional({ nullable: true }).isInt({ min: 1 }).withMessage('معرّف طلب الموافقة المزدوجة غير صالح'),
];

const applyRoleTemplateValidation = [
  param('key').trim().matches(/^[a-z][a-z0-9_]{1,58}$/).withMessage('رمز القالب غير صالح'),
  body('code').optional().trim().isLength({ min: 2, max: 60 }).withMessage('كود الدور غير صالح').matches(/^[a-z0-9_]+$/).withMessage('كود الدور يجب أن يحتوي أحرفاً إنجليزية صغيرة وأرقاماً و _ فقط'),
  body('nameAr').optional().trim().isLength({ min: 2, max: 100 }).withMessage('الاسم بالعربية غير صالح'),
  body('nameEn').optional({ checkFalsy: true }).isLength({ max: 100 }),
  body('description').optional({ checkFalsy: true }).isLength({ max: 1000 }),
  body('permissionIds').optional().isArray().withMessage('يجب أن تكون قائمة معرّفات صلاحيات'),
  body('permissionIds.*').optional().isInt({ min: 1 }),
];

export { roleIdParamValidation, createRoleValidation, updateRoleValidation, applyRoleTemplateValidation };
