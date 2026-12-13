import { useEffect, useState, type FormEvent } from 'react';
import { FormDialog } from '../AdminUi';
import { fetchOrganizationNodes, type OrganizationNodeDto } from '../../../api/adminApi';
import { updateUser, type ManagedUser, type UpdateUserInput } from '../../../api/usersApi';
import type { ApiClientError } from '../../../api/axiosClient';

interface UserEditDialogProps {
  user: ManagedUser;
  onClose: () => void;
  onSaved: (updated: ManagedUser) => void;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Edit-user dialog backed by PUT /users/:userId (users.update / users.manage).
 * Supports: fullName, email, primaryOrganizationNodeId.
 */
export default function UserEditDialog({ user, onClose, onSaved }: UserEditDialogProps) {
  const [fullName, setFullName] = useState(user.fullName);
  const [email, setEmail] = useState(user.email);
  const [primaryNodeId, setPrimaryNodeId] = useState<string>(
    user.primaryOrganizationNodeId ? String(user.primaryOrganizationNodeId) : ''
  );
  const [nodes, setNodes] = useState<OrganizationNodeDto[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let mounted = true;
    fetchOrganizationNodes()
      .then((list) => {
        if (mounted) setNodes(list);
      })
      .catch(() => {
        if (mounted) setNodes([]);
      });
    return () => {
      mounted = false;
    };
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError('');

    const trimmedName = fullName.trim();
    const trimmedEmail = email.trim();

    if (trimmedName.length < 2) {
      setError('الاسم الكامل يجب أن يكون حرفين على الأقل.');
      return;
    }
    if (!EMAIL_PATTERN.test(trimmedEmail)) {
      setError('البريد الإلكتروني غير صالح.');
      return;
    }

    const nextNodeId = primaryNodeId ? Number(primaryNodeId) : null;
    const payload: UpdateUserInput = {};
    if (trimmedName !== user.fullName) payload.fullName = trimmedName;
    if (trimmedEmail !== user.email) payload.email = trimmedEmail;
    if (nextNodeId !== (user.primaryOrganizationNodeId ?? null)) {
      payload.primaryOrganizationNodeId = nextNodeId;
    }

    if (Object.keys(payload).length === 0) {
      onClose();
      return;
    }

    setSaving(true);
    try {
      const updated = await updateUser(user.id, payload);
      onSaved(updated);
    } catch (err) {
      const apiErr = err as ApiClientError;
      setError(apiErr.message || 'تعذر تحديث بيانات المستخدم. حاول مرة أخرى.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <FormDialog
      title={`تعديل: ${user.fullName}`}
      onClose={onClose}
      onSubmit={submit}
      saving={saving}
      error={error}
      submitLabel="حفظ التغييرات"
    >
      <div className="admin-form-grid">
        <label className="field admin-field--full">
          الاسم الكامل
          <input
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            autoComplete="name"
            required
            maxLength={150}
          />
        </label>
        <label className="field admin-field--full">
          البريد الإلكتروني
          <input
            type="email"
            dir="ltr"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
            required
          />
        </label>
        <label className="field admin-field--full">
          الوحدة التنظيمية الأساسية
          <select
            value={primaryNodeId}
            onChange={(e) => setPrimaryNodeId(e.target.value)}
          >
            <option value="">غير محددة (على مستوى المؤسسة)</option>
            {nodes
              .filter((node) => node.isActive || node.id === user.primaryOrganizationNodeId)
              .map((node) => (
                <option key={node.id} value={node.id}>
                  {node.name}{node.code ? ` (${node.code})` : ''}{!node.isActive ? ' — غير مفعّلة' : ''}
                </option>
              ))}
          </select>
        </label>
      </div>
    </FormDialog>
  );
}
