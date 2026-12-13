import type { AppRequest, AppResponse } from '../types/http';
import catchAsync from '../utils/catchAsync';
import * as sessionService from '../services/sessionService';

export const list = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await sessionService.listUserSessions(req.organizationId!, req.params.userId, req.query);
  res.status(200).json({ success: true, ...result });
});

export const revoke = catchAsync(async (req: AppRequest, res: AppResponse) => {
  await sessionService.revokeUserSession(req.organizationId!, req.params.userId, req.params.sessionId, req.user!.id);
  res.status(200).json({ success: true, message: 'تم إلغاء الجلسة' });
});

export const revokeAll = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const data = await sessionService.revokeAllUserSessions(req.organizationId!, req.params.userId, req.user!.id);
  res.status(200).json({ success: true, data, message: 'تم إلغاء جميع الجلسات' });
});
