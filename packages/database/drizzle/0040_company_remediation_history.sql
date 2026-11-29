-- Phase 4C: Additive Migration for Immutable Company Remediation History & RBAC Permissions
-- Safe, idempotent, zero mutation of existing legacy companies or accounting history.

CREATE TABLE IF NOT EXISTS "company_remediation_logs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "tenants"("id"),
  "legal_entity_id" uuid NOT NULL REFERENCES "legal_entities"("id"),
  "actor_id" uuid NOT NULL,
  "action" varchar(80) NOT NULL,
  "remediation_type" varchar(60) NOT NULL,
  "preview_hash" varchar(128) NOT NULL,
  "before_state" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "proposed_state" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "applied_state" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "idempotency_key" varchar(255),
  "status" varchar(30) DEFAULT 'EXECUTED' NOT NULL,
  "failure_reason" text,
  "readiness_before" varchar(30) NOT NULL,
  "readiness_after" varchar(30) NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_company_remediation_logs_entity"
  ON "company_remediation_logs" ("tenant_id", "legal_entity_id", "created_at" DESC);

CREATE UNIQUE INDEX IF NOT EXISTS "uq_company_remediation_logs_idemp"
  ON "company_remediation_logs" ("tenant_id", "legal_entity_id", "idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;

ALTER TABLE "company_remediation_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "company_remediation_logs" FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'company_remediation_logs' AND policyname = 'company_remediation_logs_tenant_policy'
  ) THEN
    CREATE POLICY "company_remediation_logs_tenant_policy" ON "company_remediation_logs"
      USING ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
      WITH CHECK ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'company_remediation_logs' AND policyname = 'migrator_admin_policy'
  ) THEN
    CREATE POLICY "migrator_admin_policy" ON "company_remediation_logs"
      TO "rc_migrator"
      USING (true)
      WITH CHECK (true);
  END IF;
END $$;

-- Seed Phase 4C Granular RBAC Permissions (idempotent)
INSERT INTO "permissions" ("code", "resource", "action", "description")
VALUES
  ('company.readiness.view', 'company_readiness', 'view', 'View company initialization readiness reports and dashboards'),
  ('company.remediation.preview', 'company_remediation', 'preview', 'Generate read-only remediation previews and dry-run plans'),
  ('company.remediation.execute', 'company_remediation', 'execute', 'Execute confirmed controlled legacy company remediations'),
  ('company.remediation.history.view', 'company_remediation', 'history_view', 'View immutable company remediation audit history')
ON CONFLICT ("code") DO NOTHING;

-- Least-privilege runtime GRANT (append-only: SELECT & INSERT only, no UPDATE/DELETE)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rc_app_user') THEN
    GRANT SELECT, INSERT ON TABLE "company_remediation_logs" TO "rc_app_user";
  END IF;
END $$;
