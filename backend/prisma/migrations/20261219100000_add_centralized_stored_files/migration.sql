-- Centralized File Storage Metadata (Odoo Filestore pattern)
-- Binary payloads reside outside PostgreSQL under CFMS_STORAGE_ROOT.
-- `complaint_attachments` remains intact for backward compatibility with legacy complaint records.

CREATE TABLE "stored_files" (
    "id" SERIAL NOT NULL,
    "organization_id" INTEGER,
    "entity_type" VARCHAR(100) NOT NULL,
    "entity_id" INTEGER,
    "field_name" VARCHAR(100) NOT NULL,
    "cardinality" VARCHAR(16) NOT NULL DEFAULT 'multiple',
    "storage_backend" VARCHAR(32) NOT NULL DEFAULT 'local',
    "storage_key" VARCHAR(255) NOT NULL,
    "checksum" VARCHAR(64) NOT NULL,
    "mime_type" VARCHAR(100) NOT NULL,
    "file_size" INTEGER NOT NULL,
    "original_filename" VARCHAR(255) NOT NULL,
    "is_public" BOOLEAN NOT NULL DEFAULT false,
    "parent_file_id" INTEGER,
    "variant_kind" VARCHAR(32),
    "deleted_at" TIMESTAMPTZ(6),
    "deleted_uid" INTEGER,
    "create_date" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "write_date" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "create_uid" INTEGER,
    "write_uid" INTEGER,

    CONSTRAINT "stored_files_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "stored_files_file_size_positive_chk" CHECK ("file_size" > 0),
    CONSTRAINT "stored_files_checksum_sha256_chk" CHECK ("checksum" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "stored_files_entity_type_nonempty_chk" CHECK (btrim("entity_type") <> ''),
    CONSTRAINT "stored_files_field_name_nonempty_chk" CHECK (btrim("field_name") <> ''),
    CONSTRAINT "stored_files_cardinality_chk" CHECK ("cardinality" IN ('single', 'multiple')),
    CONSTRAINT "stored_files_original_filename_nonempty_chk" CHECK (btrim("original_filename") <> ''),
    CONSTRAINT "stored_files_storage_key_safe_chk" CHECK (
        btrim("storage_key") <> ''
        AND "storage_key" !~ '(^|/)\.\.(/|$)'
        AND "storage_key" !~ '^/'
        AND "storage_key" !~ '[\\:]'
    ),
    CONSTRAINT "stored_files_storage_backend_chk" CHECK ("storage_backend" ~ '^[a-z0-9_-]{1,32}$'),
    CONSTRAINT "stored_files_variant_kind_chk" CHECK (
        "variant_kind" IS NULL
        OR "variant_kind" IN ('original', 'thumbnail', 'preview')
    ),
    CONSTRAINT "stored_files_scope_chk" CHECK (
        "organization_id" IS NOT NULL
        OR "entity_type" IN ('platform', 'platform_setting', 'platform_branding')
    )
);

CREATE INDEX "stored_files_organization_id" ON "stored_files"("organization_id");
CREATE INDEX "stored_files_org_entity_field" ON "stored_files"("organization_id", "entity_type", "entity_id", "field_name");
CREATE INDEX "stored_files_org_deleted_at" ON "stored_files"("organization_id", "deleted_at");
CREATE INDEX "stored_files_parent_file_id" ON "stored_files"("parent_file_id");
CREATE INDEX "stored_files_storage_key_idx" ON "stored_files"("storage_key");
CREATE INDEX "stored_files_checksum" ON "stored_files"("checksum");

-- Enforce single-cardinality uniqueness for active root files only.
-- Multi-attachment fields (`cardinality = 'multiple'`) are never constrained.
-- COALESCE covers platform-level rows where organization_id or entity_id may be NULL.
CREATE UNIQUE INDEX "stored_files_single_active_root_uidx"
    ON "stored_files" (COALESCE("organization_id", 0), "entity_type", COALESCE("entity_id", 0), "field_name")
    WHERE "deleted_at" IS NULL
      AND "parent_file_id" IS NULL
      AND (
          "cardinality" = 'single'
          OR ("entity_type" = 'organization' AND "field_name" = 'logo')
      );

-- Safe referential behavior:
-- - Deleting an organization that owns stored files is RESTRICTED (never silently cascades or NULLs tenant files).
-- - Deleting a user sets audit/deletion actor columns to NULL while preserving the metadata row and physical file.
-- - Deleting a parent file is RESTRICTED while derived variants reference it (prevents variants from becoming independent root files).
ALTER TABLE "stored_files"
    ADD CONSTRAINT "stored_files_organization_id_fkey"
    FOREIGN KEY ("organization_id") REFERENCES "organizations"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "stored_files"
    ADD CONSTRAINT "stored_files_parent_file_id_fkey"
    FOREIGN KEY ("parent_file_id") REFERENCES "stored_files"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "stored_files"
    ADD CONSTRAINT "stored_files_deleted_uid_fkey"
    FOREIGN KEY ("deleted_uid") REFERENCES "users"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "stored_files"
    ADD CONSTRAINT "stored_files_create_uid_fkey"
    FOREIGN KEY ("create_uid") REFERENCES "users"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "stored_files"
    ADD CONSTRAINT "stored_files_write_uid_fkey"
    FOREIGN KEY ("write_uid") REFERENCES "users"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

-- Enforce server-managed audit timestamps and immutability of create_date, create_uid, and organization_id.
-- Note: create_uid is only allowed to transition to NULL when PostgreSQL executes ON DELETE SET NULL
-- because the referenced user row no longer exists.
CREATE OR REPLACE FUNCTION cfms_guard_stored_files_audit()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW."create_date" := NOW();
        NEW."write_date" := NOW();
        RETURN NEW;
    END IF;

    IF NEW."organization_id" IS DISTINCT FROM OLD."organization_id" THEN
        RAISE EXCEPTION 'stored_files.organization_id is immutable'
            USING ERRCODE = 'check_violation';
    END IF;

    NEW."create_date" := OLD."create_date";
    NEW."write_date" := NOW();

    IF NEW."create_uid" IS DISTINCT FROM OLD."create_uid" THEN
        IF NOT (
            NEW."create_uid" IS NULL
            AND OLD."create_uid" IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM public."users" u WHERE u."id" = OLD."create_uid")
        ) THEN
            NEW."create_uid" := OLD."create_uid";
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS stored_files_audit_guard_trg ON "stored_files";
CREATE TRIGGER stored_files_audit_guard_trg
    BEFORE INSERT OR UPDATE ON "stored_files"
    FOR EACH ROW
    EXECUTE FUNCTION cfms_guard_stored_files_audit();

-- Row-Level Security (fail-closed; no FORCE so owner/maintenance bypasses naturally)
ALTER TABLE "stored_files" ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS stored_files_select ON "stored_files";
CREATE POLICY stored_files_select ON "stored_files"
    FOR SELECT
    TO PUBLIC
    USING (
        (cfms_rls_mode() = 'tenant' AND "organization_id" IS NOT NULL AND "organization_id" = cfms_current_org_id())
        OR (cfms_rls_mode() = 'platform_admin' AND "organization_id" IS NULL)
    );

DROP POLICY IF EXISTS stored_files_insert ON "stored_files";
CREATE POLICY stored_files_insert ON "stored_files"
    FOR INSERT
    TO PUBLIC
    WITH CHECK (
        (cfms_rls_mode() = 'tenant' AND "organization_id" IS NOT NULL AND "organization_id" = cfms_current_org_id())
        OR (cfms_rls_mode() = 'platform_admin' AND "organization_id" IS NULL)
    );

DROP POLICY IF EXISTS stored_files_update ON "stored_files";
CREATE POLICY stored_files_update ON "stored_files"
    FOR UPDATE
    TO PUBLIC
    USING (
        (cfms_rls_mode() = 'tenant' AND "organization_id" IS NOT NULL AND "organization_id" = cfms_current_org_id())
        OR (cfms_rls_mode() = 'platform_admin' AND "organization_id" IS NULL)
    )
    WITH CHECK (
        (cfms_rls_mode() = 'tenant' AND "organization_id" IS NOT NULL AND "organization_id" = cfms_current_org_id())
        OR (cfms_rls_mode() = 'platform_admin' AND "organization_id" IS NULL)
    );

DROP POLICY IF EXISTS stored_files_delete ON "stored_files";
CREATE POLICY stored_files_delete ON "stored_files"
    FOR DELETE
    TO PUBLIC
    USING (
        (cfms_rls_mode() = 'tenant' AND "organization_id" IS NOT NULL AND "organization_id" = cfms_current_org_id())
        OR (cfms_rls_mode() = 'platform_admin' AND "organization_id" IS NULL)
    );
