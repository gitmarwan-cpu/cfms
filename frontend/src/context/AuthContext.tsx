import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { getMe, logoutSession, type AuthUser, type MembershipOrganization } from '../api/authApi';
import { ORGANIZATION_STORAGE_KEY } from '../api/axiosClient';

interface AuthContextValue {
  user: AuthUser | null;
  token: string | null;
  loading: boolean;
  isAuthenticated: boolean;
  /** Active memberships confirmed by /auth/me — the only switchable organizations. */
  organizations: MembershipOrganization[];
  currentOrganization: MembershipOrganization | null;
  currentOrganizationId: number | null;
  /** Changes whenever the authenticated identity, authorization, or active tenant changes. */
  protectedContextKey: string;
  isSwitching: boolean;
  /** Switch the active tenant context (session-scoped, membership-validated). */
  switchOrganization: (organizationId: number) => void;
  login: (token: string, user: AuthUser) => void;
  logout: () => Promise<void>;
  hasPermission: (permissionCode: string, organizationId?: number, orgUnitId?: number | null) => boolean;
  hasPermissionAtAnyScope: (permissionCode: string, organizationId?: number) => boolean;
  hasPlatformPermission: (permissionCode: string) => boolean;
  /**
   * Immediately updates the in-memory identity (name, shortName, slug, logoUrl)
   * of an active membership after a successful organization settings save so
   * header/switcher UI reflects changes without an extra network round-trip.
   */
  updateOrganizationIdentity: (
    organizationId: number,
    patch: Partial<Pick<MembershipOrganization, 'name' | 'shortName' | 'slug' | 'logoUrl'>>
  ) => void;
  /**
   * Re-fetches /auth/me and re-resolves the active organization through the
   * existing precedence (stored selection → default → first membership).
   * Used after membership-affecting changes made by the logged-in user
   * (e.g. a primary-membership change) so the switcher stays correct.
   */
  refreshMe: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * Resolves the active organization id for the session:
 * 1. the session-stored selection — but ONLY if /auth/me still confirms it,
 * 2. otherwise the user's default organization — but ONLY if still confirmed,
 * 3. otherwise the first active membership (primary first).
 * An unauthorized stored id silently falls back — it can never grant access
 * to an organization the backend has not confirmed.
 */
const resolveCurrentOrganizationId = (
  user: AuthUser | null,
  organizations: MembershipOrganization[]
): number | null => {
  if (organizations.length === 0) {
    return user?.defaultOrganizationId ?? null;
  }
  const storedId = Number(sessionStorage.getItem(ORGANIZATION_STORAGE_KEY));
  if (Number.isSafeInteger(storedId) && organizations.some((org) => org.id === storedId)) {
    return storedId;
  }
  sessionStorage.removeItem(ORGANIZATION_STORAGE_KEY);
  const defaultId = user?.defaultOrganizationId;
  if (defaultId !== null && defaultId !== undefined && organizations.some((org) => org.id === defaultId)) {
    return defaultId;
  }
  const fallback = organizations[0];
  return fallback ? fallback.id : null;
};

const createProtectedContextKey = (
  user: AuthUser | null,
  organizations: MembershipOrganization[],
  currentOrganizationId: number | null
): string => {
  if (!user) return 'anonymous';

  const tenantPermissions = (user.permissions ?? [])
    .map((permission) => `${permission.code}:${permission.organizationId}:${permission.orgUnitId ?? ''}:${(permission.deniedOrgUnitIds ?? []).join('.')}`)
    .sort()
    .join(',');
  const platformPermissions = [...(user.platformPermissions ?? [])].sort().join(',');
  const membershipIds = organizations.map((organization) => organization.id).sort((a, b) => a - b).join(',');

  return `${user.id}|${user.isSuperAdmin ? 'SA' : 'STD'}|${currentOrganizationId ?? ''}|${membershipIds}|${tenantPermissions}|${platformPermissions}`;
};

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [token, setToken] = useState<string | null>(localStorage.getItem('cfms_token'));
  const [loading, setLoading] = useState(true);
  const [organizations, setOrganizations] = useState<MembershipOrganization[]>([]);
  const [currentOrganizationId, setCurrentOrganizationId] = useState<number | null>(null);
  const [isSwitching, setIsSwitching] = useState(false);
  const authRequestVersionRef = useRef(0);

  const clearLocalAuth = () => {
    authRequestVersionRef.current += 1;
    localStorage.removeItem('cfms_token');
    sessionStorage.removeItem(ORGANIZATION_STORAGE_KEY);
    setToken(null);
    setUser(null);
    setOrganizations([]);
    setCurrentOrganizationId(null);
  };

  useEffect(() => {
    const handleUnauthorized = () => {
      clearLocalAuth();
    };
    window.addEventListener('cfms_unauthorized', handleUnauthorized);
    return () => window.removeEventListener('cfms_unauthorized', handleUnauthorized);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let isMounted = true;
    const requestVersion = ++authRequestVersionRef.current;
    if (token) {
      getMe()
        .then((userData) => {
          if (isMounted && authRequestVersionRef.current === requestVersion) {
            setUser(userData);
            const memberships = userData.organizations ?? [];
            setOrganizations(memberships);
            setCurrentOrganizationId(resolveCurrentOrganizationId(userData, memberships));
            setLoading(false);
          }
        })
        .catch(() => {
          if (isMounted && authRequestVersionRef.current === requestVersion) {
            clearLocalAuth();
            setLoading(false);
          }
        });
    } else {
      if (authRequestVersionRef.current === requestVersion) setLoading(false);
    }
    return () => {
      isMounted = false;
    };
  }, [token]);

  const login = (newToken: string, newUser: AuthUser) => {
    authRequestVersionRef.current += 1;
    localStorage.setItem('cfms_token', newToken);
    setLoading(true);
    setToken(newToken);
    setUser(newUser);
  };

  const logout = async () => {
    const currentToken = localStorage.getItem('cfms_token');
    try {
      if (currentToken) {
        await logoutSession();
      }
    } catch {
      // Local logout must still complete safely if the server is unreachable.
    } finally {
      clearLocalAuth();
    }
  };

  const updateOrganizationIdentity = (
    organizationId: number,
    patch: Partial<Pick<MembershipOrganization, 'name' | 'shortName' | 'slug' | 'logoUrl'>>
  ) => {
    setOrganizations((current) =>
      current.map((org) => (org.id === organizationId ? { ...org, ...patch } : org))
    );
  };

  const refreshMe = async () => {
    const requestVersion = ++authRequestVersionRef.current;
    try {
      const userData = await getMe();
      if (authRequestVersionRef.current !== requestVersion) return;
      setUser(userData);
      const memberships = userData.organizations ?? [];
      setOrganizations(memberships);
      setCurrentOrganizationId(resolveCurrentOrganizationId(userData, memberships));
    } catch {
      if (authRequestVersionRef.current !== requestVersion) return;
      // Session no longer valid — let the existing unauthorized handler/flow run.
      clearLocalAuth();
    }
  };

  const switchOrganization = (organizationId: number) => {
    if (isSwitching) return;
    // Only memberships confirmed by /auth/me are switchable; the backend
    // re-validates the header on every request regardless.
    if (!organizations.some((org) => org.id === organizationId)) return;
    if (organizationId === currentOrganizationId) return;
    sessionStorage.setItem(ORGANIZATION_STORAGE_KEY, String(organizationId));
    setCurrentOrganizationId(organizationId);
    setIsSwitching(true);
    // Brief guard window prevents double-fire while pages remount and refetch.
    window.setTimeout(() => setIsSwitching(false), 400);
  };

  const hasPermission = (permissionCode: string, organizationId?: number, orgUnitId?: number | null): boolean => {
    if (!user || !user.permissions) return false;
    const effectiveOrgId = organizationId ?? currentOrganizationId;
    if (effectiveOrgId === null || effectiveOrgId === undefined) return false;
    return user.permissions.some(
      (p) =>
        p.code === permissionCode &&
        p.organizationId === effectiveOrgId &&
        (orgUnitId === undefined || orgUnitId === null
          ? p.orgUnitId === null && (p.deniedOrgUnitIds?.length ?? 0) === 0
          : !p.deniedOrgUnitIds?.includes(orgUnitId) && (p.orgUnitId === null || p.orgUnitId === orgUnitId))
    );
  };

  const hasPermissionAtAnyScope = (permissionCode: string, organizationId?: number): boolean => {
    if (!user || !user.permissions) return false;
    const effectiveOrgId = organizationId ?? currentOrganizationId;
    if (effectiveOrgId === null || effectiveOrgId === undefined) return false;
    return user.permissions.some(
      (p) => p.code === permissionCode && p.organizationId === effectiveOrgId
    );
  };

  const hasPlatformPermission = (permissionCode: string): boolean => {
    if (!user || !user.isActive) return false;
    if (user.isSuperAdmin) return true;
    if (!user.platformPermissions) return false;
    return user.platformPermissions.includes(permissionCode);
  };

  const currentOrganization = organizations.find((org) => org.id === currentOrganizationId) ?? null;
  const protectedContextKey = useMemo(
    () => createProtectedContextKey(user, organizations, currentOrganizationId),
    [currentOrganizationId, organizations, user]
  );

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        loading,
        isAuthenticated: !!token && !!user,
        organizations,
        currentOrganization,
        currentOrganizationId,
        protectedContextKey,
        isSwitching,
        switchOrganization,
        login,
        logout,
        hasPermission,
        hasPermissionAtAnyScope,
        hasPlatformPermission,
        updateOrganizationIdentity,
        refreshMe,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
