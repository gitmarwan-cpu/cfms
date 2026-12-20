import type { Response } from 'express';
import type { AppNext, AppRequest, AppResponse } from '../types/http';
import catchAsync from '../utils/catchAsync';
import ApiError from '../utils/ApiError';
import * as organizationService from '../services/organizationService';
import * as complaintService from '../services/complaintService';
const getOwnSettings = catchAsync(async (req: AppRequest, res: AppResponse) => res.status(200).json({ success: true, data: await organizationService.getOwnOrganization(req.organizationId!) }));
const updateSettings = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const actorScope = req.user ? complaintService.resolveComplaintActorScope(req.organizationId!, req.user) : undefined;
  res.status(200).json({ success: true, message: 'تم تحديث إعدادات المؤسسة', data: await organizationService.updateOrganization(req.organizationId!, req.body, req.user?.id, actorScope) });
});

const sendLogoFile = (
  res: Response,
  next: AppNext,
  logo: Awaited<ReturnType<typeof organizationService.getOrganizationLogoFile>>,
  cacheControl: string
): void => {
  if (!logo) {
    next(new ApiError(404, 'لا يوجد شعار مرفوع لهذه المؤسسة'));
    return;
  }
  res.setHeader('Content-Type', logo.metadata.mimeType);
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', cacheControl);
  res.sendFile(logo.filePath, (error) => {
    if (error && !res.headersSent) next(new ApiError(404, 'ملف الشعار غير موجود'));
  });
};

const getLogo = catchAsync(async (req: AppRequest, res: Response, next: AppNext) => {
  const logo = await organizationService.getOrganizationLogoFile(req.organizationId!);
  sendLogoFile(res, next, logo, 'private, max-age=300');
});

const getPublicLogo = catchAsync(async (req: AppRequest, res: Response, next: AppNext) => {
  const logo = await organizationService.getOrganizationLogoFile(req.organizationId!);
  sendLogoFile(res, next, logo, 'public, max-age=300');
});

const uploadLogo = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await organizationService.uploadOrganizationLogo(
    req.organizationId!,
    req.file,
    req.user!.id
  );
  res.status(200).json({ success: true, message: 'تم حفظ شعار المؤسسة بنجاح', data: result });
});

const deleteLogo = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await organizationService.deleteOrganizationLogo(req.organizationId!, req.user!.id);
  res.status(200).json({ success: true, message: 'تم حذف شعار المؤسسة بنجاح', data: result });
});

const listNodes = catchAsync(async (req: AppRequest, res: AppResponse) =>
  res.status(200).json({ success: true, data: await organizationService.listOrganizationNodes(req.organizationId!) })
);

const createNode = catchAsync(async (req: AppRequest, res: AppResponse) =>
  res.status(201).json({
    success: true,
    message: 'تم إنشاء الوحدة التنظيمية بنجاح',
    data: await organizationService.createOrganizationNode(req.organizationId!, req.body, req.user?.id),
  })
);

const updateNode = catchAsync(async (req: AppRequest, res: AppResponse) =>
  res.status(200).json({
    success: true,
    message: 'تم تحديث الوحدة التنظيمية بنجاح',
    data: await organizationService.updateOrganizationNode(req.organizationId!, req.params.id, req.body, req.user?.id),
  })
);

const deactivateNode = catchAsync(async (req: AppRequest, res: AppResponse) =>
  res.status(200).json({
    success: true,
    message: 'تم تعطيل الوحدة التنظيمية بنجاح',
    data: await organizationService.deactivateOrganizationNode(req.organizationId!, req.params.id, req.user?.id),
  })
);

const activateNode = catchAsync(async (req: AppRequest, res: AppResponse) =>
  res.status(200).json({
    success: true,
    message: 'تم تفعيل الوحدة التنظيمية بنجاح',
    data: await organizationService.reactivateOrganizationNode(req.organizationId!, req.params.id, req.user?.id),
  })
);

const getDashboardSummary = catchAsync(async (req: AppRequest, res: AppResponse) =>
  res.status(200).json({
    success: true,
    data: await organizationService.getTenantDashboardSummary(req.organizationId!, req.user?.permissions ?? []),
  })
);

export { getOwnSettings, updateSettings, getLogo, getPublicLogo, uploadLogo, deleteLogo, listNodes, createNode, updateNode, deactivateNode, activateNode, getDashboardSummary };
