import { useState, useEffect } from 'react';
import type { Role } from '../../../api/adminApi';
import { fetchOrganizationNodes, type OrganizationNodeDto } from '../../../api/adminApi';
import type { UserRoleAssignment } from '../../../api/usersApi';
import { StatusBadge } from '../../ui/StatusBadge';

interface UserRolesPanelProps {
  /** All roles visible in the active organization. */
  roles: Role[];
  /** Current role assignments of the selected user. */
  assignments: UserRoleAssignment[];
  /** Set while any assign/revoke mutation is in flight. */
  busy: boolean;
  /** ID of the assignment currently being revoked (disables its button). */
  busyAssignmentId: number | null;
  canManage: boolean;
  onAssign: (roleId: number, organizationNodeId?: number | null) => void;
  onRevoke: (assignmentId: number) => void;
}

/** Role assignment manager for a single user (GET/POST /users/:userId/roles). */
export default function UserRolesPanel({
  roles,
  assignments,
  busy,
  busyAssignmentId,
  canManage,
  onAssign,
  onRevoke,
}: UserRolesPanelProps) {
  const [nextRoleId, setNextRoleId] = useState('');
  const [organizationNodeId, setOrganizationNodeId] = useState('');
  const [nodes, setNodes] = useState<OrganizationNodeDto[]>([]);
  useEffect(() => { fetchOrganizationNodes().then(setNodes).catch(() => setNodes([])); }, []);

  const selectedNodeId = organizationNodeId ? Number(organizationNodeId) : null;
  const availableRoles = roles.filter(
    (r) => r.isActive && !assignments.some((a) => a.roleId === r.id && (a.organizationNodeId ?? null) === selectedNodeId)
  );

  const handleAssign = () => {
    const parsed = Number(nextRoleId);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || busy) return;
    onAssign(parsed, organizationNodeId ? Number(organizationNodeId) : null);
    setNextRoleId('');
    setOrganizationNodeId('');
  };

  return (
    <div className="card">
      <div className="card__header">
        <h2 style={{ fontSize: '1.1rem', margin: 0 }}>الأدوار</h2>
      </div>
      <div className="card__body">
        {assignments.length === 0 ? (
          <p className="admin-assign-note">لا توجد أدوار مخصصة لهذا المستخدم بعد.</p>
        ) : (
          <ul className="admin-assign-list">
            {assignments.map((a) => {
              const scopeLabel = a.organizationNode
                ? (a.organizationNode.shortName || a.organizationNode.legalName)
                : 'المؤسسة كاملة';
              return (
                <li key={a.id} className="admin-assign-item">
                  <span style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <strong>{a.role.nameAr}</strong>
                    {a.role.nameEn && <small> · {a.role.nameEn}</small>}
                    <StatusBadge tone={a.organizationNode ? 'info' : 'neutral'}>{scopeLabel}</StatusBadge>
                  </span>
                  {canManage && (
                    <button
                      type="button"
                      className="admin-text-button danger"
                      onClick={() => onRevoke(a.id)}
                      disabled={busy}
                      aria-label={`إلغاء دور ${a.role.nameAr}`}
                    >
                      {busyAssignmentId === a.id ? '…' : 'إلغاء'}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {canManage && availableRoles.length > 0 && (
          <form
            className="admin-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              handleAssign();
            }}
          >
            <label className="field">
              <select
                value={nextRoleId}
                onChange={(e) => setNextRoleId(e.target.value)}
                aria-label="الدور المراد إسناده"
              >
                <option value="">إسناد دور…</option>
                {availableRoles.map((role) => (
                  <option key={role.id} value={role.id}>
                    {role.nameAr}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <select value={organizationNodeId} onChange={(e) => setOrganizationNodeId(e.target.value)} aria-label="نطاق الدور">
                <option value="">المؤسسة كاملة</option>
                {nodes.filter((node) => node.isActive).map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}
              </select>
            </label>
            <button type="submit" className="btn btn-outline" disabled={!nextRoleId || busy}>
              إسناد
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
