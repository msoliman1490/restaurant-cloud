-- Phase 4B: Company Initialization Status & Configurable Fiscal Year Start Metadata
-- Strictly additive migration — does NOT modify existing company data, COA, mappings, or history.

ALTER TABLE "legal_entities" ADD COLUMN IF NOT EXISTS "fiscal_year_start_month" integer NOT NULL DEFAULT 1;
ALTER TABLE "legal_entities" ADD COLUMN IF NOT EXISTS "fiscal_year_start_day" integer NOT NULL DEFAULT 1;
ALTER TABLE "legal_entities" ADD COLUMN IF NOT EXISTS "initialization_status" varchar(30) NOT NULL DEFAULT 'NOT_INITIALIZED';
ALTER TABLE "legal_entities" ADD COLUMN IF NOT EXISTS "initialized_at" timestamp with time zone;
ALTER TABLE "legal_entities" ADD COLUMN IF NOT EXISTS "initialization_last_attempt_at" timestamp with time zone;
ALTER TABLE "legal_entities" ADD COLUMN IF NOT EXISTS "initialization_error" text;
ALTER TABLE "legal_entities" ADD COLUMN IF NOT EXISTS "initialization_version" integer NOT NULL DEFAULT 1;
ALTER TABLE "legal_entities" ADD COLUMN IF NOT EXISTS "initialized_by" uuid;
ALTER TABLE "legal_entities" ADD COLUMN IF NOT EXISTS "initialization_idempotency_key" varchar(255);

CREATE UNIQUE INDEX IF NOT EXISTS "uq_legal_entities_init_idemp"
  ON "legal_entities" ("tenant_id", "initialization_idempotency_key")
  WHERE "initialization_idempotency_key" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_legal_entities_init_status"
  ON "legal_entities" ("tenant_id", "initialization_status");
