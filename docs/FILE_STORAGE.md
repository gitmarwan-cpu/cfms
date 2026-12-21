# Centralized File Storage (`CFMS_STORAGE_ROOT`)

CFMS stores binary file payloads outside PostgreSQL and outside the application repository (following Odoo Filestore principles). PostgreSQL stores metadata, ownership, audit fields, and logical references in `public.stored_files` (while `public.complaint_attachments` remains intact for backward compatibility with legacy complaint records).

## Configuration

| Environment Variable | Required | Description |
| :--- | :--- | :--- |
| `CFMS_STORAGE_ROOT` | **Yes in production** | Absolute path to the persistent filestore root outside the repository. |
| `CFMS_UPLOAD_DIR` | Deprecated | Legacy fallback read only when `CFMS_STORAGE_ROOT` is unset (for backward compatibility with older environments/tests). |

Storage root invariants enforced at startup and on every write:
- When `NODE_ENV=production`, `CFMS_STORAGE_ROOT` MUST be explicitly configured; `resolveStorageRoot()` fails closed with an error rather than falling back to `CFMS_UPLOAD_DIR` or any default path.
- Must be an absolute path and not contain null bytes.
- Must not point to the filesystem root (`/` or `C:\`).
- Must be located **outside** the application repository directory.
- Directories (root and `.tmp/` staging directory) are created automatically if missing and verified for read/write access.
- Internal storage keys use unpredictable 2-character hex-sharded names (`<aa>/<48-hex-random>.<ext>`). User filenames are sanitized and stored only as metadata (`original_filename`).

## Windows Deployment

1. Create a persistent directory outside the repository, e.g.:
   ```powershell
   New-Item -ItemType Directory -Force -Path "C:\CFMS\filestore"
   ```
2. Restrict NTFS permissions so only the CFMS service account and Administrators have access (remove `Users` write/read inheritance if applicable).
3. Configure `CFMS_STORAGE_ROOT` in the service environment:
   ```dotenv
   CFMS_STORAGE_ROOT=C:\CFMS\filestore
   ```
4. Default fallback when unset in non-production Windows development: `%LOCALAPPDATA%\CFMS\filestore`.

## Linux Deployment

1. Create the directory outside the application deployment directory and assign ownership to the non-root service user (e.g. `cfms`):
   ```bash
   sudo mkdir -p /var/lib/cfms/filestore
   sudo chown -R cfms:cfms /var/lib/cfms/filestore
   sudo chmod 750 /var/lib/cfms/filestore
   ```
2. Configure `CFMS_STORAGE_ROOT=/var/lib/cfms/filestore`.
3. Runtime directory creation uses mode `0o750` and written files use mode `0o640`.

## Docker Deployment (Persistent Volume Required)

**Never store CFMS uploads inside ephemeral container writable layers.** Mount a persistent named volume (or host bind mount with matching UID/GID) at `/var/lib/cfms/filestore`:

```yaml
services:
  cfms-backend:
    image: cfms-backend:latest
    environment:
      NODE_ENV: production
      CFMS_STORAGE_ROOT: /var/lib/cfms/filestore
    volumes:
      - cfms_filestore:/var/lib/cfms/filestore

volumes:
  cfms_filestore:
    driver: local
```

Ensure the container runtime user owns `/var/lib/cfms/filestore` with permissions `0750` (directories) / `0640` (files).

## Backup and Restore

PostgreSQL and `CFMS_STORAGE_ROOT` must be backed up and restored **together** so `stored_files.storage_key` references match physical files on disk.

### Backup
1. Quiesce writes (maintenance mode / read-only window) **or** take an atomic filesystem/volume snapshot (LVM, ZFS, cloud block snapshot) coordinated with PostgreSQL backup so in-flight uploads, replacements, and deletions cannot skew metadata against disk payloads:
   - **In-flight create:** if a file is written to disk before DB commit and captured by the archive, it appears as an orphan (`confirmed_orphan` in global scans) and must never be auto-deleted during backup.
   - **In-flight replace:** if DB commits before the old payload is removed, both payloads exist on disk; if a backup captures DB after commit and disk after unlink of the previous key, the new key is still present. Never run destructive purge jobs while a backup is running.
   - **In-flight delete/purge:** pause retention/cleanup jobs during backup windows so a committed DB deletion cannot remove a payload that an earlier DB snapshot still references.
2. Snapshot PostgreSQL:
   ```bash
   pg_dump -Fc "$DATABASE_URL" -f cfms_db.dump
   ```
3. Archive the centralized filestore (excluding `.tmp/`):
   ```bash
   tar --exclude='./.tmp' -C "$CFMS_STORAGE_ROOT" -czf cfms_filestore.tar.gz .
   ```
   (On Docker: mount `cfms_filestore` read-only into a backup helper container and archive `/var/lib/cfms/filestore`.)
4. If pre-migration `complaint_attachments` files still reside in the legacy `uploads/` directory, archive it alongside `cfms_filestore.tar.gz` so legacy downloads remain recoverable.
5. Record the backup timestamp, manifest SHA-256 checksums of both archives, and active `CFMS_STORAGE_BACKEND` / `CFMS_STORAGE_ROOT` metadata.

### Restore
1. Stop backend writers and cleanup jobs.
2. Restore PostgreSQL from `cfms_db.dump`.
3. Extract `cfms_filestore.tar.gz` into a clean target `CFMS_STORAGE_ROOT` (outside the repository). Restore legacy `uploads/` if applicable.
4. Restore ownership and permissions (`cfms:cfms`, `0750` directories, `0640` files on Linux/Docker; service account ACLs on Windows).
5. Run the read-only post-restore integrity verification script (with checksum verification):
   ```bash
   cd backend
   npx tsx scripts/verifyStorageIntegrity.ts --verify-checksums --fail-on-issues --json
   ```
   Confirm `counts.bySeverity.critical === 0` (no `missing_physical_file`, `checksum_mismatch`, `invalid_storage_metadata`, or `unexpected_path`).
   *(Add `--global-visibility` ONLY when executing with a maintenance/owner database role that can observe all organizations; otherwise unmatched files are safely classified as `inconclusive_rls`.)*
6. Start the backend; startup validates `CFMS_STORAGE_ROOT` writability and creates `.tmp/` if missing.

### Recovery Verification Checklist
- `missing_physical_file` count is `0`.
- `checksum_mismatch` count is `0` when run with `--verify-checksums`.
- `logo_inconsistency` count is `0` for active organizations.
- `unexpected_path` count is `0` (no symlinks or path escapes).
- A representative private attachment and public organization logo download successfully with matching SHA-256 checksums.

### Phase 4: Global Reference Verification & Durable Cleanup Jobs
Migration `20261221210000_storage_durable_cleanup_and_global_refs` (plus grants script `post-20261221210000-storage-cleanup-grants.sql`) adds:

1. **Narrow Aggregate Global Reference Counter (`public.cfms_count_storage_key_references`)**
   - `SECURITY DEFINER`, `STABLE`, owned by `cfms_schema_owner`, fixed `SET search_path = pg_catalog, public, pg_temp`.
   - Returns **only** an integer aggregate count across `public.stored_files` (active & soft-deleted) and `public.complaint_attachments` — never exposes cross-tenant rows, organization IDs, filenames, or metadata.
   - Fails closed (`42501`) if called outside `tenant` or `platform_admin` RLS mode as `cfms_app`, or by unauthorized roles.
   - `PUBLIC` execute is revoked; `EXECUTE` is granted strictly to `cfms_app`. No role receives `BYPASSRLS`.
   - Exposed in TypeScript as `getGlobalStorageKeyReferenceCount` (`fileStorageService.ts`) and `createDefaultGlobalReferenceChecker` (`storageGovernanceService.ts`), and integrated optionally into `scanStorageIntegrity({ useGlobalReferenceCheck: true })`.

2. **Durable Cleanup Job Queue (`public.stored_file_cleanup_jobs`)**
   - Replaces in-memory retry queueing in production via `PostgresCleanupJobQueue` (`storageGovernanceService.ts`).
   - States: `pending` → `processing` → `completed` | `skipped_referenced` | `retrying` → `dead_letter`.
   - Active-key deduplication via partial unique index `stored_file_cleanup_jobs_active_key_uidx` on `(storage_backend, storage_key)` where `status IN ('pending', 'processing', 'retrying')`.
   - Multi-worker safe claiming via `FOR UPDATE SKIP LOCKED` with explicit `lease_owner` and `lease_expires_at`.
   - Crash recovery: any `processing` job whose `lease_expires_at <= now` is eligible for reclamation by the next worker; stale workers are fenced by `WHERE id = $1 AND status = 'processing' AND lease_owner = $2`.
   - Bounded retries with exponential backoff and sanitized `last_error` (host paths stripped and truncated).
   - Immutability trigger (`stored_file_cleanup_jobs_guard_trg`) protects `scope`, `organization_id`, `storage_backend`, `storage_key`, and `created_at`.
   - Fail-closed RLS (`ENABLE ROW LEVEL SECURITY` without `FORCE`): `tenant` sees only its own `scope = 'tenant'` jobs; `platform_admin` sees only `scope IN ('platform', 'global') AND organization_id IS NULL`. `cfms_app` has `SELECT, INSERT, UPDATE` only (no `DELETE` / `TRUNCATE` / `REFERENCES` / `TRIGGER`) so completed and `dead_letter` records remain auditable.

3. **Durable Cleanup Worker (`backend/src/workers/storageCleanupWorker.ts`)**
   - Opt-in periodic runner wired into `backend/src/server.ts` (never starts in `NODE_ENV=test` or on module import, and starts idempotently once per process).
   - Environment variables:
     - `STORAGE_CLEANUP_WORKER_ENABLED` (default `false`; set `true` only after applying migration `20261221210000_storage_durable_cleanup_and_global_refs` and `post-20261221210000-storage-cleanup-grants.sql`).
     - `STORAGE_CLEANUP_INCLUDE_TENANTS` (default `false`; when `true`, processes `platform_admin` jobs first and then iterates active root organizations, executing each strictly inside its own `runWithRlsContext({ mode: 'tenant', organizationId })` scope).
     - `STORAGE_CLEANUP_POLL_INTERVAL_MS` (default `60000`, valid range `5000..3600000`).
     - `STORAGE_CLEANUP_BATCH_SIZE` (default `25`, valid range `1..100`).
     - `STORAGE_CLEANUP_LEASE_MS` (default `60000`, valid range `10000..1800000`).
   - When started from `server.ts`, registers `setPostCommitCleanupFailureHandler` backed by `PostgresCleanupJobQueue` so failed post-commit physical cleanups are durably enqueued for retry instead of relying on logs alone.
   - Uses `PostgresCleanupJobQueue` with `FOR UPDATE SKIP LOCKED` and lease fencing so multiple backend instances coordinate without duplicate destructive work.
   - Stops cleanly on `SIGTERM`/`SIGINT` via `stopStorageCleanupWorker()` (signals `AbortController` between scopes/jobs and waits up to timeout).
   - Emits aggregate-only structured logs (`attempted`, `succeeded`, `retried`, `exhausted`, `skippedReferenced`, `leaseLost`, `interrupted`, `tenantsProcessed`, `tenantErrors`, `durationMs`) — never logs storage keys, absolute paths, tenant IDs, or tenant metadata.
   - Never uses `platform_admin` to process tenant jobs; each organization executes strictly under its own `tenant` RLS context with isolated error handling.

4. **Operational Health, Dead-Letter Handling & Pre-Enable Checklist**
   - Aggregate health snapshot via `getStorageCleanupQueueHealth(client)`: returns `pending`, `processing`, `retrying`, `completed`, `skippedReferenced`, `deadLetter`, `expiredProcessing`, and `oldestPendingAgeSeconds` within the caller's active RLS scope (zero keys, paths, or error strings).
   - Inspect stuck or permanently failed jobs via `PostgresCleanupJobQueue.listDeadLetter(limit)` within the appropriate RLS scope.
   - Before enabling `STORAGE_CLEANUP_WORKER_ENABLED=true` in production:
     1. Apply migration `20261221210000_storage_durable_cleanup_and_global_refs` and grants script `post-20261221210000-storage-cleanup-grants.sql` using the official deployment workflow.
     2. Confirm `public.cfms_count_storage_key_references` is owned by `cfms_schema_owner`, `SECURITY DEFINER`, has fixed `search_path = pg_catalog, public, pg_temp`, `PUBLIC` revoked, and `EXECUTE` granted only to `cfms_app`.
     3. Run `npx tsx scripts/verifyStorageIntegrity.ts --verify-checksums --fail-on-issues --json` to confirm baseline storage health.
     4. Verify `runOperationalRetentionPurge({ dryRun: true, ... })` output before approving any destructive run.
   - Note: `InMemoryCleanupFailureQueue` and `activeCleanupJobLocks` remain exported strictly as deprecated test-only helpers.

5. **Physical Deletion Path Protection**
   - `deletePhysicalFileIfUnreferenced` (`fileStorageService.ts`) now calls `getGlobalStorageKeyReferenceCount` directly (fail-closed across all organizations and legacy `complaint_attachments`).
   - `runRetentionPurge` requires an explicit `globalReferenceChecker` (use `runOperationalRetentionPurge` to wire `createDefaultGlobalReferenceChecker` automatically).
   - `processCleanupRetryQueue` requires a valid `referenceChecker` function and re-checks global references at execution time immediately before calling `driver.remove`.
   - Uncommitted staging/rollback cleanups (`storeFileInternal`, `replaceFile` rollback, `writeBinaryToStorage` `.tmp/`, `middlewares/upload.ts` request staging) only remove newly generated temporary payloads created before DB commit.

### Limitations
- Sequential `pg_dump` + `tar` on a live mutating system is **not** point-in-time atomic; use volume snapshots or pause write/purge traffic for strict consistency.
- Default `storageCleanupWorker` processes `platform_admin` (`platform`/`global`) jobs under existing RLS policies; tenant-scoped jobs require explicit tenant-context invocation without weakening RLS.

## Metadata, Ownership, and Security Model

`public.stored_files` is a platform-wide attachment foundation (inspired by Odoo's `ir.attachment`) supporting:
- Organization logos and branding assets (`organization_logo`, `organization_branding`)
- User profile images and avatars (`user_avatar`)
- Complaint and case attachments (`complaint_attachment`)
- Supporting documents and evidence (`evidence_document`)
- Generated reports and exported documents (`generated_report`)
- Platform-level assets (`platform_asset`)

Reusable presets are exported from `FILE_ENTITY_PRESETS` in `backend/src/services/fileStorageService.ts` so other modules can adopt the foundation incrementally without duplicating storage logic.

Key columns and safeguards:
- `organization_id`: nullable FK to `organizations(id)` with `ON DELETE RESTRICT` (prevents silently cascading or converting tenant files into platform files). Nullable only for explicitly allowlisted platform-level entity types (`platform`, `platform_setting`, `platform_branding`).
- `entity_type`, `entity_id`, `field_name`, `cardinality`: generic entity association metadata supporting both single-file fields (`cardinality = 'single'`, e.g. organization logos, user avatars) and multiple attachments per entity (`cardinality = 'multiple'`, `listEntityFiles(...)`). A partial unique index (`stored_files_single_active_root_uidx`) prevents concurrent uploads from creating multiple active root rows for single-cardinality fields (and always for `organization` + `logo`) without constraining multi-attachment fields.
- `storage_backend`: identifies the portable `StorageDriver` backend (`local` by default; future S3-compatible backends plug into `registerStorageDriver` without changing callers or metadata schema). Unregistered backends fail closed.
- `is_public`: defaults to `false`; files are never exposed publicly unless explicitly flagged and served through a dedicated scoped endpoint.
- `parent_file_id` & `variant_kind`: optional links for derived `thumbnail` and `preview` variants (`ON DELETE RESTRICT` so permanent deletion of a parent can never promote active variants into independent root files), validated to stay within the parent file's organization and entity scope.
- `deleted_at` & `deleted_uid`: logical (soft) deletion preserving files and metadata for auditability and recovery (`softDeleteFile`, `restoreFile`, `purgeDeletedFile`). Organization logo deletion uses `softDeleteFile` inside the same transaction that clears `organizations.logo_url`. Restoration rejects conflicts (`409`) when another active single-cardinality file already exists for the same field. Physical cleanup runs only during explicit purge/deletion after checking reference counts across `stored_files` and legacy `complaint_attachments` (`getFileReferenceCount`).
- `create_uid` / `write_uid` / `deleted_uid`: FKs to `users(id)` with `ON DELETE SET NULL` (preserves metadata and files when a user is deleted).
- `create_date` / `write_date`: server-managed `TIMESTAMPTZ(6)` timestamps enforced by both the service layer and the PostgreSQL `stored_files_audit_guard_trg` trigger. `create_date`, `create_uid`, and `organization_id` are immutable on `UPDATE` (except `create_uid` transitioning to `NULL` via user deletion FK).
- Row-Level Security (`stored_files`) enforces strict tenant isolation (`tenant` mode matches `organization_id = cfms_current_org_id()`) and restricts `organization_id IS NULL` rows strictly to `platform_admin` mode.
- Resource-level authorization: fail-closed explicit authorization is required for private entity creation/listing (`authorizeEntity`) and for file metadata/read/replace/update/delete/restore/purge/variant operations (`authorize`). Omitting an authorization callback fails closed (`403`). Public unauthenticated reads are narrowly restricted to `getPublicOrganizationLogoFile`, which checks `entity_type = 'organization'`, `field_name = 'logo'`, `is_public = true`, active root status, and matching tenant/entity IDs.
- Private attachments are never served via unrestricted static routes. Only organization branding logos are served via `GET /api/public/:orgSlug/organization/logo`, strictly scoped to `entity_type = 'organization'`, `entity_id = req.organizationId`, `field_name = 'logo'`, with JPEG/PNG/WebP magic-byte validation, SVG rejection, and `X-Content-Type-Options: nosniff`.
- Replacement writes and commits the new file/reference before checking reference counts and removing the old file; failed updates leave the previous file intact.

### Environment Variables Summary

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `CFMS_STORAGE_BACKEND` | `local` | Active `StorageDriver` backend (`local` implemented; unregistered values fail closed). |
| `CFMS_STORAGE_ROOT` | OS external default | Required in production; persistent root outside the repository. |
| `CFMS_UPLOAD_DIR` | _(none)_ | Deprecated fallback when `CFMS_STORAGE_ROOT` is unset. |
