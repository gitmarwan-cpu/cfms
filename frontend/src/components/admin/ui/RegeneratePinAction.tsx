import { useState } from 'react';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { regenerateTrackingPin } from '../../../api/adminApi';
import { useToast } from './Toast';
import { RefreshCw } from 'lucide-react';
import type { ApiClientError } from '../../../api/axiosClient';

interface RegeneratePinActionProps {
  complaintId: number;
  onSuccess: () => void;
}

export function RegeneratePinAction({ complaintId, onSuccess }: RegeneratePinActionProps) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const { showToast } = useToast();

  const handleConfirm = async () => {
    try {
      setLoading(true);
      const res = await regenerateTrackingPin(complaintId);
      showToast('success', res.message || 'تم إعادة التوليد بنجاح');
      setOpen(false);
      onSuccess();
    } catch (err) {
      const apiErr = err as ApiClientError;
      const message = apiErr.status === 503
        ? 'إعادة توليد رمز المتابعة غير متاحة حاليًا؛ لم يتغير الرمز الحالي.'
        : apiErr.message || 'حدث خطأ أثناء إعادة توليد الرمز';
      showToast('error', message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <button 
        type="button" 
        onClick={() => setOpen(true)}
        className="ds-btn ds-btn--outline ds-btn--icon-sm"
        title="إعادة توليد رمز المتابعة"
        aria-label="إعادة توليد رمز المتابعة"
      >
        <RefreshCw size={14} aria-hidden="true" />
      </button>

      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="إعادة توليد رمز المتابعة"
      >
        <div className="p-4">
          <p className="mb-4 text-sm text-foreground">
            إعادة توليد الرمز غير متاحة حاليًا لأن قناة تسليم آمنة غير مفعلة. سيبقى رمز المتابعة الحالي صالحًا ولن يتغير.
          </p>
          <div className="flex justify-end gap-2 mt-6">
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={loading}>
              إلغاء
            </Button>
            <Button variant="primary" onClick={handleConfirm} disabled={loading} loading={loading}>
              إعادة المحاولة
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
