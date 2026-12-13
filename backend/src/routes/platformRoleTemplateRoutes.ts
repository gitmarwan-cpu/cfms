import express from 'express';
import * as platformRoleTemplateController from '../controllers/platformRoleTemplateController';
import { authenticate, authorizeSuperAdmin } from '../middlewares/auth';

const router = express.Router();

router.use(authenticate, authorizeSuperAdmin);

router.get('/', platformRoleTemplateController.listTemplates);
router.get('/tenant-permissions', platformRoleTemplateController.listTenantPermissions);
router.post('/', platformRoleTemplateController.createTemplate);
router.put('/:key', platformRoleTemplateController.updateTemplate);
router.post('/:key/publish', platformRoleTemplateController.publishTemplate);
router.post('/:key/archive', platformRoleTemplateController.archiveTemplate);

export default router;
