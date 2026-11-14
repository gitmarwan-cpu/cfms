import { Prisma, PrismaClient } from '@prisma/client';

type RuntimeRoleRow = {
  database_name: string;
  runtime_user: string;
  is_superuser: boolean;
  bypasses_rls: boolean;
  table_owner: string;
  reachable_role: string;
  is_runtime_role: boolean;
  reachable_via_inherit: boolean;
  reachable_via_set: boolean;
  reachable_via_admin: boolean;
  can_select: boolean;
  can_insert: boolean;
  can_update: boolean;
  can_delete: boolean;
};

export const verifyRuntimeDatabaseRole = async (client: PrismaClient): Promise<void> => {
  const rows = await client.$queryRaw<RuntimeRoleRow[]>(Prisma.sql`
    WITH RECURSIVE reachable_roles AS (
      SELECT
        r.oid AS role_oid,
        r.rolname,
        r.rolsuper,
        r.rolbypassrls,
        TRUE AS is_runtime_role,
        FALSE AS reachable_via_inherit,
        FALSE AS reachable_via_set,
        FALSE AS reachable_via_admin,
        ARRAY[r.oid]::oid[] AS role_path
      FROM pg_roles r
      WHERE r.rolname = current_user

      UNION ALL

      SELECT
        parent.oid AS role_oid,
        parent.rolname,
        parent.rolsuper,
        parent.rolbypassrls,
        FALSE AS is_runtime_role,
        reachable.reachable_via_inherit OR membership.inherit_option,
        reachable.reachable_via_set OR membership.set_option,
        reachable.reachable_via_admin OR membership.admin_option,
        reachable.role_path || parent.oid
      FROM reachable_roles reachable
      JOIN pg_auth_members membership ON membership.member = reachable.role_oid
      JOIN pg_roles parent ON parent.oid = membership.roleid
      WHERE (membership.inherit_option OR membership.set_option OR membership.admin_option)
        AND NOT parent.oid = ANY(reachable.role_path)
    )
    SELECT
      current_database() AS database_name,
      current_user AS runtime_user,
      pg_get_userbyid(table_ref.relowner) AS table_owner,
      reachable.rolname AS reachable_role,
      reachable.is_runtime_role,
      reachable.reachable_via_inherit,
      reachable.reachable_via_set,
      reachable.reachable_via_admin,
      reachable.rolsuper AS is_superuser,
      reachable.rolbypassrls AS bypasses_rls,
      has_table_privilege(reachable.rolname, 'public.complaint_sla_history', 'SELECT') AS can_select,
      has_table_privilege(reachable.rolname, 'public.complaint_sla_history', 'INSERT') AS can_insert,
      has_table_privilege(reachable.rolname, 'public.complaint_sla_history', 'UPDATE') AS can_update,
      has_table_privilege(reachable.rolname, 'public.complaint_sla_history', 'DELETE') AS can_delete
    FROM reachable_roles reachable
    CROSS JOIN pg_class table_ref
    WHERE table_ref.oid = 'public.complaint_sla_history'::regclass
  `);
  const role = rows.find((candidate) => candidate.is_runtime_role);
  if (!role) throw new Error('Could not verify the current runtime PostgreSQL role against complaint_sla_history');

  const problems: string[] = [];
  if (role.is_superuser) problems.push('role is a superuser');
  if (role.bypasses_rls) problems.push('role bypasses row-level security');
  if (rows.some((candidate) => candidate.reachable_role === role.table_owner)) {
    problems.push('runtime role owns or can assume the complaint_sla_history owner role');
  }
  if (!role.can_select) problems.push('role lacks SELECT on complaint_sla_history');
  if (!role.can_insert) problems.push('role lacks INSERT on complaint_sla_history');
  if (role.can_update) problems.push('role has UPDATE on complaint_sla_history');
  if (role.can_delete) problems.push('role has DELETE on complaint_sla_history');

  for (const candidate of rows.filter((reachable) => !reachable.is_runtime_role)) {
    if (candidate.is_superuser) problems.push(`runtime role can reach superuser role ${candidate.reachable_role}`);
    if (candidate.bypasses_rls) problems.push(`runtime role can reach RLS-bypass role ${candidate.reachable_role}`);
    if (candidate.can_update) problems.push(`reachable role ${candidate.reachable_role} has UPDATE on complaint_sla_history`);
    if (candidate.can_delete) problems.push(`reachable role ${candidate.reachable_role} has DELETE on complaint_sla_history`);
    if (candidate.reachable_via_set) problems.push(`runtime role can SET ROLE to ${candidate.reachable_role}`);
    if (candidate.reachable_via_admin) problems.push(`runtime role has ADMIN capability on ${candidate.reachable_role}`);
  }

  if (problems.length > 0) {
    throw new Error(`Runtime database role verification failed: ${problems.join('; ')}`);
  }
};
