import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { CheckCircle2, Copy, Download, KeyRound, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { ApiClientError } from '../../api/axiosClient';
import {
  beginMfaEnrollment,
  confirmMfaEnrollment,
  disableMfa,
  fetchMfaStatus,
  regenerateMfaRecoveryCodes,
  verifyMfaStepUp,
  type MfaStatus,
} from '../../api/platformApi';
import { useAuth } from '../../context/AuthContext';
import { formatDateTime } from '../../utils/dateTime';
import { StatusBadge } from '../ui/StatusBadge';
import { Dialog } from './AdminUi';
import { isSessionMfaRecent } from './platform/roleTemplateApprovalHelpers';

export const MFA_STATUS_CHANGED_EVENT = 'cfms_mfa_status_changed';

export const dispatchMfaStatusChanged = (status?: MfaStatus) => {
  window.dispatchEvent(new CustomEvent<MfaStatus | undefined>(MFA_STATUS_CHANGED_EVENT, { detail: status }));
};

interface MfaSecurityDialogProps {
  onClose: () => void;
  onStatusChange?: (status: MfaStatus) => void;
}

const formatSecretGroups = (secret: string): string =>
  secret.replace(/(.{4})/g, '$1 ').trim();

export default function MfaSecurityDialog({ onClose, onStatusChange }: MfaSecurityDialogProps) {
  const { user, logout } = useAuth();
  const isSuperAdmin = Boolean(user?.isSuperAdmin);

  const [status, setStatus] = useState<MfaStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [enrollment, setEnrollment] = useState<{
    secret: string;
    otpauthUri: string;
    qrRenderingSupported: boolean;
  } | null>(null);
  const [confirmCode, setConfirmCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [recoveryAck, setRecoveryAck] = useState(false);
  const [copiedField, setCopiedField] = useState<'secret' | 'uri' | 'recovery' | null>(null);

  const [stepUpCode, setStepUpCode] = useState('');
  const [showRefreshStepUp, setShowRefreshStepUp] = useState(false);

  const [showRegenerate, setShowRegenerate] = useState(false);
  const [regeneratePassword, setRegeneratePassword] = useState('');
  const [regenerateCode, setRegenerateCode] = useState('');

  const [showDisable, setShowDisable] = useState(false);
  const [disablePassword, setDisablePassword] = useState('');
  const [disableCode, setDisableCode] = useState('');

  const [busy, setBusy] = useState(false);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const next = await fetchMfaStatus();
      setStatus(next);
      onStatusChange?.(next);
    } catch (err) {
      setError((err as ApiClientError).message || 'تعذر تحميل حالة المصادقة متعددة العوامل.');
    } finally {
      setLoading(false);
    }
  }, [onStatusChange]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleCopy = async (value: string, field: 'secret' | 'uri' | 'recovery') => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      window.setTimeout(() => {
        setCopiedField((curr) => (curr === field ? null : curr));
      }, 2200);
    } catch {
      setError('تعذر النسخ إلى الحافظة تلقائياً؛ يرجى النسخ يدوياً.');
    }
  };

  const handleDownloadRecoveryCodes = () => {
    if (!recoveryCodes?.length) return;
    const content = [
      'CFMS — رموز استرداد المصادقة متعددة العوامل (تُستخدم لمرة واحدة فقط)',
      `الحساب: ${user?.email ?? ''}`,
      `التاريخ: ${new Date().toISOString()}`,
      '',
      ...recoveryCodes.map((code, idx) => `${idx + 1}. ${code}`),
      '',
    ].join('\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'cfms-mfa-recovery-codes.txt';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleBeginEnrollment = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const data = await beginMfaEnrollment();
      setEnrollment(data);
      setConfirmCode('');
    } catch (err) {
      setError((err as ApiClientError).message || 'تعذر بدء إعداد المصادقة متعددة العوامل.');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmEnrollment = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = confirmCode.trim();
    if (!/^\d{6}$/.test(trimmed)) {
      setError('أدخل رمز التحقق المكوّن من 6 أرقام من تطبيق المصادقة.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await confirmMfaEnrollment(trimmed);
      setEnrollment(null);
      setConfirmCode('');
      setRecoveryCodes(result.recoveryCodes);
      setRecoveryAck(false);
      setNotice('تم تفعيل المصادقة متعددة العوامل (MFA) وتوثيق جلستك الحالية بنجاح.');
      const refreshed = await fetchMfaStatus().catch(
        () =>
          ({
            mfaEnabled: true,
            mfaEnrolledAt: new Date().toISOString(),
            sessionMfaVerifiedAt: new Date().toISOString(),
            remainingRecoveryCodes: result.recoveryCodes.length,
          }) satisfies MfaStatus
      );
      setStatus(refreshed);
      onStatusChange?.(refreshed);
      dispatchMfaStatusChanged(refreshed);
    } catch (err) {
      setError((err as ApiClientError).message || 'تعذر تأكيد رمز التحقق.');
    } finally {
      setBusy(false);
    }
  };

  const handleStepUp = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = stepUpCode.trim();
    if (!trimmed) {
      setError('أدخل رمز التحقق من تطبيق المصادقة أو رمز الاسترداد.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await verifyMfaStepUp(trimmed);
      const next: MfaStatus = {
        mfaEnabled: true,
        mfaEnrolledAt: status?.mfaEnrolledAt ?? null,
        sessionMfaVerifiedAt: res.mfaVerifiedAt,
      };
      setStatus(next);
      setStepUpCode('');
      setShowRefreshStepUp(false);
      setNotice('تم التحقق الأمني للجلسة بنجاح (صالح لمدة 10 دقائق).');
      onStatusChange?.(next);
      dispatchMfaStatusChanged(next);
    } catch (err) {
      setError((err as ApiClientError).message || 'تعذر التحقق من رمز المصادقة متعددة العوامل.');
    } finally {
      setBusy(false);
    }
  };

  const handleRegenerateRecoveryCodes = async (event: FormEvent) => {
    event.preventDefault();
    if (!regeneratePassword) {
      setError('كلمة المرور الحالية مطلوبة لإعادة توليد رموز الاسترداد.');
      return;
    }
    const trimmedCode = regenerateCode.trim();
    if (!/^\d{6}$/.test(trimmedCode)) {
      setError('يجب إدخال رمز تحقق مكوّن من 6 أرقام من تطبيق المصادقة؛ لا تُقبل رموز الاسترداد لهذا الإجراء.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await regenerateMfaRecoveryCodes(regeneratePassword, trimmedCode);
      setShowRegenerate(false);
      setRegeneratePassword('');
      setRegenerateCode('');
      setRecoveryCodes(result.recoveryCodes);
      setRecoveryAck(false);
      setNotice('تم إعادة توليد 8 رموز استرداد جديدة بنجاح وإبطال جميع الرموز السابقة.');
      const refreshed = await fetchMfaStatus().catch(
        () =>
          ({
            mfaEnabled: true,
            mfaEnrolledAt: status?.mfaEnrolledAt ?? null,
            sessionMfaVerifiedAt: status?.sessionMfaVerifiedAt ?? null,
            remainingRecoveryCodes: result.recoveryCodes.length,
          }) satisfies MfaStatus
      );
      setStatus(refreshed);
      onStatusChange?.(refreshed);
      dispatchMfaStatusChanged(refreshed);
    } catch (err) {
      setError((err as ApiClientError).message || 'تعذر إعادة توليد رموز الاسترداد.');
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async (event: FormEvent) => {
    event.preventDefault();
    if (!disablePassword || !disableCode.trim()) {
      setError('كلمة المرور الحالية ورمز التحقق مطلوبان لتعطيل المصادقة متعددة العوامل.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await disableMfa(disablePassword, disableCode.trim());
      dispatchMfaStatusChanged({ mfaEnabled: false, mfaEnrolledAt: null, sessionMfaVerifiedAt: null, remainingRecoveryCodes: 0 });
      await logout();
      onClose();
    } catch (err) {
      setError((err as ApiClientError).message || 'تعذر تعطيل المصادقة متعددة العوامل.');
      setBusy(false);
    }
  };

  const handleGuardedClose = () => {
    if (busy) return;
    if (recoveryCodes && !recoveryAck) {
      setError('يرجى حفظ رموز الاسترداد وتحديد مربع الإقرار قبل إغلاق هذه النافذة.');
      return;
    }
    setRegeneratePassword('');
    setRegenerateCode('');
    setDisablePassword('');
    setDisableCode('');
    onClose();
  };

  const hasRecentMfa = isSessionMfaRecent(status?.sessionMfaVerifiedAt);

  return (
    <Dialog title="إعدادات المصادقة متعددة العوامل (MFA)" onClose={handleGuardedClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', padding: '14px 18px 18px' }}>
        {error && (
          <div className="alert alert-danger" role="alert" style={{ margin: 0 }}>
            {error}
          </div>
        )}
        {notice && (
          <div className="admin-success" role="status" style={{ margin: 0 }}>
            {notice}
          </div>
        )}

        {loading && !status ? (
          <p className="admin-muted" style={{ margin: 0 }}>جارٍ تحميل حالة المصادقة متعددة العوامل…</p>
        ) : recoveryCodes ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div
              role="alert"
              style={{
                padding: '12px',
                borderRadius: '8px',
                background: 'var(--color-warning-bg)',
                border: '1px solid var(--color-warning-border)',
                color: 'var(--color-warning-text, var(--color-warning))',
                fontSize: '0.9rem',
                lineHeight: 1.6,
              }}
            >
              <ShieldAlert size={16} aria-hidden="true" style={{ verticalAlign: 'middle', marginInlineEnd: '6px' }} />
              <strong>احفظ رموز الاسترداد الآن:</strong> تُعرض هذه الرموز مرة واحدة فقط ولن يمكن استرجاعها لاحقاً. يُستخدم كل رمز لمرة واحدة عند فقدان تطبيق المصادقة.
            </div>

            <div
              dir="ltr"
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                gap: '8px',
                padding: '12px',
                borderRadius: '8px',
                border: '1px solid var(--color-border)',
                background: 'var(--color-bg, #f8fafc)',
                fontFamily: 'monospace',
                fontSize: '0.95rem',
                textAlign: 'center',
              }}
            >
              {recoveryCodes.map((code) => (
                <code key={code} style={{ padding: '4px 8px', background: 'var(--color-surface, #fff)', borderRadius: '4px', border: '1px solid var(--color-border)' }}>
                  {code}
                </code>
              ))}
            </div>

            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => void handleCopy(recoveryCodes.join('\n'), 'recovery')}
              >
                <Copy size={14} aria-hidden="true" /> {copiedField === 'recovery' ? 'تم نسخ الرموز' : 'نسخ جميع الرموز'}
              </button>
              <button
                type="button"
                className="btn btn-outline"
                onClick={handleDownloadRecoveryCodes}
              >
                <Download size={14} aria-hidden="true" /> تنزيل كملف نصي (.txt)
              </button>
            </div>

            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.9rem', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={recoveryAck}
                onChange={(e) => {
                  setRecoveryAck(e.target.checked);
                  if (e.target.checked) setError('');
                }}
              />
              <span>أقرّ بأنني حفظت رموز الاسترداد في مكان آمن.</span>
            </label>

            <footer style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', paddingTop: '6px', borderTop: '1px solid var(--color-border)' }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!recoveryAck}
                onClick={() => {
                  setRecoveryCodes(null);
                  onClose();
                }}
              >
                تم الحفظ — إنهاء
              </button>
            </footer>
          </div>
        ) : !status?.mfaEnabled ? (
          enrollment ? (
            <form onSubmit={handleConfirmEnrollment} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <strong>إعداد تطبيق المصادقة (TOTP)</strong>
                <StatusBadge tone="info">الخطوة 1 من 2</StatusBadge>
              </div>

              <ol style={{ margin: 0, paddingInlineStart: '20px', fontSize: '0.9rem', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <li>افتح تطبيق المصادقة (مثل Google Authenticator أو Microsoft Authenticator أو Authy أو Bitwarden).</li>
                <li>اختر إضافة حساب جديد عبر <strong>إدخال مفتاح الإعداد يدوياً</strong> (Time-based / TOTP).</li>
                <li>انسخ المفتاح السري التالي وأدخله في التطبيق، ثم أدخل الرمز المكوّن من 6 أرقام لتأكيد التفعيل.</li>
              </ol>

              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: '8px',
                  border: '1px solid var(--color-border)',
                  background: 'var(--color-bg, #f8fafc)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '0.84rem', fontWeight: 600 }}>المفتاح السري (Base32):</span>
                  <button
                    type="button"
                    className="btn btn-outline"
                    style={{ fontSize: '12px', padding: '4px 10px' }}
                    onClick={() => void handleCopy(enrollment.secret, 'secret')}
                  >
                    <Copy size={13} aria-hidden="true" /> {copiedField === 'secret' ? 'تم النسخ' : 'نسخ المفتاح'}
                  </button>
                </div>
                <code
                  dir="ltr"
                  style={{
                    display: 'block',
                    fontSize: '0.98rem',
                    letterSpacing: '0.08em',
                    wordBreak: 'break-all',
                    padding: '8px',
                    borderRadius: '6px',
                    background: 'var(--color-surface, #fff)',
                    border: '1px solid var(--color-border)',
                  }}
                >
                  {formatSecretGroups(enrollment.secret)}
                </code>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span className="admin-muted" style={{ fontSize: '0.8rem' }}>
                    أو استخدم رابط <span dir="ltr">otpauth://</span> في التطبيقات الداعمة:
                  </span>
                  <button
                    type="button"
                    className="admin-text-button"
                    style={{ fontSize: '12px' }}
                    onClick={() => void handleCopy(enrollment.otpauthUri, 'uri')}
                  >
                    {copiedField === 'uri' ? 'تم نسخ الرابط' : 'نسخ رابط otpauth'}
                  </button>
                </div>
              </div>

              <label className="field">
                <span>رمز التحقق من تطبيق المصادقة (6 أرقام)</span>
                <input
                  dir="ltr"
                  type="text"
                  inputMode="numeric"
                  pattern="\d{6}"
                  maxLength={6}
                  autoComplete="one-time-code"
                  value={confirmCode}
                  onChange={(e) => setConfirmCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="000000"
                  disabled={busy}
                  required
                />
              </label>

              <footer style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', paddingTop: '6px', borderTop: '1px solid var(--color-border)' }}>
                <button
                  type="button"
                  className="btn btn-outline"
                  disabled={busy}
                  onClick={() => {
                    setEnrollment(null);
                    setConfirmCode('');
                    setError('');
                  }}
                >
                  تراجع
                </button>
                <button type="submit" className="btn btn-primary" disabled={busy || confirmCode.trim().length !== 6}>
                  {busy ? 'جارٍ التأكيد…' : 'تأكيد وتفعيل MFA'}
                </button>
              </footer>
            </form>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <ShieldAlert size={18} aria-hidden="true" />
                  <strong>حالة المصادقة متعددة العوامل</strong>
                </div>
                <StatusBadge tone="warning">غير مفعّلة</StatusBadge>
              </div>

              <p className="admin-muted" style={{ margin: 0, fontSize: '0.9rem' }}>
                {isSuperAdmin
                  ? 'تفعيل المصادقة متعددة العوامل (TOTP) إلزامي لحسابات Super Admin ومطلوب لتنفيذ إجراءات الحوكمة مثل الاعتماد الإداري الذاتي (self_administrative) وتحديث قوالب الأدوار.'
                  : 'أضف طبقة حماية ثانية لحسابك عبر تطبيق مصادقة (TOTP) ورموز استرداد لمرة واحدة.'}
              </p>

              <footer style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', paddingTop: '6px', borderTop: '1px solid var(--color-border)' }}>
                <button type="button" className="btn btn-outline" onClick={handleGuardedClose} disabled={busy}>
                  إغلاق
                </button>
                <button type="button" className="btn btn-primary" onClick={() => void handleBeginEnrollment()} disabled={busy}>
                  <KeyRound size={15} aria-hidden="true" /> {busy ? 'جارٍ التحضير…' : 'بدء تفعيل MFA'}
                </button>
              </footer>
            </div>
          )
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <ShieldCheck size={18} aria-hidden="true" />
                <strong>المصادقة متعددة العوامل مفعّلة</strong>
              </div>
              <StatusBadge tone="success">مفعّلة</StatusBadge>
            </div>

            {status.mfaEnrolledAt && (
              <div className="admin-muted" style={{ fontSize: '0.86rem' }}>
                تاريخ التفعيل: {formatDateTime(status.mfaEnrolledAt)}
              </div>
            )}

            {typeof status.remainingRecoveryCodes === 'number' && (
              <div className="admin-muted" style={{ fontSize: '0.86rem' }}>
                رموز الاسترداد المتبقية: <strong>{status.remainingRecoveryCodes}</strong>
              </div>
            )}

            {hasRecentMfa ? (
              <div className="admin-success" role="status" style={{ margin: 0, display: 'flex', flexDirection: 'column', gap: '6px' }}>
                <div>
                  <CheckCircle2 size={14} aria-hidden="true" style={{ verticalAlign: 'middle', marginInlineEnd: '6px' }} />
                  التحقق الحديث للجلسة صالح (نافذة 10 دقائق).
                  {status.sessionMfaVerifiedAt && (
                    <span style={{ display: 'block', fontSize: '0.82rem', marginTop: '2px' }}>
                      آخر تحقق: {formatDateTime(status.sessionMfaVerifiedAt)}
                    </span>
                  )}
                </div>
                {!showRefreshStepUp && (
                  <div>
                    <button
                      type="button"
                      className="admin-text-button"
                      style={{ fontSize: '12px' }}
                      onClick={() => setShowRefreshStepUp(true)}
                    >
                      تحديث التحقق الأمني للجلسة الآن
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="admin-notice" role="status" style={{ margin: 0 }}>
                تحتاج الإجراءات الحساسة إلى تحقق حديث من MFA خلال آخر 10 دقائق للجلسة الحالية.
              </div>
            )}

            {(!hasRecentMfa || showRefreshStepUp) && (
              <form
                onSubmit={handleStepUp}
                style={{
                  padding: '12px',
                  borderRadius: '8px',
                  border: '1px solid var(--color-border)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <strong style={{ fontSize: '0.9rem' }}>التحقق الحديث للجلسة (Step-Up MFA)</strong>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <input
                    dir="ltr"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={stepUpCode}
                    onChange={(e) => setStepUpCode(e.target.value)}
                    placeholder="رمز 6 أرقام أو رمز استرداد"
                    disabled={busy}
                    style={{ flex: '1 1 200px' }}
                  />
                  <button type="submit" className="btn btn-primary" disabled={busy || !stepUpCode.trim()}>
                    {busy ? 'جارٍ التحقق…' : 'تحقق الآن'}
                  </button>
                </div>
              </form>
            )}

            <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: '10px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {!showRegenerate ? (
                <div>
                  <button
                    type="button"
                    className="btn btn-outline"
                    style={{ fontSize: '0.86rem' }}
                    disabled={busy}
                    onClick={() => {
                      setShowRegenerate(true);
                      setShowDisable(false);
                      setDisablePassword('');
                      setDisableCode('');
                      setError('');
                      setNotice('');
                    }}
                  >
                    <RefreshCw size={14} aria-hidden="true" /> إعادة توليد رموز الاسترداد…
                  </button>
                </div>
              ) : (
                <form
                  onSubmit={handleRegenerateRecoveryCodes}
                  style={{
                    padding: '12px',
                    borderRadius: '8px',
                    border: '1px solid var(--color-border)',
                    background: 'var(--color-bg, #f8fafc)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                  }}
                >
                  <strong style={{ fontSize: '0.9rem' }}>إعادة توليد رموز الاسترداد (8 رموز جديدة)</strong>
                  <p className="admin-muted" style={{ margin: 0, fontSize: '0.84rem' }}>
                    سيؤدي هذا الإجراء إلى إبطال جميع رموز الاسترداد السابقة فور نجاح العملية، ولن يتم إنهاء جلساتك النشطة.
                  </p>
                  <label className="field" style={{ margin: 0 }}>
                    <span>كلمة المرور الحالية</span>
                    <input
                      type="password"
                      value={regeneratePassword}
                      onChange={(e) => setRegeneratePassword(e.target.value)}
                      autoComplete="current-password"
                      disabled={busy}
                      required
                    />
                  </label>
                  <label className="field" style={{ margin: 0 }}>
                    <span>رمز تطبيق المصادقة (TOTP — 6 أرقام فقط، لا تُقبل رموز الاسترداد)</span>
                    <input
                      dir="ltr"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={16}
                      value={regenerateCode}
                      onChange={(e) => setRegenerateCode(e.target.value)}
                      placeholder="000000"
                      disabled={busy}
                      required
                    />
                  </label>
                  <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-outline"
                      disabled={busy}
                      onClick={() => {
                        setShowRegenerate(false);
                        setRegeneratePassword('');
                        setRegenerateCode('');
                        setError('');
                      }}
                    >
                      إلغاء
                    </button>
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={busy || !regeneratePassword || !regenerateCode.trim()}
                    >
                      {busy ? 'جارٍ التوليد…' : 'تأكيد وإعادة توليد الرموز'}
                    </button>
                  </div>
                </form>
              )}

              {!showDisable ? (
                <div>
                  <button
                    type="button"
                    className="admin-text-button danger"
                    style={{ fontSize: '0.86rem' }}
                    disabled={busy}
                    onClick={() => {
                      setShowDisable(true);
                      setShowRegenerate(false);
                      setRegeneratePassword('');
                      setRegenerateCode('');
                      setError('');
                    }}
                  >
                    تعطيل المصادقة متعددة العوامل…
                  </button>
                </div>
              ) : (
                <form
                  onSubmit={handleDisable}
                  style={{
                    padding: '12px',
                    borderRadius: '8px',
                    border: '1px solid var(--color-danger-border)',
                    background: 'var(--color-danger-bg)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                  }}
                >
                  <strong style={{ color: 'var(--color-danger)', fontSize: '0.9rem' }}>
                    تعطيل المصادقة متعددة العوامل
                  </strong>
                  <p style={{ margin: 0, fontSize: '0.84rem' }}>
                    {isSuperAdmin
                      ? 'تحذير حوكمة: تعطيل MFA لحساب Super Admin يخالف السياسة الأمنية ويمنع إجراءات self_administrative، كما سيُسجَّل خروج جميع الجلسات فوراً بما فيها هذه الجلسة.'
                      : 'سيؤدي تعطيل MFA إلى إنهاء جميع الجلسات النشطة فوراً بما فيها هذه الجلسة.'}
                  </p>
                  <label className="field" style={{ margin: 0 }}>
                    <span>كلمة المرور الحالية</span>
                    <input
                      type="password"
                      value={disablePassword}
                      onChange={(e) => setDisablePassword(e.target.value)}
                      autoComplete="current-password"
                      disabled={busy}
                      required
                    />
                  </label>
                  <label className="field" style={{ margin: 0 }}>
                    <span>رمز MFA الحالي أو رمز استرداد</span>
                    <input
                      dir="ltr"
                      type="text"
                      autoComplete="one-time-code"
                      value={disableCode}
                      onChange={(e) => setDisableCode(e.target.value)}
                      placeholder="رمز 6 أرقام أو رمز استرداد"
                      disabled={busy}
                      required
                    />
                  </label>
                  <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-outline"
                      disabled={busy}
                      onClick={() => {
                        setShowDisable(false);
                        setDisablePassword('');
                        setDisableCode('');
                        setError('');
                      }}
                    >
                      إلغاء
                    </button>
                    <button type="submit" className="btn admin-btn-danger" disabled={busy}>
                      {busy ? 'جارٍ التعطيل…' : 'تأكيد تعطيل MFA'}
                    </button>
                  </div>
                </form>
              )}
            </div>

            <footer style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: '6px', borderTop: '1px solid var(--color-border)' }}>
              <button type="button" className="btn btn-outline" onClick={handleGuardedClose} disabled={busy}>
                إغلاق
              </button>
            </footer>
          </div>
        )}
      </div>
    </Dialog>
  );
}
