import type { AppRequest, AppResponse } from '../types/http';

import catchAsync from '../utils/catchAsync';
import * as slaService from '../services/slaService';
import * as complaintService from '../services/complaintService';

const listSlaRules = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const actorScope = complaintService.resolveComplaintActorScope(req.organizationId!, req.user);
  res.status(200).json({ success: true, data: await slaService.listSlaRules(req.organizationId, actorScope) });
});

const createSlaRule = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const actorScope = complaintService.resolveComplaintActorScope(req.organizationId!, req.user);
  const rule = await slaService.createSlaRule(req.organizationId, req.body, req.user!.id, actorScope);
  res.status(201).json({ success: true, message: 'تم إنشاء قاعدة مهلة المعالجة', data: rule });
});

const updateSlaRule = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const actorScope = complaintService.resolveComplaintActorScope(req.organizationId!, req.user);
  const rule = await slaService.updateSlaRule(req.organizationId, req.params.id, req.body, req.user!.id, actorScope);
  res.status(200).json({ success: true, message: 'تم تحديث قاعدة مهلة المعالجة', data: rule });
});

const getEscalationPolicy = catchAsync(async (req: AppRequest, res: AppResponse) => {
  res.status(200).json({ success: true, data: await slaService.getSlaEscalationPolicy(req.organizationId!) });
});

const updateEscalationPolicy = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const actorScope = complaintService.resolveComplaintActorScope(req.organizationId!, req.user);
  const policyValue = Object.prototype.hasOwnProperty.call(req.body ?? {}, 'slaEscalation')
    ? req.body.slaEscalation
    : req.body;
  const updated = await slaService.updateSlaEscalationPolicy(
    req.organizationId!,
    policyValue,
    req.user!.id,
    actorScope
  );
  res.status(200).json({ success: true, message: 'تم تحديث إعدادات التصعيد', data: updated });
});

const evaluateSla = catchAsync(async (req: AppRequest, res: AppResponse) => {
  const result = await slaService.evaluateOrganizationSla(req.organizationId, { actorUserId: req.user!.id });
  res.status(200).json({ success: true, message: 'تم تقييم مهلة المعالجة', data: result });
});

export {
  listSlaRules,
  createSlaRule,
  updateSlaRule,
  getEscalationPolicy,
  updateEscalationPolicy,
  evaluateSla,
};
