'use strict';

jest.mock('../src/prisma/client', () => ({ __esModule: true, default: {} }));

const {
  isComplaintReopening,
  assertReopeningReason,
  hasNodePermission,
  assertComplaintOperationalAuthority,
} = require('../src/services/complaintService.ts');
const { slaStatusForStatusChange } = require('../src/services/slaService.ts');

describe('complaint lifecycle policy without a database', () => {
  it('allows reopening only from terminal resolved/closed states', () => {
    expect(isComplaintReopening('resolved', 'in_review')).toBe(true);
    expect(isComplaintReopening('closed', 'in_review')).toBe(true);
    expect(isComplaintReopening('new', 'in_review')).toBe(false);
    expect(isComplaintReopening('in_review', 'in_review')).toBe(false);
    expect(isComplaintReopening('rejected', 'in_review')).toBe(false);
  });

  it('requires a trimmed reopening reason only for reopening transitions', () => {
    expect(() => assertReopeningReason('resolved', 'in_review', null)).toThrow(/سبب إعادة الفتح/);
    expect(() => assertReopeningReason('closed', 'in_review', '   ')).toThrow(/سبب إعادة الفتح/);
    expect(() => assertReopeningReason('closed', 'in_review', 'معلومات جديدة')).not.toThrow();
    expect(() => assertReopeningReason('new', 'in_review', null)).not.toThrow();
  });

  it('enforces tenant-wide versus assigned-node operational scope', () => {
    const nodeGrant = { userId: 10, tenantId: 7, grants: [{ code: 'complaints.assign', orgUnitId: 3 }] };
    const tenantGrant = { userId: 11, tenantId: 7, grants: [{ code: 'complaints.assign', orgUnitId: null }] };

    expect(hasNodePermission(nodeGrant, 'complaints.assign', 3)).toBe(true);
    expect(hasNodePermission(nodeGrant, 'complaints.assign', 4)).toBe(false);
    expect(hasNodePermission(nodeGrant, 'complaints.assign', null)).toBe(false);
    expect(hasNodePermission(tenantGrant, 'complaints.assign', 4)).toBe(true);
    expect(() => assertComplaintOperationalAuthority({ id: 42, assigned_to_organization_id: 4 }, nodeGrant)).toThrow(/الطلب غير موجود/);
    expect(() => assertComplaintOperationalAuthority({ id: 42, assigned_to_organization_id: 4 }, tenantGrant)).not.toThrow();
  });

  it('preserves first-response history and the original deadline when reopening', () => {
    const dueAt = new Date('2026-01-01T00:00:00Z');
    const firstRespondedAt = new Date('2025-12-30T00:00:00Z');
    const patch = slaStatusForStatusChange({
      previousStatus: 'closed',
      nextStatus: 'in_review',
      slaDueAt: dueAt,
      slaFirstRespondedAt: firstRespondedAt,
      now: new Date('2026-01-02T00:00:00Z'),
    });

    expect(patch).toEqual({
      sla_first_responded_at: firstRespondedAt,
      sla_status: 'overdue',
    });
  });
});
