import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Lock, RefreshCw, ShieldAlert, ShieldCheck, UserCheck } from 'lucide-react';
import type { ApiClientError } from '../../api/axiosClient';
import { fetchImpersonationStatus, type ImpersonationStatus } from '../../api/platformApi';
import { DataState } from '../../components/admin/AdminUi';
import { PageHeader } from '../../components/patterns/PageHeader';
import { StatusBadge } from '../../components/ui/StatusBadge';

const FORBIDDEN_ACTION_LABELS: Record<string, string> = {
  delete: 'حذف السجلات والبيانات',
  export: 'تصدير البيانات والتقارير',
  password_reset: 'إعادة تعيين كلمات المرور',
  user_delete: 'حذف المستخدمين',
  organization_delete: 'حذف المؤسسات',
  billing_manage: 'إدارة الفوترة والاشتراكات',
};

export default function PlatformImpersonationPage() {
  const [status, setStatus] = useState<ImpersonationStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadStatus = useCallback(() => {
    setLoading(true);
    setError('');
    fetchImpersonationStatus()
      .then(setStatus)
      .catch((err: ApiClientError) => setError(err.message || 'تعذر التحقق من حالة آلية الدخول بالنيابة.'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  return (
    <div className="admin-page" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <PageHeader
        title="حوكمة الدخول بالنيابة (Impersonation)"
        description="ضوابط الوصول الاستثنائي للدعم الفني وفق القواعد الأمنية المعتمدة (RBAC v1.2 §3.5 و§9)."
        actions={
          <button type="button" className="btn btn-outline" onClick={loadStatus} disabled={loading}>
            <RefreshCw size={15} aria-hidden="true" /> تحديث الحالة
          </button>
        }
      />

      <DataState loading={loading} error={error} empty={!status} onRetry={loadStatus}>
        {status && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <section
              className="card"
              style={{
                borderInlineStart: `4px solid ${status.available ? 'var(--color-success, #16a34a)' : 'var(--color-warning, #d97706)'}`,
              }}
            >
              <div className="card__header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                <h2 style={{ margin: 0, fontSize: '1.05rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Lock size={18} aria-hidden="true" />
                  الحالة الأمنية الحالية للخدمة
                </h2>
                <StatusBadge tone={status.available ? 'success' : 'warning'}>
                  {status.available ? 'مفعّلة ضمن الضوابط' : `معطّلة أمنياً (503 ${status.code})`}
                </StatusBadge>
              </div>
              <div className="card__body">
                <p style={{ marginTop: 0 }}>{status.reason}</p>
                {!status.available && (
                  <div className="admin-notice" role="status" style={{ display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
                    <AlertTriangle size={18} aria-hidden="true" style={{ flexShrink: 0, marginTop: '2px' }} />
                    <div>
                      <strong>آلية الإغلاق الآمن مفعّلة (Fail-Closed):</strong> يرفض الخادم أي محاولة لبدء جلسة دخول بالنيابة برمز الاستجابة{' '}
                      <code dir="ltr">503 IMPERSONATION_UNAVAILABLE</code> حتى اعتماد دور <code dir="ltr">Support Agent</code> واستكمال ضوابط MFA والإشعار والتدقيق.
                      كما لا يحصل <code dir="ltr">Super Admin</code> على صلاحية الدخول بالنيابة تلقائياً.
                    </div>
                  </div>
                )}
              </div>
            </section>

            <div className="dv2-main-grid">
              <section className="card">
                <div className="card__header">
                  <h2 style={{ margin: 0, fontSize: '1rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <ShieldCheck size={17} aria-hidden="true" />
                    الضوابط الإلزامية قبل التفعيل
                  </h2>
                </div>
                <div className="card__body">
                  <dl className="admin-detail-grid">
                    <div>
                      <dt>الدور المخول حصراً</dt>
                      <dd><code dir="ltr">Support Agent</code> (عند اعتماده)</dd>
                    </div>
                    <div>
                      <dt>الحد الأدنى لطول السبب</dt>
                      <dd>{status.requiredControls.minReasonLength} أحرف على الأقل</dd>
                    </div>
                    <div>
                      <dt>رقم تذكرة الدعم</dt>
                      <dd>{status.requiredControls.ticketRequired ? 'إلزامي' : 'اختياري'}</dd>
                    </div>
                    <div>
                      <dt>تحقق MFA حديث</dt>
                      <dd>خلال آخر {status.requiredControls.recentMfaMinutes} دقائق</dd>
                    </div>
                    <div>
                      <dt>المدة القصوى للجلسة</dt>
                      <dd>{status.requiredControls.maxDurationMinutes} دقيقة (انتهاء تلقائي)</dd>
                    </div>
                    <div>
                      <dt>إشعار مالك المؤسسة</dt>
                      <dd>{status.requiredControls.notifyTenantOwner ? 'إشعار فوري عند البدء' : 'غير مطلوب'}</dd>
                    </div>
                  </dl>
                  <div style={{ marginTop: '12px', display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.88rem' }} className="admin-muted">
                    <CheckCircle2 size={15} aria-hidden="true" />
                    تُسجل كل جلسة بهوية الفاعل الحقيقي، ومعرّف الجلسة <code dir="ltr">impersonation_id</code>، والسبب، ورقم التذكرة، ووقت البدء والانتهاء.
                  </div>
                </div>
              </section>

              <section className="card">
                <div className="card__header">
                  <h2 style={{ margin: 0, fontSize: '1rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <ShieldAlert size={17} aria-hidden="true" />
                    الإجراءات المحظورة أثناء الجلسة
                  </h2>
                </div>
                <div className="card__body">
                  <ul className="admin-assign-list">
                    {status.requiredControls.forbiddenActions.map((action) => (
                      <li key={action} className="admin-assign-item">
                        <span>{FORBIDDEN_ACTION_LABELS[action] ?? action}</span>
                        <code dir="ltr">{action}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              </section>
            </div>

            <section className="card" aria-disabled={!status.available}>
              <div className="card__header">
                <h2 style={{ margin: 0, fontSize: '1rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <UserCheck size={17} aria-hidden="true" />
                  بدء جلسة دعم بالنيابة
                </h2>
              </div>
              <div className="card__body">
                <fieldset disabled={!status.available} style={{ border: 0, padding: 0, margin: 0, opacity: status.available ? 1 : 0.65 }}>
                  <div className="admin-form-grid">
                    <label className="field">
                      معرّف المستخدم المستهدف
                      <input type="text" placeholder="معطّل حتى تفعيل الآلية" readOnly />
                    </label>
                    <label className="field">
                      رقم تذكرة الدعم الفني
                      <input type="text" dir="ltr" placeholder="SUP-0000" readOnly />
                    </label>
                    <label className="field admin-field--full">
                      سبب الدخول بالنيابة (10 أحرف على الأقل)
                      <textarea placeholder="معطّل حالياً: تتطلب الآلية اعتماد Support Agent وتفعيل MFA الإلزامي." readOnly />
                    </label>
                  </div>
                  <div style={{ marginTop: '12px' }}>
                    <button type="button" className="btn btn-primary" disabled>
                      <Lock size={14} aria-hidden="true" /> بدء الجلسة (غير متاح — 503)
                    </button>
                  </div>
                </fieldset>
              </div>
            </section>
          </div>
        )}
      </DataState>
    </div>
  );
}
