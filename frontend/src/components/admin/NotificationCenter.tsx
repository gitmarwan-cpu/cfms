import { useEffect, useState, useRef, useCallback } from 'react';
import { Bell } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { fetchNotifications, markNotificationRead } from '../../api/adminApi';
import {
  fetchPlatformNotifications,
  markPlatformNotificationRead,
} from '../../api/platformApi';
import { NotificationItem, type AnyNotification } from '../patterns/NotificationItem';
import { useAuth } from '../../context/AuthContext';

const POLL_INTERVAL_MS = 60_000;
export const PLATFORM_NOTIFICATIONS_REFRESH_EVENT = 'cfms_platform_notifications_refresh';

interface NotificationCenterProps {
  scope?: 'tenant' | 'platform';
}

export default function NotificationCenter({ scope = 'tenant' }: NotificationCenterProps) {
  const { user, currentOrganizationId } = useAuth();
  const isPlatform = scope === 'platform';
  const canViewPlatformNotifications = Boolean(user?.isSuperAdmin && user?.isActive);
  const [notifications, setNotifications] = useState<AnyNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  const loadNotifications = useCallback(() => {
    if (isPlatform) {
      if (!canViewPlatformNotifications) {
        setNotifications([]);
        setUnreadCount(0);
        return;
      }
      fetchPlatformNotifications({ limit: 20 })
        .then((result) => {
          setNotifications(result.notifications);
          setUnreadCount(result.unreadCount);
        })
        .catch(() => {
          // Silently fail polling — avoid user-facing error for background refresh
        });
      return;
    }

    if (currentOrganizationId === null) {
      setNotifications([]);
      setUnreadCount(0);
      return;
    }
    fetchNotifications({ limit: 20 })
      .then((result) => {
        setNotifications(result.notifications);
        setUnreadCount(result.unreadCount);
      })
      .catch(() => {
        // Silently fail polling — avoid user-facing error for background refresh
      });
  }, [canViewPlatformNotifications, currentOrganizationId, isPlatform]);

  useEffect(() => {
    loadNotifications();
    const interval = setInterval(loadNotifications, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [loadNotifications]);

  useEffect(() => {
    if (!isPlatform) return undefined;
    const handleRefresh = () => {
      loadNotifications();
    };
    window.addEventListener(PLATFORM_NOTIFICATIONS_REFRESH_EVENT, handleRefresh);
    return () => window.removeEventListener(PLATFORM_NOTIFICATIONS_REFRESH_EVENT, handleRefresh);
  }, [isPlatform, loadNotifications]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    }
    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setIsOpen(false);
    }
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, []);

  if (isPlatform && !canViewPlatformNotifications) {
    return null;
  }

  const handleNotificationClick = async (notification: AnyNotification) => {
    if (!notification.readAt) {
      try {
        if (isPlatform) {
          await markPlatformNotificationRead(notification.id);
        } else {
          await markNotificationRead(notification.id);
        }
        setNotifications((prev) =>
          prev.map((n) =>
            n.id === notification.id ? { ...n, readAt: new Date().toISOString() } : n
          )
        );
        setUnreadCount((prev) => Math.max(0, prev - 1));
      } catch {
        // Mark-read failure is non-critical
      }
    }
    setIsOpen(false);

    if (isPlatform) {
      const actionUrl =
        notification.metadata && typeof notification.metadata === 'object' && typeof (notification.metadata as Record<string, unknown>).actionUrl === 'string'
          ? String((notification.metadata as Record<string, unknown>).actionUrl)
          : null;
      if (actionUrl && actionUrl.startsWith('/admin/platform')) {
        navigate(actionUrl, { state: { reviewNonce: Date.now() } });
      } else if (notification.entityType === 'approval_request' && notification.entityId) {
        navigate(`/admin/platform?approvalId=${notification.entityId}#approvals`, {
          state: { reviewNonce: Date.now() },
        });
      }
      return;
    }

    if (notification.entityType === 'complaint' && notification.entityId) {
      navigate(`/admin/complaints/${notification.entityId}`);
    }
  };

  const pendingPlatformNotices = isPlatform
    ? notifications.filter((n) => {
        const meta = n.metadata && typeof n.metadata === 'object' ? (n.metadata as Record<string, unknown>) : null;
        if (meta?.approvalStatus === 'resolved') return false;
        if (meta?.approvalStatus === 'pending') return true;
        return !n.readAt;
      })
    : notifications;

  const fourEyesNotices = isPlatform
    ? pendingPlatformNotices.filter((n) => {
        const meta = n.metadata && typeof n.metadata === 'object' ? (n.metadata as Record<string, unknown>) : null;
        return meta?.approvalMode !== 'self_administrative';
      })
    : [];

  const selfAdminNotices = isPlatform
    ? pendingPlatformNotices.filter((n) => {
        const meta = n.metadata && typeof n.metadata === 'object' ? (n.metadata as Record<string, unknown>) : null;
        return meta?.approvalMode === 'self_administrative';
      })
    : [];

  return (
    <div className="notification-center" ref={dropdownRef}>
      <button
        className="notification-trigger"
        onClick={() => {
          const next = !isOpen;
          setIsOpen(next);
          if (next) loadNotifications();
        }}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-label={
          isPlatform
            ? `إشعارات المنصة${unreadCount > 0 ? ` (${unreadCount} غير مقروءة)` : ''}`
            : `الإشعارات${unreadCount > 0 ? ` (${unreadCount} غير مقروءة)` : ''}`
        }
      >
        <Bell size={18} aria-hidden="true" />
        {unreadCount > 0 && (
          <span className="notification-badge">{unreadCount}</span>
        )}
      </button>

      {isOpen && (
        <div className="notification-dropdown">
          <div className="notification-dropdown__header">
            <h3>{isPlatform ? 'إشعارات الموافقات والاعتماد' : 'الإشعارات'}</h3>
          </div>

          <div className="notification-dropdown__list">
            {isPlatform ? (
              pendingPlatformNotices.length === 0 ? (
                <div className="notification-dropdown__empty">
                  لا توجد إشعارات موافقات معلقة
                </div>
              ) : (
                <>
                  {fourEyesNotices.length > 0 && (
                    <div>
                      <div
                        style={{
                          padding: '6px 14px',
                          fontSize: '0.78rem',
                          fontWeight: 700,
                          color: 'var(--color-text-muted)',
                          background: 'var(--color-bg)',
                          borderBottom: '1px solid var(--color-border)',
                        }}
                      >
                        موافقات مزدوجة (Four-Eyes)
                      </div>
                      {fourEyesNotices.map((n) => (
                        <NotificationItem
                          key={n.id}
                          notification={n}
                          compact
                          onOpen={handleNotificationClick}
                        />
                      ))}
                    </div>
                  )}
                  {selfAdminNotices.length > 0 && (
                    <div>
                      <div
                        style={{
                          padding: '6px 14px',
                          fontSize: '0.78rem',
                          fontWeight: 700,
                          color: '#92400e',
                          background: '#fffbeb',
                          borderBottom: '1px solid var(--color-border)',
                        }}
                      >
                        اعتماد إداري ذاتي (self_administrative)
                      </div>
                      {selfAdminNotices.map((n) => (
                        <NotificationItem
                          key={n.id}
                          notification={n}
                          compact
                          onOpen={handleNotificationClick}
                        />
                      ))}
                    </div>
                  )}
                </>
              )
            ) : notifications.length === 0 ? (
              <div className="notification-dropdown__empty">
                لا توجد إشعارات
              </div>
            ) : (
              notifications.map((n) => (
                <NotificationItem
                  key={n.id}
                  notification={n}
                  compact
                  onOpen={handleNotificationClick}
                />
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
