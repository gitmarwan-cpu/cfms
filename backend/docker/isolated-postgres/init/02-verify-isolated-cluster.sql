-- Post-init verification for isolated PostgreSQL 16 test container.
DO $verify_isolated_cluster$
DECLARE
  v_marker TEXT;
  v_role RECORD;
  v_bad_memberships INTEGER;
BEGIN
  SELECT environment_kind INTO v_marker
  FROM public.cfms_isolated_container_marker
  WHERE id = 1;

  IF v_marker IS DISTINCT FROM 'cfms_isolated_postgres_16_test_container' THEN
    RAISE EXCEPTION 'Missing or invalid isolated container marker';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_database
    WHERE datname IN ('cfms_db', 'cfms_test') OR datname LIKE 'odoo%'
  ) OR EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname LIKE 'odoo%'
  ) THEN
    RAISE EXCEPTION 'Shared database or role detected inside isolated test container';
  END IF;

  -- Confirm runtime, owner, and cleanup roles remain strict NOINHERIT/NOCREATEDB/NOCREATEROLE/NOBYPASSRLS
  FOR v_role IN
    SELECT rolname, rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
    FROM pg_roles
    WHERE rolname IN ('cfms_schema_owner', 'cfms_app', 'cfms_test_admin')
  LOOP
    IF v_role.rolsuper OR v_role.rolinherit OR v_role.rolcreatedb
       OR v_role.rolcreaterole OR v_role.rolreplication OR v_role.rolbypassrls THEN
      RAISE EXCEPTION 'Role % violates least-privilege attributes in isolated container', v_role.rolname;
    END IF;
  END LOOP;

  SELECT COUNT(*) INTO v_bad_memberships
  FROM pg_auth_members m
  JOIN pg_roles member ON member.oid = m.member
  WHERE member.rolname IN ('cfms_schema_owner', 'cfms_app', 'cfms_test_admin');

  IF v_bad_memberships > 0 THEN
    RAISE EXCEPTION 'Restricted roles must have zero PostgreSQL role memberships (found %)', v_bad_memberships;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_auth_members m
    JOIN pg_roles member_role ON member_role.oid = m.member
    JOIN pg_roles granted_role ON granted_role.oid = m.roleid
    WHERE member_role.rolname = 'cfms_test_provisioner'
      AND granted_role.rolname = 'pg_signal_backend'
      AND m.inherit_option
      AND NOT m.set_option
      AND NOT m.admin_option
  ) THEN
    RAISE EXCEPTION 'Provisioner must inherit pg_signal_backend without ADMIN OPTION';
  END IF;
END
$verify_isolated_cluster$;
