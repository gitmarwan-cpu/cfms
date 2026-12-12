#!/bin/sh
set -eu

# Provision least-privilege CFMS roles inside the isolated test container only.
# Uses psql variables so credentials are passed safely as SQL literals.

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  -v owner_pw="${CFMS_TEST_SCHEMA_OWNER_PASSWORD:-cfms_isolated_owner_only}" \
  -v app_pw="${CFMS_TEST_APP_PASSWORD:-cfms_isolated_app_only}" \
  -v admin_pw="${CFMS_TEST_ADMIN_PASSWORD:-cfms_isolated_admin_only}" \
  -v prov_pw="${CFMS_TEST_PROVISIONER_PASSWORD:-cfms_isolated_prov_only}" \
  -v verifier_pw="${CFMS_TEST_ROLE_VERIFIER_PASSWORD:-cfms_isolated_verifier_only}" \
  -v email_worker_pw="${CFMS_TEST_EMAIL_WORKER_PASSWORD:-cfms_isolated_email_worker_only}" <<'EOSQL'

DO $guard$
BEGIN
  IF current_database() <> 'cfms_test_bootstrap_ctl' THEN
    RAISE EXCEPTION 'Refusing isolated role init outside cfms_test_bootstrap_ctl (got %)', current_database();
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_database
    WHERE datname IN ('cfms_db', 'cfms_test', 'odoo') OR datname LIKE 'odoo%'
  ) THEN
    RAISE EXCEPTION 'Refusing isolated role init on shared/dev PostgreSQL cluster';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'odoo' OR rolname LIKE 'odoo%'
  ) THEN
    RAISE EXCEPTION 'Refusing isolated role init: Odoo role detected on cluster';
  END IF;
END
$guard$;

-- Marker table inspected by lifecycle provisioner and teardown guards to prove
-- the target connection points at the disposable isolated test container.
CREATE TABLE IF NOT EXISTS public.cfms_isolated_container_marker (
  id INTEGER PRIMARY KEY,
  environment_kind TEXT NOT NULL,
  control_database TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.cfms_isolated_container_marker (id, environment_kind, control_database)
VALUES (1, 'cfms_isolated_postgres_16_test_container', 'cfms_test_bootstrap_ctl')
ON CONFLICT (id) DO NOTHING;

-- 1. Schema owner / migration runner (no CREATEDB, no CREATEROLE, no BYPASSRLS, NOINHERIT)
CREATE ROLE cfms_schema_owner
  LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'owner_pw';

-- 2. Application runtime role (least privilege)
CREATE ROLE cfms_app
  LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'app_pw';

-- 3. Fixture cleanup role (no CREATEDB, no CREATEROLE, no BYPASSRLS, NOINHERIT)
CREATE ROLE cfms_test_admin
  LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'admin_pw';

-- 4. Ephemeral database lifecycle role (isolated container only).
-- Receives CREATEDB to create/drop cfms_test_template_* and cfms_test_run_* DBs,
-- and pg_signal_backend ONLY here so crashed test worker backends on cfms_test_run_*
-- can be terminated cleanly during crash recovery without affecting any shared cluster.
CREATE ROLE cfms_test_provisioner
  LOGIN NOINHERIT NOSUPERUSER CREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'prov_pw';

GRANT pg_signal_backend TO cfms_test_provisioner WITH INHERIT TRUE, SET FALSE, ADMIN FALSE;

-- 5. Narrowly scoped role-verification role (isolated container only) for tests that
-- exercise CREATE ROLE / DROP ROLE membership edge checks without granting CREATEROLE to cfms_test_admin.
CREATE ROLE cfms_test_role_verifier
  LOGIN NOINHERIT NOSUPERUSER NOCREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'verifier_pw';

-- 6. Dedicated least-privilege Email Outbox worker role (isolated container only).
CREATE ROLE cfms_email_worker
  LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'email_worker_pw';

REVOKE ALL ON DATABASE cfms_test_bootstrap_ctl FROM PUBLIC;
GRANT CONNECT ON DATABASE cfms_test_bootstrap_ctl TO cfms_test_provisioner;
GRANT USAGE ON SCHEMA public TO cfms_test_provisioner;
GRANT SELECT ON TABLE public.cfms_isolated_container_marker TO cfms_test_provisioner;
EOSQL
