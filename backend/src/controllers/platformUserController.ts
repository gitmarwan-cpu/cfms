import type { AppRequest, AppResponse } from '../types/http';

import catchAsync from '../utils/catchAsync';
import * as platformUserService from '../services/platformUserService';
import * as platformMembershipService from '../services/platformMembershipService';
import * as platformMembershipDiscoveryService from '../services/platformMembershipDiscoveryService';
import * as roleService from '../services/roleService';
import * as mfaService from '../services/mfaService';
const listUsers = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await platformUserService.listUsers({
    page: req.query.page,
    limit: req.query.limit,
    search: req.query.search,
    isActive: req.query.isActive,
  });
  res.status(200).json({ success: true, ...result });
});

const listMembershipUserOptions = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await platformUserService.listMembershipUserOptions({
    page: req.query.page,
    limit: req.query.limit,
    search: req.query.search,
  });
  res.status(200).json({ success: true, ...result });
});

const listAssignablePlatformRoles = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const data = await roleService.listAssignablePlatformRoles(req.user!.id);
  res.status(200).json({ success: true, data });
});

const getUserById = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const includeMembershipDetails = req.user?.platformPermissions?.includes('platform.memberships.manage') ?? false;
  const includeTenantRoleAssignments = req.user?.platformPermissions?.includes('platform.users.view_tenant_roles') ?? false;
  res.status(200).json({
    success: true,
    data: await platformUserService.getUserById(req.params.userId, {
      includeMembershipDetails,
      includeTenantRoleAssignments,
      includePlatformRoles: true,
    }),
  });
});

const createUser = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const user = await platformUserService.createUser(req.body, req.user!.id);
  res.status(201).json({ success: true, message: 'تم إنشاء المستخدم بنجاح', data: user });
});

const provisionPlatformUser = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const provisionedUser = await platformUserService.provisionPlatformUser(req.body, req.user!.id);
  res.status(201).json({ success: true, message: 'تم توفير مستخدم المنصة بنجاح', data: provisionedUser });
});

const provisionSecondarySuperAdmin = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const provisionedUser = await platformUserService.provisionSecondarySuperAdmin(req.body, req.user!.id, {
    sessionId: req.sessionId,
  });
  res.status(201).json({
    success: true,
    message: 'تم إنشاء حساب المدير الأعلى الثاني وتوثيقه في سجل التدقيق بنجاح',
    data: provisionedUser,
  });
});

const deactivateUser = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const user = await platformUserService.deactivateUser(req.params.userId, req.user!.id);
  res.status(200).json({ success: true, message: 'تم إلغاء تفعيل المستخدم بنجاح', data: user });
});

const activateUser = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const user = await platformUserService.activateUser(req.params.userId, req.user!.id);
  res.status(200).json({ success: true, message: 'تم تفعيل المستخدم بنجاح', data: user });
});

const assignPlatformRole = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const assignment = await platformUserService.assignPlatformRole(
    req.params.userId,
    req.body.roleId,
    req.user!.id,
    { requireApproval: true, approvalRequestId: req.body?.approvalRequestId, sessionId: req.sessionId }
  );
  res.status(201).json({ success: true, message: 'تم إسناد دور المنصة بنجاح', data: assignment });
});

const revokePlatformRole = catchAsync(async (req: AppRequest, res: AppResponse) => {
  await platformUserService.revokePlatformRole(
    req.params.userId,
    req.params.roleId,
    req.user!.id,
    { requireApproval: true, approvalRequestId: req.body?.approvalRequestId ?? req.query?.approvalRequestId, sessionId: req.sessionId }
  );
  res.status(200).json({ success: true, message: 'تم إلغاء دور المنصة بنجاح' });
});

const listTenantMemberships = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await platformMembershipDiscoveryService.listTenantMemberships(req.params.organizationId, {
    page: req.query.page,
    limit: req.query.limit,
    search: req.query.search,
  }, {
    includeTenantRoleAssignments: req.user?.platformPermissions?.includes('platform.users.view_tenant_roles') ?? false,
  });
  res.status(200).json({ success: true, ...result });
});

const listTenantRoles = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const data = await platformMembershipDiscoveryService.listTenantRoles(req.params.organizationId);
  res.status(200).json({ success: true, data });
});

const listTenantOrganizationNodes = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const data = await platformMembershipDiscoveryService.listTenantOrganizationNodes(req.params.organizationId);
  res.status(200).json({ success: true, data });
});

const addMembership = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const membership = await platformMembershipService.addMembership(req.params.organizationId, req.params.userId, req.user!.id);
  res.status(201).json({ success: true, message: 'تمت إضافة العضوية بنجاح', data: membership });
});

const removeMembership = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const membership = await platformMembershipService.removeMembership(req.params.organizationId, req.params.userId, req.user!.id);
  res.status(200).json({ success: true, message: 'تم إلغاء العضوية بنجاح', data: membership });
});

const setPrimaryMembership = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const membership = await platformMembershipService.setPrimaryMembership(req.params.organizationId, req.params.userId, req.user!.id);
  res.status(200).json({ success: true, message: 'تم تعيين العضوية الأساسية بنجاح', data: membership });
});

const assignRole = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const role = await platformMembershipService.assignRole(
    req.params.organizationId,
    req.params.userId,
    { roleId: req.body.roleId, organizationNodeId: req.body.organizationNodeId },
    req.user!.id
  );
  res.status(201).json({ success: true, message: 'تم إسناد الدور بنجاح', data: role });
});

const changeRole = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const role = await platformMembershipService.changeRole(
    req.params.organizationId,
    req.params.userId,
    req.params.userRoleId,
    { roleId: req.body.roleId, organizationNodeId: req.body.organizationNodeId },
    req.user!.id
  );
  res.status(200).json({ success: true, message: 'تم تغيير الدور بنجاح', data: role });
});

const updateUser = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const user = await platformUserService.updateUser(req.params.userId, req.body, req.user!.id);
  res.status(200).json({ success: true, message: 'تم تحديث بيانات المستخدم بنجاح', data: user });
});

const updateSuperAdminStatus = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const user = await platformUserService.updateSuperAdminStatus(
    req.params.userId,
    req.body.isSuperAdmin,
    req.user!.id,
    { requireApproval: true, approvalRequestId: req.body?.approvalRequestId, sessionId: req.sessionId }
  );
  res.status(200).json({
    success: true,
    message: req.body.isSuperAdmin
      ? 'تم منح صفة المدير الأعلى للمنصة بنجاح'
      : 'تم إلغاء صفة المدير الأعلى للمنصة بنجاح',
    data: user,
  });
});

const resetUserMfa = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await mfaService.adminResetUserMfa(req.params.userId, req.user!.id, {
    reason: req.body?.reason,
    approvalRequestId: req.body?.approvalRequestId,
    sessionId: req.sessionId,
  });
  res.status(200).json({
    success: true,
    message: 'تمت إعادة تعيين المصادقة متعددة العوامل وإبطال جميع الجلسات بنجاح',
    data: result,
  });
});

export {
  listUsers,
  listMembershipUserOptions,
  listAssignablePlatformRoles,
  getUserById,
  createUser,
  provisionPlatformUser,
  provisionSecondarySuperAdmin,
  updateUser,
  updateSuperAdminStatus,
  resetUserMfa,
  deactivateUser,
  activateUser,
  assignPlatformRole,
  revokePlatformRole,
  listTenantMemberships,
  listTenantRoles,
  listTenantOrganizationNodes,
  addMembership,
  removeMembership,
  setPrimaryMembership,
  assignRole,
  changeRole,
};
