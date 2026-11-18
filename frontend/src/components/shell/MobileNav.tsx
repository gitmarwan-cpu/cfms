import { useEffect } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { getVisibleNavGroups } from './navConfig';
import { cn } from '../../utils/cn';
import { useAuth } from '../../context/AuthContext';

interface MobileNavProps {
  open: boolean;
  onClose: () => void;
}

/** Mobile navigation drawer (RTL: slides from the inline-start edge). */
export default function MobileNav({ open, onClose }: MobileNavProps) {
  const location = useLocation();
  const { user, currentOrganizationId, loading } = useAuth();
  const visibleGroups = getVisibleNavGroups(user, currentOrganizationId, !loading);

  // Close the drawer whenever the route changes.
  useEffect(() => {
    onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname]);

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="mnav-overlay" />
        <Dialog.Content className="mnav-panel" id="mobile-nav-panel" aria-describedby={undefined}>
          <div className="mnav-head">
            <Dialog.Title className="mnav-title">القائمة</Dialog.Title>
            <Dialog.Close className="mnav-close" aria-label="إغلاق القائمة">
              <X size={20} />
            </Dialog.Close>
          </div>
          <nav className="mnav-nav" aria-label="تنقل الجوال">
            {visibleGroups.map((group, groupIndex) => (
              <div className="mnav-group" key={group.label}>
                <div className="mnav-group-label" id={`mnav-group-${groupIndex}`}>
                  {group.label}
                </div>
                <ul className="mnav-group-list" aria-labelledby={`mnav-group-${groupIndex}`}>
                  {group.items.map((item) => (
                    <li key={item.to}>
                      <NavLink
                        to={item.to}
                        end={item.end}
                        onClick={onClose}
                        className={({ isActive }) => cn('mnav-link', isActive && 'mnav-link--active')}
                      >
                        <span className="sidebar__link-icon" aria-hidden="true">
                          <item.icon size={18} />
                        </span>
                        <span className="mnav-link-text">{item.label}</span>
                      </NavLink>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
