import express from 'express';
import * as platformSettingsController from '../controllers/platformSettingsController';
import * as encryptionKeyService from '../services/encryptionKeyService';
import validate from '../middlewares/validate';
import { authenticate, authorizePlatformPermission } from '../middlewares/auth';
import {
  initializeEncryptionKeyValidation,
  updateEmailSettingsValidation,
} from '../validations/platformSettingsValidation';
import { encryptionKeyRateLimiter, testEmailRateLimiter } from '../middlewares/rateLimiter';
import ApiError from '../utils/ApiError';
import { runWithRlsContext } from '../utils/rlsContext';
import type { AppNext, AppRequest, AppResponse } from '../types/http';

const router = express.Router();

const requireEncryptionKeySuperAdmin = (operation: 'status' | 'initialize') => (
  req: AppRequest,
  _res: AppResponse,
  next: AppNext
): void => {
  if (!req.user) {
    next(new ApiError(401, 'مطلوب تسجيل الدخول للوصول لهذا المورد'));
    return;
  }
  if (req.user.isActive === false || req.user.isSuperAdmin !== true) {
    void encryptionKeyService.recordUnauthorizedEncryptionKeyAttempt(
      req.user.id,
      operation,
      'PROTECTED_SUPER_ADMIN_REQUIRED'
    );
    next(
      new ApiError(403, 'إدارة مفتاح تشفير المنصة محصورة بالمدير الأعلى النشط للمنصة', {
        code: 'PROTECTED_SUPER_ADMIN_REQUIRED',
      })
    );
    return;
  }
  runWithRlsContext({ mode: 'platform_admin' }, () => next());
};

router.get(
  '/encryption-key',
  authenticate,
  requireEncryptionKeySuperAdmin('status'),
  platformSettingsController.getEncryptionKeyStatus
);
router.post(
  '/encryption-key/initialize',
  authenticate,
  requireEncryptionKeySuperAdmin('initialize'),
  encryptionKeyRateLimiter,
  validate(initializeEncryptionKeyValidation),
  platformSettingsController.initializeEncryptionKey
);

const platformSettingsAccess = [authenticate, authorizePlatformPermission('platform.settings.manage')];

router.get('/email', ...platformSettingsAccess, platformSettingsController.getEmailSettings);
router.put('/email', ...platformSettingsAccess, validate(updateEmailSettingsValidation), platformSettingsController.updateEmailSettings);
router.post('/email/test', ...platformSettingsAccess, testEmailRateLimiter, platformSettingsController.testEmailSettings);

export default router;
