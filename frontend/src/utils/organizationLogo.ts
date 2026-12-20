import type { OrganizationLogoUploadResponse, OrganizationSettings } from '../api/adminApi';

export const ALLOWED_LOGO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const MAX_LOGO_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB

export interface LogoLikeFile {
  name?: string;
  size: number;
  type: string;
}

export interface PendingLogoState<TFile extends LogoLikeFile = File> {
  file: TFile | null;
  previewUrl: string | null;
  removed: boolean;
}

export const createEmptyPendingLogoState = <TFile extends LogoLikeFile = File>(): PendingLogoState<TFile> => ({
  file: null,
  previewUrl: null,
  removed: false,
});

export const validateOrganizationLogoFile = (file: LogoLikeFile): string | null => {
  const mime = (file.type || '').trim().toLowerCase();
  if (mime === 'image/svg+xml' || !ALLOWED_LOGO_MIME_TYPES.includes(mime as (typeof ALLOWED_LOGO_MIME_TYPES)[number])) {
    return 'نوع شعار المؤسسة غير مدعوم. الأنواع المسموحة: JPEG, PNG, WEBP فقط.';
  }
  if (file.size <= 0) {
    return 'ملف الشعار فارغ أو غير صالح.';
  }
  if (file.size > MAX_LOGO_SIZE_BYTES) {
    return 'حجم شعار المؤسسة يتجاوز الحد الأقصى المسموح (2 ميجابايت).';
  }
  return null;
};

/**
 * Computes concise initials (up to 2 characters) for organization identity fallback.
 * Supports both Arabic and Latin organization names cleanly.
 */
export const getOrganizationInitials = (name: string | null | undefined, shortName?: string | null): string => {
  const source = (shortName?.trim() || name?.trim() || '').trim();
  if (!source) return '';
  const words = source.split(/\s+/).filter(Boolean);
  const firstWord = words[0];
  if (!firstWord) return '';
  const secondWord = words[1];
  if (secondWord) {
    return `${Array.from(firstWord)[0] ?? ''}${Array.from(secondWord)[0] ?? ''}`.toUpperCase();
  }
  return Array.from(firstWord).slice(0, 2).join('').toUpperCase();
};

export const selectPendingLogo = <TFile extends LogoLikeFile>(
  previous: PendingLogoState<TFile>,
  file: TFile,
  createObjectUrl: (f: TFile) => string,
  revokeObjectUrl: (url: string) => void
): { state: PendingLogoState<TFile>; error: string | null } => {
  const validationError = validateOrganizationLogoFile(file);
  if (validationError) {
    return { state: previous, error: validationError };
  }
  if (previous.previewUrl) {
    revokeObjectUrl(previous.previewUrl);
  }
  return {
    state: {
      file,
      previewUrl: createObjectUrl(file),
      removed: false,
    },
    error: null,
  };
};

export const removePendingLogo = <TFile extends LogoLikeFile>(
  previous: PendingLogoState<TFile>,
  hasSavedLogo: boolean,
  revokeObjectUrl: (url: string) => void
): PendingLogoState<TFile> => {
  if (previous.previewUrl) {
    revokeObjectUrl(previous.previewUrl);
  }
  // If a new unsaved logo was staged, cancelling it restores the saved logo preview first.
  if (previous.file) {
    return createEmptyPendingLogoState<TFile>();
  }
  return {
    file: null,
    previewUrl: null,
    removed: hasSavedLogo,
  };
};

export const resetPendingLogo = <TFile extends LogoLikeFile>(
  previous: PendingLogoState<TFile>,
  revokeObjectUrl: (url: string) => void
): PendingLogoState<TFile> => {
  if (previous.previewUrl) {
    revokeObjectUrl(previous.previewUrl);
  }
  return createEmptyPendingLogoState<TFile>();
};

export const resolveDisplayedLogoUrl = (
  savedLogoUrl: string | null | undefined,
  pending: PendingLogoState<LogoLikeFile>,
  resolveAssetUrl: (url: string | null | undefined) => string | null
): string | null => {
  if (pending.previewUrl) return pending.previewUrl;
  if (pending.removed) return null;
  return resolveAssetUrl(savedLogoUrl);
};

export interface SaveOrganizationWithLogoParams<TFile extends LogoLikeFile = File> {
  draft: OrganizationSettings;
  saved: OrganizationSettings | null;
  pending: PendingLogoState<TFile>;
  updateOrganization: (payload: Partial<OrganizationSettings>) => Promise<OrganizationSettings>;
  uploadOrganizationLogo: (file: TFile) => Promise<OrganizationLogoUploadResponse>;
  deleteOrganizationLogo: () => Promise<{ logoUrl: null }>;
  revokeObjectUrl: (url: string) => void;
}

export interface SaveOrganizationWithLogoResult<TFile extends LogoLikeFile = File> {
  ok: boolean;
  savedData: OrganizationSettings;
  nextDraft: OrganizationSettings;
  nextPending: PendingLogoState<TFile>;
  logoOperation: 'none' | 'uploaded' | 'deleted';
  errorMessage: string | null;
}

/**
 * Coordinates organization form submission with deferred logo upload/removal.
 * - Settings are saved FIRST so a changed `slug` is reflected in the managed logo URL.
 * - When a logo upload or removal is pending, `logoUrl` is omitted from the settings
 *   update payload so it never overwrites the pending logo change.
 * - If the logo step fails after settings succeed, `savedData` records the committed
 *   settings while `nextPending` preserves the user's selected/removed logo for retry.
 */
export const saveOrganizationWithLogo = async <TFile extends LogoLikeFile = File>(
  params: SaveOrganizationWithLogoParams<TFile>
): Promise<SaveOrganizationWithLogoResult<TFile>> => {
  const { draft, saved, pending } = params;
  const hasPendingLogoChange = pending.file !== null || pending.removed;

  const settingsPayload: Partial<OrganizationSettings> = { ...draft };
  if (hasPendingLogoChange) {
    delete settingsPayload.logoUrl;
  }

  let updatedSettings: OrganizationSettings;
  try {
    updatedSettings = await params.updateOrganization(settingsPayload);
  } catch (err) {
    return {
      ok: false,
      savedData: saved ?? draft,
      nextDraft: draft,
      nextPending: pending,
      logoOperation: 'none',
      errorMessage: (err as { message?: string })?.message || 'تعذر حفظ إعدادات المؤسسة.',
    };
  }

  if (pending.file) {
    try {
      const uploadResult = await params.uploadOrganizationLogo(pending.file);
      if (pending.previewUrl) {
        params.revokeObjectUrl(pending.previewUrl);
      }
      const finalSettings: OrganizationSettings = {
        ...updatedSettings,
        logoUrl: uploadResult.logoUrl,
      };
      return {
        ok: true,
        savedData: finalSettings,
        nextDraft: finalSettings,
        nextPending: createEmptyPendingLogoState<TFile>(),
        logoOperation: 'uploaded',
        errorMessage: null,
      };
    } catch (err) {
      return {
        ok: false,
        savedData: updatedSettings,
        nextDraft: updatedSettings,
        nextPending: pending,
        logoOperation: 'none',
        errorMessage: (err as { message?: string })?.message || 'تم حفظ الإعدادات لكن تعذر رفع شعار المؤسسة.',
      };
    }
  }

  if (pending.removed && (saved?.logoUrl || updatedSettings.logoUrl)) {
    try {
      await params.deleteOrganizationLogo();
      const finalSettings: OrganizationSettings = {
        ...updatedSettings,
        logoUrl: null,
      };
      return {
        ok: true,
        savedData: finalSettings,
        nextDraft: finalSettings,
        nextPending: createEmptyPendingLogoState<TFile>(),
        logoOperation: 'deleted',
        errorMessage: null,
      };
    } catch (err) {
      return {
        ok: false,
        savedData: updatedSettings,
        nextDraft: updatedSettings,
        nextPending: pending,
        logoOperation: 'none',
        errorMessage: (err as { message?: string })?.message || 'تم حفظ الإعدادات لكن تعذر حذف شعار المؤسسة.',
      };
    }
  }

  return {
    ok: true,
    savedData: updatedSettings,
    nextDraft: updatedSettings,
    nextPending: createEmptyPendingLogoState<TFile>(),
    logoOperation: 'none',
    errorMessage: null,
  };
};
