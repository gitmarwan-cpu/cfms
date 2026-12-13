import { useCallback, useEffect, useState } from 'react';
import { fetchOrganizationNodes, type OrganizationNodeDto, type Permission } from '../../../api/adminApi';
import {
  fetchUserPermissionOverrides, fetchUserSessions, revokeAllUserSessions, revokeUserPermissionOverride,
  revokeUserSession, setUserPermissionOverride, type UserPermissionOverride, type UserSession,
} from '../../../api/usersApi';
import type { ApiClientError } from '../../../api/axiosClient';
import { formatDateTime } from '../../../utils/dateTime';
import { StatusBadge } from '../../ui/StatusBadge';

interface UserSecurityPanelProps {
  userId: number;
  permissions: Permission[];
  canViewOverrides: boolean;
  canAssignPermissions: boolean;
  canViewSessions: boolean;
  canRevokeSessions: boolean;
}

const getSessionStatus = (session: UserSession): { status: 'active' | 'revoked' | 'expired'; label: string; tone: 'success' | 'danger' | 'neutral' } => {
  if (session.status === 'revoked' || session.revokedAt) {
    return { status: 'revoked', label: 'ملغاة', tone: 'danger' };
  }
  if (session.status === 'expired' || new Date(session.expiresAt).getTime() <= Date.now()) {
    return { status: 'expired', label: 'منتهية', tone: 'neutral' };
  }
  return { status: 'active', label: 'نشطة', tone: 'success' };
};

export default function UserSecurityPanel({
  userId,
  permissions,
  canViewOverrides,
  canAssignPermissions,
  canViewSessions,
  canRevokeSessions,
}: UserSecurityPanelProps) {
  const [overrides, setOverrides] = useState<UserPermissionOverride[]>([]);
  const [sessions, setSessions] = useState<UserSession[]>([]);
  const [sessionPage, setSessionPage] = useState(1);
  const [sessionTotalPages, setSessionTotalPages] = useState(1);
  const [permissionId, setPermissionId] = useState('');
  const [effect, setEffect] = useState<'grant' | 'deny'>('grant');
  const [organizationNodeId, setOrganizationNodeId] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [nodes, setNodes] = useState<OrganizationNodeDto[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback((page = sessionPage) => {
    setError('');
    const tasks: Promise<void>[] = [];
    if (canViewOverrides) {
      tasks.push(
        fetchUserPermissionOverrides(userId).then((nextOverrides) => setOverrides(nextOverrides))
      );
    } else {
      setOverrides([]);
    }
    if (canViewSessions) {
      tasks.push(
        fetchUserSessions(userId, { page, limit: 20 }).then((res) => {
          setSessions(res.data);
          setSessionTotalPages(Math.max(1, res.pagination?.totalPages ?? 1));
        })
      );
    } else {
      setSessions([]);
      setSessionTotalPages(1);
    }
    Promise.all(tasks).catch((reason: ApiClientError) =>
      setError(reason.message || 'تعذر تحميل صلاحيات أو جلسات المستخدم.')
    );
  }, [canViewOverrides, canViewSessions, sessionPage, userId]);

  useEffect(() => {
    setSessionPage(1);
  }, [userId]);

  useEffect(() => {
    load(sessionPage);
  }, [load, sessionPage]);

  useEffect(() => {
    if (!canAssignPermissions && !canViewOverrides) return;
    fetchOrganizationNodes().then(setNodes).catch(() => setNodes([]));
  }, [canAssignPermissions, canViewOverrides]);

  if (!canViewOverrides && !canAssignPermissions && !canViewSessions && !canRevokeSessions) {
    return null;
  }

  const add = async () => {
    const parsed = Number(permissionId);
    if (!Number.isSafeInteger(parsed) || parsed < 1) return;
    setBusy(true);
    try {
      await setUserPermissionOverride(userId, {
        permissionId: parsed, effect,
        organizationNodeId: organizationNodeId ? Number(organizationNodeId) : null,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      });
      setPermissionId(''); setOrganizationNodeId(''); setExpiresAt(''); load(sessionPage);
    }
    catch (reason) { setError((reason as ApiClientError).message || 'تعذر تحديث الصلاحية الفردية.'); }
    finally { setBusy(false); }
  };
  const removeOverride = async (id: number) => {
    setBusy(true);
    try { await revokeUserPermissionOverride(id); load(sessionPage); }
    catch (reason) { setError((reason as ApiClientError).message || 'تعذر إلغاء الصلاحية الفردية.'); }
    finally { setBusy(false); }
  };
  const revokeSession = async (id: string) => {
    setBusy(true);
    try { await revokeUserSession(userId, id); load(sessionPage); }
    catch (reason) { setError((reason as ApiClientError).message || 'تعذر إلغاء الجلسة.'); }
    finally { setBusy(false); }
  };
  return <div className="card">
    <div className="card__header"><h2 style={{ fontSize: '1.1rem', margin: 0 }}>الصلاحيات الفردية والجلسات</h2></div>
    <div className="card__body">
      {error && <p className="alert alert-danger" role="alert">{error}</p>}
      {canAssignPermissions && <div className="admin-inline-form">
        <select value={permissionId} onChange={(event) => setPermissionId(event.target.value)} aria-label="الصلاحية الفردية">
          <option value="">اختر صلاحية…</option>
          {permissions.map((permission) => <option key={permission.id} value={permission.id}>{permission.code}</option>)}
        </select>
        <select value={effect} onChange={(event) => setEffect(event.target.value as 'grant' | 'deny')} aria-label="الأثر">
          <option value="grant">منح</option><option value="deny">رفض</option>
        </select>
        <select value={organizationNodeId} onChange={(event) => setOrganizationNodeId(event.target.value)} aria-label="نطاق العقدة التنظيمية">
          <option value="">المؤسسة كاملة</option>
          {nodes.filter((node) => node.isActive).map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}
        </select>
        <input type="datetime-local" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} aria-label="انتهاء الصلاحية (اختياري)" />
        <button className="btn btn-outline" type="button" disabled={busy || !permissionId} onClick={add}>حفظ</button>
      </div>}
      {canViewOverrides && <ul className="admin-assign-list">
        {overrides.filter((item) => item.revokedAt === null).map((item) => {
          const matchedNode = item.organizationNodeId !== null
            ? nodes.find((n) => n.id === item.organizationNodeId)
            : null;
          const scopeLabel = item.organizationNodeId === null
            ? 'المؤسسة كاملة'
            : (matchedNode?.name || `وحدة #${item.organizationNodeId}`);
          return (
            <li key={item.id} className="admin-assign-item">
              <span style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <strong dir="ltr">{item.permission.code}</strong>
                <StatusBadge tone={item.effect === 'grant' ? 'success' : 'danger'}>
                  {item.effect === 'grant' ? 'منح مباشر' : 'رفض مباشر'}
                </StatusBadge>
                <StatusBadge tone={item.organizationNodeId !== null ? 'info' : 'neutral'}>
                  {scopeLabel}
                </StatusBadge>
                {item.expiresAt && (
                  <small className="admin-muted">ينتهي: {formatDateTime(item.expiresAt)}</small>
                )}
              </span>
              {canAssignPermissions && <button type="button" className="admin-text-button danger" disabled={busy} onClick={() => removeOverride(item.id)}>إلغاء</button>}
            </li>
          );
        })}
      </ul>}
      {(canViewSessions || canRevokeSessions) && <>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '16px' }}>
          <strong>الجلسات والأجهزة</strong>
          {canRevokeSessions && <button type="button" className="admin-text-button danger" disabled={busy} onClick={() => { setBusy(true); revokeAllUserSessions(userId).then(() => load(sessionPage)).catch((reason: ApiClientError) => setError(reason.message)).finally(() => setBusy(false)); }}>إلغاء الكل</button>}
        </div>
        {canViewSessions && <>
          <ul className="admin-assign-list">
            {sessions.map((session) => {
              const badge = getSessionStatus(session);
              return <li key={session.id} className="admin-assign-item">
                <span>
                  <strong>{session.deviceId || 'جلسة ويب'}</strong>
                  <StatusBadge tone={badge.tone} className="us-pill-inline">{badge.label}</StatusBadge>
                  <small dir="ltr"> · {session.ipAddress || 'IP غير متاح'} · {formatDateTime(session.lastActivityAt)}</small>
                </span>
                {canRevokeSessions && badge.status === 'active' && <button type="button" className="admin-text-button danger" disabled={busy} onClick={() => revokeSession(session.id)}>إلغاء</button>}
              </li>;
            })}
          </ul>
          {sessionTotalPages > 1 && (
            <div className="admin-pagination" style={{ marginTop: '8px' }}>
              <button type="button" className="btn admin-pagination__btn" disabled={sessionPage <= 1 || busy} onClick={() => setSessionPage((p) => Math.max(1, p - 1))}>السابق</button>
              <span>صفحة {sessionPage} من {sessionTotalPages}</span>
              <button type="button" className="btn admin-pagination__btn" disabled={sessionPage >= sessionTotalPages || busy} onClick={() => setSessionPage((p) => Math.min(sessionTotalPages, p + 1))}>التالي</button>
            </div>
          )}
        </>}
      </>}
    </div>
  </div>;
}
