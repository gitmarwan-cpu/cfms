import { useState } from 'react';
import { ChevronDown, ChevronUp, Info, MinusCircle, PlusCircle } from 'lucide-react';
import { StatusBadge, type StatusTone } from '../../ui/StatusBadge';
import type {
  ApprovalReviewSummary,
  ReviewFieldChange,
  ReviewPermissionItem,
  ReviewPolicyItem,
} from '../../../api/platformApi';
import {
  EXECUTABLE_APPROVAL_ACTIONS,
  resolveReviewActionState,
  type ReviewActionVisibility,
} from './approvalReviewActions';

export {
  EXECUTABLE_APPROVAL_ACTIONS,
  resolveReviewActionState,
  type ReviewActionVisibility,
};

export type ReviewLocale = 'ar' | 'en';

interface ApprovalReviewDetailsProps {
  reviewSummary?: ApprovalReviewSummary | null;
  fallbackSummary?: string | null;
  requesterReason?: string | null;
  isSuperAdmin: boolean;
  locale?: ReviewLocale;
}

export const detectReviewLocale = (): ReviewLocale => {
  if (typeof document !== 'undefined') {
    const lang = (document.documentElement.lang || '').toLowerCase();
    if (lang.startsWith('en')) return 'en';
  }
  return 'ar';
};

const humanizePermissionCodeEn = (code: string): string =>
  code
    .split('.')
    .map((segment) =>
      segment
        .split('_')
        .map((word) => (word ? word.charAt(0).toUpperCase() + word.slice(1) : ''))
        .join(' ')
    )
    .join(' · ');

const TEXT = {
  ar: {
    rbacNotice: 'عرض تفاصيل العملية محصور بحساب المدير الأعلى للمنصة.',
    fallbackEmpty: 'لا توجد تفاصيل إضافية متاحة لهذا الطلب.',
    targetLabel: 'الجهة / العنصر المعني',
    currentState: 'الوضع الحالي',
    summaryHeading: 'ملخص القرار',
    impactHeading: 'الأثر التشغيلي والأمني',
    reasonHeading: 'سبب مقدم الطلب',
    changesHeading: 'التغييرات المطلوبة',
    noDirectChanges: 'لا توجد تعديلات حقلية مباشرة؛ راجع الأثر والسياسات أدناه.',
    policiesHeading: 'تغييرات السياسات والنطاق',
    policyMore: 'شرح السياسة',
    permissionsHeading: 'التعديل على الصلاحيات',
    permissionsAdded: 'صلاحيات ستُضاف',
    permissionsRemoved: 'صلاحيات ستُسحب',
    permissionsOmittedNote: (count: number) =>
      `لم يشمل الطلب تعديلاً على الصلاحيات؛ تبقى الصلاحيات الحالية (${count}) كما هي.`,
    permissionsEmptyNote: 'القائمة المقترحة لا تتضمن أي صلاحيات.',
    permissionsUnchangedOnlyNote: (count: number) =>
      `لم يطرأ تغيير على قائمة الصلاحيات الحالية (${count}).`,
    secondaryToggle: (count: number) => `عناصر دون تغيير أو غير مقدّمة في الطلب (${count})`,
    secondaryFieldsHeading: 'حقول لم تتغير أو لم تُقدّم',
    secondaryPoliciesHeading: 'سياسات باقية دون تغيير',
    secondaryPermissionsHeading: (count: number) => `صلاحيات باقية دون تغيير (${count})`,
    statusLabels: {
      changed: 'تعديل',
      added: 'إضافة',
      removed: 'حذف',
      unchanged: 'دون تغيير',
      omitted: 'غير مقدّم',
      info: 'بيان',
    } as Record<ReviewFieldChange['status'], string>,
    previousValueEmpty: 'غير محدد',
    clearedEmpty: 'قيمة فارغة (تفريغ الحقل)',
    omittedValue: 'لم يُقدّم في الطلب (يبقى كما هو)',
    unchangedSubmitted: 'قُدّم بنفس القيمة الحالية',
    policyChangedBadge: 'معدّلة',
    policyOmittedBadge: 'غير مقدّمة',
    policyUnchangedBadge: 'دون تغيير',
    fromLabel: 'من',
    toLabel: 'إلى',
    arrow: '←',
  },
  en: {
    rbacNotice: 'Detailed operation review is restricted to active Platform Super Admins.',
    fallbackEmpty: 'No additional details are available for this request.',
    targetLabel: 'Target',
    currentState: 'Current state',
    summaryHeading: 'Decision summary',
    impactHeading: 'Operational & security impact',
    reasonHeading: 'Requester reason',
    changesHeading: 'Requested changes',
    noDirectChanges: 'No direct field changes; review the impact and policy summary below.',
    policiesHeading: 'Policy & scope changes',
    policyMore: 'Policy details',
    permissionsHeading: 'Permission changes',
    permissionsAdded: 'Permissions to grant',
    permissionsRemoved: 'Permissions to revoke',
    permissionsOmittedNote: (count: number) =>
      `Permissions were not modified in this request; existing permissions (${count}) remain unchanged.`,
    permissionsEmptyNote: 'The proposed list contains no permissions.',
    permissionsUnchangedOnlyNote: (count: number) =>
      `No effective changes to the existing ${count} permission(s).`,
    secondaryToggle: (count: number) => `Unchanged & omitted items (${count})`,
    secondaryFieldsHeading: 'Unchanged or omitted fields',
    secondaryPoliciesHeading: 'Unchanged policies',
    secondaryPermissionsHeading: (count: number) => `Unchanged permissions (${count})`,
    statusLabels: {
      changed: 'Updated',
      added: 'Added',
      removed: 'Removed',
      unchanged: 'Unchanged',
      omitted: 'Not provided',
      info: 'Detail',
    } as Record<ReviewFieldChange['status'], string>,
    previousValueEmpty: 'Not set',
    clearedEmpty: 'Cleared (empty)',
    omittedValue: 'Not provided (kept as-is)',
    unchangedSubmitted: 'Matches current value',
    policyChangedBadge: 'Updated',
    policyOmittedBadge: 'Not provided',
    policyUnchangedBadge: 'Unchanged',
    fromLabel: 'From',
    toLabel: 'To',
    arrow: '→',
  },
};

const FIELD_TONES: Record<ReviewFieldChange['status'], StatusTone> = {
  changed: 'warning',
  added: 'success',
  removed: 'danger',
  unchanged: 'neutral',
  omitted: 'neutral',
  info: 'info',
};

const getFieldValues = (field: ReviewFieldChange, locale: ReviewLocale) => {
  const prev = locale === 'en' ? (field.previousValueEn ?? field.previousValue) : (field.previousValueAr ?? field.previousValue);
  const next = locale === 'en' ? (field.newValueEn ?? field.newValue) : (field.newValueAr ?? field.newValue);
  const label = locale === 'en' ? field.labelEn : field.labelAr;
  return { prev, next, label };
};

const getPermissionTitle = (perm: ReviewPermissionItem, locale: ReviewLocale): string =>
  locale === 'en' ? humanizePermissionCodeEn(perm.code) : (perm.descriptionAr || humanizePermissionCodeEn(perm.code));

const getAccentBorderStyle = (status: ReviewFieldChange['status']): string => {
  if (status === 'added') return '3px solid var(--color-success)';
  if (status === 'removed') return '3px solid var(--color-danger)';
  if (status === 'changed') return '3px solid var(--color-warning)';
  return '3px solid var(--color-info)';
};

function ChangedFieldCard({ field, locale }: { field: ReviewFieldChange; locale: ReviewLocale }) {
  const t = TEXT[locale];
  const { prev, next, label } = getFieldValues(field, locale);
  const isSingleInfo = field.status === 'info' || (field.status === 'added' && !prev);

  return (
    <div
      style={{
        padding: '8px 10px',
        borderRadius: 'var(--radius-sm, 6px)',
        border: '1px solid var(--color-border)',
        borderInlineStart: getAccentBorderStyle(field.status),
        background: 'var(--color-surface)',
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: '0.86rem', color: 'var(--color-ink)' }}>{label}</strong>
        <StatusBadge tone={FIELD_TONES[field.status]}>{t.statusLabels[field.status]}</StatusBadge>
      </div>

      {isSingleInfo ? (
        <div dir={field.dir} style={{ fontSize: '0.86rem', color: 'var(--color-text)' }}>
          {next ? <span>{next}</span> : <span className="admin-muted">{t.clearedEmpty}</span>}
        </div>
      ) : (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '6px',
            fontSize: '0.85rem',
          }}
        >
          <span
            dir={field.dir}
            style={{
              padding: '2px 7px',
              borderRadius: '4px',
              background: 'var(--color-neutral-bg, #eef2f1)',
              color: 'var(--color-text-muted)',
              textDecoration: prev && field.status !== 'added' ? 'line-through' : 'none',
            }}
          >
            {prev || t.previousValueEmpty}
          </span>
          <span aria-hidden="true" style={{ color: 'var(--color-text-muted)', fontWeight: 700 }}>
            {t.arrow}
          </span>
          {field.isEmptyCleared || next === null || next === '' ? (
            <span
              style={{
                padding: '2px 7px',
                borderRadius: '4px',
                background: 'var(--color-danger-bg)',
                color: 'var(--color-danger)',
                fontWeight: 600,
              }}
            >
              {t.clearedEmpty}
            </span>
          ) : (
            <span
              dir={field.dir}
              style={{
                padding: '2px 7px',
                borderRadius: '4px',
                background:
                  field.status === 'added'
                    ? 'var(--color-success-bg)'
                    : field.status === 'removed'
                      ? 'var(--color-danger-bg)'
                      : 'var(--color-warning-bg)',
                color:
                  field.status === 'added'
                    ? 'var(--color-success)'
                    : field.status === 'removed'
                      ? 'var(--color-danger)'
                      : 'var(--color-ink)',
                fontWeight: 600,
              }}
            >
              {next}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

function ChangedPolicyCard({ policy, locale }: { policy: ReviewPolicyItem; locale: ReviewLocale }) {
  const t = TEXT[locale];
  const label = locale === 'en' ? policy.labelEn : policy.labelAr;
  const prevLabel = locale === 'en' ? policy.previousLabelEn : policy.previousLabelAr;
  const nextLabel = locale === 'en' ? policy.newLabelEn : policy.newLabelAr;
  const shortImpact = locale === 'en' ? (policy.shortImpactEn ?? policy.explanationEn) : (policy.shortImpactAr ?? policy.explanationAr);
  const fullExplanation = locale === 'en' ? policy.explanationEn : policy.explanationAr;

  return (
    <div
      style={{
        padding: '8px 10px',
        borderRadius: 'var(--radius-sm, 6px)',
        border: '1px solid var(--color-warning-border, var(--color-border))',
        borderInlineStart: '3px solid var(--color-warning)',
        background: 'var(--color-surface)',
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: '0.86rem', color: 'var(--color-ink)' }}>{label}</strong>
        <StatusBadge tone="warning">{t.policyChangedBadge}</StatusBadge>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px', fontSize: '0.85rem' }}>
        <span style={{ color: 'var(--color-text-muted)', textDecoration: prevLabel ? 'line-through' : 'none' }}>
          {prevLabel || t.previousValueEmpty}
        </span>
        <span aria-hidden="true" style={{ color: 'var(--color-text-muted)', fontWeight: 700 }}>
          {t.arrow}
        </span>
        <strong style={{ color: 'var(--color-ink)' }}>{nextLabel || t.previousValueEmpty}</strong>
      </div>
      <p style={{ margin: 0, fontSize: '0.81rem', color: 'var(--color-text-muted)' }}>{shortImpact}</p>
      {fullExplanation && fullExplanation !== shortImpact && (
        <details style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
          <summary style={{ cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
            <Info size={12} aria-hidden="true" />
            <span>{t.policyMore}</span>
          </summary>
          <p style={{ margin: '4px 0 0', lineHeight: 1.45 }}>{fullExplanation}</p>
        </details>
      )}
    </div>
  );
}

function PermissionDiffBlock({
  items,
  variant,
  title,
  locale,
}: {
  items: ReviewPermissionItem[];
  variant: 'added' | 'removed';
  title: string;
  locale: ReviewLocale;
}) {
  if (items.length === 0) return null;
  const isAdded = variant === 'added';
  const Icon = isAdded ? PlusCircle : MinusCircle;

  return (
    <div
      style={{
        padding: '8px 10px',
        borderRadius: 'var(--radius-sm, 6px)',
        border: `1px solid ${isAdded ? 'var(--color-success-border)' : 'var(--color-danger-border)'}`,
        background: isAdded ? 'var(--color-success-bg)' : 'var(--color-danger-bg)',
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: isAdded ? 'var(--color-success)' : 'var(--color-danger)' }}>
          <Icon size={14} aria-hidden="true" />
          <strong style={{ fontSize: '0.85rem' }}>{title}</strong>
        </div>
        <StatusBadge tone={isAdded ? 'success' : 'danger'}>{items.length}</StatusBadge>
      </div>
      <ul
        style={{
          margin: 0,
          paddingInlineStart: '18px',
          display: 'grid',
          gap: '3px',
          maxHeight: '145px',
          overflowY: 'auto',
          fontSize: '0.84rem',
          color: 'var(--color-ink)',
        }}
      >
        {items.map((perm) => (
          <li key={`${perm.id}-${perm.code}`}>{getPermissionTitle(perm, locale)}</li>
        ))}
      </ul>
    </div>
  );
}

export default function ApprovalReviewDetails({
  reviewSummary,
  fallbackSummary,
  requesterReason,
  isSuperAdmin,
  locale: explicitLocale,
}: ApprovalReviewDetailsProps) {
  const locale = explicitLocale ?? detectReviewLocale();
  const t = TEXT[locale];
  const [secondaryOpen, setSecondaryOpen] = useState(false);

  if (!isSuperAdmin) {
    return (
      <div
        dir={locale === 'en' ? 'ltr' : 'rtl'}
        style={{
          padding: '12px 14px',
          borderRadius: 'var(--radius-sm, 6px)',
          border: '1px solid var(--color-border)',
          background: 'var(--color-bg-subtle, #f8fafc)',
        }}
      >
        <p className="admin-muted" style={{ margin: 0 }}>
          {t.rbacNotice}
        </p>
      </div>
    );
  }

  if (!reviewSummary) {
    return (
      <div
        dir={locale === 'en' ? 'ltr' : 'rtl'}
        style={{
          padding: '12px 14px',
          borderRadius: 'var(--radius-sm, 6px)',
          border: '1px solid var(--color-border)',
          background: 'var(--color-bg-subtle, #f8fafc)',
        }}
      >
        <p style={{ margin: 0 }}>{fallbackSummary || t.fallbackEmpty}</p>
      </div>
    );
  }

  const actionTitle = locale === 'en' ? reviewSummary.actionTitleEn : reviewSummary.actionTitleAr;
  const decisionSummary =
    locale === 'en'
      ? (reviewSummary.decisionSummaryEn ?? reviewSummary.expectedImpactEn)
      : (reviewSummary.decisionSummaryAr ?? reviewSummary.expectedImpactAr);
  const expectedImpact = locale === 'en' ? reviewSummary.expectedImpactEn : reviewSummary.expectedImpactAr;
  const targetTitle = locale === 'en' ? reviewSummary.targetSummary.titleEn : reviewSummary.targetSummary.titleAr;
  const targetSubtitle =
    locale === 'en'
      ? (reviewSummary.targetSummary.subtitleEn ?? reviewSummary.targetSummary.subtitle)
      : reviewSummary.targetSummary.subtitle;
  const currentStatus =
    locale === 'en'
      ? reviewSummary.targetSummary.currentStatusLabelEn
      : reviewSummary.targetSummary.currentStatusLabelAr;

  const activeFields = reviewSummary.fieldChanges.filter(
    (f) => f.status === 'changed' || f.status === 'added' || f.status === 'removed' || f.status === 'info'
  );
  const secondaryFields = reviewSummary.fieldChanges.filter(
    (f) => f.status === 'unchanged' || f.status === 'omitted'
  );

  const changedPolicies = reviewSummary.policyChanges.filter((p) => p.changed);
  const secondaryPolicies = reviewSummary.policyChanges.filter((p) => !p.changed);

  const permDiff = reviewSummary.permissionDiff;
  const hasPermissionChanges = Boolean(permDiff && !permDiff.omitted && (permDiff.added.length > 0 || permDiff.removed.length > 0));
  const unchangedPermissions = permDiff ? permDiff.unchanged : [];

  const secondaryCount = secondaryFields.length + secondaryPolicies.length + unchangedPermissions.length;
  const showImpactSeparately = Boolean(expectedImpact && expectedImpact !== decisionSummary);

  return (
    <div
      dir={locale === 'en' ? 'ltr' : 'rtl'}
      style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}
    >
      {/* Executive Decision Header & Short Summary */}
      <section
        style={{
          padding: '10px 12px',
          borderRadius: 'var(--radius-md, 10px)',
          border: '1px solid var(--color-border-strong, var(--color-border))',
          background: 'var(--color-bg-subtle, #f6f9f8)',
          display: 'flex',
          flexDirection: 'column',
          gap: '6px',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '0.98rem', color: 'var(--color-ink)' }}>{actionTitle}</h3>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', fontSize: '0.84rem', marginTop: '2px' }}>
              <span style={{ color: 'var(--color-text-muted)' }}>{t.targetLabel}:</span>
              <strong style={{ color: 'var(--color-primary-dark, var(--color-ink))' }}>{targetTitle}</strong>
              {targetSubtitle && <span className="admin-muted">· {targetSubtitle}</span>}
            </div>
          </div>
          {currentStatus && (
            <StatusBadge tone="neutral">
              {t.currentState}: {currentStatus}
            </StatusBadge>
          )}
        </div>

        <div
          style={{
            borderTop: '1px solid var(--color-border)',
            paddingTop: '6px',
            display: 'flex',
            flexDirection: 'column',
            gap: '3px',
            fontSize: '0.86rem',
            lineHeight: 1.45,
          }}
        >
          <div>
            <strong style={{ color: 'var(--color-ink)' }}>{t.summaryHeading}: </strong>
            <span style={{ color: 'var(--color-text)' }}>{decisionSummary}</span>
          </div>
          {showImpactSeparately && (
            <div style={{ fontSize: '0.82rem', color: 'var(--color-text-muted)' }}>
              <strong style={{ color: 'var(--color-text)' }}>{t.impactHeading}: </strong>
              <span>{expectedImpact}</span>
            </div>
          )}
          {requesterReason && (
            <div style={{ fontSize: '0.82rem' }}>
              <strong style={{ color: 'var(--color-ink)' }}>{t.reasonHeading}: </strong>
              <span style={{ color: 'var(--color-text)' }}>{requesterReason}</span>
            </div>
          )}
        </div>
      </section>

      {/* Primary Requested Changes (Fields + Policies + Permission Diff) */}
      {(activeFields.length > 0 || changedPolicies.length > 0 || permDiff) && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {activeFields.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <span className="admin-detail-label">{t.changesHeading}</span>
              <div style={{ display: 'grid', gap: '8px' }}>
                {activeFields.map((field) => (
                  <ChangedFieldCard key={field.key} field={field} locale={locale} />
                ))}
              </div>
            </div>
          )}

          {changedPolicies.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <span className="admin-detail-label">{t.policiesHeading}</span>
              <div style={{ display: 'grid', gap: '8px' }}>
                {changedPolicies.map((policy) => (
                  <ChangedPolicyCard key={policy.key} policy={policy} locale={locale} />
                ))}
              </div>
            </div>
          )}

          {permDiff && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <span className="admin-detail-label">{t.permissionsHeading}</span>
              {permDiff.omitted ? (
                <p className="admin-muted" style={{ margin: 0, fontSize: '0.88rem' }}>
                  {t.permissionsOmittedNote(permDiff.unchanged.length)}
                </p>
              ) : hasPermissionChanges ? (
                <div style={{ display: 'grid', gap: '10px' }}>
                  <PermissionDiffBlock
                    items={permDiff.added}
                    variant="added"
                    title={t.permissionsAdded}
                    locale={locale}
                  />
                  <PermissionDiffBlock
                    items={permDiff.removed}
                    variant="removed"
                    title={t.permissionsRemoved}
                    locale={locale}
                  />
                </div>
              ) : permDiff.unchanged.length === 0 ? (
                <p className="admin-muted" style={{ margin: 0, fontSize: '0.88rem' }}>
                  {t.permissionsEmptyNote}
                </p>
              ) : (
                <p className="admin-muted" style={{ margin: 0, fontSize: '0.88rem' }}>
                  {t.permissionsUnchangedOnlyNote(permDiff.unchanged.length)}
                </p>
              )}
            </div>
          )}
        </section>
      )}

      {/* Collapsible Secondary Details: Unchanged & Omitted Items */}
      {secondaryCount > 0 && (
        <section
          style={{
            border: '1px solid var(--color-border)',
            borderRadius: 'var(--radius-sm, 6px)',
            background: 'var(--color-surface)',
          }}
        >
          <button
            type="button"
            onClick={() => setSecondaryOpen((prev) => !prev)}
            aria-expanded={secondaryOpen}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '10px 12px',
              border: 0,
              background: 'transparent',
              color: 'var(--color-text-muted)',
              font: 'inherit',
              fontSize: '0.88rem',
              fontWeight: 600,
              cursor: 'pointer',
              textAlign: 'start',
            }}
          >
            <span>{t.secondaryToggle(secondaryCount)}</span>
            {secondaryOpen ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
          </button>

          {secondaryOpen && (
            <div
              style={{
                borderTop: '1px solid var(--color-border)',
                padding: '12px',
                display: 'flex',
                flexDirection: 'column',
                gap: '14px',
                background: 'var(--color-bg-subtle, #f8fafc)',
              }}
            >
              {secondaryFields.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <strong style={{ fontSize: '0.84rem', color: 'var(--color-text-muted)' }}>
                    {t.secondaryFieldsHeading}
                  </strong>
                  <div style={{ display: 'grid', gap: '6px' }}>
                    {secondaryFields.map((field) => {
                      const { prev, label } = getFieldValues(field, locale);
                      return (
                        <div
                          key={field.key}
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'baseline',
                            flexWrap: 'wrap',
                            gap: '8px',
                            fontSize: '0.84rem',
                            paddingBottom: '4px',
                            borderBottom: '1px dashed var(--color-border)',
                          }}
                        >
                          <span style={{ fontWeight: 600 }}>{label}</span>
                          <span className="admin-muted" dir={field.dir}>
                            {field.status === 'omitted'
                              ? prev
                                ? `${prev} · ${t.omittedValue}`
                                : t.omittedValue
                              : prev
                                ? `${prev} · ${t.unchangedSubmitted}`
                                : t.unchangedSubmitted}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {secondaryPolicies.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <strong style={{ fontSize: '0.84rem', color: 'var(--color-text-muted)' }}>
                    {t.secondaryPoliciesHeading}
                  </strong>
                  <div style={{ display: 'grid', gap: '6px' }}>
                    {secondaryPolicies.map((policy) => {
                      const label = locale === 'en' ? policy.labelEn : policy.labelAr;
                      const currentLabel = locale === 'en' ? policy.previousLabelEn : policy.previousLabelAr;
                      const explanation = locale === 'en' ? policy.explanationEn : policy.explanationAr;
                      return (
                        <div
                          key={policy.key}
                          style={{
                            padding: '8px 10px',
                            borderRadius: '4px',
                            background: 'var(--color-surface)',
                            border: '1px solid var(--color-border)',
                            fontSize: '0.83rem',
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                            <strong>{label}</strong>
                            <span className="admin-muted">
                              {currentLabel || t.previousValueEmpty} ·{' '}
                              {policy.omitted ? t.policyOmittedBadge : t.policyUnchangedBadge}
                            </span>
                          </div>
                          {explanation && (
                            <p className="admin-muted" style={{ margin: '4px 0 0', fontSize: '0.8rem' }}>
                              {explanation}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {unchangedPermissions.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <strong style={{ fontSize: '0.84rem', color: 'var(--color-text-muted)' }}>
                    {t.secondaryPermissionsHeading(unchangedPermissions.length)}
                  </strong>
                  <ul
                    style={{
                      margin: 0,
                      paddingInlineStart: '18px',
                      display: 'grid',
                      gap: '3px',
                      maxHeight: '150px',
                      overflowY: 'auto',
                      fontSize: '0.83rem',
                      color: 'var(--color-text-muted)',
                    }}
                  >
                    {unchangedPermissions.map((perm) => (
                      <li key={`${perm.id}-${perm.code}`}>{getPermissionTitle(perm, locale)}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
