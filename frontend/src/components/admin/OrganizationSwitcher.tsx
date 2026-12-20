import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { cn } from '../../utils/cn';
import OrganizationAvatar from '../ui/OrganizationAvatar';

/**
 * Organization switcher for the admin header (Tailwind CSS + design tokens).
 *
 * - Renders the current organization logo (32px) and name (never a bare numeric id).
 * - The dropdown is available only when the user has MORE THAN ONE membership
 *   confirmed by /auth/me; with a single membership it degrades to a quiet label.
 * - Switching only ever targets memberships the backend confirmed; the
 *   backend re-validates the X-Organization-Id header on every request.
 * - Keyboard accessible (ArrowUp/ArrowDown/Home/End/Escape), RTL/LTR-native,
 *   light/dark token-backed, mobile-safe, duplicate-switch guarded.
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
    <div className="relative min-w-0 max-w-[min(260px,100%)]" ref={containerRef} onKeyDown={handleKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className={cn(
          'group flex w-full min-w-0 max-w-[260px] items-center gap-2 rounded-md border border-border bg-surface px-2 py-1 text-start text-sm leading-snug text-foreground transition-colors duration-150',
          canSwitch
            ? 'cursor-pointer hover:border-[var(--color-border-strong)] hover:bg-[var(--color-bg-subtle)]'
            : 'cursor-default',
          'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-outline-color)]',
          'disabled:cursor-progress disabled:opacity-60',
          'max-sm:max-w-[min(210px,calc(100vw-32px))]'
        )}
        onClick={() => canSwitch && setOpen((value) => !value)}
        aria-haspopup={canSwitch ? 'listbox' : undefined}
        aria-expanded={canSwitch ? open : undefined}
        disabled={isSwitching}
        title={currentOrganization.name}
      >
        <OrganizationAvatar
          name={currentOrganization.name}
          shortName={currentOrganization.shortName}
          logoUrl={currentOrganization.logoUrl}
          size="sm"
        />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground" dir="auto">
          {currentOrganization.name}
        </span>
        {canSwitch && (
          <ChevronDown
            size={15}
            aria-hidden="true"
            className={cn(
              'shrink-0 text-muted transition-transform duration-150 group-hover:text-foreground',
              open && 'rotate-180'
            )}
          />
        )}
      </button>

      {open && canSwitch && (
        <div
          className={cn(
            'absolute top-[calc(100%+6px)] start-0 z-[var(--z-dropdown,60)] flex flex-col overflow-hidden rounded-md border border-border bg-surface shadow-[var(--shadow-dropdown)]',
            'w-[320px] max-w-[min(340px,calc(100vw-32px))] max-h-[min(420px,calc(100dvh-var(--sh-header-h,56px)-24px))]',
            'max-sm:fixed max-sm:inset-x-4 max-sm:top-[calc(var(--sh-header-h,56px)+8px)] max-sm:w-auto max-sm:max-w-none max-sm:max-h-[calc(100dvh-var(--sh-header-h,56px)-24px)]'
          )}
          role="listbox"
          aria-label="تبديل المؤسسة النشطة"
        >
          {showSearch && (
            <div className="shrink-0 border-b border-border bg-surface p-2">
              <input
                ref={searchInputRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="بحث في المؤسسات…"
                aria-label="بحث في المؤسسات"
                dir="auto"
                className="w-full min-w-0 rounded-sm border border-border bg-background px-2.5 py-1.5 text-[13px] leading-snug text-foreground transition-colors duration-150 placeholder:text-[var(--color-text-faint)] focus:border-primary focus:bg-surface focus:outline-none focus:ring-2 focus:ring-[var(--color-primary-light)]"
              />
            </div>
          )}
          <div className="min-h-0 max-h-[min(320px,50vh)] flex-1 space-y-0.5 overflow-y-auto overscroll-contain p-1.5 max-sm:max-h-[calc(100dvh-var(--sh-header-h,56px)-104px)]">
            {filtered.length === 0 && (
              <p className="m-0 px-3 py-3 text-center text-xs text-muted">لا توجد نتائج</p>
            )}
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
                  aria-disabled={isCurrent || isSwitching}
                  className={cn(
                    'flex min-h-[56px] w-full min-w-0 scroll-my-1.5 items-center justify-between gap-2.5 rounded-sm border-s-2 px-3 py-2.5 text-start text-[13px] transition-colors duration-100',
                    'focus-visible:bg-[var(--color-bg-subtle)] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus-outline-color)]',
                    'disabled:cursor-default',
                    isCurrent
                      ? 'cursor-default border-s-primary bg-[var(--color-primary-light)] text-[var(--color-primary-text)]'
                      : 'cursor-pointer border-s-transparent bg-transparent text-foreground hover:bg-[var(--color-bg-subtle)]'
                  )}
                  title={org.name}
                  disabled={isSwitching}
                  onClick={() => {
                    setOpen(false);
                    setQuery('');
                    if (!isCurrent) {
                      switchOrganization(org.id);
                    }
                  }}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2.5">
                    <OrganizationAvatar
                      name={org.name}
                      shortName={org.shortName}
                      logoUrl={org.logoUrl}
                      size="md"
                    />
                    <span className="flex min-w-0 flex-1 flex-col items-start justify-center">
                      <span
                        className={cn(
                          'block w-full min-w-0 truncate leading-snug',
                          isCurrent ? 'font-semibold' : 'font-medium'
                        )}
                        dir="auto"
                      >
                        {org.name}
                      </span>
                      {org.isPrimary && (
                        <span className="text-[11px] font-medium leading-tight text-muted">
                          الأساسية
                        </span>
                      )}
                    </span>
                  </span>
                  <span
                    className="inline-flex h-5 w-5 shrink-0 items-center justify-center text-[var(--color-primary-text)]"
                    aria-hidden={!isCurrent}
                  >
                    {isCurrent && <Check size={15} />}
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
