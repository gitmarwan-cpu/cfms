import { useEffect, useState } from "react";
import {
  fetchNotificationOutbox,
  type NotificationOutboxEvent,
  type NotificationOutboxStatus,
  type PaginationInfo,
} from "../../api/adminApi";
import type { ApiClientError } from "../../api/axiosClient";
import DataTable, {
  type DataTableColumn,
} from "../../components/admin/ui/DataTable";
import { PageHeader } from "../../components/patterns/PageHeader";
import { StatusBadge } from "../../components/ui/StatusBadge";
import { formatDateTime } from "../../utils/dateTime";

const STATUS_OPTIONS: Array<{
  value: "" | NotificationOutboxStatus;
  label: string;
}> = [
  { value: "", label: "كل الحالات" },
  { value: "pending", label: "قيد الانتظار" },
  { value: "processing", label: "قيد المعالجة" },
  { value: "failed", label: "فشل" },
  { value: "delivered", label: "تم الحفظ" },
];

const STATUS_LABELS: Record<NotificationOutboxStatus, string> = {
  pending: "قيد الانتظار",
  processing: "قيد المعالجة",
  failed: "فشل",
  delivered: "تم الحفظ",
};

const STATUS_TONES: Record<
  NotificationOutboxStatus,
  "neutral" | "info" | "danger" | "success"
> = {
  pending: "neutral",
  processing: "info",
  failed: "danger",
  delivered: "success",
};

export default function NotificationOutboxPage() {
  const [events, setEvents] = useState<NotificationOutboxEvent[]>([]);
  const [summary, setSummary] = useState({
    pending: 0,
    processing: 0,
    delivered: 0,
    failed: 0,
  });
  const [pagination, setPagination] = useState<PaginationInfo | null>(null);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<"" | NotificationOutboxStatus>("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = () => {
    setLoading(true);
    setError("");
    fetchNotificationOutbox({ page, limit: 50, status: status || undefined })
      .then((result) => {
        setEvents(result.events);
        setSummary(result.summary);
        setPagination(result.pagination);
      })
      .catch((err: ApiClientError) => setError(err.message))
      .finally(() => setLoading(false));
  };

  useEffect(load, [page, status]);

  const columns: DataTableColumn<NotificationOutboxEvent>[] = [
    {
      key: "createdAt",
      header: "أنشئ في",
      sortable: true,
      render: (row) => formatDateTime(row.createdAt),
    },
    {
      key: "notificationType",
      header: "الحدث",
      render: (row) => <code dir="ltr">{row.notificationType}</code>,
    },
    {
      key: "complaintId",
      header: "الشكوى",
      sortable: true,
      render: (row) => `#${row.complaintId}`,
    },
    {
      key: "recipientUserId",
      header: "المستلم",
      sortable: true,
      render: (row) => `#${row.recipientUserId}`,
    },
    {
      key: "status",
      header: "الحالة",
      render: (row) => (
        <StatusBadge tone={STATUS_TONES[row.status]}>
          {STATUS_LABELS[row.status]}
        </StatusBadge>
      ),
    },
    { key: "attemptCount", header: "المحاولات", sortable: true },
    {
      key: "lastAttemptAt",
      header: "آخر محاولة",
      render: (row) =>
        row.lastAttemptAt ? formatDateTime(row.lastAttemptAt) : "—",
    },
    {
      key: "lastError",
      header: "آخر سبب فشل",
      render: (row) => row.lastError || "—",
    },
  ];

  return (
    <>
      <PageHeader
        title="صحة صندوق الإشعارات"
        description="عرض تشغيلي للـoutbox ضمن المؤسسة الحالية. لا يعرض محتوى داخلياً أو أسراراً، ولا ينفذ إعادة محاولة من الواجهة."
        actions={
          <div className="admin-page-actions">
            <span>انتظار: {summary.pending}</span>
            <span>فشل: {summary.failed}</span>
          </div>
        }
      />
      <div className="admin-filter-bar card">
        <label className="field">
          <span>الحالة</span>
          <select
            value={status}
            onChange={(event) => {
              setPage(1);
              setStatus(event.target.value as "" | NotificationOutboxStatus);
            }}
          >
            {STATUS_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <DataTable
        columns={columns}
        data={events}
        rowKey={(row) => row.id}
        loading={loading}
        error={error}
        onRetry={load}
        pagination={
          pagination && pagination.totalPages > 1
            ? { page, totalPages: pagination.totalPages, onPageChange: setPage }
            : null
        }
      />
    </>
  );
}
