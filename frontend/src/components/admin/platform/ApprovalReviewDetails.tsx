import { StatusBadge, type StatusTone } from '../../ui/StatusBadge';
import type {
  ApprovalReviewSummary,
  ReviewFieldChange,
  ReviewPermissionItem,
} from '../../../api/platformApi';

interface ApprovalReviewDetailsProps {
  reviewSummary?: ApprovalReviewSummary | null;
  fallbackSummary?: string | null;
  isSuperAdmin: boolean;
}

const FIELD_STATUS_META: Record<
  ReviewFieldChange['status'],
  { labelAr: string; labelEn: string; tone: StatusTone }
> = {
  changed: { labelAr: 'تعديل', labelEn: 'Changed', tone: 'warning' },
  added: { labelAr: 'جديد', labelEn: 'Added', tone: 'success' },
  removed: { labelAr: 'محذوف', labelEn: 'Removed', tone: 'danger' },
  unchanged: { labelAr: 'دون تغيير', labelEn: 'Unchanged', tone: 'neutral' },
  omitted: { labelAr: 'غير مقدّم (اختياري)', labelEn: 'Not provided', tone: 'neutral' },
  info: { labelAr: 'مرجع', labelEn: 'Info', tone: 'info' },
};

const OPERATION_MODE_LABELS: Record<ApprovalReviewSummary['operationMode'], string> = {
  update: 'تعديل ومقارنة الفروقات · Update & Diff',
  create: 'إنشاء جديد والأثر المتوقع · Create & Impact',
  state_change: 'تغيير حالة تشغيلية · State Transition',
  action: 'إجراء إداري حساس · Administrative Action',
};

function PermissionChipList({
  items,
  tone,
  title,
}: {
  items: ReviewPermissionItem[];
  tone: StatusTone;
  title: string;
}) {
  if (items.length === 0) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
        <StatusBadge tone={tone}>{items.length}</StatusBadge>
        <strong style={{ fontSize: '0.88rem' }}>{title}</strong>
      </div>
      <div
        style={{
          display: 'grid',
          gap: '6px',
          maxHeight: '170px',
          overflowY: 'auto',
          padding: '8px',
          borderRadius: '6px',
          border: '1px solid var(--color-border)',
          background: 'var(--color-surface-muted, #f8fafc)',
        }}
      >
        {items.map((perm) => (
          <div
            key={`${perm.id}-${perm.code}`}
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '8px',
              fontSize: '0.85rem',
            }}
          >
            <div>
              <span>{perm.descriptionAr || perm.code}</span>
              <span className="admin-muted" style={{ fontSize: '11px', marginInlineStart: '6px' }}>
                ({perm.module})
              </span>
            </div>
            <code dir="ltr" style={{ fontSize: '12px' }}>
              {perm.code}
            </code>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function ApprovalReviewDetails({
  reviewSummary,
  fallbackSummary,
  isSuperAdmin,
}: ApprovalReviewDetailsProps) {
  if (!isSuperAdmin) {
    return (
      <div
        style={{
          padding: '10px 12px',
          borderRadius: '6px',
          border: '1px solid var(--color-border)',
          background: 'var(--color-surface-muted, #f8fafc)',
        }}
      >
        <p className="admin-muted" style={{ margin: 0 }}>
          تفاصيل الحمولة الحساسة والتغييرات التفصيلية محصورة بحساب المدير الأعلى للمنصة (Super Admin).
        </p>
      </div>
    );
  }

  if (!reviewSummary) {
    return (
      <div
        style={{
          padding: '10px 12px',
          borderRadius: '6px',
          border: '1px solid var(--color-border)',
          background: 'var(--color-surface-muted, #f8fafc)',
        }}
      >
        <p style={{ margin: 0 }}>
          {fallbackSummary || 'لا توجد تفاصيل إضافية متاحة لهذا الطلب.'}
        </p>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      {/* Target & Expected Impact */}
      <div
        style={{
          padding: '12px',
          borderRadius: '8px',
          border: '1px solid var(--color-border)',
          background: 'var(--color-surface-muted, #f8fafc)',
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <div style={{ fontWeight: 700 }}>{reviewSummary.actionTitleAr}</div>
            <div className="admin-muted" dir="ltr" style={{ fontSize: '12px' }}>
              {reviewSummary.actionTitleEn}
            </div>
          </div>
          <StatusBadge tone="info">{OPERATION_MODE_LABELS[reviewSummary.operationMode]}</StatusBadge>
        </div>

        <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: '8px' }}>
          <div style={{ fontSize: '0.88rem' }}>
            <strong>الكيان المستهدف:</strong> {reviewSummary.targetSummary.titleAr}
            {reviewSummary.targetSummary.titleEn !== reviewSummary.targetSummary.titleAr && (
              <span className="admin-muted" dir="ltr" style={{ marginInlineStart: '6px', fontSize: '12px' }}>
                ({reviewSummary.targetSummary.titleEn})
              </span>
            )}
          </div>
          {reviewSummary.targetSummary.subtitle && (
            <div className="admin-muted" style={{ fontSize: '12px', marginTop: '2px' }}>
              {reviewSummary.targetSummary.subtitle}
            </div>
          )}
          {reviewSummary.targetSummary.currentStatusLabelAr && (
            <div style={{ fontSize: '12px', marginTop: '4px' }}>
              <strong>الوضع الحالي قبل التنفيذ:</strong> {reviewSummary.targetSummary.currentStatusLabelAr}
              {reviewSummary.targetSummary.currentStatusLabelEn && (
                <span className="admin-muted" dir="ltr" style={{ marginInlineStart: '6px' }}>
                  ({reviewSummary.targetSummary.currentStatusLabelEn})
                </span>
              )}
            </div>
          )}
        </div>

        <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: '8px', fontSize: '0.86rem' }}>
          <div>
            <strong>الأثر المتوقع:</strong> {reviewSummary.expectedImpactAr}
          </div>
          <div className="admin-muted" dir="ltr" style={{ fontSize: '12px', marginTop: '2px' }}>
            {reviewSummary.expectedImpactEn}
          </div>
        </div>
      </div>

      {/* Field Diffs */}
      {reviewSummary.fieldChanges.length > 0 && (
        <div>
          <span className="admin-detail-label">مقارنة الحقول (القيم السابقة والمقترحة) · Field Comparison</span>
          <div className="admin-table-wrap" style={{ marginTop: '6px' }}>
            <table className="admin-table">
              <thead>
                <tr>
                  <th>الحقل / Field</th>
                  <th>القيمة السابقة / Previous</th>
                  <th>القيمة الجديدة / New</th>
                  <th>الحالة / Status</th>
                </tr>
              </thead>
              <tbody>
                {reviewSummary.fieldChanges.map((field) => {
                  const meta = FIELD_STATUS_META[field.status];
                  return (
                    <tr key={field.key}>
                      <td>
                        <strong>{field.labelAr}</strong>
                        <div className="admin-muted" dir="ltr" style={{ fontSize: '11px' }}>
                          {field.labelEn}
                        </div>
                      </td>
                      <td dir={field.dir}>
                        {field.previousValue !== null && field.previousValue !== '' ? (
                          field.previousValue
                        ) : (
                          <span className="admin-muted">غير محدد / None</span>
                        )}
                      </td>
                      <td dir={field.dir}>
                        {field.status === 'omitted' ? (
                          <span className="admin-muted">لم يُعدّل (غير مقدّم في الطلب)</span>
                        ) : field.newValue !== null && field.newValue !== '' ? (
                          <strong>{field.newValue}</strong>
                        ) : (
                          <span className="admin-muted">فارغ / Cleared</span>
                        )}
                      </td>
                      <td>
                        <StatusBadge tone={meta.tone}>
                          {meta.labelAr}
                        </StatusBadge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Policy & Scope Explanations */}
      {reviewSummary.policyChanges.length > 0 && (
        <div>
          <span className="admin-detail-label">السياسات والنطاقات · Policies & Scopes</span>
          <div style={{ display: 'grid', gap: '8px', marginTop: '6px' }}>
            {reviewSummary.policyChanges.map((policy) => (
              <div
                key={policy.key}
                style={{
                  padding: '10px',
                  borderRadius: '6px',
                  border: '1px solid var(--color-border)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '4px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
                  <span>
                    <strong>{policy.labelAr}</strong>{' '}
                    <span className="admin-muted" dir="ltr" style={{ fontSize: '12px' }}>
                      ({policy.labelEn})
                    </span>
                  </span>
                  <StatusBadge tone={policy.changed ? 'warning' : 'neutral'}>
                    {policy.omitted
                      ? 'غير مقدّم (يبقى كما هو)'
                      : policy.changed
                        ? 'سياسة معدّلة'
                        : 'دون تغيير'}
                  </StatusBadge>
                </div>
                <div style={{ fontSize: '0.86rem' }}>
                  <span>السابق: </span>
                  {policy.previousLabelAr ? (
                    <>
                      <strong>{policy.previousLabelAr}</strong>{' '}
                      <code dir="ltr" style={{ fontSize: '11px' }}>{policy.previousCode}</code>
                    </>
                  ) : (
                    <span className="admin-muted">غير محدد</span>
                  )}
                  <span style={{ margin: '0 8px' }}>←</span>
                  <span>الجديد: </span>
                  {policy.omitted ? (
                    <span className="admin-muted">لم يُعدّل في هذا الطلب</span>
                  ) : policy.newLabelAr ? (
                    <>
                      <strong>{policy.newLabelAr}</strong>{' '}
                      <code dir="ltr" style={{ fontSize: '11px' }}>{policy.newCode}</code>
                    </>
                  ) : (
                    <span className="admin-muted">غير محدد</span>
                  )}
                </div>
                <div className="admin-muted" style={{ fontSize: '12px' }}>
                  {policy.explanationAr}
                </div>
                <div className="admin-muted" dir="ltr" style={{ fontSize: '11px' }}>
                  {policy.explanationEn}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Permissions Diff */}
      {reviewSummary.permissionDiff && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <span className="admin-detail-label">الصلاحيات المشمولة · Permissions Diff</span>
          {reviewSummary.permissionDiff.omitted ? (
            <p className="admin-muted" style={{ margin: 0 }}>
              لم يُقدّم تعديل على قائمة الصلاحيات في هذا الطلب؛ تبقى الصلاحيات الحالية ({reviewSummary.permissionDiff.unchanged.length}) دون تغيير.
            </p>
          ) : (
            <>
              <PermissionChipList
                items={reviewSummary.permissionDiff.added}
                tone="success"
                title="صلاحيات مضافة / Added Permissions"
              />
              <PermissionChipList
                items={reviewSummary.permissionDiff.removed}
                tone="danger"
                title="صلاحيات مسحوبة / Removed Permissions"
              />
              <PermissionChipList
                items={reviewSummary.permissionDiff.unchanged}
                tone="neutral"
                title="صلاحيات باقية دون تغيير / Unchanged Permissions"
              />
              {reviewSummary.permissionDiff.added.length === 0
                && reviewSummary.permissionDiff.removed.length === 0
                && reviewSummary.permissionDiff.unchanged.length === 0 && (
                  <p className="admin-muted" style={{ margin: 0 }}>
                    القائمة الجديدة لا تتضمن أي صلاحيات.
                  </p>
                )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
