-- REVIEW-ONLY PROPOSAL. DO NOT EXECUTE IN THIS PHASE.
-- Scope: the existing local cfms_test database only.
-- This file does not provision PostgreSQL identities and does not modify cfms_db or Odoo.
-- Apply only after an approved backup and separate operator authorization.

BEGIN;

DO $$
DECLARE
  migration_role RECORD;
  complaint_sla_history_owner text;
  prisma_migrations_owner text;
  workflow_transitions_owner text;
BEGIN
  IF current_database() <> 'cfms_test' THEN
    RAISE EXCEPTION 'Refusing provisioning outside cfms_test';
  END IF;

  IF session_user <> 'postgres' OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Provisioning requires a direct postgres administrative session';
  END IF;

  SELECT rolcanlogin, rolsuper, rolinherit, rolcreaterole, rolcreatedb,
         rolreplication, rolbypassrls
  INTO migration_role
  FROM pg_roles
  WHERE rolname = 'cfms_schema_owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Required existing role cfms_schema_owner is missing';
  END IF;

  IF NOT migration_role.rolcanlogin
     OR migration_role.rolsuper
     OR migration_role.rolinherit
     OR migration_role.rolcreaterole
     OR migration_role.rolcreatedb
     OR migration_role.rolreplication
     OR migration_role.rolbypassrls THEN
    RAISE EXCEPTION 'cfms_schema_owner does not satisfy the non-superuser migration-role policy';
  END IF;

  IF to_regclass('public.complaint_sla_history') IS NULL
     OR to_regclass('public.workflow_transitions') IS NULL
     OR to_regclass('public._prisma_migrations') IS NULL
     OR to_regclass('public.organizations') IS NULL
     OR to_regclass('public.complaints') IS NULL
     OR to_regclass('public.users') IS NULL
     OR to_regclass('public.workflow_definitions') IS NULL
     OR to_regclass('public.workflow_states') IS NULL
     OR to_regclass('public.workflow_transitions_id_seq') IS NULL THEN
    RAISE EXCEPTION 'Required CFMS migration objects are missing';
  END IF;

  SELECT pg_get_userbyid(c.relowner)
  INTO complaint_sla_history_owner
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'complaint_sla_history';

  IF complaint_sla_history_owner IS NULL
     OR complaint_sla_history_owner NOT IN ('postgres', 'cfms_schema_owner') THEN
    RAISE EXCEPTION 'Refusing to change complaint_sla_history ownership from unexpected owner %',
      complaint_sla_history_owner;
  END IF;

  SELECT pg_get_userbyid(c.relowner)
  INTO prisma_migrations_owner
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = '_prisma_migrations';

  IF prisma_migrations_owner IS DISTINCT FROM 'postgres' THEN
    RAISE EXCEPTION 'Refusing because _prisma_migrations owner is %, expected postgres',
      prisma_migrations_owner;
  END IF;

  SELECT pg_get_userbyid(c.relowner)
  INTO workflow_transitions_owner
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'workflow_transitions';

  IF workflow_transitions_owner IS DISTINCT FROM 'postgres' THEN
    RAISE EXCEPTION 'Refusing because workflow_transitions owner is %, expected postgres',
      workflow_transitions_owner;
  END IF;
END
$$;

-- Required to create the two new Prisma tables in public. Prisma's current
-- schema places these tables in public, so a migration role needs CREATE on
-- that schema; table-specific grants cannot authorize CREATE TABLE there.
-- CREATE is broader than table-specific privileges because it permits this
-- role to create objects within public. It is restricted here to the existing
-- cfms_schema_owner role and is reached only after the cfms_test guard above.
GRANT USAGE, CREATE ON SCHEMA public TO cfms_schema_owner;

-- Required by the new feedback/outcome foreign keys.
GRANT REFERENCES ON TABLE
  public.organizations,
  public.complaints,
  public.users
TO cfms_schema_owner;

-- Prisma migration bookkeeping for deploy/status.
GRANT SELECT, INSERT, UPDATE ON TABLE public._prisma_migrations TO cfms_schema_owner;

-- Migration 3 reads workflow definitions/states and checks existing transitions.
GRANT SELECT ON TABLE
  public.workflow_definitions,
  public.workflow_states,
  public.workflow_transitions
TO cfms_schema_owner;
GRANT INSERT ON TABLE public.workflow_transitions TO cfms_schema_owner;
GRANT USAGE ON SEQUENCE public.workflow_transitions_id_seq TO cfms_schema_owner;

-- Required because migration 1 alters this existing table. PostgreSQL grants
-- do not replace ownership for ALTER TABLE. Do not transfer workflow_transitions
-- ownership: migration 3 only inserts rows there. If the table is already
-- owned by cfms_schema_owner, this remains a no-op ownership assignment.
ALTER TABLE public.complaint_sla_history OWNER TO cfms_schema_owner;

-- Postcondition checks (read-only). The block raises instead of returning a
-- misleading success if any catalog or effective privilege check fails.
DO $$
DECLARE
  object_owner text;
BEGIN
  IF current_database() <> 'cfms_test'
     OR session_user <> 'postgres'
     OR current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Postcondition identity check failed';
  END IF;

  SELECT pg_get_userbyid(c.relowner)
  INTO object_owner
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'complaint_sla_history';
  IF object_owner IS DISTINCT FROM 'cfms_schema_owner' THEN
    RAISE EXCEPTION 'complaint_sla_history owner is %, expected cfms_schema_owner', object_owner;
  END IF;

  IF NOT has_schema_privilege('cfms_schema_owner', 'public', 'USAGE')
     OR NOT has_schema_privilege('cfms_schema_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'cfms_schema_owner is missing required public schema privileges';
  END IF;

  IF NOT has_table_privilege('cfms_schema_owner', 'public.organizations', 'REFERENCES')
     OR NOT has_table_privilege('cfms_schema_owner', 'public.complaints', 'REFERENCES')
     OR NOT has_table_privilege('cfms_schema_owner', 'public.users', 'REFERENCES') THEN
    RAISE EXCEPTION 'cfms_schema_owner is missing required foreign-key REFERENCES privileges';
  END IF;

  IF NOT has_table_privilege('cfms_schema_owner', 'public._prisma_migrations', 'SELECT')
     OR NOT has_table_privilege('cfms_schema_owner', 'public._prisma_migrations', 'INSERT')
     OR NOT has_table_privilege('cfms_schema_owner', 'public._prisma_migrations', 'UPDATE') THEN
    RAISE EXCEPTION 'cfms_schema_owner is missing required _prisma_migrations privileges';
  END IF;

  IF NOT has_table_privilege('cfms_schema_owner', 'public.workflow_transitions', 'SELECT')
     OR NOT has_table_privilege('cfms_schema_owner', 'public.workflow_transitions', 'INSERT') THEN
    RAISE EXCEPTION 'cfms_schema_owner is missing required workflow_transitions privileges';
  END IF;

  IF NOT has_sequence_privilege('cfms_schema_owner', 'public.workflow_transitions_id_seq', 'USAGE') THEN
    RAISE EXCEPTION 'cfms_schema_owner is missing workflow_transitions sequence USAGE';
  END IF;

  SELECT pg_get_userbyid(c.relowner)
  INTO object_owner
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = '_prisma_migrations';
  IF object_owner IS DISTINCT FROM 'postgres' THEN
    RAISE EXCEPTION '_prisma_migrations owner is %, expected original owner postgres', object_owner;
  END IF;

  SELECT pg_get_userbyid(c.relowner)
  INTO object_owner
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'workflow_transitions';
  IF object_owner IS DISTINCT FROM 'postgres' THEN
    RAISE EXCEPTION 'workflow_transitions owner is %, expected original owner postgres', object_owner;
  END IF;
END
$$;

-- The COMMIT is intentionally after the postcondition block. Any exception
-- above aborts this transaction, rolling back all grants and ownership work.
COMMIT;

-- Human-readable postcondition results (read-only reporting after COMMIT):
SELECT current_database() AS database_name;
SELECT rolname, rolcanlogin, rolsuper, rolinherit, rolcreaterole,
       rolcreatedb, rolreplication, rolbypassrls
FROM pg_roles
WHERE rolname = 'cfms_schema_owner';
SELECT pg_get_userbyid(c.relowner) AS complaint_sla_history_owner
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname = 'complaint_sla_history';
SELECT has_schema_privilege('cfms_schema_owner', 'public', 'USAGE') AS schema_usage,
       has_schema_privilege('cfms_schema_owner', 'public', 'CREATE') AS schema_create;
SELECT has_table_privilege('cfms_schema_owner', 'public._prisma_migrations', 'SELECT') AS migrations_select,
       has_table_privilege('cfms_schema_owner', 'public._prisma_migrations', 'INSERT') AS migrations_insert,
       has_table_privilege('cfms_schema_owner', 'public._prisma_migrations', 'UPDATE') AS migrations_update,
       has_table_privilege('cfms_schema_owner', 'public.workflow_transitions', 'SELECT') AS transitions_select,
       has_table_privilege('cfms_schema_owner', 'public.workflow_transitions', 'INSERT') AS transitions_insert,
       has_sequence_privilege('cfms_schema_owner', 'public.workflow_transitions_id_seq', 'USAGE') AS transitions_sequence_usage;

-- Ownership/dependency reporting for complaint_sla_history (read-only):
-- The SERIAL id column owns a dependency from complaint_sla_history_id_seq to
-- the table column in pg_depend. ALTER TABLE ... OWNER changes the table owner;
-- it does not implicitly transfer ownership of that separate sequence or any
-- other dependent relation. No sequence or unrelated object ownership change
-- is therefore included in this proposal.
SELECT table_class.relname AS table_name,
       table_owner.rolname AS table_owner,
       sequence_class.relname AS dependent_sequence,
       sequence_owner.rolname AS sequence_owner,
       dependency.deptype AS dependency_type
FROM pg_class AS table_class
JOIN pg_namespace AS table_schema
  ON table_schema.oid = table_class.relnamespace
JOIN pg_roles AS table_owner
  ON table_owner.oid = table_class.relowner
JOIN pg_attribute AS table_column
  ON table_column.attrelid = table_class.oid
 AND table_column.attname = 'id'
LEFT JOIN pg_depend AS dependency
  ON dependency.refclassid = 'pg_class'::regclass
 AND dependency.refobjid = table_class.oid
 AND dependency.refobjsubid = table_column.attnum
 AND dependency.deptype = 'a'
LEFT JOIN pg_class AS sequence_class
  ON sequence_class.oid = dependency.objid
 AND sequence_class.relkind = 'S'
LEFT JOIN pg_roles AS sequence_owner
  ON sequence_owner.oid = sequence_class.relowner
WHERE table_schema.nspname = 'public'
  AND table_class.relname = 'complaint_sla_history';
