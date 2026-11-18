import { useEffect, useState, useCallback, useRef } from "react";
import { useParams, Link } from "react-router-dom";
import {
  getComplaint,
  fetchComplaintTransitions,
  fetchAdminReferenceItems,
  reclassifyComplaint,
  updateComplaintStatus,
  updateComplaintAssignment,
  escalateComplaint,
  downloadComplaintAttachment,
  uploadComplaintAttachments,
  fetchOrganizationNodes,
  fetchComplaintAssignees,
  createInternalNote,
  createComplainantMessage,
  createInformationRequest,
  createCommunicationOutcome,
  reopenComplaint,
  type CommunicationOutcome,
  type CommunicationChannel,
  type ComplaintAssigneeDto,
  type ComplaintReclassificationPayload,
  type AdminComplaintDetail,
  type ReferenceItem,
  type ComplaintStatus,
  type ComplaintTransition,
  type OrganizationNodeDto,
  type SlaStatus,
} from "../../api/adminApi";
import type { ApiClientError } from "../../api/axiosClient";
import AuditMetadata from "../../components/admin/AuditMetadata";
import { useAuth } from "../../context/AuthContext";
import { formatDateTime } from "../../utils/dateTime";
import { AlertTriangle, Download, Paperclip, Upload } from "lucide-react";

const STATUS_LABELS: Record<ComplaintStatus, string> = {
  new: "جديد",
  in_review: "قيد المراجعة",
  resolved: "تم الحل",
  closed: "مغلق",
  rejected: "مرفوض",
};

const SLA_STATUS_LABELS: Record<SlaStatus, { label: string; tone: string }> = {
  on_track: { label: "ضمن المهلة", tone: "on_track" },
  overdue: { label: "متأخر", tone: "overdue" },
  met: { label: "تم الالتزام", tone: "met" },
  none: { label: "غير محدد", tone: "none" },
};

const COMMUNICATION_CHANNEL_LABELS: Record<CommunicationChannel, string> = {
  phone: "هاتف",
  email: "بريد إلكتروني",
  whatsapp: "واتساب (تسجيل فقط)",
  in_person: "مقابلة مباشرة",
  other: "أخرى",
};

const createCommunicationIdempotencyKey = (): string => {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `communication-outcome-${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

export default function ComplaintDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { user, hasPermission, currentOrganizationId } = useAuth();
  const organizationId =
    currentOrganizationId ?? user?.defaultOrganizationId ?? null;
  const canAssign =
    organizationId !== null &&
    organizationId !== undefined &&
    hasPermission("complaints.assign", organizationId);
  const canCommunicate = canAssign;
  const canTransfer =
    organizationId !== null &&
    organizationId !== undefined &&
    hasPermission("complaints.transfer", organizationId);
  const canClose =
    organizationId !== null &&
    organizationId !== undefined &&
    hasPermission("complaints.close", organizationId);
  const canEscalate =
    organizationId !== null &&
    organizationId !== undefined &&
    hasPermission("complaints.escalate", organizationId);
  const canReclassify =
    organizationId !== null &&
    organizationId !== undefined &&
    hasPermission("complaints.reclassify", organizationId);
  const canViewReferenceData =
    organizationId !== null &&
    organizationId !== undefined &&
    hasPermission("reference_data.view", organizationId);
  // Attachment download still requires `complaints.view_all` on the backend (unchanged contract):
  // do not offer the action when it would result in a 403.
  const canDownloadAttachments =
    organizationId !== null &&
    organizationId !== undefined &&
    (hasPermission("complaints.view_all", organizationId) ||
      hasPermission("complaints.view_own", organizationId));
  const canUploadAttachments =
    organizationId !== null &&
    organizationId !== undefined &&
    (hasPermission("complaints.assign", organizationId) ||
      hasPermission("complaints.view_own", organizationId));
  const [data, setData] = useState<AdminComplaintDetail | null>(null);
  const canReopen = canAssign && !!data && (data.status === "resolved" || data.status === "closed");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Status update state
  const [statusUpdateNote, setStatusUpdateNote] = useState("");
  const [updatingStatus, setUpdatingStatus] = useState<ComplaintStatus | null>(
    null,
  );
  const [statusError, setStatusError] = useState("");
  const [statusSaving, setStatusSaving] = useState(false);
  const [transitions, setTransitions] = useState<ComplaintTransition[]>([]);
  const [transitionsLoading, setTransitionsLoading] = useState(false);
  const [transitionsError, setTransitionsError] = useState("");

  // Assignment state
  const [assignUserId, setAssignUserId] = useState("");
  const [assignOrganizationNodeId, setAssignOrganizationNodeId] = useState("");
  const [assignReason, setAssignReason] = useState("");
  const [assignError, setAssignError] = useState("");
  const [assignSaving, setAssignSaving] = useState(false);
  const [assignableUsers, setAssignableUsers] = useState<
    ComplaintAssigneeDto[]
  >([]);
  const [assignableUsersLoading, setAssignableUsersLoading] = useState(false);
  const [assignableUsersTotal, setAssignableUsersTotal] = useState(0);
  const [assignableUsersError, setAssignableUsersError] = useState("");
  const [assignableUsersSearch, setAssignableUsersSearch] = useState("");

  // Escalation state
  const [escalateNote, setEscalateNote] = useState("");
  const [escalateError, setEscalateError] = useState("");
  const [escalateSaving, setEscalateSaving] = useState(false);

  // Classification state — options are loaded from the tenant's active reference data.
  const [categoryOptions, setCategoryOptions] = useState<ReferenceItem[]>([]);
  const [priorityOptions, setPriorityOptions] = useState<ReferenceItem[]>([]);
  const [proposedCategory, setProposedCategory] = useState("");
  const [proposedPriority, setProposedPriority] = useState("");
  const [reclassifyError, setReclassifyError] = useState("");
  const [reclassifySaving, setReclassifySaving] = useState(false);
  const [reclassifyConfirmation, setReclassifyConfirmation] = useState<ComplaintReclassificationPayload | null>(null);
  const [referenceOptionsError, setReferenceOptionsError] = useState("");
  const [referenceOptionsLoading, setReferenceOptionsLoading] = useState(false);

  // Org data for assignment dropdowns
  const [organizationNodes, setOrganizationNodes] = useState<
    OrganizationNodeDto[]
  >([]);
  const [downloadingAttachmentId, setDownloadingAttachmentId] = useState<
    number | null
  >(null);
  const [attachmentError, setAttachmentError] = useState("");
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [uploadSaving, setUploadSaving] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [uploadSuccess, setUploadSuccess] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [internalNote, setInternalNote] = useState("");
  const [complainantMessage, setComplainantMessage] = useState("");
  const [informationRequest, setInformationRequest] = useState("");
  const [informationDeadline, setInformationDeadline] = useState("");
  const [communicationError, setCommunicationError] = useState("");
  const [communicationSuccess, setCommunicationSuccess] = useState("");
  const [communicationSaving, setCommunicationSaving] = useState(false);
  const [reopenReason, setReopenReason] = useState("");
  const [reopenError, setReopenError] = useState("");
  const [reopenSaving, setReopenSaving] = useState(false);
  const [communicationChannel, setCommunicationChannel] = useState<CommunicationChannel>("phone");
  const [communicationOutcome, setCommunicationOutcome] = useState<CommunicationOutcome>("contact_successful");
  const [communicationOutcomeNote, setCommunicationOutcomeNote] = useState("");
  const [communicationOutcomeIdempotencyKey, setCommunicationOutcomeIdempotencyKey] = useState<string | null>(null);

  const loadData = useCallback(() => {
    if (!id) return;
    setLoading(true);
    setError("");
    getComplaint(Number(id))
      .then(setData)
      .catch((err) => {
        const apiErr = err as ApiClientError;
        if (apiErr.status === 404) {
          setError("لم يتم العثور على الطلب المطلوب");
        } else if (apiErr.status === 403) {
          setError("ليس لديك صلاحية لعرض هذا الطلب");
        } else {
          setError(apiErr.message || "حدث خطأ أثناء جلب تفاصيل الطلب");
        }
      })
      .finally(() => setLoading(false));
  }, [id]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    setProposedCategory(data?.category || "");
    setProposedPriority(data?.priority || "");
    setReclassifyConfirmation(null);
  }, [data?.id, data?.category, data?.priority]);

  useEffect(() => {
    const canEditStatus = data && ["new", "in_review", "resolved"].includes(data.status);
    if (!canReclassify || !canViewReferenceData || !canEditStatus) {
      setCategoryOptions([]);
      setPriorityOptions([]);
      setReferenceOptionsError("");
      setReferenceOptionsLoading(false);
      return;
    }
    let cancelled = false;
    setReferenceOptionsError("");
    setReferenceOptionsLoading(true);
    Promise.all([fetchAdminReferenceItems("complaint_category"), fetchAdminReferenceItems("priority")])
      .then(([categories, priorities]) => {
        if (cancelled) return;
        setCategoryOptions(categories.filter((item) => item.isActive));
        setPriorityOptions(priorities.filter((item) => item.isActive));
        setReferenceOptionsLoading(false);
      })
      .catch((err) => {
        if (!cancelled) {
          setReferenceOptionsLoading(false);
          setReferenceOptionsError((err as ApiClientError).message || "تعذر تحميل القوائم المرجعية.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [canReclassify, canViewReferenceData, data?.status]);

  useEffect(() => {
    if (!id || !data || !canAssign) {
      setTransitions([]);
      setTransitionsError("");
      setTransitionsLoading(false);
      return;
    }

    setTransitionsLoading(true);
    setTransitionsError("");
    fetchComplaintTransitions(Number(id))
      .then(setTransitions)
      .catch((err) => {
        const apiErr = err as ApiClientError;
        setTransitions([]);
        setTransitionsError(
          apiErr.message || "تعذر تحميل الإجراءات المتاحة حالياً.",
        );
      })
      .finally(() => setTransitionsLoading(false));
  }, [id, data?.status, canAssign]);

  // Load canonical organization nodes for assignment; groups are not assignees.
  useEffect(() => {
    if (canAssign || canTransfer)
      fetchOrganizationNodes()
        .then(setOrganizationNodes)
        .catch(() => {
          /* Non-critical */
        });
  }, [canAssign, canTransfer]);

  // Load only users eligible to receive complaints in the selected assignment scope.
  useEffect(() => {
    if (!canAssign && !canTransfer) {
      setAssignableUsers([]);
      setAssignableUsersTotal(0);
      setAssignableUsersLoading(false);
      return;
    }
    // Returning a node-assigned complaint to central triage clears the employee assignment;
    // don't fetch or display employee candidates for that operation.
    if (data?.assignedToOrganization && !assignOrganizationNodeId) {
      setAssignableUsers([]);
      setAssignableUsersTotal(0);
      setAssignableUsersLoading(false);
      setAssignableUsersError("");
      return;
    }
    let cancelled = false;
    setAssignableUsersLoading(true);
    setAssignableUsersError("");
    fetchComplaintAssignees(
      Number(id),
      assignOrganizationNodeId ? Number(assignOrganizationNodeId) : null,
      assignableUsersSearch,
    )
      .then((result) => {
        if (!cancelled) {
          setAssignableUsers(result.data);
          setAssignableUsersTotal(result.pagination.total);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setAssignableUsers([]);
          setAssignableUsersTotal(0);
          setAssignableUsersError(
            (err as ApiClientError).message || "تعذر تحميل الموظفين المؤهلين.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setAssignableUsersLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    id,
    data?.assignedToOrganization,
    canAssign,
    canTransfer,
    assignOrganizationNodeId,
    assignableUsersSearch,
  ]);

  // Closing additionally requires `complaints.close` on the backend. The transitions endpoint keeps
  // returning the real workflow transitions, so the UI hides the actions the active user cannot perform.
  const visibleTransitions = (canClose
    ? transitions
    : transitions.filter((transition) => transition.toStatus !== "closed")
  ).filter(
    (transition) =>
      !(data && (data.status === "resolved" || data.status === "closed") && transition.toStatus === "in_review"),
  );

  const handleStatusUpdate = async (newStatus: ComplaintStatus) => {
    if (newStatus === "resolved" && !statusUpdateNote.trim()) {
      setStatusError("ملاحظة الحل مطلوبة عند حل الشكوى.");
      return;
    }
    if (newStatus === "rejected" && !statusUpdateNote.trim()) {
      setStatusError("سبب الرفض مطلوب عند رفض الشكوى.");
      return;
    }
    setStatusError("");
    setStatusSaving(true);
    try {
      await updateComplaintStatus(
        Number(id),
        newStatus,
        statusUpdateNote || undefined,
      );
      loadData();
      setStatusUpdateNote("");
      setUpdatingStatus(null);
    } catch (err) {
      const apiErr = err as ApiClientError;
      setStatusError(
        apiErr.status === 409
          ? "لا يمكن تنفيذ هذا الانتقال من الحالة الحالية. راجع الحالة الحالية واختر إجراءً متاحاً."
          : apiErr.status === 403
            ? "لا تملك الصلاحية اللازمة لتنفيذ هذا الإجراء على الطلب ضمن هذه المؤسسة."
            : apiErr.message || "حدث خطأ أثناء تحديث الحالة",
      );
    } finally {
      setStatusSaving(false);
    }
  };

  const handleAssign = async () => {
    setAssignError("");
    const parsedUserId = assignUserId.trim() ? Number(assignUserId) : null;
    const parsedOrganizationNodeId = assignOrganizationNodeId
      ? Number(assignOrganizationNodeId)
      : null;
    if (
      parsedUserId !== null &&
      (!Number.isSafeInteger(parsedUserId) || parsedUserId <= 0)
    ) {
      setAssignError("معرّف الموظف يجب أن يكون رقماً صحيحاً موجباً.");
      return;
    }

    const isReturningToCentral = Boolean(
      data?.assignedToOrganization && parsedOrganizationNodeId === null,
    );
    if (isReturningToCentral && !assignReason.trim()) {
      setAssignError("سبب إعادة الشكوى إلى فرز الشكاوى المركزي مطلوب.");
      return;
    }
    setAssignSaving(true);
    try {
      await updateComplaintAssignment(
        Number(id),
        parsedUserId,
        parsedOrganizationNodeId,
        assignReason.trim() || undefined,
      );
      loadData();
      setAssignUserId("");
      setAssignOrganizationNodeId("");
      setAssignReason("");
    } catch (err) {
      const apiErr = err as ApiClientError;
      setAssignError(apiErr.message || "حدث خطأ أثناء التعيين");
    } finally {
      setAssignSaving(false);
    }
  };

  const handleEscalate = async () => {
    setEscalateError("");
    setEscalateSaving(true);
    try {
      await escalateComplaint(Number(id), escalateNote || undefined);
      loadData();
      setEscalateNote("");
    } catch (err) {
      const apiErr = err as ApiClientError;
      setEscalateError(apiErr.message || "حدث خطأ أثناء التصعيد");
    } finally {
      setEscalateSaving(false);
    }
  };

  const handleReclassify = () => {
    if (!data) return;
    setReclassifyError("");
    const payload: ComplaintReclassificationPayload = {};
    if (proposedCategory !== (data.category || "")) payload.category = proposedCategory;
    if (proposedPriority !== (data.priority || "")) payload.priority = proposedPriority || null;
    if (Object.keys(payload).length === 0) {
      setReclassifyError("لم تُجرَ أي تغييرات على التصنيف أو الأولوية.");
      return;
    }
    setReclassifyConfirmation(payload);
  };

  const confirmReclassify = async () => {
    if (!data || !reclassifyConfirmation) return;
    setReclassifyError("");
    setReclassifySaving(true);
    try {
      await reclassifyComplaint(Number(id), reclassifyConfirmation);
      setReclassifyConfirmation(null);
      loadData();
    } catch (err) {
      const apiErr = err as ApiClientError;
      setReclassifyError(apiErr.message || "حدث خطأ أثناء إعادة تصنيف الشكوى.");
    } finally {
      setReclassifySaving(false);
    }
  };

  const handleInternalNote = async () => {
    if (!internalNote.trim()) return;
    setCommunicationError("");
    setCommunicationSuccess("");
    setCommunicationSaving(true);
    try {
      await createInternalNote(Number(id), internalNote.trim());
      setInternalNote("");
      setCommunicationSuccess("تم حفظ الملاحظة الداخلية في سجل التحقيق.");
      loadData();
    } catch (err) {
      setCommunicationError((err as ApiClientError).message || "تعذر حفظ الملاحظة الداخلية.");
    } finally {
      setCommunicationSaving(false);
    }
  };

  const handleComplainantMessage = async () => {
    if (!complainantMessage.trim()) return;
    setCommunicationError("");
    setCommunicationSuccess("");
    setCommunicationSaving(true);
    try {
      await createComplainantMessage(Number(id), complainantMessage.trim());
      setComplainantMessage("");
      setCommunicationSuccess("تم تسجيل الرسالة في قناة التتبع المحمية.");
      loadData();
    } catch (err) {
      setCommunicationError((err as ApiClientError).message || "تعذر تسجيل الرسالة للمشتكي.");
    } finally {
      setCommunicationSaving(false);
    }
  };

  const handleInformationRequest = async () => {
    if (!informationRequest.trim()) return;
    setCommunicationError("");
    setCommunicationSuccess("");
    setCommunicationSaving(true);
    try {
      await createInformationRequest(Number(id), informationRequest.trim(), informationDeadline || undefined);
      setInformationRequest("");
      setInformationDeadline("");
      setCommunicationSuccess("تم تسجيل طلب المعلومات وإتاحته للمشتكي عبر التتبع المحمي.");
      loadData();
    } catch (err) {
      setCommunicationError((err as ApiClientError).message || "تعذر تسجيل طلب المعلومات.");
    } finally {
      setCommunicationSaving(false);
    }
  };

  const handleReopen = async () => {
    if (!reopenReason.trim()) {
      setReopenError("سبب إعادة الفتح مطلوب.");
      return;
    }
    setReopenError("");
    setReopenSaving(true);
    try {
      await reopenComplaint(Number(id), reopenReason.trim());
      setReopenReason("");
      loadData();
    } catch (err) {
      setReopenError((err as ApiClientError).message || "تعذر إعادة فتح الشكوى.");
    } finally {
      setReopenSaving(false);
    }
  };

  const handleCommunicationOutcome = async () => {
    setCommunicationError("");
    setCommunicationSuccess("");
    setCommunicationSaving(true);
    const idempotencyKey = communicationOutcomeIdempotencyKey ?? createCommunicationIdempotencyKey();
    if (!communicationOutcomeIdempotencyKey) setCommunicationOutcomeIdempotencyKey(idempotencyKey);
    try {
      await createCommunicationOutcome(Number(id), communicationChannel, communicationOutcome, communicationOutcomeNote.trim() || undefined, idempotencyKey);
      setCommunicationOutcomeNote("");
      setCommunicationOutcomeIdempotencyKey(null);
      setCommunicationSuccess("تم تسجيل نتيجة محاولة التواصل كسجل داخلي.");
      loadData();
    } catch (err) {
      setCommunicationError((err as ApiClientError).message || "تعذر تسجيل نتيجة التواصل.");
    } finally {
      setCommunicationSaving(false);
    }
  };

  const handleDownloadAttachment = async (
    attachment: AdminComplaintDetail["attachments"][number],
  ) => {
    setAttachmentError("");
    setDownloadingAttachmentId(attachment.id);
    try {
      const blob = await downloadComplaintAttachment(
        attachment.complaintId,
        attachment.id,
      );
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = attachment.originalName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
    } catch (err) {
      const apiErr = err as ApiClientError;
      setAttachmentError(apiErr.message || "تعذر تنزيل المرفق");
    } finally {
      setDownloadingAttachmentId(null);
    }
  };

  const handleFileSelection = (e: React.ChangeEvent<HTMLInputElement>) => {
    setUploadError("");
    setUploadSuccess("");
    const files = Array.from(e.target.files || []);
    if (files.length > 3) {
      setUploadError("يمكن رفع 3 ملفات كحد أقصى في كل مرة");
      setSelectedFiles([]);
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }
    const maxSizeBytes = 5 * 1024 * 1024;
    const oversized = files.find((f) => f.size > maxSizeBytes);
    if (oversized) {
      setUploadError(
        `حجم الملف ${oversized.name} يتجاوز الحد المسموح (5 ميجابايت)`,
      );
    }
    setSelectedFiles(files);
  };

  const handleUploadAttachments = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data || selectedFiles.length === 0) return;
    if (selectedFiles.length > 3) {
      setUploadError("يمكن رفع 3 ملفات كحد أقصى في كل مرة");
      return;
    }
    const maxSizeBytes = 5 * 1024 * 1024;
    const oversized = selectedFiles.find((f) => f.size > maxSizeBytes);
    if (oversized) {
      setUploadError(
        `حجم الملف ${oversized.name} يتجاوز الحد المسموح (5 ميجابايت)`,
      );
      return;
    }
    setUploadError("");
    setUploadSuccess("");
    setUploadSaving(true);
    try {
      await uploadComplaintAttachments(data.id, selectedFiles);
      setUploadSuccess("تم رفع المرفقات بنجاح");
      setSelectedFiles([]);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      loadData();
    } catch (err) {
      const apiErr = err as ApiClientError;
      setUploadError(apiErr.message || "حدث خطأ أثناء رفع المرفقات");
    } finally {
      setUploadSaving(false);
    }
  };

  if (loading && !data) {
    return <div className="cd-loading">جاري التحميل...</div>;
  }

  if (error || !data) {
    return (
      <div className="alert alert-danger">
        {error || "لم يتم العثور على تفاصيل الطلب"}
        <br />
        <Link to="/admin/complaints" className="cd-error-link">
          العودة للصندوق
        </Link>
      </div>
    );
  }

  const slaInfo = SLA_STATUS_LABELS[data.slaStatus] || SLA_STATUS_LABELS.none;
  const confirmedCategory = reclassifyConfirmation?.category ?? data.category;
  const confirmedPriority = reclassifyConfirmation && Object.prototype.hasOwnProperty.call(reclassifyConfirmation, "priority")
    ? reclassifyConfirmation.priority
    : data.priority;
  const currentCategoryLabel = categoryOptions.find((item) => item.code === data.category)?.labelAr || data.category || "غير محدد";
  const currentPriorityLabel = priorityOptions.find((item) => item.code === data.priority)?.labelAr || data.priority || "بدون أولوية";
  const categoryLabel = categoryOptions.find((item) => item.code === confirmedCategory)?.labelAr || confirmedCategory || "غير محدد";
  const priorityLabel = priorityOptions.find((item) => item.code === confirmedPriority)?.labelAr || confirmedPriority || "بدون أولوية";
  const needsFollowUp = data.timeline.some(
    (entry) => entry.type === "communication_outcome" && entry.outcome === "follow_up_required",
  );

  return (
    <div>
      {/* Header */}
      <div className="cd-page-head">
        <h1 className="admin-page-title">طلب {data.referenceCode}</h1>
        <Link to="/admin/complaints" className="btn btn-outline">
          عودة
        </Link>
      </div>

      <div className="admin-detail-grid">
        {/* Main Content */}
        <div className="admin-detail-main">
          {/* Basic Info */}
          <div className="card cd-card">
            <div className="card__header cd-card-head">
              <h2 className="cd-card-heading">التفاصيل الأساسية</h2>
              <span
                className={"admin-status-badge cd-status cs-" + data.status}
              >
                {STATUS_LABELS[data.status] || data.status}
              </span>
            </div>
            <div className="card__body">
              {data.isSensitive && (
                <div className="alert alert-danger cd-sensitive">
                  <AlertTriangle size={16} aria-hidden="true" />
                  هذا الطلب مصنف كطلب <strong>حساس</strong>
                </div>
              )}
              {needsFollowUp && (
                <div className="alert alert-warning cd-sensitive" role="status">
                  توجد متابعة مطلوبة لنتيجة تواصل سابقة.
                </div>
              )}

              <div className="admin-detail-fields">
                <div>
                  <div className="admin-detail-label">النوع</div>
                  <div className="admin-detail-value">
                    {data.type === "complaint" ? "شكوى" : "مقترح"}
                  </div>
                </div>
                <div>
                  <div className="admin-detail-label">التصنيف</div>
                  <div className="admin-detail-value">
                    {data.categoryItem?.labelAr || "-"}
                  </div>
                </div>
                <div>
                  <div className="admin-detail-label">الأولوية</div>
                  <div className="admin-detail-value">
                    {data.priorityItem?.labelAr || "-"}
                  </div>
                </div>
                <div>
                  <div className="admin-detail-label">تاريخ الإنشاء</div>
                  <div className="admin-detail-value">
                    {formatDateTime(data.createdAt)}
                  </div>
                </div>
                <div>
                  <div className="admin-detail-label">قناة الاستقبال</div>
                  <div className="admin-detail-value">
                    {data.channelItem?.labelAr || "-"}
                  </div>
                </div>
                <div>
                  <div className="admin-detail-label">مرجع المشروع</div>
                  <div className="admin-detail-value">
                    {data.projectReferenceCode || "-"}
                  </div>
                </div>
              </div>

              {/* Description */}
              <div className="cd-block">
                <div className="admin-detail-label">الوصف</div>
                <div className="admin-detail-description">
                  {data.description}
                </div>
              </div>
              {data.desiredResolution && (
                <div className="cd-block">
                  <div className="admin-detail-label">الحل المطلوب</div>
                  <div className="admin-detail-description">
                    {data.desiredResolution}
                  </div>
                </div>
              )}

              {/* Complainant */}
              <div className="cd-section">
                <h3 className="cd-section-title">بيانات المتقدم</h3>
                {data.isAnonymous ? (
                  <div className="admin-muted">تقديم مجهول</div>
                ) : (
                  <div className="admin-detail-fields">
                    <div>
                      <div className="admin-detail-label">الاسم</div>
                      <div className="admin-detail-value">
                        {data.complainant?.fullName || "-"}
                      </div>
                    </div>
                    <div>
                      <div className="admin-detail-label">رقم الهاتف</div>
                      <div className="admin-detail-value cd-phone">
                        {data.complainant?.phone || "-"}
                      </div>
                    </div>
                    <div>
                      <div className="admin-detail-label">
                        البريد الإلكتروني
                      </div>
                      <div className="admin-detail-value">
                        {data.complainant?.email || "-"}
                      </div>
                    </div>
                    {data.complainant?.beneficiaryExternalId && (
                      <div>
                        <div className="admin-detail-label">معرّف المستفيد</div>
                        <div className="admin-detail-value">
                          {data.complainant.beneficiaryExternalId}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Location */}
              <div className="cd-section">
                <h3 className="cd-section-title">الموقع</h3>
                <div className="admin-detail-fields">
                  <div>
                    <div className="admin-detail-label">المحافظة</div>
                    <div className="admin-detail-value">
                      {data.governorate?.nameAr || "-"}
                    </div>
                  </div>
                  <div>
                    <div className="admin-detail-label">المديرية</div>
                    <div className="admin-detail-value">
                      {data.district?.nameAr || "-"}
                    </div>
                  </div>
                  {data.village && (
                    <div>
                      <div className="admin-detail-label">القرية</div>
                      <div className="admin-detail-value">{data.village}</div>
                    </div>
                  )}
                </div>
              </div>

              {/* Staff-related */}
              {data.isRelatedToStaff && (
                <div className="cd-section">
                  <h3 className="cd-section-title cd-section-title--danger">
                    مرتبط بموظف
                  </h3>
                  <div className="admin-detail-fields">
                    <div>
                      <div className="admin-detail-label">اسم الموظف</div>
                      <div className="admin-detail-value">
                        {data.relatedStaffName || "-"}
                      </div>
                    </div>
                    <div>
                      <div className="admin-detail-label">المنصب</div>
                      <div className="admin-detail-value">
                        {data.relatedStaffPosition || "-"}
                      </div>
                    </div>
                  </div>
                  {data.staffIncidentDetails && (
                    <div className="cd-block">
                      <div className="admin-detail-label">تفاصيل الحادثة</div>
                      <div className="admin-detail-description">
                        {data.staffIncidentDetails}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Attachments */}
              {(data.attachments.length > 0 || canUploadAttachments) && (
                <div className="cd-section">
                  <h3 className="cd-section-title">المرفقات</h3>
                  {attachmentError && (
                    <div className="alert alert-danger">{attachmentError}</div>
                  )}
                  {data.attachments.length > 0 ? (
                    <ul className="cd-attachment-list">
                      {data.attachments.map((att) => (
                        <li key={att.id} className="cd-attachment">
                          <Paperclip
                            size={14}
                            aria-hidden="true"
                            className="cd-attachment-icon"
                          />{" "}
                          {att.originalName}
                          <span className="cd-file-size">
                            ({(att.sizeBytes / 1024).toFixed(0)} KB)
                          </span>
                          {canDownloadAttachments && (
                            <button
                              type="button"
                              className="btn btn-outline"
                              onClick={() => handleDownloadAttachment(att)}
                              disabled={downloadingAttachmentId === att.id}
                              aria-label={`تنزيل المرفق ${att.originalName}`}
                            >
                              <Download size={14} aria-hidden="true" />
                              {downloadingAttachmentId === att.id
                                ? "جاري التنزيل..."
                                : "تنزيل"}
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div
                      className="cd-timeline-note"
                      style={{ marginBottom: "8px" }}
                    >
                      لا توجد مرفقات حالياً.
                    </div>
                  )}

                  {canUploadAttachments && (
                    <div
                      style={{
                        marginTop: "12px",
                        paddingTop: "12px",
                        borderTop:
                          data.attachments.length > 0
                            ? "1px solid var(--color-border, #e5e7eb)"
                            : "none",
                      }}
                    >
                      {uploadError && (
                        <div className="alert alert-danger cd-alert-sm">
                          {uploadError}
                        </div>
                      )}
                      {uploadSuccess && (
                        <div className="alert alert-success cd-alert-sm">
                          {uploadSuccess}
                        </div>
                      )}
                      <form
                        onSubmit={handleUploadAttachments}
                        className="cd-inline"
                        style={{ alignItems: "center", flexWrap: "wrap" }}
                      >
                        <input
                          id="newAttachmentsInput"
                          ref={fileInputRef}
                          type="file"
                          multiple
                          accept=".jpg,.jpeg,.png,.webp,.pdf"
                          onChange={handleFileSelection}
                          disabled={uploadSaving}
                          style={{ fontSize: "13px" }}
                        />
                        <button
                          type="submit"
                          className="btn btn-primary"
                          disabled={uploadSaving || selectedFiles.length === 0}
                          style={{
                            whiteSpace: "nowrap",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "4px",
                          }}
                        >
                          <Upload size={14} aria-hidden="true" />
                          {uploadSaving ? "جاري الرفع..." : "رفع المرفقات"}
                        </button>
                      </form>
                    </div>
                  )}
                </div>
              )}

              {/* Unified complaint timeline */}
              {data.timeline.length > 0 && (
                <div className="cd-section">
                  <h3 className="cd-section-title">الخط الزمني للتواصل والإجراءات</h3>
                  <div className="cd-timeline">
                    {data.timeline.map((entry) => (
                      <div key={`${entry.type}-${entry.id}`} className="cd-timeline-item">
                        <div className="cd-timeline-head">
                          <span>
                            {entry.type === "status_change"
                              ? `تغيير الحالة: ${entry.fromStatus ? `${STATUS_LABELS[entry.fromStatus as ComplaintStatus] || entry.fromStatus} ← ` : ""}${STATUS_LABELS[entry.toStatus as ComplaintStatus] || entry.toStatus}`
                              : entry.type === "internal_note"
                                ? "ملاحظة داخلية"
                                : entry.type === "complainant_message"
                                  ? "رسالة إلى المشتكي"
                                  : entry.type === "information_request"
                                    ? `طلب معلومات من المشتكي (${entry.status === "overdue" ? "متأخر" : entry.status === "responded" ? "تمت الإجابة" : "بانتظار الإجابة"})`
                                    : entry.type === "information_response"
                                      ? "معلومات مستلمة من المشتكي"
                                      : entry.type === "communication_outcome"
                                        ? `نتيجة محاولة التواصل${entry.channel ? ` عبر ${COMMUNICATION_CHANNEL_LABELS[entry.channel]}` : ""}: ${entry.outcome === "follow_up_required" ? "تحتاج متابعة" : entry.outcome === "contact_successful" ? "تم التواصل" : entry.outcome === "no_answer" ? "لم تتم الإجابة" : entry.outcome === "details_unavailable" ? "بيانات الاتصال غير متاحة" : entry.outcome === "further_contact_requested" ? "طلب المشتكي تواصلاً إضافياً" : "أخرى"}`
                                        : entry.type === "satisfaction_feedback"
                                          ? `تقييم المشتكي: ${entry.rating} من 5`
                                          : entry.type === "assignment_change"
                                            ? "تغيير الإسناد"
                                            : entry.type === "reclassification"
                                              ? "إعادة تصنيف الشكوى"
                                          : "حدث تواصل"}
                          </span>
                          <span className="cd-timeline-badge">{entry.visibility === "internal" ? "داخلي" : "خارجي"}</span>
                          <span className="cd-timeline-time">
                            {formatDateTime(entry.createdAt)}
                          </span>
                        </div>
                        {entry.content && (
                          <div className="cd-timeline-note">{entry.content}</div>
                        )}
                        {entry.type === "information_request" && entry.responseDeadline && (
                          <div className="cd-timeline-note">آخر موعد للاستجابة: {formatDateTime(entry.responseDeadline)}</div>
                        )}
                        {"author" in entry && entry.author && <div className="cd-timeline-note">المنشئ: {entry.author.fullName}</div>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {data.timeline.length === 0 && (
                <div className="cd-section"><div className="cd-timeline-note">لا توجد أحداث تواصل أو إجراءات مسجلة.</div></div>
              )}

              {data.feedback && (
                <div className={`cd-section ${data.feedback.rating <= 2 ? "cd-feedback-negative" : ""}`}>
                  <h3 className="cd-section-title">تقييم المشتكي</h3>
                  <div className="cd-timeline-note">
                    <strong>{data.feedback.rating} من 5</strong>
                    {data.feedback.rating <= 2 && <span className="cd-feedback-warning"> يحتاج إلى متابعة</span>}
                  </div>
                  {data.feedback.comment && <div className="cd-timeline-note">{data.feedback.comment}</div>}
                </div>
              )}

              {/* Record Information — audit metadata (secondary to business data) */}
              <div className="cd-section">
                <h3 className="cd-section-title">معلومات السجل</h3>
                <AuditMetadata
                  createdAt={data.createdAt}
                  updatedAt={data.updatedAt}
                />
              </div>
            </div>
          </div>
        </div>

        {/* Sidebar Actions */}
        <div className="admin-detail-sidebar">
          {canReopen && (
            <div className="card cd-card">
              <div className="card__header"><h2 className="cd-card-heading">إعادة فتح الشكوى</h2></div>
              <div className="card__body">
                {reopenError && <div className="alert alert-danger cd-alert-sm" role="alert">{reopenError}</div>}
                <div className="field cd-label-spaced">
                  <label htmlFor="reopenReason">سبب إعادة الفتح</label>
                  <textarea id="reopenReason" value={reopenReason} onChange={(event) => setReopenReason(event.target.value)} maxLength={1000} rows={3} placeholder="اذكر سبب الحاجة إلى متابعة الشكوى" />
                </div>
                <button className="btn btn-primary cd-full-btn" type="button" onClick={handleReopen} disabled={reopenSaving || !reopenReason.trim()}>{reopenSaving ? "جارٍ إعادة الفتح…" : "إعادة فتح إلى قيد المراجعة"}</button>
              </div>
            </div>
          )}

          {canCommunicate && (
            <div className="card cd-card">
              <div className="card__header">
                <h2 className="cd-card-heading">التواصل مع المشتكي</h2>
              </div>
              <div className="card__body">
                {communicationError && <div className="alert alert-danger cd-alert-sm" role="alert" aria-live="assertive">{communicationError}</div>}
                {communicationSuccess && <div className="alert alert-success cd-alert-sm" role="status" aria-live="polite">{communicationSuccess}</div>}

                <section className="cd-communication-block cd-communication-block--internal" aria-labelledby="internal-work-heading">
                  <h3 id="internal-work-heading" className="cd-communication-title">ملاحظات التحقيق الداخلية</h3>
                  <p className="cd-communication-hint">تظهر للموظفين المخولين فقط ولا تظهر للمشتكي.</p>
                  <div className="field cd-label-spaced">
                    <label htmlFor="internalNote">الملاحظة</label>
                    <textarea id="internalNote" value={internalNote} onChange={(event) => setInternalNote(event.target.value)} maxLength={5000} rows={3} placeholder="سجّل الوقائع أو خطوات المتابعة الداخلية" />
                  </div>
                  <button className="btn btn-primary cd-full-btn" type="button" onClick={handleInternalNote} disabled={communicationSaving || !internalNote.trim()}>{communicationSaving ? "جارٍ الحفظ…" : "حفظ الملاحظة الداخلية"}</button>
                </section>

                <section className="cd-communication-block cd-communication-block--external" aria-labelledby="external-message-heading">
                  <h3 id="external-message-heading" className="cd-communication-title">رسالة للمشتكي</h3>
                  <p className="cd-communication-hint">تُسجّل كرسالة متاحة عبر التتبع المحمي، ولا تمثل إثباتاً لتسليم مزود خارجي.</p>
                  <div className="field cd-label-spaced">
                    <label htmlFor="complainantMessage">محتوى الرسالة</label>
                    <textarea id="complainantMessage" value={complainantMessage} onChange={(event) => setComplainantMessage(event.target.value)} maxLength={5000} rows={3} placeholder="اكتب الرسالة التي سيعرضها المشتكي بعد التحقق" />
                  </div>
                  <button className="btn btn-primary cd-full-btn" type="button" onClick={handleComplainantMessage} disabled={communicationSaving || !complainantMessage.trim()}>{communicationSaving ? "جارٍ التسجيل…" : "تسجيل الرسالة الخارجية"}</button>
                </section>

                <section className="cd-communication-block cd-communication-block--external" aria-labelledby="information-request-heading">
                  <h3 id="information-request-heading" className="cd-communication-title">طلب معلومات إضافية</h3>
                  <p className="cd-communication-hint">يُعرض للمشتكي، وتُربط الاستجابة بالطلب نفسه دون كشف الملاحظات الداخلية.</p>
                  <div className="field cd-label-spaced">
                    <label htmlFor="informationRequest">نص الطلب</label>
                    <textarea id="informationRequest" value={informationRequest} onChange={(event) => setInformationRequest(event.target.value)} maxLength={5000} rows={3} placeholder="حدد المعلومات أو المستندات المطلوبة" />
                  </div>
                  <div className="field cd-label-spaced">
                    <label htmlFor="informationDeadline">موعد الاستجابة الاختياري</label>
                    <input id="informationDeadline" type="datetime-local" value={informationDeadline} onChange={(event) => setInformationDeadline(event.target.value)} />
                  </div>
                  <button className="btn btn-primary cd-full-btn" type="button" onClick={handleInformationRequest} disabled={communicationSaving || !informationRequest.trim()}>{communicationSaving ? "جارٍ التسجيل…" : "تسجيل طلب المعلومات"}</button>
                </section>

                <section className="cd-communication-block cd-communication-block--internal" aria-labelledby="communication-outcome-heading">
                  <h3 id="communication-outcome-heading" className="cd-communication-title">نتيجة محاولة التواصل</h3>
                  <p className="cd-communication-hint">سجل داخلي يميز بين محاولة الاتصال والنتيجة؛ لا يُعد إثباتاً لتسليم رسالة.</p>
                  <div className="field cd-label-spaced">
                    <label htmlFor="communicationChannel">قناة التواصل</label>
                    <select id="communicationChannel" value={communicationChannel} onChange={(event) => { setCommunicationChannel(event.target.value as CommunicationChannel); setCommunicationOutcomeIdempotencyKey(null); }} disabled={communicationSaving}>
                      <option value="phone">هاتف</option>
                      <option value="email">بريد إلكتروني</option>
                      <option value="whatsapp">واتساب (تسجيل محاولة فقط)</option>
                      <option value="in_person">مقابلة مباشرة</option>
                      <option value="other">أخرى</option>
                    </select>
                  </div>
                  <div className="field cd-label-spaced">
                    <label htmlFor="communicationOutcome">النتيجة</label>
                    <select id="communicationOutcome" value={communicationOutcome} onChange={(event) => { setCommunicationOutcome(event.target.value as CommunicationOutcome); setCommunicationOutcomeIdempotencyKey(null); }} disabled={communicationSaving}>
                      <option value="contact_successful">تم التواصل</option>
                      <option value="no_answer">لم تتم الإجابة</option>
                      <option value="details_unavailable">بيانات الاتصال غير متاحة</option>
                      <option value="follow_up_required">تحتاج متابعة</option>
                      <option value="further_contact_requested">طلب تواصلاً إضافياً</option>
                      <option value="other">أخرى</option>
                    </select>
                  </div>
                  <div className="field cd-label-spaced">
                    <label htmlFor="communicationOutcomeNote">ملاحظة داخلية اختيارية</label>
                    <textarea id="communicationOutcomeNote" value={communicationOutcomeNote} onChange={(event) => { setCommunicationOutcomeNote(event.target.value); setCommunicationOutcomeIdempotencyKey(null); }} maxLength={1000} rows={2} placeholder="أضف سياقاً داخلياً عن محاولة التواصل" disabled={communicationSaving} />
                  </div>
                  <button className="btn btn-secondary cd-full-btn" type="button" onClick={handleCommunicationOutcome} disabled={communicationSaving}>{communicationSaving ? "جارٍ التسجيل…" : "تسجيل نتيجة التواصل"}</button>
                  <p className="cd-communication-hint">تُحفظ القناة والنتيجة كسجل محاولة مستقل؛ اختيار واتساب لا يرسل رسالة ولا يثبت التسليم.</p>
                </section>
              </div>
            </div>
          )}

          {canReclassify && ["new", "in_review", "resolved"].includes(data.status) && (
            <div className="card cd-card">
              <div className="card__header">
                <h2 className="cd-card-heading">إعادة التصنيف</h2>
              </div>
              <div className="card__body">
                {reclassifyError && (
                  <div className="alert alert-danger cd-alert-sm" role="alert" aria-live="polite">
                    {reclassifyError}
                  </div>
                )}
                {!canViewReferenceData && (
                  <div className="alert alert-warning cd-alert-sm" role="status">
                    تحتاج إلى صلاحية عرض القوائم المرجعية لتحميل خيارات إعادة التصنيف.
                  </div>
                )}
                {referenceOptionsError && (
                  <div className="alert alert-danger cd-alert-sm" role="alert" aria-live="polite">
                    {referenceOptionsError}
                  </div>
                )}
                {referenceOptionsLoading && (
                  <div className="cd-assign-hint" role="status">جارٍ تحميل القوائم المرجعية…</div>
                )}
                {canViewReferenceData && !referenceOptionsLoading && !referenceOptionsError && categoryOptions.length > 0 && (
                  <>
                    <div className="field cd-label-spaced">
                      <label htmlFor="reclassifyCategory">التصنيف المقترح</label>
                      <select
                        id="reclassifyCategory"
                        value={proposedCategory}
                        onChange={(event) => {
                          setProposedCategory(event.target.value);
                          setReclassifyConfirmation(null);
                        }}
                        disabled={reclassifySaving || categoryOptions.length === 0}
                      >
                        <option value="">— اختر التصنيف —</option>
                        {categoryOptions.map((item) => (
                          <option key={item.id} value={item.code}>{item.labelAr}</option>
                        ))}
                      </select>
                    </div>
                    <div className="field cd-label-spaced">
                      <label htmlFor="reclassifyPriority">الأولوية المقترحة</label>
                      <select
                        id="reclassifyPriority"
                        value={proposedPriority}
                        onChange={(event) => {
                          setProposedPriority(event.target.value);
                          setReclassifyConfirmation(null);
                        }}
                        disabled={reclassifySaving || priorityOptions.length === 0}
                      >
                        <option value="">— بدون أولوية —</option>
                        {priorityOptions.map((item) => (
                          <option key={item.id} value={item.code}>{item.labelAr}</option>
                        ))}
                      </select>
                    </div>
                    <p className="cd-assign-hint">
                      ستُعاد حسابات SLA صراحةً من دورة الشكوى الأصلية، مع حفظ القيم
                      السابقة والجديدة وأدلة الاستجابة والتصعيد في سجل تدقيق مستقل.
                    </p>
                    <button
                      className="btn btn-primary cd-full-btn"
                      onClick={handleReclassify}
                      disabled={reclassifySaving || !proposedCategory || categoryOptions.length === 0}
                      type="button"
                    >
                      "مراجعة التغيير"
                    </button>
                    {reclassifyConfirmation && (
                      <div className="alert alert-warning cd-alert-sm" role="dialog" aria-labelledby="reclassify-confirmation-title">
                        <strong id="reclassify-confirmation-title">تأكيد إعادة التصنيف</strong>
                        <p>التصنيف: {currentCategoryLabel} ← {categoryLabel}</p>
                        <p>الأولوية: {currentPriorityLabel} ← {priorityLabel}</p>
                        <div className="cd-inline">
                          <button
                            className="btn btn-primary"
                            type="button"
                            onClick={confirmReclassify}
                            disabled={reclassifySaving}
                          >
                            {reclassifySaving ? "جارٍ الحفظ…" : "تأكيد وحفظ"}
                          </button>
                          <button
                            className="btn btn-outline"
                            type="button"
                            onClick={() => setReclassifyConfirmation(null)}
                            disabled={reclassifySaving}
                          >
                            إلغاء
                          </button>
                        </div>
                      </div>
                    )}
                  </>
                )}
                {canViewReferenceData && !referenceOptionsLoading && !referenceOptionsError && categoryOptions.length === 0 && (
                  <div className="alert alert-warning cd-alert-sm" role="status">
                    لا توجد تصنيفات نشطة متاحة لإعادة التصنيف.
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Assignment */}
          <div className="card cd-card">
            <div className="card__header">
              <h2 className="cd-card-heading">التعيين الحالي</h2>
            </div>
            <div className="card__body">
              {data.assignedTo ? (
                <div className="admin-assignment-badge admin-assignment-badge--user">
                  معين للموظف: <strong>{data.assignedTo.fullName}</strong>
                </div>
              ) : data.assignedToOrganization ? (
                <div className="admin-assignment-badge admin-assignment-badge--unit">
                  معين للعقدة التنظيمية:{" "}
                  <strong>{data.assignedToOrganization.name}</strong>
                </div>
              ) : (
                <div className="cd-assign-hint">غير معين</div>
              )}

              {canAssign || canTransfer ? (
                <div className="cd-section">
                  {assignError && (
                    <div
                      className="alert alert-danger cd-alert-sm"
                      role="alert"
                      aria-live="polite"
                    >
                      {assignError}
                    </div>
                  )}
                  <div className="field cd-label-spaced">
                    <label htmlFor="assignOrganizationNodeId">
                      تعيين لعقدة تنظيمية
                    </label>
                    <select
                      id="assignOrganizationNodeId"
                      value={assignOrganizationNodeId}
                      onChange={(e) => {
                        setAssignOrganizationNodeId(e.target.value);
                        setAssignUserId("");
                      }}
                    >
                      <option value="">— لا يوجد —</option>
                      {organizationNodes
                        .filter((node) => node.isActive)
                        .map((node) => (
                          <option key={node.id} value={node.id}>
                            {node.name}
                          </option>
                        ))}
                    </select>
                  </div>
                  <div className="field cd-label-spaced">
                    <label htmlFor="assignableUsersSearch">
                      البحث عن موظف مؤهل
                    </label>
                    <input
                      id="assignableUsersSearch"
                      type="search"
                      placeholder="ابحث بالاسم أو البريد الإلكتروني"
                      value={assignableUsersSearch}
                      onChange={(e) => setAssignableUsersSearch(e.target.value)}
                      maxLength={150}
                    />
                    <label htmlFor="assignUserId">تعيين لموظف</label>
                    <select
                      id="assignUserId"
                      value={assignUserId}
                      onChange={(e) => setAssignUserId(e.target.value)}
                      disabled={
                        assignableUsersLoading || assignableUsers.length === 0
                      }
                    >
                      <option value="">— دون تعيين موظف —</option>
                      {assignableUsers.map((candidate) => (
                        <option key={candidate.id} value={candidate.id}>
                          {candidate.fullName} ({candidate.email})
                        </option>
                      ))}
                    </select>
                    {assignableUsersLoading && (
                      <p className="cd-assign-hint">جارٍ تحميل الموظفين…</p>
                    )}
                    {assignableUsersError && (
                      <div
                        className="alert alert-danger cd-alert-sm"
                        role="alert"
                      >
                        {assignableUsersError}
                      </div>
                    )}
                    {!assignableUsersLoading &&
                      !assignableUsersError &&
                      assignableUsersTotal > assignableUsers.length && (
                        <p className="cd-assign-hint">
                          تظهر {assignableUsers.length} من{" "}
                          {assignableUsersTotal} موظفاً مؤهلاً؛ استخدم البحث
                          لتضييق النتائج.
                        </p>
                      )}
                    {!assignableUsersLoading &&
                      !assignableUsersError &&
                      assignableUsers.length === 0 && (
                        <p className="cd-assign-hint">
                          لا يوجد موظفون مؤهلون في نطاق التعيين المحدد.
                        </p>
                      )}
                  </div>
                  <div className="field cd-label-spaced">
                    <label htmlFor="assignReason">
                      {data.assignedToOrganization && !assignOrganizationNodeId
                        ? "سبب إعادة الشكوى إلى فرز الشكاوى المركزي (مطلوب)"
                        : "سبب التعيين / التحويل (اختياري)"}
                    </label>
                    <input
                      id="assignReason"
                      type="text"
                      placeholder={
                        data.assignedToOrganization && !assignOrganizationNodeId
                          ? "أدخل سبب الإعادة…"
                          : "أدخل سبباً اختيارياً…"
                      }
                      value={assignReason}
                      onChange={(e) => setAssignReason(e.target.value)}
                    />
                  </div>
                  <button
                    className="btn btn-primary cd-full-btn"
                    onClick={handleAssign}
                    disabled={assignSaving}
                    type="button"
                  >
                    {assignSaving ? "جارٍ تحديث التعيين…" : "تحديث التعيين"}
                  </button>
                </div>
              ) : (
                <div className="admin-readonly-note" role="status">
                  لا تملك صلاحية تعديل التعيين.
                </div>
              )}
            </div>
          </div>

          {/* Status Updates */}
          <div className="card cd-card">
            <div className="card__header">
              <h2 className="cd-card-heading">تحديث الحالة</h2>
            </div>
            <div className="card__body">
              {canAssign ? (
                <>
                  {statusError && (
                    <div
                      className="alert alert-danger cd-alert-sm"
                      role="alert"
                      aria-live="polite"
                    >
                      {statusError}
                    </div>
                  )}
                  {transitionsLoading && (
                    <div
                      className="admin-readonly-note"
                      role="status"
                      aria-live="polite"
                    >
                      جارٍ تحميل الإجراءات المتاحة…
                    </div>
                  )}
                  {!transitionsLoading && transitionsError && (
                    <div
                      className="alert alert-danger"
                      role="alert"
                      aria-live="polite"
                    >
                      تعذر التحقق من الانتقالات المتاحة، لذلك لن تُعرض إجراءات
                      الحالة حالياً. {transitionsError}
                    </div>
                  )}
                  {!transitionsLoading &&
                    !transitionsError &&
                    visibleTransitions.length === 0 && (
                      <div className="admin-readonly-note" role="status">
                        لا توجد انتقالات متاحة من الحالة الحالية.
                      </div>
                    )}
                  {!transitionsLoading &&
                    !transitionsError &&
                    visibleTransitions.length > 0 && (
                      <div className="cd-status-actions">
                        {visibleTransitions.map((transition) => (
                          <button
                            key={transition.id}
                            className="btn btn-outline cd-status-btn"
                            onClick={() =>
                              setUpdatingStatus(transition.toStatus)
                            }
                            disabled={statusSaving}
                            type="button"
                          >
                            {transition.nameAr ||
                              STATUS_LABELS[transition.toStatus] ||
                              transition.toStatus}
                          </button>
                        ))}
                      </div>
                    )}
                </>
              ) : (
                <div className="admin-readonly-note" role="status">
                  لا تملك صلاحية تغيير حالة الطلب.
                </div>
              )}

              {canAssign && updatingStatus && (
                <div className="cd-assign-panel">
                  <div className="cd-panel-title">
                    تغيير إلى: {STATUS_LABELS[updatingStatus]}
                  </div>
                  <div className="field cd-label-spaced">
                    <label htmlFor="statusUpdateNote">
                      {updatingStatus === "resolved"
                        ? "ملاحظة الحل (مطلوبة)"
                        : updatingStatus === "rejected"
                          ? "سبب الرفض (مطلوب)"
                          : "ملاحظة التغيير (اختيارية)"}
                    </label>
                    <input
                      id="statusUpdateNote"
                      type="text"
                      placeholder={
                        updatingStatus === "resolved"
                          ? "أدخل ملاحظة الحل…"
                          : updatingStatus === "rejected"
                            ? "أدخل سبب الرفض…"
                            : "أضف ملاحظة اختيارية…"
                      }
                      value={statusUpdateNote}
                      onChange={(e) => setStatusUpdateNote(e.target.value)}
                      required={
                        updatingStatus === "resolved" ||
                        updatingStatus === "rejected"
                      }
                    />
                  </div>
                  <div className="cd-inline">
                    <button
                      className="btn btn-primary cd-flex-1"
                      onClick={() => handleStatusUpdate(updatingStatus)}
                      disabled={statusSaving}
                      type="button"
                    >
                      {statusSaving ? "جارٍ الحفظ…" : "تأكيد"}
                    </button>
                    <button
                      className="btn btn-outline cd-flex-1"
                      onClick={() => {
                        setUpdatingStatus(null);
                        setStatusUpdateNote("");
                        setStatusError("");
                      }}
                      type="button"
                    >
                      إلغاء
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* SLA & Escalation */}
          <div className="card">
            <div className="card__header">
              <h2 className="cd-card-heading">مؤشرات الأداء والتصعيد</h2>
            </div>
            <div className="card__body">
              <div className="cd-spaced">
                <div className="admin-detail-label">حالة SLA</div>
                <div className={"cd-kpi cs-" + slaInfo.tone}>
                  {slaInfo.label}
                </div>
              </div>
              <div className="cd-spaced">
                <div className="admin-detail-label">مستوى التصعيد</div>
                <div
                  className={
                    "cd-kpi cd-kpi--lg" +
                    (data.escalationLevel > 0 ? " cs-danger" : "")
                  }
                >
                  {data.escalationLevel}
                </div>
                <p className="cd-assign-hint">
                  يسجّل التصعيد مستوى متابعة ويحاول إشعار الجهة المعنية؛ ولا
                  يغيّر جهة الإسناد تلقائياً.
                </p>
              </div>
              <div className="cd-spaced">
                <div className="admin-detail-label">تاريخ الاستحقاق</div>
                <div className="cd-strong">{formatDateTime(data.slaDueAt)}</div>
              </div>
              {data.lastEscalatedAt && (
                <div className="cd-spaced">
                  <div className="admin-detail-label">آخر تصعيد</div>
                  <div className="cd-strong">
                    {formatDateTime(data.lastEscalatedAt)}
                  </div>
                </div>
              )}

              {/* Escalation Events */}
              {data.escalationEvents.length > 0 && (
                <div className="cd-spaced">
                  <div className="admin-detail-label cd-label-spaced">
                    أحداث التصعيد
                  </div>
                  {data.escalationEvents.map((evt) => (
                    <div key={evt.id} className="cd-escalation-event">
                      مستوى {evt.fromLevel} → {evt.toLevel}
                      {evt.note && (
                        <span className="admin-muted"> — {evt.note}</span>
                      )}
                      <div className="cd-ev-time">
                        {formatDateTime(evt.createdAt)}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {canEscalate ? (
                <div className="cd-section">
                  {escalateError && (
                    <div
                      className="alert alert-danger cd-alert-sm"
                      role="alert"
                      aria-live="polite"
                    >
                      {escalateError}
                    </div>
                  )}
                  <div className="field cd-label-spaced">
                    <label htmlFor="escalateNote">ملاحظة التصعيد اليدوي</label>
                    <input
                      id="escalateNote"
                      type="text"
                      placeholder="أضف ملاحظة اختيارية…"
                      value={escalateNote}
                      onChange={(e) => setEscalateNote(e.target.value)}
                    />
                  </div>
                  <button
                    className="btn btn cd-escalate-btn"
                    onClick={handleEscalate}
                    disabled={escalateSaving}
                    type="button"
                  >
                    {escalateSaving ? "جارٍ التصعيد…" : "تصعيد يدوي"}
                  </button>
                </div>
              ) : (
                <div className="admin-readonly-note" role="status">
                  لا تملك صلاحية التصعيد اليدوي.
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
