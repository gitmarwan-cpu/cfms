import { Menu, Command as CommandIcon } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import OrganizationSwitcher from '../admin/OrganizationSwitcher';
import NotificationCenter from '../admin/NotificationCenter';
import ThemeToggle from './ThemeToggle';
import UserMenu from './UserMenu';
import { useAuth } from '../../context/AuthContext';

interface HeaderProps {
  onMenuClick: () => void;
  onOpenCommand: () => void;
  showOrganizationSwitcher?: boolean;
  isMobileOpen?: boolean;
}

/** Application header: mobile menu, org context, command trigger,
 *  notifications, account menu. Kept deliberately uncluttered. */
export default function Header({
  onMenuClick,
  onOpenCommand,
  showOrganizationSwitcher = true,
  isMobileOpen = false,
}: HeaderProps) {
  const location = useLocation();
  const { user, currentOrganizationId } = useAuth();
  const isPlatformRoute = location.pathname === '/admin/platform' || location.pathname.startsWith('/admin/platform/');

  return (
    <header className="header">
      <button
        type="button"
        className="header__menu-btn"
        onClick={onMenuClick}
        aria-label="فتح قائمة التنقل"
        aria-expanded={isMobileOpen}
        aria-controls="mobile-nav-panel"
      >
        <Menu size={20} />
      </button>
      {showOrganizationSwitcher && (
        <div className="header__org">
          <OrganizationSwitcher />
        </div>
      )}
      <div className="header__spacer" />
      <button
        type="button"
        className="header__command-btn"
        onClick={onOpenCommand}
        aria-label="بحث سريع وانتقال (Control K)"
      >
        <CommandIcon size={15} aria-hidden="true" />
        <span className="header__command-label">بحث سريع</span>
        <kbd className="header__kbd" dir="ltr" aria-hidden="true">Ctrl K</kbd>
      </button>
      <ThemeToggle />
      <NotificationCenter
        key={isPlatformRoute ? `platform-${user?.id ?? 'anon'}` : String(currentOrganizationId ?? 'none')}
        scope={isPlatformRoute ? 'platform' : 'tenant'}
      />
      <UserMenu />
    </header>
  );
}
