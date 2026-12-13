import express from 'express';
import * as platformRoleController from '../controllers/platformRoleController';
import validate from '../middlewares/validate';
import { authenticate, authorizePlatformPermission, authorizeSuperAdmin } from '../middlewares/auth';
import {
  roleIdParamValidation,
  createRoleValidation,
  updateRoleValidation,
} from '../validations/roleValidation';

const router = express.Router();

router.use(authenticate, authorizePlatformPermission('platform.roles.manage'));

router.get('/permissions', platformRoleController.listPlatformPermissions);
router.get('/', platformRoleController.listPlatformRoles);
router.get('/:id', validate(roleIdParamValidation), platformRoleController.getPlatformRole);
// Platform role definition and permission management from operational routes is
// restricted to active Super Admins per RBAC-FOUNDATION-RULES v1.2 §5.1.
router.post('/', authorizeSuperAdmin, validate(createRoleValidation), platformRoleController.createPlatformRole);
router.put('/:id', authorizeSuperAdmin, validate(updateRoleValidation), platformRoleController.updatePlatformRole);

export default router;
