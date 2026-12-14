import type { AppRequest, AppResponse } from '../types/http';
import catchAsync from '../utils/catchAsync';
import * as tenantRoleTemplateService from '../services/tenantRoleTemplateService';
import * as roleService from '../services/roleService';

const listTemplates = catchAsync(async (_req: AppRequest, res: AppResponse) => {
  const data = await tenantRoleTemplateService.listAdminRoleTemplates();
  res.status(200).json({ success: true, data });
});

const listTenantPermissions = catchAsync(async (_req: AppRequest, res: AppResponse) => {
  const data = await roleService.listPermissions();
  res.status(200).json({ success: true, data });
});

const createTemplate = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const data = await tenantRoleTemplateService.createRoleTemplate(req.body, req.user!.id);
  res.status(201).json({ success: true, message: 'تم إنشاء قالب الدور المعياري بنجاح', data });
});

const updateTemplate = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const data = await tenantRoleTemplateService.updateRoleTemplate(req.params.key, req.body, req.user!.id, {
    requireApproval: true,
    approvalRequestId: req.body?.approvalRequestId,
    sessionId: req.sessionId,
  });
  res.status(200).json({ success: true, message: 'تم تحديث قالب الدور المعياري بنجاح', data });
});

const publishTemplate = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const data = await tenantRoleTemplateService.publishRoleTemplate(req.params.key, req.body ?? {}, req.user!.id);
  res.status(200).json({ success: true, message: 'تم نشر قالب الدور المعياري للمؤسسات بنجاح', data });
});

const archiveTemplate = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const data = await tenantRoleTemplateService.archiveRoleTemplate(req.params.key, req.user!.id);
  res.status(200).json({ success: true, message: 'تم أرشفة قالب الدور المعياري بنجاح', data });
});

export {
  listTemplates,
  listTenantPermissions,
  createTemplate,
  updateTemplate,
  publishTemplate,
  archiveTemplate,
};
