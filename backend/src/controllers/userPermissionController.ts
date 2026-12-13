import type { AppRequest, AppResponse } from '../types/http';
import catchAsync from '../utils/catchAsync';
import * as userPermissionService from '../services/userPermissionService';

export const list = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const data = await userPermissionService.listUserPermissionOverrides(req.organizationId!, req.params.userId);
  res.status(200).json({ success: true, data });
});

export const set = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const data = await userPermissionService.setUserPermissionOverride(
    req.organizationId!,
    req.params.userId,
    req.body,
    req.user!.id,
    req.user!.permissions ?? [],
    req.user!.permissionDenials ?? []
  );
  res.status(201).json({ success: true, data, message: 'تم تحديث الصلاحية الفردية' });
});

export const revoke = catchAsync(async (req: AppRequest, res: AppResponse) => {
  await userPermissionService.revokeUserPermissionOverride(
    req.organizationId!,
    req.params.overrideId,
    req.user!.id,
    req.user!.permissions ?? [],
    req.user!.permissionDenials ?? []
  );
  res.status(200).json({ success: true, message: 'تم إلغاء الصلاحية الفردية' });
});
