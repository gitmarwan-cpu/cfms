import { AlertTriangle } from 'lucide-react';
import { StatusBadge } from '../ui/StatusBadge';

export interface ActiveImpersonationSession {
  id: number;
  actorName: string;
  actorEmail?: string;
  targetUserName: string;
  ticketId: string;
  expiresAt: string;
}

interface ImpersonationBannerProps {
  session?: ActiveImpersonationSession | null;
}

/**
 * Visible dual-identity warning banner required by RBAC-FOUNDATION-RULES-v1.2 §9.
 * Remains hidden unless an authenticated, backend-verified impersonation session is active.
 */
export default function ImpersonationBanner({ session }: ImpersonationBannerProps) {
  if (!session) return null;

  return (
    <div role="alert" aria-live="assertive" className="impersonation-banner">
      <div className="impersonation-banner__summary">
        <AlertTriangle size={18} aria-hidden="true" />
        <strong>وضع الدخول بالنيابة نشط</strong>
        <span>
          — الفاعل الحقيقي: <strong>{session.actorName}</strong> · تتصفح نيابة عن:{' '}
          <strong>{session.targetUserName}</strong>
        </span>
      </div>
      <div className="impersonation-banner__badges">
        <StatusBadge tone="warning">تذكرة: {session.ticketId}</StatusBadge>
        <StatusBadge tone="neutral">جلسة #{session.id}</StatusBadge>
      </div>
    </div>
  );
}
