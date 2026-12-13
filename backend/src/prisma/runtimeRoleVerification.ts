import { Prisma, PrismaClient } from '@prisma/client';

export const RUNTIME_ROLE = 'cfms_app';
export const RUNTIME_DATABASE = 'cfms_db';

export type RuntimeRoleRow = {
  database_name: string;
  session_user: string;
  runtime_user: string;
  is_superuser: boolean;
  can_create_database: boolean;
  can_create_role: boolean;
  is_replication: boolean;
  bypasses_rls: boolean;
  table_owner: string;
  reachable_role: string;
  is_runtime_role: boolean;
  reachable_via_inherit: boolean;
  reachable_via_set: boolean;
  reachable_via_admin: boolean;
  all_membership_edges_allow_inherit: boolean;
  all_membership_edges_allow_set: boolean;
  has_admin_option: boolean;
  can_select: boolean;
  can_insert: boolean;
  can_update: boolean;
  can_delete: boolean;
};

export type RuntimeRoleVerificationOptions = {
  expectedDatabase?: string;
  expectedRole?: string;
};

type AppendOnlyTableName = 'complaint_sla_history' | 'audit_logs';

const APPEND_ONLY_REGCLASS: Record<AppendOnlyTableName, string> = {
  complaint_sla_history: 'public.complaint_sla_history',
  audit_logs: 'public.audit_logs',
};

const evaluateAppendOnlyRoleRows = (
  rows: RuntimeRoleRow[],
  tableName: AppendOnlyTableName,
  { expectedDatabase = RUNTIME_DATABASE, expectedRole = RUNTIME_ROLE }: RuntimeRoleVerificationOptions = {}
): string[] => {
  const role = rows.find((candidate) => candidate.is_runtime_role);
  if (!role) return ['could not identify the current runtime role'];

  const problems: string[] = [];
  if (role.database_name !== expectedDatabase) problems.push(`connected database is not ${expectedDatabase}`);
  if (role.session_user !== expectedRole) problems.push(`session role is not ${expectedRole}`);
  if (role.runtime_user !== expectedRole) problems.push(`connected role is not ${expectedRole}`);
  if (role.is_superuser) problems.push('role is a superuser');
  if (role.can_create_database) problems.push('role can create databases');
  if (role.can_create_role) problems.push('role can create or alter roles');
  if (role.is_replication) problems.push('role has replication privileges');
  if (role.bypasses_rls) problems.push('role bypasses row-level security');
  if (!role.can_select) problems.push(`role lacks SELECT on ${tableName}`);
  if (!role.can_insert) problems.push(`role lacks INSERT on ${tableName}`);
  if (role.can_update) problems.push(`role has UPDATE on ${tableName}`);
  if (role.can_delete) problems.push(`role has DELETE on ${tableName}`);
  if (rows.some((candidate) => candidate.is_runtime_role && candidate.reachable_role === role.table_owner)) {
    problems.push(`runtime role owns ${tableName}`);
  }

  for (const candidate of rows.filter((reachable) => !reachable.is_runtime_role)) {
    const canInherit = candidate.reachable_via_inherit;
    const canSetRole = candidate.reachable_via_set;
    // ADMIN OPTION is effective only when the current identity can reach the
    // membership edge's member role. The raw flag is retained for diagnostics.
    const hasAdminCapability = candidate.reachable_via_admin;
    const hasEffectivePath = canInherit || canSetRole;

    if (hasAdminCapability) {
      problems.push(`runtime role has ADMIN capability on ${candidate.reachable_role}`);
    }
    if (candidate.reachable_role === role.table_owner && (hasEffectivePath || hasAdminCapability)) {
      problems.push(`runtime role can reach the ${tableName} owner role ${candidate.reachable_role}`);
    }
    // PostgreSQL role attributes are special privileges. They are usable only
    // after SET ROLE, not merely through inherited object privileges.
    if (canSetRole && candidate.is_superuser) {
      problems.push(`runtime role can reach superuser role ${candidate.reachable_role}`);
    }
    if (canSetRole && candidate.can_create_database) {
      problems.push(`runtime role can reach CREATEDB role ${candidate.reachable_role}`);
    }
    if (canSetRole && candidate.can_create_role) {
      problems.push(`runtime role can reach CREATEROLE role ${candidate.reachable_role}`);
    }
    if (canSetRole && candidate.is_replication) {
      problems.push(`runtime role can reach replication role ${candidate.reachable_role}`);
    }
    if (canSetRole && candidate.bypasses_rls) {
      problems.push(`runtime role can reach RLS-bypass role ${candidate.reachable_role}`);
    }
    if (hasEffectivePath && candidate.can_update) {
      problems.push(`reachable role ${candidate.reachable_role} has UPDATE on ${tableName}`);
    }
    if (hasEffectivePath && candidate.can_delete) {
      problems.push(`reachable role ${candidate.reachable_role} has DELETE on ${tableName}`);
    }
  }

  return problems;
};

export const evaluateRuntimeRoleRows = (
  rows: RuntimeRoleRow[],
  options: RuntimeRoleVerificationOptions = {}
): string[] => evaluateAppendOnlyRoleRows(rows, 'complaint_sla_history', options);

export const evaluateAuditLogRoleRows = (
  rows: RuntimeRoleRow[],
  options: RuntimeRoleVerificationOptions = {}
): string[] => evaluateAppendOnlyRoleRows(rows, 'audit_logs', options);

const readAppendOnlyRoleRows = async (
  client: PrismaClient,
  tableName: AppendOnlyTableName
): Promise<RuntimeRoleRow[]> => {
  const regclassName = APPEND_ONLY_REGCLASS[tableName];
  // The recursive walk includes every membership edge so a path with all
  // options false is visible but is not treated as an effective privilege.
  // INHERIT requires every membership edge's inherit_option; the role-level
  // rolinherit attribute is not an additional runtime requirement. SET ROLE
  // requires every edge's set_option; ADMIN OPTION requires a usable path to
  // the member role plus admin_option on the next edge.
  const rows = await client.$queryRaw<RuntimeRoleRow[]>(Prisma.sql`
    WITH RECURSIVE reachable_roles AS (
      SELECT
        r.oid AS role_oid,
        r.rolname,
        r.rolsuper,
        r.rolcreatedb,
        r.rolcreaterole,
        r.rolreplication,
        r.rolbypassrls,
        TRUE AS is_runtime_role,
        FALSE AS reachable_via_inherit,
        FALSE AS reachable_via_set,
        FALSE AS reachable_via_admin,
        TRUE AS all_membership_edges_allow_inherit,
        TRUE AS all_membership_edges_allow_set,
        FALSE AS has_admin_option,
        ARRAY[r.oid]::oid[] AS role_path
      FROM pg_roles r
      WHERE r.rolname = current_user

      UNION ALL

      SELECT
        parent.oid AS role_oid,
        parent.rolname,
        parent.rolsuper,
        parent.rolcreatedb,
        parent.rolcreaterole,
        parent.rolreplication,
        parent.rolbypassrls,
        FALSE AS is_runtime_role,
        reachable.all_membership_edges_allow_inherit AND membership.inherit_option,
        reachable.all_membership_edges_allow_set AND membership.set_option,
        reachable.reachable_via_admin
          OR (membership.admin_option
            AND (cardinality(reachable.role_path) = 1 OR reachable.reachable_via_set)),
        reachable.all_membership_edges_allow_inherit AND membership.inherit_option,
        reachable.all_membership_edges_allow_set AND membership.set_option,
        reachable.has_admin_option OR membership.admin_option,
        reachable.role_path || parent.oid
      FROM reachable_roles reachable
      JOIN pg_auth_members membership ON membership.member = reachable.role_oid
      JOIN pg_roles parent ON parent.oid = membership.roleid
      WHERE NOT parent.oid = ANY(reachable.role_path)
    )
    SELECT
      current_database() AS database_name,
      session_user AS session_user,
      current_user AS runtime_user,
      pg_get_userbyid(table_ref.relowner) AS table_owner,
      reachable.rolname AS reachable_role,
      reachable.is_runtime_role,
      reachable.reachable_via_inherit,
      reachable.reachable_via_set,
      reachable.reachable_via_admin,
      reachable.all_membership_edges_allow_inherit,
      reachable.all_membership_edges_allow_set,
      reachable.has_admin_option,
      reachable.rolsuper AS is_superuser,
      reachable.rolcreatedb AS can_create_database,
      reachable.rolcreaterole AS can_create_role,
      reachable.rolreplication AS is_replication,
      reachable.rolbypassrls AS bypasses_rls,
      has_table_privilege(reachable.rolname, ${regclassName}, 'SELECT') AS can_select,
      has_table_privilege(reachable.rolname, ${regclassName}, 'INSERT') AS can_insert,
      has_table_privilege(reachable.rolname, ${regclassName}, 'UPDATE') AS can_update,
      has_table_privilege(reachable.rolname, ${regclassName}, 'DELETE') AS can_delete
    FROM reachable_roles reachable
    CROSS JOIN pg_class table_ref
    WHERE table_ref.oid = ${regclassName}::regclass
  `);
  return rows;
};

export const verifyRuntimeDatabaseRole = async (client: PrismaClient): Promise<void> => {
  const rows = await readAppendOnlyRoleRows(client, 'complaint_sla_history');
  const problems = evaluateRuntimeRoleRows(rows);

  if (problems.length > 0) {
    throw new Error(`Runtime database role verification failed: ${problems.join('; ')}`);
  }
};

export const verifyAuditLogDatabaseRole = async (client: PrismaClient): Promise<void> => {
  const rows = await readAppendOnlyRoleRows(client, 'audit_logs');
  const problems = evaluateAuditLogRoleRows(rows);

  if (problems.length > 0) {
    throw new Error(`Audit log database role verification failed: ${problems.join('; ')}`);
  }
};

export const verifyRuntimeDatabaseRoleForTest = async (
  client: PrismaClient,
  options: RuntimeRoleVerificationOptions
): Promise<void> => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Parameterized runtime role verification is test-only');
  }

  // This test-only entry point permits isolated database fixtures to use their
  // disposable database/role names. Production always uses the fixed entry
  // point above and cannot override cfms_db/cfms_app.
  const rows = await readAppendOnlyRoleRows(client, 'complaint_sla_history');
  const problems = evaluateRuntimeRoleRows(rows, options);
  if (problems.length > 0) {
    throw new Error(`Runtime database role verification failed: ${problems.join('; ')}`);
  }
};

export const verifyAuditLogDatabaseRoleForTest = async (
  client: PrismaClient,
  options: RuntimeRoleVerificationOptions
): Promise<void> => {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Parameterized audit log role verification is test-only');
  }

  const rows = await readAppendOnlyRoleRows(client, 'audit_logs');
  const problems = evaluateAuditLogRoleRows(rows, options);
  if (problems.length > 0) {
    throw new Error(`Audit log database role verification failed: ${problems.join('; ')}`);
  }
};
