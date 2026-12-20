export interface AppUser {
  id: number;
  fullName?: string;
  email?: string;
  isActive?: boolean;
  isSuperAdmin?: boolean;
  defaultOrganizationId?: number | null;
  roleCodes?: string[];
  platformRoleCodes?: string[];
  platformPermissions?: string[];
  permissions?: Array<{
    code: string;
    organizationId: number;
    orgUnitId: number | null;
    deniedOrgUnitIds?: number[];
  }>;
  permissionDenials?: Array<{
    code: string;
    organizationId: number;
    orgUnitId: number | null;
  }>;
}

export interface AppRequest {
  body: any;
  params: Record<string, string>;
  query: Record<string, any>;
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string | undefined };
  app?: { get(setting: string): unknown };
  file?: any;
  files?: any;
  user?: AppUser;
  sessionId?: string;
  organizationId?: number;
  organization?: any;
  originalUrl: string;
}

export interface AppResponse {
  status(code: number): AppResponse;
  json(body: unknown): AppResponse;
}

export type AppNext = (error?: unknown) => void;
