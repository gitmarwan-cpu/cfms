import { useState } from 'react';
import { Building2 } from 'lucide-react';
import { resolveApiAssetUrl } from '../../api/axiosClient';
import { cn } from '../../utils/cn';
import { getOrganizationInitials } from '../../utils/organizationLogo';

export interface OrganizationAvatarProps {
  name: string;
  shortName?: string | null;
  logoUrl?: string | null;
  size?: 'sm' | 'md';
  className?: string;
}

const SIZE_CONFIG = {
  sm: {
    container: 'h-8 w-8 text-[11px]',
    icon: 15,
  },
  md: {
    container: 'h-9 w-9 text-xs',
    icon: 16,
  },
} as const;

/**
 * Displays an organization's logo inside a fixed-size square container with
 * automatic fallback to initials (or Building2 icon when the name is empty).
 * Uses `object-contain` with container-only sizing so logos of any aspect
 * ratio render completely without cropping, distortion, or layout shift, with
 * neutral token-based fallback colors and a light backdrop for transparent
 * logos in both light and dark modes.
 * Error state is keyed to the resolved URL so switching organizations or saving
 * a new logo always attempts to load the updated asset.
 */
export default function OrganizationAvatar({
  name,
  shortName,
  logoUrl,
  size = 'sm',
  className,
}: OrganizationAvatarProps) {
  const resolvedUrl = resolveApiAssetUrl(logoUrl);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = Boolean(resolvedUrl) && failedUrl !== resolvedUrl;
  const initials = getOrganizationInitials(name, shortName);
  const config = SIZE_CONFIG[size];

  return (
    <span
      className={cn(
        'inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-lg border border-border',
        showImage
          ? 'bg-surface dark:bg-white/95'
          : 'bg-[var(--color-surface-muted)] font-bold leading-none text-[var(--color-primary-text)]',
        config.container,
        className
      )}
      aria-hidden="true"
    >
      {showImage ? (
        <img
          key={resolvedUrl}
          src={resolvedUrl!}
          alt=""
          decoding="async"
          className="block h-full w-full object-contain"
          onError={() => setFailedUrl(resolvedUrl)}
        />
      ) : initials ? (
        <span className="tracking-wide">{initials}</span>
      ) : (
        <Building2 size={config.icon} />
      )}
    </span>
  );
}
