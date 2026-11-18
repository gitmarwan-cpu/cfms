import { useEffect, useState, useCallback } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext';
import {
  fetchComplaints,
  type AdminComplaint,
  type PaginationInfo,
  type ComplaintStatus,
  type SlaStatus,
} from '../../api/adminApi';
import type { ApiClientError } from '../../api/axiosClient';
import { formatDate, formatDateTime } from '../../utils/dateTime';
import { AlertTriangle, Eye } from 'lucide-react';
import SearchInput from '../../components/patterns/SearchInput';
import Pagination from '../../components/patterns/Pagination';
import { RegeneratePinAction } from '../../components/admin/ui/RegeneratePinAction';

const STATUS_LABELS: Record<ComplaintStatus, string> = {
  new: 'جديد',
  in_review: 'قيد المراجعة',
  resolved: 'تم الحل',
  closed: 'مغلق',
  rejected: 'مرفوض',
};



const SLA_STATUS_LABELS: Record<SlaStatus, { label: string; tone: string }> = {
  on_track: { label: 'ضمن المهلة', tone: 'on_track' },
  overdue: { label: 'متأخر', tone: 'overdue' },
  met: { label: 'تم الالتزام', tone: 'met' },
  none: { label: '-', tone: 'none' },
};

export default function ComplaintListPage() {
  const { currentOrganization, currentOrganizationId, user, hasPermission } = useAuth();
  const organizationId = currentOrganizationId ?? user?.defaultOrganizationId ?? null;
  // Regenerating the tracking PIN is a mutation (`complaints.assign`); hide the action otherwise.
  const canAssign = organizationId !== null && organizationId !== undefined && hasPermission('complaints.assign', organizationId);
  const [complaints, setComplaints] = useState<AdminComplaint[]>([]);
  const [pagination, setPagination] = useState<PaginationInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [searchParams, setSearchParams] = useSearchParams();
  const [page, setPage] = useState(() => {
    const p = parseInt(searchParams.get('page') ?? '1', 10);
    return Number.isFinite(p) && p > 0 ? p : 1;
  });
  const [statusFilter, setStatusFilter] = useState(() => searchParams.get('status') ?? '');
  const [typeFilter, setTypeFilter] = useState(() => searchParams.get('type') ?? '');
  const [priorityFilter, setPriorityFilter] = useState(() => searchParams.get('priority') ?? '');
  const [slaFilter, setSlaFilter] = useState(() => searchParams.get('slaStatus') ?? '');
  const [assignmentFilter, setAssignmentFilter] = useState(() => searchParams.get('assignment') ?? 'all');
  const [isSensitiveFilter, setIsSensitiveFilter] = useState(() => searchParams.get('sensitive') ?? '');
  const [searchInput, setSearchInput] = useState(() => searchParams.get('q') ?? '');
  const [searchQuery, setSearchQuery] = useState(() => searchParams.get('q') ?? '');

  const loadComplaints = useCallback(() => {
    setLoading(true);
    setError('');

    fetchComplaints({
      page,
      limit: 15,
      ...(statusFilter ? { status: statusFilter as ComplaintStatus } : {}),
      ...(typeFilter ? { type: typeFilter as 'complaint' | 'proposal' } : {}),
      ...(priorityFilter ? { priority: priorityFilter } : {}),
      ...(slaFilter ? { slaStatus: slaFilter as SlaStatus } : {}),
      ...(assignmentFilter !== 'all' ? { assignment: assignmentFilter as 'assigned' | 'unassigned' | 'mine' } : {}),
      ...(searchQuery ? { search: searchQuery } : {}),
      ...(isSensitiveFilter !== '' ? { isSensitive: isSensitiveFilter === 'true' } : {}),
    })
      .then((res) => {
        setComplaints(res.data);
        setPagination(res.pagination);
      })
      .catch((err) => {
        const apiErr = err as ApiClientError;
        setError(apiErr.message || 'حدث خطأ أثناء جلب الطلبات');
      })
      .finally(() => {
        setLoading(false);
      });
  }, [page, statusFilter, typeFilter, priorityFilter, slaFilter, assignmentFilter, searchQuery, isSensitiveFilter]);

  useEffect(() => {
    loadComplaints();
  }, [loadComplaints]);

  useEffect(() => {
    const trimmedSearch = searchInput.trim();
    if (trimmedSearch === searchQuery) return;
    const timer = window.setTimeout(() => {
      setSearchQuery(trimmedSearch);
      setPage(1);
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        if (trimmedSearch) next.set('q', trimmedSearch); else next.delete('q');
        next.delete('page');
        return next;
      }, { replace: true });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [searchInput, searchQuery, setSearchParams]);

  const handleFilterChange =
    (setter: React.Dispatch<React.SetStateAction<string>>, paramName: string) =>
    (e: React.ChangeEvent<HTMLSelectElement>) => {
      const val = e.target.value;
      setter(val);
      setPage(1);
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        if (val) next.set(paramName, val); else next.delete(paramName);
        next.delete('page');
        return next;
      }, { replace: true });
    };

  return (
    <div>
      <div className="cd-page-head">
        <h1 className="admin-page-title">صندوق الشكاوى والمقترحات</h1>
        <div className="admin-page-actions">
          {currentOrganization?.slug && (
            <Link to={`/${currentOrganization.slug}`} className="btn btn-primary">
              إضافة شكوى
            </Link>
          )}
        </div>
      </div>

      {/* Filters */}
      <div className="card cl-card">
        <div className="card__body cl-filter-row">
          <SearchInput
            className="cl-filter-search"
            label="بحث خادمي"
            placeholder="رقم المرجع، الاسم، أو نص الطلب..."
            value={searchInput}
            onChange={setSearchInput}
          />
          <div className="field cl-filter-field">
            <label htmlFor="statusFilter">الحالة</label>
            <select
              id="statusFilter"
              value={statusFilter}
              onChange={handleFilterChange(setStatusFilter, 'status')}
            >
              <option value="">الكل</option>
              {Object.entries(STATUS_LABELS).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </div>
          <div className="field cl-filter-field">
            <label htmlFor="typeFilter">النوع</label>
            <select id="typeFilter" value={typeFilter} onChange={handleFilterChange(setTypeFilter, 'type')}>
              <option value="">الكل</option>
              <option value="complaint">شكوى</option>
              <option value="proposal">مقترح</option>
            </select>
          </div>
          <div className="field cl-filter-field">
            <label htmlFor="priorityFilter">الأولوية</label>
            <select id="priorityFilter" value={priorityFilter} onChange={handleFilterChange(setPriorityFilter, 'priority')}>
              <option value="">الكل</option>
              <option value="urgent">عاجلة</option>
              <option value="high">عالية</option>
              <option value="medium">متوسطة</option>
              <option value="low">منخفضة</option>
            </select>
          </div>
          <div className="field cl-filter-field">
            <label htmlFor="slaFilter">حالة SLA</label>
            <select id="slaFilter" value={slaFilter} onChange={handleFilterChange(setSlaFilter, 'slaStatus')}>
              <option value="">الكل</option>
              {Object.entries(SLA_STATUS_LABELS).map(([value, meta]) => (
                <option key={value} value={value}>{meta.label}</option>
              ))}
            </select>
          </div>
          <div className="field cl-filter-field">
            <label htmlFor="assignmentFilter">التعيين</label>
            <select id="assignmentFilter" value={assignmentFilter} onChange={handleFilterChange(setAssignmentFilter, 'assignment')}>
              <option value="all">الكل</option>
              <option value="mine">المسندة إليّ</option>
              <option value="assigned">المسندة لأي مسؤول</option>
              <option value="unassigned">غير مسندة</option>
            </select>
          </div>
          <div className="field cl-filter-field">
            <label htmlFor="isSensitiveFilter">مستوى الحساسية</label>
            <select
              id="isSensitiveFilter"
              value={isSensitiveFilter}
              onChange={handleFilterChange(setIsSensitiveFilter, 'sensitive')}
            >
              <option value="">الكل</option>
              <option value="true">حساس فقط</option>
              <option value="false">غير حساس فقط</option>
            </select>
          </div>
        </div>
      </div>

      {error && <div className="alert alert-danger cl-alert">{error}</div>}

      {/* Table */}
      <div className="card cl-table-card">
        <div className="cl-scroll">
          <table className="admin-table cl-table">
            <thead>
              <tr>
                <th>الرقم المرجعي</th>
                <th className="cl-table__center">رمز المتابعة</th>
                <th>مقدم الطلب</th>
                <th>النوع</th>
                <th>الأولوية</th>
                <th>المسؤول</th>
                <th>التصنيف</th>
                <th>الحالة</th>
                <th>حالة المهلة (SLA)</th>
                <th>تاريخ الإنشاء</th>
                <th>الإجراءات</th>
              </tr>
            </thead>
            <tbody>
              {loading && complaints.length === 0 ? (
                <tr>
                  <td colSpan={11} className="cl-empty">
                    جاري التحميل...
                  </td>
                </tr>
              ) : complaints.length === 0 ? (
                <tr>
                  <td
                    colSpan={11}
                    className="cl-empty"
                  >
                    لا توجد طلبات تطابق معايير البحث
                  </td>
                </tr>
              ) : (
                complaints.map((item) => {
                  return (
                    <tr
                      key={item.id}
                      className={`${item.isSensitive ? 'admin-table__row--sensitive ' : ''}${item.slaStatus === 'overdue' ? 'cl-row--overdue' : ''}`}
                    >
                      <td className="cl-table__nowrap">
                        <Link
                          to={`/admin/complaints/${item.id}`}
                          className="admin-table__link"
                        >
                          {item.referenceCode}
                        </Link>
                        {item.isSensitive && (
                          <span className="admin-badge admin-badge--danger cl-sens-badge">
                            <AlertTriangle size={12} aria-hidden="true" /> حساس
                          </span>
                        )}
                      </td>
                      <td className="cl-table__center cl-table__nowrap">
                        {canAssign ? (
                          <RegeneratePinAction
                            complaintId={item.id}
                            onSuccess={loadComplaints}
                          />
                        ) : (
                          <span className="admin-muted">—</span>
                        )}
                      </td>
                      <td>
                        {item.isAnonymous || !item.consentGiven ? (
                          <span className="admin-muted cl-cell-clip">سري</span>
                        ) : (
                          <span className="cl-cell-clip">
                            {item.complainant?.fullName || "-"}
                          </span>
                        )}
                      </td>
                      <td className="cl-table__nowrap">
                        <span className={`cl-type cl-type--${item.type}`}>
                          {item.type === "complaint" ? "شكوى" : "مقترح"}
                        </span>
                      </td>
                      <td className="cl-table__nowrap">
                        {item.priorityItem?.labelAr || <span className="admin-muted">غير محددة</span>}
                      </td>
                      <td>
                        {item.assignedTo?.fullName || item.assignedToOrganization?.name || (
                          <span className="admin-muted">غير مسندة</span>
                        )}
                      </td>
                      <td>
                        <span className="cl-cell-clip">
                          {item.categoryItem?.labelAr || "-"}
                        </span>
                      </td>
                      <td className="cl-table__nowrap">
                        <span
                          className={"admin-status-badge cd-status cs-" + item.status}
                        >
                          {STATUS_LABELS[item.status] || item.status}
                        </span>
                      </td>
                      <td className="cl-table__nowrap">
                        <span className={`cl-sla-badge cl-sla-badge--${SLA_STATUS_LABELS[item.slaStatus]?.tone ?? 'none'}`}>
                          {SLA_STATUS_LABELS[item.slaStatus]?.label ?? 'غير محدد'}
                        </span>
                        {item.escalationLevel > 0 && (
                          <span className="cl-escalation-badge" title="تم التصعيد">تصعيد {item.escalationLevel}</span>
                        )}
                      </td>
                      <td
                        className="cl-table__nowrap"
                        title={formatDateTime(item.createdAt)}
                      >
                        {formatDate(item.createdAt)}
                      </td>
                      <td className="cl-table__nowrap">
                        <Link
                          to={`/admin/complaints/${item.id}`}
                          className="ds-btn ds-btn--outline ds-btn--sm"
                        >
                          <Eye size={15} aria-hidden="true" />
                          <span>التفاصيل</span>
                        </Link>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {pagination && pagination.totalPages > 1 && (
          <div className="admin-pagination">
            <Pagination
              page={page}
              totalPages={pagination.totalPages}
              total={pagination.total}
              onPageChange={setPage}
            />
          </div>
        )}
      </div>
    </div>
  );
}
