import { body, param } from 'express-validator';
const HEX_COLOR = /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/;
const WHATSAPP_PROVIDERS = new Set(['meta', 'twilio', 'custom']);
export const WHATSAPP_API_KEY_MAX_LENGTH = 4096;
export const WHATSAPP_PHONE_NUMBER_ID_MAX_LENGTH = 256;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const validateWhatsAppSettings = (value: unknown): true => {
  if (!isRecord(value) || value.whatsapp === undefined) return true;
  if (!isRecord(value.whatsapp)) throw new Error('إعدادات WhatsApp يجب أن تكون كائناً');

  const whatsapp = value.whatsapp;
  for (const field of [
    'enabled',
    'sendReference',
    'sendPin',
    'sendTrackingUrl',
    'notifyOnStatusChange',
    'notifyOnResolved',
    'notifyOnClosed',
    'removeApiKey',
  ]) {
    if (whatsapp[field] !== undefined && typeof whatsapp[field] !== 'boolean') {
      throw new Error(`إعداد WhatsApp ${field} يجب أن يكون قيمة منطقية`);
    }
  }

  if (whatsapp.provider !== undefined && (
    typeof whatsapp.provider !== 'string' || !WHATSAPP_PROVIDERS.has(whatsapp.provider)
  )) {
    throw new Error('مزود WhatsApp غير صالح');
  }

  for (const field of ['apiKey', 'phoneNumberId']) {
    if (whatsapp[field] !== undefined && typeof whatsapp[field] !== 'string') {
      throw new Error(`إعداد WhatsApp ${field} يجب أن يكون نصاً`);
    }
  }

  if (typeof whatsapp.apiKey === 'string' && whatsapp.apiKey.length > WHATSAPP_API_KEY_MAX_LENGTH) {
    throw new Error(`مفتاح WhatsApp يجب ألا يتجاوز ${WHATSAPP_API_KEY_MAX_LENGTH} حرفاً`);
  }
  if (typeof whatsapp.phoneNumberId === 'string' && whatsapp.phoneNumberId.length > WHATSAPP_PHONE_NUMBER_ID_MAX_LENGTH) {
    throw new Error(`معرّف رقم WhatsApp يجب ألا يتجاوز ${WHATSAPP_PHONE_NUMBER_ID_MAX_LENGTH} حرفاً`);
  }

  if (whatsapp.removeApiKey !== undefined && typeof whatsapp.removeApiKey !== 'boolean') {
    throw new Error('خيار إزالة مفتاح WhatsApp يجب أن يكون قيمة منطقية');
  }

  return true;
};

const INTERNAL_LOGO_PATH_PATTERN = /^\/api\/public\/[a-z0-9]+(?:-[a-z0-9]+)*\/organization\/logo(?:\?v=[a-zA-Z0-9_-]+)?$/;

const isValidLogoUrl = (value: string): boolean => {
  if (INTERNAL_LOGO_PATH_PATTERN.test(value)) return true;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};

const updateOrganizationValidation = [
  body('legalName').optional().trim().isLength({ min: 2, max: 200 }),
  body('shortName').optional({ checkFalsy: true }).isLength({ max: 80 }),
  body('logoUrl').optional({ checkFalsy: true }).isString().custom(isValidLogoUrl).withMessage('رابط الشعار غير صالح'),
  body('faviconUrl').optional({ checkFalsy: true }).isURL().withMessage('رابط الأيقونة غير صالح'),
  body('email').optional({ checkFalsy: true }).isEmail(),
  body('website').optional({ checkFalsy: true }).isURL(),
  body('governorateId').optional({ checkFalsy: true }).isInt({ min: 1 }),
  body('latitude').optional({ checkFalsy: true }).isFloat({ min: -90, max: 90 }),
  body('longitude').optional({ checkFalsy: true }).isFloat({ min: -180, max: 180 }),
  body('defaultLanguage').optional().isIn(['ar', 'en']),
  body('primaryColor').optional().matches(HEX_COLOR).withMessage('صيغة اللون غير صالحة'),
  body('secondaryColor').optional().matches(HEX_COLOR).withMessage('صيغة اللون غير صالحة'),
  body('accentColor').optional().matches(HEX_COLOR).withMessage('صيغة اللون غير صالحة'),
  body('anonymousComplaintsPolicy').optional().isIn(['allowed', 'not_allowed', 'optional']),
  body('notificationSettings').optional().isObject().custom(validateWhatsAppSettings),
];

const createOrganizationValidation = [
  body('legalName').trim().notEmpty().withMessage('اسم المؤسسة مطلوب').isLength({ min: 2, max: 200 }),
  body('slug')
    .trim()
    .notEmpty()
    .withMessage('معرّف المؤسسة (slug) مطلوب')
    .matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .withMessage('معرّف المؤسسة (slug) غير صالح: أحرف لاتينية صغيرة وأرقام وشرطات فقط')
    .isLength({ min: 3, max: 80 }),
  body('shortName').optional({ checkFalsy: true }).isLength({ max: 80 }),
  body('description').optional({ checkFalsy: true }),
  body('countryId').optional({ checkFalsy: true }).isInt({ min: 1 }),
  body('governorateId').optional({ checkFalsy: true }).isInt({ min: 1 }),
  body('districtId').optional({ checkFalsy: true }).isInt({ min: 1 }),
  body('email').optional({ checkFalsy: true }).isEmail(),
  body('website').optional({ checkFalsy: true }).isURL(),
];

const createNodeValidation = [
  body('name').trim().notEmpty().withMessage('اسم الوحدة التنظيمية مطلوب').isLength({ min: 2, max: 200 }),
  body('orgUnitTypeId').isInt({ min: 1 }).withMessage('نوع الوحدة التنظيمية غير صالح'),
  body('parentId').optional({ checkFalsy: true }).isInt({ min: 1 }),
  body('code').optional({ checkFalsy: true }).isLength({ max: 60 }),
  body('shortName').optional({ checkFalsy: true }).isLength({ max: 80 }),
  body('countryId').optional({ checkFalsy: true }).isInt({ min: 1 }),
  body('governorateId').optional({ checkFalsy: true }).isInt({ min: 1 }),
  body('districtId').optional({ checkFalsy: true }).isInt({ min: 1 }),
  body('phone').optional({ checkFalsy: true }).isLength({ max: 30 }),
  body('email').optional({ checkFalsy: true }).isEmail(),
  body('address').optional({ checkFalsy: true }),
  body('latitude').optional({ checkFalsy: true }).isFloat({ min: -90, max: 90 }),
  body('longitude').optional({ checkFalsy: true }).isFloat({ min: -180, max: 180 }),
  body('isActive').optional().isBoolean().toBoolean(),
];

const updateNodeValidation = [
  param('id').isInt({ min: 1 }).withMessage('معرف الوحدة غير صالح'),
  body('name').optional().trim().isLength({ min: 2, max: 200 }),
  body('orgUnitTypeId').optional({ checkFalsy: true }).isInt({ min: 1 }),
  body('parentId').optional({ nullable: true }),
  body('code').optional({ checkFalsy: true }).isLength({ max: 60 }),
  body('shortName').optional({ checkFalsy: true }).isLength({ max: 80 }),
  body('countryId').optional({ checkFalsy: true }).isInt({ min: 1 }),
  body('governorateId').optional({ checkFalsy: true }).isInt({ min: 1 }),
  body('districtId').optional({ checkFalsy: true }).isInt({ min: 1 }),
  body('phone').optional({ checkFalsy: true }).isLength({ max: 30 }),
  body('email').optional({ checkFalsy: true }).isEmail(),
  body('address').optional({ checkFalsy: true }),
  body('latitude').optional({ checkFalsy: true }).isFloat({ min: -90, max: 90 }),
  body('longitude').optional({ checkFalsy: true }).isFloat({ min: -180, max: 180 }),
  body('isActive').optional().isBoolean().toBoolean(),
];

const nodeIdParamValidation = [
  param('id').isInt({ min: 1 }).withMessage('معرف الوحدة غير صالح'),
];

export {
  updateOrganizationValidation,
  createOrganizationValidation,
  createNodeValidation,
  updateNodeValidation,
  nodeIdParamValidation,
};
