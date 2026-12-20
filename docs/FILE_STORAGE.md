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
1. Snapshot PostgreSQL:
   ```bash
   pg_dump -Fc "$DATABASE_URL" -f cfms_db.dump
   ```
2. Archive the filestore (excluding `.tmp/`):
   ```bash
   tar --exclude='./.tmp' -C "$CFMS_STORAGE_ROOT" -czf cfms_filestore.tar.gz .
   ```
   (On Docker: mount `cfms_filestore` read-only into a backup helper container and archive `/var/lib/cfms/filestore`.)

### Restore
1. Restore PostgreSQL from `cfms_db.dump`.
2. Extract `cfms_filestore.tar.gz` into the target `CFMS_STORAGE_ROOT` (outside the repository).
3. Restore ownership and permissions (`cfms:cfms`, `0750` directories, `0640` files on Linux/Docker; service account ACLs on Windows).
4. Start the backend; startup validates `CFMS_STORAGE_ROOT` writability and creates `.tmp/` if missing.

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
