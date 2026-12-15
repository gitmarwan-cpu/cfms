import express from 'express';
import * as authController from '../controllers/authController';
import validate from '../middlewares/validate';
import { authenticate, authorizeAnyPermissionAtAnyScope } from '../middlewares/auth';
import { resolveAuthenticatedTenant } from '../middlewares/tenant';
import {
  forgotPasswordRateLimiter,
  loginRateLimiter,
  mfaVerifyRateLimiter,
  passwordResetRateLimiter,
} from '../middlewares/rateLimiter';
import {
  loginValidation,
  registerValidation,
  changePasswordValidation,
  forgotPasswordValidation,
  resetPasswordValidation,
} from '../validations/authValidation';

const router = express.Router();
router.post('/login', loginRateLimiter, validate(loginValidation), authController.login);
router.post('/logout', authenticate, authController.logout);
router.post('/forgot-password', forgotPasswordRateLimiter, validate(forgotPasswordValidation), authController.forgotPassword);
router.post('/reset-password', passwordResetRateLimiter, validate(resetPasswordValidation), authController.resetPassword);
router.post('/register', authenticate, resolveAuthenticatedTenant, authorizeAnyPermissionAtAnyScope('users.create', 'users.manage'), validate(registerValidation), authController.register);
// Account-level (not tenant-scoped): authenticate only — the password belongs
// to the user, not to any organization context.
router.post('/change-password', authenticate, validate(changePasswordValidation), authController.changePassword);
router.get('/me', authenticate, authController.me);
router.get('/mfa/status', authenticate, authController.getMfaStatus);
router.post('/mfa/enroll', authenticate, mfaVerifyRateLimiter, authController.beginMfaEnrollment);
router.post('/mfa/confirm', authenticate, mfaVerifyRateLimiter, authController.confirmMfaEnrollment);
router.post('/mfa/step-up', authenticate, mfaVerifyRateLimiter, authController.verifyMfaStepUp);
router.post('/mfa/recovery-codes/regenerate', authenticate, mfaVerifyRateLimiter, authController.regenerateMfaRecoveryCodes);
router.post('/mfa/disable', authenticate, mfaVerifyRateLimiter, authController.disableMfa);

export default router;
