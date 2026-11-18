import { useState, type FormEvent } from 'react';
import { useOrganization } from '../context/OrganizationContext';
import { respondToInformationRequest, submitFeedback, trackComplaint, type TrackedComplaint } from '../api/complaintApi';

const STATUS_STEPS = ['new', 'in_review', 'resolved', 'closed'];

export default function TrackComplaintPage() {
  const { orgSlug } = useOrganization() || {};
  const [referenceCode, setReferenceCode] = useState('');
  const [pin, setPin] = useState('');
  const [result, setResult] = useState<TrackedComplaint | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [responseText, setResponseText] = useState<Record<number, string>>({});
  const [responseError, setResponseError] = useState('');
  const [responseSaving, setResponseSaving] = useState<number | null>(null);
  const [feedbackRating, setFeedbackRating] = useState(0);
  const [feedbackComment, setFeedbackComment] = useState('');
  const [feedbackError, setFeedbackError] = useState('');
  const [feedbackSaving, setFeedbackSaving] = useState(false);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError('');
    setResult(null);

    if (!referenceCode.trim() || pin.trim().length !== 6) {
      setError('الرجاء إدخال الرقم المرجعي ورمز متابعة مكوّن من 6 أرقام');
      return;
    }

    setLoading(true);
    try {
      const data = await trackComplaint(orgSlug, referenceCode.trim(), pin.trim());
      setResult(data);
    } catch (error) {
      const err = error as { message?: string };
      setError(err.message || 'تعذر العثور على طلب مطابق لهذه البيانات');
    } finally {
      setLoading(false);
    }
  };

  const currentStepIndex = result ? STATUS_STEPS.indexOf(result.status) : -1;

  const handleResponse = async (requestId: number) => {
    const response = responseText[requestId]?.trim();
    if (!response) return;
    setResponseError('');
    setResponseSaving(requestId);
    try {
      await respondToInformationRequest(orgSlug, referenceCode.trim(), pin.trim(), requestId, response);
      setResponseText((current) => ({ ...current, [requestId]: '' }));
      const updated = await trackComplaint(orgSlug, referenceCode.trim(), pin.trim());
      setResult(updated);
    } catch (error) {
      const err = error as { message?: string };
      setResponseError(err.message || 'تعذر إرسال الاستجابة');
    } finally {
      setResponseSaving(null);
    }
  };

  const handleFeedback = async () => {
    if (!feedbackRating) return;
    setFeedbackError('');
    setFeedbackSaving(true);
    try {
      await submitFeedback(orgSlug, referenceCode.trim(), pin.trim(), feedbackRating, feedbackComment);
      const updated = await trackComplaint(orgSlug, referenceCode.trim(), pin.trim());
      setResult(updated);
      setFeedbackComment('');
    } catch (error) {
      const err = error as { message?: string };
      setFeedbackError(err.message || 'تعذر إرسال التقييم');
    } finally {
      setFeedbackSaving(false);
    }
  };

  return (
    <div className="card">
      <div className="card__header">
        <h2>متابعة طلب</h2>
        <p>أدخل الرقم المرجعي ورمز المتابعة (PIN) اللذين حصلت عليهما عند تقديم طلبك</p>
      </div>
      <div className="card__body">
        <form onSubmit={handleSubmit} noValidate>
          <div className="field">
            <label htmlFor="referenceCode">الرقم المرجعي</label>
            <input
              id="referenceCode"
              type="text"
              value={referenceCode}
              onChange={(e) => setReferenceCode(e.target.value)}
              placeholder="CFMS-2026-000123"
            />
          </div>
          <div className="field">
            <label htmlFor="pin">رمز المتابعة (PIN)</label>
            <input
              id="pin"
              type="text"
              inputMode="numeric"
              maxLength={6}
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
              placeholder="6 أرقام"
            />
          </div>

          {error && <div className="alert alert-danger">{error}</div>}

          <button className="btn btn-primary" type="submit" disabled={loading}>
            {loading ? 'جارٍ البحث...' : 'عرض حالة الطلب'}
          </button>
        </form>

        {result && (
          <div className="tracking-result">
            <h3>{result.statusLabel}</h3>
            {result.status === 'rejected' ? (
              <p className="tracking-status-final">{result.statusLabel}</p>
            ) : (
              <ol className="tracking-steps">
                {STATUS_STEPS.map((step, index) => (
                  <li key={step} className={index <= currentStepIndex ? 'is-done' : ''}>
                    {step === 'new' && 'تم استلام الطلب'}
                    {step === 'in_review' && 'قيد المراجعة'}
                    {step === 'resolved' && 'تم الحل'}
                    {step === 'closed' && 'أُغلق'}
                  </li>
                ))}
              </ol>
            )}
            <p>تاريخ الإرسال: {new Date(result.submittedAt).toLocaleDateString('ar')}</p>
            <p>آخر تحديث: {new Date(result.lastUpdatedAt).toLocaleDateString('ar')}</p>
            {result.statusHistory.length > 0 && (
              <div className="tracking-communications">
                <h4>ما حدث حتى الآن</h4>
                {result.statusHistory.map((event, index) => (
                  <p key={`${event.toStatus}-${event.createdAt}-${index}`}>
                    {event.toStatus === 'new' ? 'تم استلام الطلب' : event.toStatus === 'in_review' ? 'بدأت المراجعة' : event.toStatus === 'resolved' ? 'تم حل الطلب' : event.toStatus === 'closed' ? 'أُغلق الطلب' : 'أُغلق الطلب'} — {new Date(event.createdAt).toLocaleDateString('ar')}
                  </p>
                ))}
              </div>
            )}
            {result.communications.length > 0 && (
              <div className="tracking-communications">
                <h4>التواصل</h4>
                {result.communications.map((communication) => (
                  <div key={`${communication.type}-${communication.id}`} className="tracking-communication">
                    <strong>{communication.type === 'complainant_message' ? 'رسالة من الجهة' : communication.type === 'information_request' ? 'طلب معلومات إضافية' : 'تم استلام معلوماتك'}</strong>
                    <p>{communication.content}</p>
                    {communication.type === 'information_request' && communication.status !== 'responded' && communication.requestId && (
                      <>
                        <textarea value={responseText[communication.requestId] || ''} onChange={(event) => setResponseText((current) => ({ ...current, [communication.requestId as number]: event.target.value }))} maxLength={5000} placeholder="اكتب المعلومات المطلوبة هنا" />
                        <button className="btn btn-primary" type="button" onClick={() => handleResponse(communication.requestId as number)} disabled={responseSaving === communication.requestId || !responseText[communication.requestId]?.trim()}>
                          {responseSaving === communication.requestId ? 'جارٍ الإرسال…' : 'إرسال المعلومات'}
                        </button>
                      </>
                    )}
                  </div>
                ))}
                {responseError && <div className="alert alert-danger">{responseError}</div>}
              </div>
            )}
            {result.feedbackAvailable && (
              <div className="tracking-feedback">
                <h4>كيف تقيّم معالجة طلبك؟</h4>
                {result.feedback ? (
                  <>
                    <p>تم استلام تقييمك: {result.feedback.rating} من 5</p>
                    {result.feedback.comment && <p>{result.feedback.comment}</p>}
                  </>
                ) : (
                  <>
                    <div className="tracking-rating" role="radiogroup" aria-label="التقييم من 1 إلى 5">
                      {[1, 2, 3, 4, 5].map((rating) => (
                        <button key={rating} type="button" className={feedbackRating === rating ? 'is-selected' : ''} onClick={() => setFeedbackRating(rating)} aria-label={`${rating} من 5`}>{rating}</button>
                      ))}
                    </div>
                    <textarea value={feedbackComment} onChange={(event) => setFeedbackComment(event.target.value)} maxLength={2000} placeholder="تعليق اختياري" />
                    {feedbackError && <div className="alert alert-danger">{feedbackError}</div>}
                    <button className="btn btn-primary" type="button" onClick={handleFeedback} disabled={feedbackSaving || !feedbackRating}>
                      {feedbackSaving ? 'جارٍ الإرسال…' : 'إرسال التقييم'}
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
