import type { AppRequest, AppResponse } from '../types/http';
import catchAsync from '../utils/catchAsync';
import * as roleService from '../services/roleService';
const listRoles = catchAsync(async (req: AppRequest, res: AppResponse) => res.status(200).json({ success: true, data: await roleService.listRoles(req.organizationId!) }));
const getRole = catchAsync(async (req: AppRequest, res: AppResponse) => res.status(200).json({ success: true, data: await roleService.getRoleById(req.organizationId!, req.params.id) }));
const createRole = catchAsync(async (req: AppRequest, res: AppResponse) => res.status(201).json({ success: true, message: 'تم إنشاء الدور بنجاح', data: await roleService.createRole(req.organizationId!, req.body, req.user?.id, req.user?.permissions, req.user?.permissionDenials) }));
const updateRole = catchAsync(async (req: AppRequest, res: AppResponse) => res.status(200).json({ success: true, message: 'تم تحديث الدور بنجاح', data: await roleService.updateRole(req.organizationId!, req.params.id, req.body, req.user?.id, req.user?.permissions, req.user?.permissionDenials) }));
const deleteRole = catchAsync(async (req: AppRequest, res: AppResponse) => { await roleService.deleteRole(req.organizationId!, req.params.id, req.user?.id, req.user?.permissions, req.user?.permissionDenials); res.status(200).json({ success: true, message: 'تم حذف الدور بنجاح' }); });
const listPermissions = catchAsync(async (req: AppRequest, res: AppResponse) => res.status(200).json({ success: true, data: await roleService.listPermissions() }));
const listRoleTemplates = catchAsync(async (req: AppRequest, res: AppResponse) => res.status(200).json({ success: true, data: await roleService.listTenantRoleTemplates(req.organizationId) }));
const applyRoleTemplate = catchAsync(async (req: AppRequest, res: AppResponse) => res.status(201).json({ success: true, message: 'تم اعتماد قالب الدور وإنشاء الدور المخصص بنجاح', data: await roleService.applyRoleTemplateToTenant(req.organizationId!, req.params.key, req.body, req.user?.id, req.user?.permissions, req.user?.permissionDenials) }));

export { listRoles, getRole, createRole, updateRole, deleteRole, listPermissions, listRoleTemplates, applyRoleTemplate };
