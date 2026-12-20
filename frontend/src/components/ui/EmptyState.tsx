import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "../../utils/cn";

interface EmptyStateProps {
  icon?: LucideIcon;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}

/** Contextual empty state: icon + title + optional description + optional action. */
export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center gap-[var(--space-2,8px)] px-[var(--space-4,16px)] py-[var(--space-8,32px)] text-center text-[color:var(--color-text-muted,#526263)]",
        className,
      )}
    >
      {Icon && (
        <span
          className="inline-flex size-11 items-center justify-center rounded-[var(--radius-md,10px)] bg-[var(--color-surface-muted,#eef3f2)] text-[color:var(--color-primary-text,var(--color-primary,#0e5f66))]"
          aria-hidden="true"
        >
          <Icon size={22} />
        </span>
      )}

      <p className="m-0 text-[length:var(--text-md,15px)] [font-weight:var(--fw-semibold,600)] text-[color:var(--color-text,#1c2b2c)]">
        {title}
      </p>

      {description && (
        <p className="m-0 max-w-[420px] text-[length:var(--text-sm,13px)] leading-[1.6] text-[color:var(--color-text-muted,#526263)]">
          {description}
        </p>
      )}

      {action}
    </div>
  );
}
