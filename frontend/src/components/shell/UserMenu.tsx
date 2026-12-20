import { useCallback, useEffect, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ChevronDown, LogOut, ShieldCheck } from "lucide-react";
import { fetchMfaStatus, type MfaStatus } from "../../api/platformApi";
import { useAuth } from "../../context/AuthContext";
import MfaSecurityDialog, {
  MFA_STATUS_CHANGED_EVENT,
} from "../admin/MfaSecurityDialog";

/** Header account menu: identity summary + MFA security + logout (Radix dropdown a11y). */
export default function UserMenu() {
  const { user, logout } = useAuth();
  const [mfaOpen, setMfaOpen] = useState(false);
  const [mfaStatus, setMfaStatus] = useState<MfaStatus | null>(null);

  const refreshMfaStatus = useCallback(() => {
    if (!user) return;
    fetchMfaStatus()
      .then(setMfaStatus)
      .catch(() => {
        /* ignore background status fetch failure; dialog surfaces errors explicitly */
      });
  }, [user]);

  useEffect(() => {
    refreshMfaStatus();
  }, [refreshMfaStatus]);

  useEffect(() => {
    const handleMfaChanged = (event: Event) => {
      const detail = (event as CustomEvent<MfaStatus | undefined>).detail;
      if (detail) setMfaStatus(detail);
      else refreshMfaStatus();
    };
    window.addEventListener(MFA_STATUS_CHANGED_EVENT, handleMfaChanged);
    return () =>
      window.removeEventListener(MFA_STATUS_CHANGED_EVENT, handleMfaChanged);
  }, [refreshMfaStatus]);

  if (!user) return null;

  const initials = (user.fullName ?? "")
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word.charAt(0))
    .join("");

  return (
    <>
      <DropdownMenu.Root
        onOpenChange={(open) => {
          if (open) refreshMfaStatus();
        }}
      >
        <DropdownMenu.Trigger
          className="usermenu-trigger"
          aria-label="قائمة الحساب"
        >
          <span className="usermenu-avatar" aria-hidden="true">
            {initials}
          </span>
          <span className="usermenu-name">{user.fullName}</span>
          <ChevronDown size={16} aria-hidden="true" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            className="usermenu-content"
            align="end"
            side="bottom"
            sideOffset={8}
            collisionPadding={12}
            avoidCollisions
            style={{ zIndex: "var(--z-dropdown, 60)" }}
          >
            <div className="usermenu-meta">
              <div className="usermenu-meta-name">{user.fullName}</div>
              <div className="usermenu-meta-email" dir="ltr" title={user.email}>
                {user.email}
              </div>
            </div>
            <DropdownMenu.Separator className="usermenu-sep" />
            <DropdownMenu.Item
              className="usermenu-item usermenu-item--neutral"
              onSelect={() => setMfaOpen(true)}
            >
              <span className="usermenu-mfa-label">
                <ShieldCheck size={16} aria-hidden="true" />
                المصادقة متعددة العوامل (MFA)
              </span>
              {mfaStatus && (
                <span
                  className={`usermenu-mfa-status ${mfaStatus.mfaEnabled ? "usermenu-mfa-status--enabled" : "usermenu-mfa-status--disabled"}`}
                >
                  {mfaStatus.mfaEnabled ? "مفعّلة" : "غير مفعّلة"}
                </span>
              )}
            </DropdownMenu.Item>
            <DropdownMenu.Separator className="usermenu-sep" />
            <DropdownMenu.Item
              className="usermenu-item"
              onSelect={() => logout()}
            >
              <LogOut size={16} aria-hidden="true" />
              تسجيل الخروج
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>

      {mfaOpen && (
        <MfaSecurityDialog
          onClose={() => setMfaOpen(false)}
          onStatusChange={(next) => setMfaStatus(next)}
        />
      )}
    </>
  );
}
