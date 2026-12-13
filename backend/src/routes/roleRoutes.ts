import express from 'express';
import * as roleController from '../controllers/roleController';
import validate from '../middlewares/validate';
import { authenticate, authorizeAnyPermission, authorizePermission } from '../middlewares/auth';
import { resolveAuthenticatedTenant } from '../middlewares/tenant';
import { roleIdParamValidation, createRoleValidation, updateRoleValidation, applyRoleTemplateValidation } from '../validations/roleValidation';

const router = express.Router();
router.use(authenticate, resolveAuthenticatedTenant);
router.get('/permissions', authorizePermission('roles.view'), roleController.listPermissions);
router.get('/templates', authorizePermission('roles.view'), roleController.listRoleTemplates);
router.post('/templates/:key/apply', authorizeAnyPermission('roles.create', 'roles.manage'), validate(applyRoleTemplateValidation), roleController.applyRoleTemplate);
router.get('/', authorizePermission('roles.view'), roleController.listRoles);
router.get('/:id', authorizePermission('roles.view'), validate(roleIdParamValidation), roleController.getRole);
router.post('/', authorizeAnyPermission('roles.create', 'roles.manage'), validate(createRoleValidation), roleController.createRole);
router.put('/:id', authorizeAnyPermission('roles.update', 'roles.manage'), validate(updateRoleValidation), roleController.updateRole);
router.delete('/:id', authorizeAnyPermission('roles.delete', 'roles.manage'), validate(roleIdParamValidation), roleController.deleteRole);

export default router;
