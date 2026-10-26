import { useEffect, useRef, useState } from 'react';
import { Building2, Check } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';

/**
 * Organization switcher for the admin header.
 *
 * - Renders the current organization name (never a bare numeric id).
 * - The dropdown is available only when the user has MORE THAN ONE membership
 *   confirmed by /auth/me; with a single membership it degrades to a label.
 * - Switching only ever targets memberships the backend confirmed; the
 *   backend re-validates the X-Organization-Id header on every request.
 * - Keyboard accessible (Escape closes, native focus order), RTL-friendly,
 *   mobile-safe (constrained dropdown width), duplicate-switch guarded.
 */
export default function OrganizationSwitcher() {
  const { organizations, currentOrganization, currentOrganizationId, switchOrganization, isSwitching } = useAuth();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Map<number, HTMLButtonElement>>(new Map());

  useEffect(() => {
    if (!open) return undefined;
    const handleOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
    };
  }, [open]);

  // Autofocus search input or current option when opened; return focus to trigger when closed
  const prevOpenRef = useRef(open);
  useEffect(() => {
    if (open && !prevOpenRef.current) {
      if (organizations.length > 8 && searchInputRef.current) {
        searchInputRef.current.focus();
      } else if (currentOrganizationId && optionRefs.current.get(currentOrganizationId)) {
        optionRefs.current.get(currentOrganizationId)?.focus();
      }
    } else if (!open && prevOpenRef.current) {
      triggerRef.current?.focus();
    }
    prevOpenRef.current = open;
  }, [open, organizations.length, currentOrganizationId]);

  if (!currentOrganization) return null;

  const canSwitch = organizations.length > 1;
  const normalizedQuery = query.trim().toLowerCase();
  const filtered =
    normalizedQuery.length > 0
      ? organizations.filter(
          (org) =>
            org.name.toLowerCase().includes(normalizedQuery) ||
            (org.shortName ?? '').toLowerCase().includes(normalizedQuery)
        )
      : organizations;
  const showSearch = organizations.length > 8;

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
      return;
    }

    if (!open) return;

    const optionIds = filtered.map((org) => org.id);
    if (optionIds.length === 0) return;

    const activeElement = document.activeElement;
    const currentIndex = optionIds.findIndex((id) => optionRefs.current.get(id) === activeElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (currentIndex === -1) {
        const firstId = optionIds[0];
        if (firstId !== undefined) optionRefs.current.get(firstId)?.focus();
      } else if (currentIndex < optionIds.length - 1) {
        const nextId = optionIds[currentIndex + 1];
        if (nextId !== undefined) optionRefs.current.get(nextId)?.focus();
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (currentIndex > 0) {
        const prevId = optionIds[currentIndex - 1];
        if (prevId !== undefined) optionRefs.current.get(prevId)?.focus();
      } else if (currentIndex === 0 && showSearch && searchInputRef.current) {
        searchInputRef.current.focus();
      }
    } else if (event.key === 'Home' && currentIndex !== -1) {
      event.preventDefault();
      const firstId = optionIds[0];
      if (firstId !== undefined) optionRefs.current.get(firstId)?.focus();
    } else if (event.key === 'End' && currentIndex !== -1) {
      event.preventDefault();
      const lastId = optionIds[optionIds.length - 1];
      if (lastId !== undefined) optionRefs.current.get(lastId)?.focus();
    }
  };

  return (
    <div className="org-switcher" ref={containerRef} onKeyDown={handleKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className="org-switcher__trigger"
        onClick={() => canSwitch && setOpen((value) => !value)}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={isSwitching}
        title={currentOrganization.name}
      >
        <span className="org-switcher__icon" aria-hidden="true"><Building2 size={18} /></span>
        <span className="org-switcher__name">{currentOrganization.name}</span>
        {canSwitch && <span className="org-switcher__chevron" aria-hidden="true">{open ? '▴' : '▾'}</span>}
      </button>

      {open && canSwitch && (
        <div className="org-switcher__menu" role="listbox" aria-label="تبديل المؤسسة النشطة">
          {showSearch && (
            <div className="org-switcher__search">
              <input
                ref={searchInputRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="بحث في المؤسسات…"
                aria-label="بحث في المؤسسات"
                dir="auto"
              />
            </div>
          )}
          <div className="org-switcher__options">
            {filtered.length === 0 && <p className="org-switcher__empty">لا توجد نتائج</p>}
            {filtered.map((org) => {
              const isCurrent = org.id === currentOrganizationId;
              return (
                <button
                  key={org.id}
                  ref={(el) => {
                    if (el) optionRefs.current.set(org.id, el);
                    else optionRefs.current.delete(org.id);
                  }}
                  type="button"
                  role="option"
                  aria-selected={isCurrent}
                  className={`org-switcher__option ${isCurrent ? 'org-switcher__option--current' : ''}`}
                  title={org.name}
                  disabled={isSwitching || isCurrent}
                  onClick={() => {
                    setOpen(false);
                    setQuery('');
                    switchOrganization(org.id);
                  }}
                >
                  <span className="org-switcher__option-icon" aria-hidden="true">
                    <Building2 size={16} />
                  </span>
                  <span className="org-switcher__option-details">
                    <span className="org-switcher__option-name" dir="auto">{org.name}</span>
                    {org.isPrimary && <span className="org-switcher__badge">الأساسية</span>}
                  </span>
                  <span className="org-switcher__check" aria-hidden={!isCurrent}>
                    {isCurrent && <Check size={16} />}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
