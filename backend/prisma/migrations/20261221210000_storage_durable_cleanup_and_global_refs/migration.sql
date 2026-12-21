-- =============================================================================
-- CFMS Phase 4: Global Storage Reference Verification & Durable Cleanup Jobs
-- =============================================================================
-- Forward-only migration; preserves all prior migrations intact.
-- Implements:
--   1. Narrow SECURITY DEFINER function `public.cfms_count_storage_key_references`
--      returning ONLY an aggregate integer reference count across `public.stored_files`
--      (active & soft-deleted) and `public.complaint_attachments` without exposing
--      cross-tenant rows, organization IDs, filenames, or metadata.
--   2. Durable table `public.stored_file_cleanup_jobs` with lease ownership,
--      bounded retries, dead-letter retention, active-key deduplication, and
--      fail-closed Row-Level Security (no FORCE, no DELETE grant for `cfms_app`).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Narrow aggregate-only global reference counter (SECURITY DEFINER)
-- -----------------------------------------------------------------------------
-- Ownership is `cfms_schema_owner` (tables have ENABLE RLS without FORCE), so
-- no role receives BYPASSRLS. Caller must hold an active RLS mode when invoked
-- as `cfms_app`.
CREATE OR REPLACE FUNCTION public.cfms_count_storage_key_references(
  p_storage_backend TEXT,
  p_storage_key     TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_backend TEXT;
  v_key TEXT;
  v_bare_name TEXT;
  v_stored_count INTEGER;
  v_legacy_count INTEGER;
BEGIN
  IF session_user NOT IN ('cfms_app', 'cfms_schema_owner', 'postgres') THEN
    RAISE EXCEPTION 'Unauthorized caller for cfms_count_storage_key_references (session_user=%)', session_user
      USING ERRCODE = '42501';
  END IF;

  IF session_user = 'cfms_app'
     AND COALESCE(public.cfms_rls_mode(), '') NOT IN ('tenant', 'platform_admin') THEN
    RAISE EXCEPTION 'Missing or invalid RLS context for cfms_count_storage_key_references (mode=%)',
      COALESCE(public.cfms_rls_mode(), '')
      USING ERRCODE = '42501';
  END IF;

  v_backend := lower(btrim(COALESCE(p_storage_backend, '')));
  v_key := btrim(COALESCE(p_storage_key, ''));

  IF v_backend !~ '^[a-z0-9_-]{1,32}$' THEN
    RAISE EXCEPTION 'Invalid storage backend identifier'
      USING ERRCODE = '22023';
  END IF;

  IF v_key = ''
     OR v_key ~ '(^|/)\.\.(/|$)'
     OR v_key ~ '^/'
     OR v_key ~ '[\\:]' THEN
    RAISE EXCEPTION 'Invalid or unsafe storage key'
      USING ERRCODE = '22023';
  END IF;

  v_bare_name := pg_catalog.regexp_replace(v_key, '^.*/', '');

  SELECT pg_catalog.count(*)::INTEGER
  INTO v_stored_count
  FROM public.stored_files sf
  WHERE sf.storage_backend = v_backend
    AND sf.storage_key = v_key;

  SELECT pg_catalog.count(*)::INTEGER
  INTO v_legacy_count
  FROM public.complaint_attachments ca
  WHERE ca.stored_file_name = v_key
     OR (v_bare_name <> v_key AND ca.stored_file_name = v_bare_name);

  RETURN v_stored_count + v_legacy_count;
END;
$$;

REVOKE ALL ON FUNCTION public.cfms_count_storage_key_references(TEXT, TEXT) FROM PUBLIC;

-- -----------------------------------------------------------------------------
-- 2. Durable cleanup jobs table (`public.stored_file_cleanup_jobs`)
-- -----------------------------------------------------------------------------
CREATE TABLE public.stored_file_cleanup_jobs (
  "id"               UUID NOT NULL DEFAULT gen_random_uuid(),
  "scope"            VARCHAR(16) NOT NULL,
  "organization_id"  INTEGER,
  "file_id"          INTEGER,
  "operation"        VARCHAR(32) NOT NULL,
  "storage_backend"  VARCHAR(32) NOT NULL,
  "storage_key"      VARCHAR(255) NOT NULL,
  "status"           VARCHAR(24) NOT NULL DEFAULT 'pending',
  "attempts"         INTEGER NOT NULL DEFAULT 0,
  "max_attempts"     INTEGER NOT NULL DEFAULT 5,
  "next_attempt_at"  TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lease_owner"      VARCHAR(128),
  "lease_expires_at" TIMESTAMPTZ(6),
  "last_error"       TEXT,
  "created_by_uid"   INTEGER,
  "created_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"       TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completed_at"     TIMESTAMPTZ(6),

  CONSTRAINT "stored_file_cleanup_jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "stored_file_cleanup_jobs_scope_chk" CHECK (
    ("scope" = 'tenant' AND "organization_id" IS NOT NULL)
    OR ("scope" IN ('platform', 'global') AND "organization_id" IS NULL)
  ),
  CONSTRAINT "stored_file_cleanup_jobs_operation_chk" CHECK (
    "operation" IN ('create', 'replace', 'delete', 'purge', 'retention_purge')
  ),
  CONSTRAINT "stored_file_cleanup_jobs_status_chk" CHECK (
    "status" IN ('pending', 'processing', 'retrying', 'completed', 'dead_letter', 'skipped_referenced')
  ),
  CONSTRAINT "stored_file_cleanup_jobs_attempts_chk" CHECK ("attempts" >= 0),
  CONSTRAINT "stored_file_cleanup_jobs_max_attempts_chk" CHECK ("max_attempts" BETWEEN 1 AND 50),
  CONSTRAINT "stored_file_cleanup_jobs_backend_chk" CHECK ("storage_backend" ~ '^[a-z0-9_-]{1,32}$'),
  CONSTRAINT "stored_file_cleanup_jobs_key_safe_chk" CHECK (
    btrim("storage_key") <> ''
    AND "storage_key" !~ '(^|/)\.\.(/|$)'
    AND "storage_key" !~ '^/'
    AND "storage_key" !~ '[\\:]'
  ),
  CONSTRAINT "stored_file_cleanup_jobs_lease_chk" CHECK (
    ("status" <> 'processing')
    OR ("lease_owner" IS NOT NULL AND "lease_expires_at" IS NOT NULL)
  )
);

CREATE UNIQUE INDEX "stored_file_cleanup_jobs_active_key_uidx"
  ON public.stored_file_cleanup_jobs ("storage_backend", "storage_key")
  WHERE "status" IN ('pending', 'processing', 'retrying');

CREATE INDEX "stored_file_cleanup_jobs_status_next_attempt_idx"
  ON public.stored_file_cleanup_jobs ("status", "next_attempt_at");

CREATE INDEX "stored_file_cleanup_jobs_status_lease_expires_idx"
  ON public.stored_file_cleanup_jobs ("status", "lease_expires_at")
  WHERE "status" = 'processing';

CREATE INDEX "stored_file_cleanup_jobs_org_status_idx"
  ON public.stored_file_cleanup_jobs ("organization_id", "status");

ALTER TABLE public.stored_file_cleanup_jobs
  ADD CONSTRAINT "stored_file_cleanup_jobs_organization_id_fkey"
  FOREIGN KEY ("organization_id") REFERENCES public.organizations("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE public.stored_file_cleanup_jobs
  ADD CONSTRAINT "stored_file_cleanup_jobs_created_by_uid_fkey"
  FOREIGN KEY ("created_by_uid") REFERENCES public.users("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- Enforce server-managed updated_at and immutability of scope, organization_id,
-- storage_backend, storage_key, and created_at.
CREATE OR REPLACE FUNCTION public.cfms_guard_cleanup_jobs_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW."created_at" := NOW();
    NEW."updated_at" := NOW();
    RETURN NEW;
  END IF;

  IF NEW."scope" IS DISTINCT FROM OLD."scope" THEN
    RAISE EXCEPTION 'stored_file_cleanup_jobs.scope is immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."organization_id" IS DISTINCT FROM OLD."organization_id" THEN
    -- Only allow transition to NULL when parent organization was deleted via FK ON DELETE SET NULL
    IF NOT (
      NEW."organization_id" IS NULL
      AND OLD."organization_id" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public."organizations" o WHERE o."id" = OLD."organization_id")
    ) THEN
      RAISE EXCEPTION 'stored_file_cleanup_jobs.organization_id is immutable'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW."storage_backend" IS DISTINCT FROM OLD."storage_backend"
     OR NEW."storage_key" IS DISTINCT FROM OLD."storage_key" THEN
    RAISE EXCEPTION 'stored_file_cleanup_jobs storage target is immutable'
      USING ERRCODE = 'check_violation';
  END IF;

  NEW."created_at" := OLD."created_at";
  NEW."updated_at" := NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS stored_file_cleanup_jobs_guard_trg ON public.stored_file_cleanup_jobs;
CREATE TRIGGER stored_file_cleanup_jobs_guard_trg
  BEFORE INSERT OR UPDATE ON public.stored_file_cleanup_jobs
  FOR EACH ROW
  EXECUTE FUNCTION public.cfms_guard_cleanup_jobs_integrity();

-- Row-Level Security (fail-closed; NO FORCE so owner/maintenance bypasses naturally;
-- NO DELETE policy because dead-letter and completed jobs are preserved for auditability)
ALTER TABLE "stored_file_cleanup_jobs" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS stored_file_cleanup_jobs_select ON "stored_file_cleanup_jobs";
CREATE POLICY stored_file_cleanup_jobs_select ON "stored_file_cleanup_jobs"
  FOR SELECT
  TO PUBLIC
  USING (
    (cfms_rls_mode() = 'tenant' AND "scope" = 'tenant' AND "organization_id" IS NOT NULL AND "organization_id" = cfms_current_org_id())
    OR (cfms_rls_mode() = 'platform_admin' AND "scope" IN ('platform', 'global') AND "organization_id" IS NULL)
  );

DROP POLICY IF EXISTS stored_file_cleanup_jobs_insert ON "stored_file_cleanup_jobs";
CREATE POLICY stored_file_cleanup_jobs_insert ON "stored_file_cleanup_jobs"
  FOR INSERT
  TO PUBLIC
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND "scope" = 'tenant' AND "organization_id" IS NOT NULL AND "organization_id" = cfms_current_org_id())
    OR (cfms_rls_mode() = 'platform_admin' AND "scope" IN ('platform', 'global') AND "organization_id" IS NULL)
  );

DROP POLICY IF EXISTS stored_file_cleanup_jobs_update ON "stored_file_cleanup_jobs";
CREATE POLICY stored_file_cleanup_jobs_update ON "stored_file_cleanup_jobs"
  FOR UPDATE
  TO PUBLIC
  USING (
    (cfms_rls_mode() = 'tenant' AND "scope" = 'tenant' AND "organization_id" IS NOT NULL AND "organization_id" = cfms_current_org_id())
    OR (cfms_rls_mode() = 'platform_admin' AND "scope" IN ('platform', 'global') AND "organization_id" IS NULL)
  )
  WITH CHECK (
    (cfms_rls_mode() = 'tenant' AND "scope" = 'tenant' AND "organization_id" IS NOT NULL AND "organization_id" = cfms_current_org_id())
    OR (cfms_rls_mode() = 'platform_admin' AND "scope" IN ('platform', 'global') AND "organization_id" IS NULL)
  );
