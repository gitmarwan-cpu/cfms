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
    <div
      role="alert"
      aria-live="assertive"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: '10px',
        padding: '10px 16px',
        background: '#7c2d12',
        color: '#fff7ed',
        fontSize: '0.9rem',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <AlertTriangle size={18} aria-hidden="true" />
        <strong>وضع الدخول بالنيابة نشط</strong>
        <span>
          — الفاعل الحقيقي: <strong>{session.actorName}</strong> · تتصفح نيابة عن:{' '}
          <strong>{session.targetUserName}</strong>
        </span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        <StatusBadge tone="warning">تذكرة: {session.ticketId}</StatusBadge>
        <StatusBadge tone="neutral">جلسة #{session.id}</StatusBadge>
      </div>
    </div>
  );
}
