import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import {
  deleteOrganizationLogo,
  fetchOrganization,
  updateOrganization,
  uploadOrganizationLogo,
  type OrganizationSettings,
  type WhatsAppNotificationSettings,
} from '../../api/adminApi';
import { resolveApiAssetUrl, type ApiClientError } from '../../api/axiosClient';
import { DataState } from '../../components/admin/AdminUi';
import { PageHeader } from '../../components/patterns/PageHeader';
import LocationSelect from '../../components/LocationSelect';
import { useAuth } from '../../context/AuthContext';
import { CheckboxRow } from '../../components/ui/Checkbox';
import {
  createEmptyPendingLogoState,
  removePendingLogo,
  resetPendingLogo,
  resolveDisplayedLogoUrl,
  saveOrganizationWithLogo,
  selectPendingLogo,
  type PendingLogoState,
} from '../../utils/organizationLogo';

const WHATSAPP_API_KEY_MAX_LENGTH = 4096;
const WHATSAPP_PHONE_NUMBER_ID_MAX_LENGTH = 256;

export default function OrganizationPage() {
  const { hasPermission, currentOrganizationId, updateOrganizationIdentity } = useAuth();
  const canManage = currentOrganizationId !== null && currentOrganizationId !== undefined
    && hasPermission('organization.manage', currentOrganizationId);
  const [data, setData] = useState<OrganizationSettings | null>(null);
  const [savedData, setSavedData] = useState<OrganizationSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [pendingLogo, setPendingLogo] = useState<PendingLogoState>(() => createEmptyPendingLogoState());
  const [logoPreviewFailedUrl, setLogoPreviewFailedUrl] = useState<string | null>(null);
  const logoInputRef = useRef<HTMLInputElement | null>(null);
  const pendingPreviewUrlRef = useRef<string | null>(null);
  const submittingRef = useRef(false);

  pendingPreviewUrlRef.current = pendingLogo.previewUrl;

  useEffect(() => () => {
    if (pendingPreviewUrlRef.current) {
      URL.revokeObjectURL(pendingPreviewUrlRef.current);
      pendingPreviewUrlRef.current = null;
    }
  }, []);

  const load = () => {
    setLoading(true);
    setError('');
    setPendingLogo((prev) => resetPendingLogo(prev, (url) => URL.revokeObjectURL(url)));
    setLogoPreviewFailedUrl(null);
    fetchOrganization()
      .then((loaded) => {
        setData(loaded);
        setSavedData(loaded);
      })
      .catch((e: ApiClientError) => setError(e.message))
      .finally(() => setLoading(false));
  };

  useEffect(load, []);

  const change = (key: keyof OrganizationSettings, value: unknown) =>
    setData((v) => (v ? { ...v, [key]: value } : v));

  const changeSettings = (key: string, value: unknown) =>
    setData((v) => {
      if (!v) return v;
      const currentSettings = (v.notificationSettings as Record<string, any>) || {};
      return {
        ...v,
        notificationSettings: {
          ...currentSettings,
          [key]: value,
        },
      };
    });

  const slaPolicy = (data?.notificationSettings as Record<string, any> | undefined)?.slaEscalation as {
    enabled?: boolean;
    permissionCodes?: string[];
    matchMode?: 'any' | 'all';
  } | null | undefined;

  const whatsappSettings = data?.notificationSettings?.whatsapp;
  const defaultWhatsAppSettings: WhatsAppNotificationSettings = {
    enabled: false,
    provider: 'meta',
    sendReference: true,
    sendPin: true,
    sendTrackingUrl: false,
    notifyOnStatusChange: false,
    notifyOnResolved: false,
    notifyOnClosed: false,
  };

  const updateWhatsAppSettings = (patch: Partial<WhatsAppNotificationSettings>) =>
    changeSettings('whatsapp', {
      ...defaultWhatsAppSettings,
      ...whatsappSettings,
      ...patch,
    });

  const removeWhatsAppApiKey = () => {
    if (!window.confirm('هل أنت متأكد من إزالة مفتاح WhatsApp المحفوظ؟')) return;
    updateWhatsAppSettings({ apiKey: '', removeApiKey: true });
  };

  const updateSlaPolicy = (patch: Record<string, unknown>) => {
    changeSettings('slaEscalation', {
      enabled: true,
      permissionCodes: slaPolicy?.permissionCodes || [],
      matchMode: slaPolicy?.matchMode || 'any',
      ...patch,
    });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!data || !canManage || submittingRef.current) return;
    submittingRef.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const result = await saveOrganizationWithLogo({
        draft: data,
        saved: savedData,
        pending: pendingLogo,
        updateOrganization,
        uploadOrganizationLogo,
        deleteOrganizationLogo,
        revokeObjectUrl: (url) => URL.revokeObjectURL(url),
      });

      setSavedData(result.savedData);
      setData(result.nextDraft);
      setPendingLogo(result.nextPending);

      if (!result.ok) {
        setError(result.errorMessage || 'تعذر حفظ إعدادات المؤسسة.');
        // Keep identity synchronized if settings already committed before a logo error
        updateOrganizationIdentity(result.savedData.id, {
          name: result.savedData.legalName,
          shortName: result.savedData.shortName,
          slug: result.savedData.slug,
          logoUrl: result.savedData.logoUrl,
        });
        return;
      }

      setLogoPreviewFailedUrl(null);
      updateOrganizationIdentity(result.savedData.id, {
        name: result.savedData.legalName,
        shortName: result.savedData.shortName,
        slug: result.savedData.slug,
        logoUrl: result.savedData.logoUrl,
      });

      if (result.logoOperation === 'uploaded') {
        setNotice('تم حفظ إعدادات المؤسسة وشعارها بنجاح.');
      } else if (result.logoOperation === 'deleted') {
        setNotice('تم حفظ إعدادات المؤسسة وحذف الشعار بنجاح.');
      } else {
        setNotice('تم حفظ إعدادات المؤسسة.');
      }
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  };

  const handleLogoFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !canManage || saving) return;
    const outcome = selectPendingLogo(
      pendingLogo,
      file,
      (selected) => URL.createObjectURL(selected),
      (url) => URL.revokeObjectURL(url)
    );
    if (outcome.error) {
      setError(outcome.error);
      return;
    }
    setError('');
    setNotice('');
    setLogoPreviewFailedUrl(null);
    setPendingLogo(outcome.state);
  };

  const handleLogoDelete = () => {
    if (!canManage || saving) return;
    setError('');
    setNotice('');
    setLogoPreviewFailedUrl(null);
    setPendingLogo((prev) =>
      removePendingLogo(prev, Boolean(savedData?.logoUrl), (url) => URL.revokeObjectURL(url))
    );
  };

  const handleUndoLogoRemoval = () => {
    if (!canManage || saving) return;
    setError('');
    setNotice('');
    setLogoPreviewFailedUrl(null);
    setPendingLogo((prev) => resetPendingLogo(prev, (url) => URL.revokeObjectURL(url)));
  };

  const handleCancelChanges = () => {
    if (!savedData || saving) return;
    setData(savedData);
    setError('');
    setNotice('');
    setLogoPreviewFailedUrl(null);
    setPendingLogo((prev) => resetPendingLogo(prev, (url) => URL.revokeObjectURL(url)));
  };

  const hasPendingLogoChange = pendingLogo.file !== null || pendingLogo.removed;
  const hasUnsavedChanges = Boolean(
    hasPendingLogoChange || (data && savedData && JSON.stringify(data) !== JSON.stringify(savedData))
  );
  const resolvedLogoUrl = resolveDisplayedLogoUrl(savedData?.logoUrl ?? data?.logoUrl, pendingLogo, resolveApiAssetUrl);
  const showLogoImage = Boolean(resolvedLogoUrl) && logoPreviewFailedUrl !== resolvedLogoUrl;

  return (
    <>
      <PageHeader title="المؤسسة" description="إعدادات المؤسسة الحالية ضمن سياق العضوية الفعال." />
      <DataState loading={loading} error={error} empty={!data} onRetry={load}>
        {data && (
          <form className="card admin-settings-form" onSubmit={submit}>
            {notice && (
              <div className="admin-success" role="status">
                {notice}
              </div>
            )}
            <fieldset disabled={!canManage} className="admin-fieldset-reset">
            <div className="admin-form-grid">
              <label className="field">
                الاسم القانوني
                <input
                  value={data.legalName}
                  onChange={(e) => change('legalName', e.target.value)}
                  required
                />
              </label>
              <label className="field">
                معرّف البوابة (slug)
                <input
                  dir="ltr"
                  value={data.slug || ''}
                  onChange={(e) => change('slug', e.target.value)}
                  pattern="[a-z0-9]+(-[a-z0-9]+)*"
                  required
                />
              </label>
              <label className="field">
                الاسم المختصر
                <input
                  value={data.shortName || ''}
                  onChange={(e) => change('shortName', e.target.value || null)}
                />
              </label>
              <label className="field">
                البريد الإلكتروني
                <input
                  type="email"
                  dir="ltr"
                  value={data.email || ''}
                  onChange={(e) => change('email', e.target.value || null)}
                />
              </label>
              <label className="field">
                الهاتف
                <input
                  dir="ltr"
                  value={data.phone || ''}
                  onChange={(e) => change('phone', e.target.value || null)}
                />
              </label>
              <label className="field">
                الموقع الإلكتروني
                <input
                  type="url"
                  dir="ltr"
                  value={data.website || ''}
                  onChange={(e) => change('website', e.target.value || null)}
                />
              </label>

              {/* Cascading Location Selection: Country -> Governorate -> District */}
              <LocationSelect
                showCountry={true}
                isRequired={false}
                countryId={data.countryId || ''}
                governorateId={data.governorateId || ''}
                districtId={data.districtId || ''}
                onCountryChange={(val) => {
                  const numVal = val ? parseInt(val, 10) : null;
                  change('countryId', numVal);
                  change('governorateId', null);
                  change('districtId', null);
                }}
                onGovernorateChange={(val) => {
                  const numVal = val ? parseInt(val, 10) : null;
                  change('governorateId', numVal);
                  change('districtId', null);
                }}
                onDistrictChange={(val) => {
                  const numVal = val ? parseInt(val, 10) : null;
                  change('districtId', numVal);
                }}
              />

              <label className="field">
                المدينة
                <input
                  value={data.city || ''}
                  onChange={(e) => change('city', e.target.value || null)}
                />
              </label>
              <label className="field admin-field--full">
                العنوان
                <textarea
                  value={data.address || ''}
                  onChange={(e) => change('address', e.target.value || null)}
                />
              </label>
              <label className="field">
                سياسة الطلبات المجهولة
                <select
                  value={data.anonymousComplaintsPolicy}
                  onChange={(e) => change('anonymousComplaintsPolicy', e.target.value)}
                >
                  <option value="allowed">مسموح</option>
                  <option value="optional">اختياري</option>
                  <option value="not_allowed">غير مسموح</option>
                </select>
              </label>
              <label className="field">
                لغة الواجهة الافتراضية
                <select
                  value={data.defaultLanguage}
                  onChange={(e) => change('defaultLanguage', e.target.value)}
                >
                  <option value="ar">العربية</option>
                  <option value="en">English</option>
                </select>
              </label>
              <label className="field">
                اللون الأساسي
                <input
                  type="color"
                  value={data.primaryColor || '#0e5f66'}
                  onChange={(e) => change('primaryColor', e.target.value)}
                />
              </label>
              <label className="field">
                لون التمييز
                <input
                  type="color"
                  value={data.accentColor || '#a9782e'}
                  onChange={(e) => change('accentColor', e.target.value)}
                />
              </label>
              <div className="field admin-field--full">
                <span>شعار المؤسسة</span>
                <div className="mt-2 flex flex-wrap items-center gap-4">
                  {showLogoImage ? (
                    <div className="inline-flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-surface dark:bg-white/95">
                      <img
                        key={resolvedLogoUrl}
                        src={resolvedLogoUrl!}
                        alt={data.shortName || data.legalName}
                        width={64}
                        height={64}
                        onError={() => setLogoPreviewFailedUrl(resolvedLogoUrl)}
                        className="block h-full w-full object-cover"
                      />
                    </div>
                  ) : (
                    <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-lg border border-dashed border-border bg-[var(--color-surface-muted)] px-1 text-center text-xs text-muted">
                      لا يوجد شعار
                    </div>
                  )}
                  {canManage && (
                    <div className="flex flex-wrap gap-2">
                      <input
                        ref={logoInputRef}
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        className="hidden"
                        onChange={handleLogoFileChange}
                        disabled={saving}
                      />
                      <button
                        type="button"
                        className="btn btn-outline"
                        disabled={saving}
                        onClick={() => logoInputRef.current?.click()}
                      >
                        {resolvedLogoUrl ? 'استبدال الشعار' : 'اختيار شعار'}
                      </button>
                      {pendingLogo.file ? (
                        <button
                          type="button"
                          className="btn btn-outline"
                          disabled={saving}
                          onClick={handleLogoDelete}
                        >
                          إلغاء الشعار المحدد
                        </button>
                      ) : pendingLogo.removed ? (
                        <button
                          type="button"
                          className="btn btn-outline"
                          disabled={saving}
                          onClick={handleUndoLogoRemoval}
                        >
                          إلغاء حذف الشعار
                        </button>
                      ) : savedData?.logoUrl ? (
                        <button
                          type="button"
                          className="btn btn-outline"
                          disabled={saving}
                          onClick={handleLogoDelete}
                        >
                          حذف الشعار
                        </button>
                      ) : null}
                    </div>
                  )}
                </div>
                {pendingLogo.file && (
                  <p className="cd-assign-hint" role="status">
                    تم تجهيز معاينة الشعار الجديد ({pendingLogo.file.name}). لن يُرفع أو يُحفظ إلا بعد الضغط على «حفظ التغييرات».
                  </p>
                )}
                {pendingLogo.removed && (
                  <p className="cd-assign-hint" role="status">
                    تم تحديد الشعار للحذف. لن يُحذف فعلياً إلا بعد الضغط على «حفظ التغييرات».
                  </p>
                )}
                <small style={{ color: 'var(--color-text-muted)' }}>
                  الصيغ المدعومة: JPEG, PNG, WEBP — الحد الأقصى: 2 ميجابايت (لا يتم قبول ملفات SVG).
                </small>
              </div>
            </div>

            <hr style={{ margin: '32px 0', borderColor: 'var(--color-border)' }} />
            
            <div style={{ marginBottom: '16px' }}>
              <h3 style={{ fontSize: '1.1rem', color: 'var(--color-text-strong)', marginBottom: '4px' }}>WhatsApp Notifications</h3>
              <p style={{ color: 'var(--color-text-muted)', fontSize: '0.85rem' }}>
                تُحفظ هذه الإعدادات على مستوى المؤسسة. لا يتم إرسال رسائل فعلية في هذه المرحلة.
              </p>
            </div>

            <div className="admin-form-grid">
              <div className="field admin-field--full">
                <CheckboxRow
                  label="تفعيل إشعارات WhatsApp (Enable WhatsApp Notifications)"
                  checked={Boolean(whatsappSettings?.enabled)}
                  onChange={(e) => updateWhatsAppSettings({ enabled: e.target.checked })}
                />
              </div>

              {whatsappSettings?.enabled && (
                <>
                  <label className="field">
                    المزود (Provider)
                    <select
                      value={whatsappSettings.provider || 'meta'}
                      onChange={(e) => updateWhatsAppSettings({ provider: e.target.value as WhatsAppNotificationSettings['provider'] })}
                    >
                      <option value="meta">Meta</option>
                      <option value="twilio">Twilio</option>
                      <option value="custom">Custom</option>
                    </select>
                  </label>

                  {((data.notificationSettings as any)?.whatsapp?.provider) === 'meta' && (
                    <label className="field">
                      رقم الهاتف (Phone Number ID)
                      <input
                        dir="ltr"
                        maxLength={WHATSAPP_PHONE_NUMBER_ID_MAX_LENGTH}
                        value={whatsappSettings.phoneNumberId || ''}
                        onChange={(e) => updateWhatsAppSettings({ phoneNumberId: e.target.value })}
                      />
                    </label>
                  )}

                  <label className="field">
                    مفتاح الواجهة (API Key / Access Token)
                    <input
                      type="password"
                      dir="ltr"
                      maxLength={WHATSAPP_API_KEY_MAX_LENGTH}
                      value={whatsappSettings.apiKey || ''}
                      onChange={(e) => updateWhatsAppSettings({ apiKey: e.target.value, removeApiKey: false })}
                      placeholder={whatsappSettings.apiKey === '********' ? '********' : ''}
                    />
                  </label>
                  {whatsappSettings.apiKey && whatsappSettings.apiKey !== '********' && !whatsappSettings.removeApiKey && (
                    <p className="cd-assign-hint admin-field--full" role="status">
                      إدخال مفتاح بديل يلغي طلب الإزالة المعلّق. لن يُحفظ المفتاح البديل إلا بعد إرسال نموذج الإعدادات.
                    </p>
                  )}
                  {(whatsappSettings.apiKey === '********' || whatsappSettings.removeApiKey) && (
                    <div className="field admin-field--full">
                      <button
                        type="button"
                        className="btn btn-outline"
                        onClick={() => {
                          if (whatsappSettings.removeApiKey) {
                            updateWhatsAppSettings({ apiKey: '********', removeApiKey: false });
                          } else {
                            removeWhatsAppApiKey();
                          }
                        }}
                      >
                        {whatsappSettings.removeApiKey ? 'إلغاء إزالة مفتاح WhatsApp' : 'إزالة مفتاح WhatsApp المحفوظ'}
                      </button>
                      {whatsappSettings.removeApiKey && (
                        <p className="cd-assign-hint" role="status">
                          تم طلب إزالة مفتاح WhatsApp المحفوظ. لن تتم الإزالة إلا بعد إرسال نموذج الإعدادات.
                        </p>
                      )}
                    </div>
                  )}

                  <fieldset className="admin-field--full" style={{ marginTop: '8px' }}>
                    <legend>رسائل الاستلام</legend>
                    <div style={{ display: 'flex', gap: '32px', flexWrap: 'wrap' }}>
                      <CheckboxRow
                        label="إرسال رقم المرجع"
                        checked={whatsappSettings.sendReference ?? true}
                        onChange={(e) => updateWhatsAppSettings({ sendReference: e.target.checked })}
                      />
                      <CheckboxRow
                        label="إرسال رمز التتبع"
                        checked={whatsappSettings.sendPin ?? true}
                        onChange={(e) => updateWhatsAppSettings({ sendPin: e.target.checked })}
                      />
                      <CheckboxRow
                        label="إرسال رابط التتبع"
                        checked={Boolean(whatsappSettings.sendTrackingUrl)}
                        onChange={(e) => updateWhatsAppSettings({ sendTrackingUrl: e.target.checked })}
                      />
                    </div>
                  </fieldset>

                  <fieldset className="admin-field--full" style={{ marginTop: '8px' }}>
                    <legend>إشعارات تغيّر الحالة — إعدادات للمرحلة اللاحقة</legend>
                    <p id="whatsapp-status-options-help" style={{ color: 'var(--color-text-muted)', fontSize: '0.85rem' }}>
                      لا يتم توصيل هذه الخيارات بانتقالات الشكاوى أو إرسال الرسائل في Phase 1.
                      تحفظ الخيارات الفرعية، لكنها تبقى غير فعالة ما لم يتم تفعيل الخيار الرئيسي.
                    </p>
                    <div style={{ display: 'flex', gap: '32px', flexWrap: 'wrap' }}>
                      <CheckboxRow
                        label="تفعيل إشعارات تغيّر الحالة"
                        checked={Boolean(whatsappSettings.notifyOnStatusChange)}
                        onChange={(e) => updateWhatsAppSettings({ notifyOnStatusChange: e.target.checked })}
                      />
                      <CheckboxRow
                        label="عند الحل"
                        checked={Boolean(whatsappSettings.notifyOnResolved)}
                        disabled={!whatsappSettings.notifyOnStatusChange}
                        aria-describedby="whatsapp-status-options-help"
                        onChange={(e) => updateWhatsAppSettings({ notifyOnResolved: e.target.checked })}
                      />
                      <CheckboxRow
                        label="عند الإغلاق"
                        checked={Boolean(whatsappSettings.notifyOnClosed)}
                        disabled={!whatsappSettings.notifyOnStatusChange}
                        aria-describedby="whatsapp-status-options-help"
                        onChange={(e) => updateWhatsAppSettings({ notifyOnClosed: e.target.checked })}
                      />
                    </div>
                  </fieldset>
                </>
              )}
            </div>

            <hr style={{ margin: '32px 0', borderColor: 'var(--color-border)' }} />

            <div style={{ marginBottom: '16px' }}>
              <h3 style={{ fontSize: '1.1rem', color: 'var(--color-text-strong)', marginBottom: '4px' }}>SLA Escalation Recipients</h3>
              <p style={{ color: 'var(--color-text-muted)', fontSize: '0.85rem' }}>
                اختر صلاحيات RBAC الحالية التي تؤهل المستخدمين ذوي النطاق العام داخل المؤسسة لاستلام تصعيدات SLA. لا يتم استخدام اسم الدور لتحديد المستلمين.
              </p>
            </div>

            <div className="admin-form-grid">
              <div className="field admin-field--full">
                <CheckboxRow
                  label="تفعيل المستلمين الاحتياطيين لتصعيدات SLA"
                  checked={Boolean(slaPolicy?.enabled)}
                  onChange={(e) => changeSettings('slaEscalation', e.target.checked ? {
                    enabled: true,
                    permissionCodes: slaPolicy?.permissionCodes || [],
                    matchMode: slaPolicy?.matchMode || 'any',
                  } : null)}
                />
              </div>

              {slaPolicy?.enabled && (
                <>
                  <label className="field admin-field--full">
                    رموز الصلاحيات (مفصولة بفواصل)
                    <input
                      dir="ltr"
                      value={(slaPolicy.permissionCodes || []).join(', ')}
                      onChange={(e) => updateSlaPolicy({
                        permissionCodes: e.target.value.split(',').map((code) => code.trim()).filter(Boolean),
                      })}
                      placeholder="complaints.escalate"
                    />
                    <small>يجب أن تكون الرموز موجودة في كتالوج الصلاحيات وليست صلاحيات منصة.</small>
                  </label>

                  <label className="field">
                    طريقة المطابقة
                    <select
                      value={slaPolicy.matchMode || 'any'}
                      onChange={(e) => updateSlaPolicy({ matchMode: e.target.value })}
                    >
                      <option value="any">أي صلاحية</option>
                      <option value="all">كل الصلاحيات</option>
                    </select>
                  </label>
                </>
              )}
            </div>
            </fieldset>
            {canManage && <footer className="admin-form-footer" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? 'جارٍ الحفظ…' : 'حفظ التغييرات'}
              </button>
              <button
                type="button"
                className="btn btn-outline"
                disabled={saving || !hasUnsavedChanges}
                onClick={handleCancelChanges}
              >
                إلغاء التغييرات
              </button>
            </footer>}
          </form>
        )}
      </DataState>
    </>
  );
}
