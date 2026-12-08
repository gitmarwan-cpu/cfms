-- RBAC-MFA-01, RBAC-4EYES-01 & RBAC-IMP-01: MFA state, Four-Eyes approval requests,
-- and Impersonation session schema (impersonation remains disabled until approved).

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "mfa_enabled" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS "mfa_secret_encrypted" TEXT,
  ADD COLUMN IF NOT EXISTS "mfa_recovery_hashes" JSONB,
  ADD COLUMN IF NOT EXISTS "mfa_enrolled_at" TIMESTAMPTZ(6);

ALTER TABLE "user_sessions"
  ADD COLUMN IF NOT EXISTS "mfa_verified_at" TIMESTAMPTZ(6);

CREATE TABLE IF NOT EXISTS "approval_requests" (
  "id" SERIAL PRIMARY KEY,
  "action" VARCHAR(100) NOT NULL,
  "organization_id" INTEGER REFERENCES "organizations"("id") ON DELETE SET NULL,
  "entity_type" VARCHAR(100) NOT NULL,
  "entity_id" INTEGER,
  "payload_hash" VARCHAR(64) NOT NULL,
  "payload_snapshot" JSONB,
  "reason" VARCHAR(500),
  "requested_by_user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "approved_by_user_id" INTEGER REFERENCES "users"("id") ON DELETE RESTRICT,
  "rejected_by_user_id" INTEGER REFERENCES "users"("id") ON DELETE RESTRICT,
  "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "resolved_at" TIMESTAMPTZ(6),
  "executed_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "approval_requests_different_approver"
    CHECK ("approved_by_user_id" IS NULL OR "approved_by_user_id" <> "requested_by_user_id"),
  CONSTRAINT "approval_requests_status_valid"
    CHECK ("status" IN ('pending', 'approved', 'rejected', 'cancelled', 'expired', 'executed'))
);

CREATE INDEX IF NOT EXISTS "approval_requests_status_expires"
  ON "approval_requests" ("status", "expires_at");
CREATE INDEX IF NOT EXISTS "approval_requests_action_entity"
  ON "approval_requests" ("action", "entity_type", "entity_id");
CREATE INDEX IF NOT EXISTS "approval_requests_requester"
  ON "approval_requests" ("requested_by_user_id", "status");

CREATE TABLE IF NOT EXISTS "impersonation_sessions" (
  "id" SERIAL PRIMARY KEY,
  "actor_user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "target_user_id" INTEGER NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "organization_id" INTEGER NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "reason" VARCHAR(500) NOT NULL,
  "ticket_id" VARCHAR(100) NOT NULL,
  "mfa_verified_at" TIMESTAMPTZ(6) NOT NULL,
  "started_at" TIMESTAMPTZ(6) NOT NULL,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  "ended_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "impersonation_sessions_different_users"
    CHECK ("actor_user_id" <> "target_user_id"),
  CONSTRAINT "impersonation_sessions_reason_len"
    CHECK (char_length(trim("reason")) >= 10),
  CONSTRAINT "impersonation_sessions_window_valid"
    CHECK ("expires_at" > "started_at" AND "expires_at" <= "started_at" + INTERVAL '30 minutes')
);

CREATE INDEX IF NOT EXISTS "impersonation_sessions_actor_active"
  ON "impersonation_sessions" ("actor_user_id", "ended_at", "expires_at");
CREATE INDEX IF NOT EXISTS "impersonation_sessions_org"
  ON "impersonation_sessions" ("organization_id", "started_at");
