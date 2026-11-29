-- ============================================================================
-- Migration 0041: Phase 5.2 + 5.3 Security RLS Completeness, NULLIF Hardening,
--                 Posted Journal Immutability & Duplicate Reversal Protection
-- ============================================================================

-- 1. Enable + Force RLS + EXISTS Policies on ALL 7 Unprotected Child Tables
-- 1a. journal_lines -> journal_entries
ALTER TABLE public.journal_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.journal_lines FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_journal_lines ON public.journal_lines;
CREATE POLICY tenant_isolation_journal_lines ON public.journal_lines
  FOR ALL TO rc_app_user
  USING (EXISTS (
    SELECT 1 FROM public.journal_entries je
    WHERE je.id = journal_lines.journal_entry_id
      AND je.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.journal_entries je
    WHERE je.id = journal_lines.journal_entry_id
      AND je.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ));

-- 1b. order_lines -> sales_orders
ALTER TABLE public.order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_lines FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_order_lines ON public.order_lines;
CREATE POLICY tenant_isolation_order_lines ON public.order_lines
  FOR ALL TO rc_app_user
  USING (EXISTS (
    SELECT 1 FROM public.sales_orders so
    WHERE so.id = order_lines.order_id
      AND so.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.sales_orders so
    WHERE so.id = order_lines.order_id
      AND so.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ));

-- 1c. order_line_modifiers -> order_lines -> sales_orders
ALTER TABLE public.order_line_modifiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_line_modifiers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_order_line_modifiers ON public.order_line_modifiers;
CREATE POLICY tenant_isolation_order_line_modifiers ON public.order_line_modifiers
  FOR ALL TO rc_app_user
  USING (EXISTS (
    SELECT 1 FROM public.order_lines ol
    JOIN public.sales_orders so ON so.id = ol.order_id
    WHERE ol.id = order_line_modifiers.order_line_id
      AND so.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.order_lines ol
    JOIN public.sales_orders so ON so.id = ol.order_id
    WHERE ol.id = order_line_modifiers.order_line_id
      AND so.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ));

-- 1d. recipe_ingredients -> recipes
ALTER TABLE public.recipe_ingredients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.recipe_ingredients FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_recipe_ingredients ON public.recipe_ingredients;
CREATE POLICY tenant_isolation_recipe_ingredients ON public.recipe_ingredients
  FOR ALL TO rc_app_user
  USING (EXISTS (
    SELECT 1 FROM public.recipes r
    WHERE r.id = recipe_ingredients.recipe_id
      AND r.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.recipes r
    WHERE r.id = recipe_ingredients.recipe_id
      AND r.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ));

-- 1e. production_consumptions -> production_batches
ALTER TABLE public.production_consumptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.production_consumptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_production_consumptions ON public.production_consumptions;
CREATE POLICY tenant_isolation_production_consumptions ON public.production_consumptions
  FOR ALL TO rc_app_user
  USING (EXISTS (
    SELECT 1 FROM public.production_batches pb
    WHERE pb.id = production_consumptions.batch_id
      AND pb.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.production_batches pb
    WHERE pb.id = production_consumptions.batch_id
      AND pb.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ));

-- 1f. membership_scopes -> user_memberships
ALTER TABLE public.membership_scopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.membership_scopes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_membership_scopes ON public.membership_scopes;
CREATE POLICY tenant_isolation_membership_scopes ON public.membership_scopes
  FOR ALL TO rc_app_user
  USING (EXISTS (
    SELECT 1 FROM public.user_memberships um
    WHERE um.id = membership_scopes.membership_id
      AND um.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.user_memberships um
    WHERE um.id = membership_scopes.membership_id
      AND um.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ));

-- 1g. role_permissions -> roles (read system + tenant roles; write tenant custom roles only)
ALTER TABLE public.role_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.role_permissions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_select_role_permissions ON public.role_permissions;
CREATE POLICY tenant_select_role_permissions ON public.role_permissions
  FOR SELECT TO rc_app_user
  USING (EXISTS (
    SELECT 1 FROM public.roles r
    WHERE r.id = role_permissions.role_id
      AND (r.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid OR (r.is_system_role = true AND r.tenant_id IS NULL))
  ));
DROP POLICY IF EXISTS tenant_write_role_permissions ON public.role_permissions;
CREATE POLICY tenant_write_role_permissions ON public.role_permissions
  FOR INSERT TO rc_app_user
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.roles r
    WHERE r.id = role_permissions.role_id
      AND r.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ));
DROP POLICY IF EXISTS tenant_update_role_permissions ON public.role_permissions;
CREATE POLICY tenant_update_role_permissions ON public.role_permissions
  FOR UPDATE TO rc_app_user
  USING (EXISTS (
    SELECT 1 FROM public.roles r
    WHERE r.id = role_permissions.role_id
      AND r.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
      AND r.is_system_role = false
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.roles r
    WHERE r.id = role_permissions.role_id
      AND r.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
      AND r.is_system_role = false
  ));
DROP POLICY IF EXISTS tenant_delete_role_permissions ON public.role_permissions;
CREATE POLICY tenant_delete_role_permissions ON public.role_permissions
  FOR DELETE TO rc_app_user
  USING (EXISTS (
    SELECT 1 FROM public.roles r
    WHERE r.id = role_permissions.role_id
      AND r.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
  ));

-- 2. Fix roles RLS policy (allow reading system roles, restrict writes to tenant roles)
ALTER TABLE public.roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.roles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_roles ON public.roles;
DROP POLICY IF EXISTS roles_isolation ON public.roles;
DROP POLICY IF EXISTS roles_select_tenant_and_system ON public.roles;
DROP POLICY IF EXISTS roles_write_tenant_only ON public.roles;
DROP POLICY IF EXISTS roles_insert_tenant_only ON public.roles;
DROP POLICY IF EXISTS roles_update_tenant_only ON public.roles;
DROP POLICY IF EXISTS roles_delete_tenant_only ON public.roles;
CREATE POLICY roles_select_tenant_and_system ON public.roles
  FOR SELECT TO rc_app_user
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid OR (is_system_role = true AND tenant_id IS NULL));
CREATE POLICY roles_insert_tenant_only ON public.roles
  FOR INSERT TO rc_app_user
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
CREATE POLICY roles_update_tenant_only ON public.roles
  FOR UPDATE TO rc_app_user
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid AND is_system_role = false)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid AND is_system_role = false);
CREATE POLICY roles_delete_tenant_only ON public.roles
  FOR DELETE TO rc_app_user
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- 3. Standardize all 22 Policies Missing NULLIF(..., '')
DO $$
DECLARE
  rec RECORD;
  tbl text;
  tables_to_fix text[] := ARRAY[
    'delivery_zones', 'delivery_drivers', 'delivery_orders', 'delivery_driver_settlements',
    'employee_documents', 'employee_advances', 'employee_advance_transactions', 'employee_custodies',
    'kitchen_tickets', 'supplier_invoices', 'supplier_invoice_lines', 'purchase_returns',
    'purchase_return_lines', 'supplier_balances', 'supplier_payments', 'tenant_integrations',
    'notification_logs', 'whatsapp_templates', 'document_sequences', 'document_number_allocations',
    'fiscal_year_opening_balances', 'fiscal_year_opening_snapshots'
  ];
BEGIN
  FOREACH tbl IN ARRAY tables_to_fix LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', tbl);
      FOR rec IN
        SELECT policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename = tbl AND policyname NOT ILIKE '%migrator%'
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', rec.policyname, tbl);
      END LOOP;
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO rc_app_user USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid);',
        'tenant_isolation_' || tbl, tbl
      );
    END IF;
  END LOOP;
END $$;

-- 4. Duplicate Reversal Prevention Index on journal_entries
CREATE UNIQUE INDEX IF NOT EXISTS uq_journal_entries_reversal_of
  ON public.journal_entries (tenant_id, reversal_of_id)
  WHERE reversal_of_id IS NOT NULL;

-- 5. DB-Level Immutability Triggers for POSTED/REVERSED Journal Entries & Journal Lines
CREATE OR REPLACE FUNCTION public.prevent_posted_journal_entry_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('POSTED', 'REVERSED') THEN
      RAISE EXCEPTION 'Financial Integrity Violation: Cannot DELETE a % journal entry (id=%). Create a reversing entry instead.', OLD.status, OLD.id
        USING ERRCODE = 'P0001';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.status IN ('POSTED', 'REVERSED') THEN
      RAISE EXCEPTION 'Financial Integrity Violation: Cannot UPDATE a % journal entry (id=%). Posted journals are strictly immutable.', OLD.status, OLD.id
        USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_posted_journal_entry_mutation ON public.journal_entries;
CREATE TRIGGER trg_prevent_posted_journal_entry_mutation
  BEFORE UPDATE OR DELETE ON public.journal_entries
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_posted_journal_entry_mutation();

CREATE OR REPLACE FUNCTION public.prevent_posted_journal_line_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_status varchar(30);
BEGIN
  SELECT status INTO v_status
    FROM public.journal_entries
   WHERE id = OLD.journal_entry_id;

  IF v_status IN ('POSTED', 'REVERSED') THEN
    RAISE EXCEPTION 'Financial Integrity Violation: Cannot % journal_lines belonging to a % journal entry (entry_id=%).', TG_OP, v_status, OLD.journal_entry_id
      USING ERRCODE = 'P0001';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_posted_journal_line_mutation ON public.journal_lines;
CREATE TRIGGER trg_prevent_posted_journal_line_mutation
  BEFORE UPDATE OR DELETE ON public.journal_lines
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_posted_journal_line_mutation();

-- 6. Extend Append-Only Immutability Trigger to Compliance Logs (if prevent_audit_log_modification exists)
DO $$
DECLARE
  log_tbl text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'prevent_audit_log_modification') THEN
    FOREACH log_tbl IN ARRAY ARRAY[
      'zatca_audit_logs', 'fiscal_period_closing_logs', 'company_remediation_logs'
    ] LOOP
      IF to_regclass('public.' || log_tbl) IS NOT NULL THEN
        EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON public.%I FROM rc_app_user;', log_tbl);
        EXECUTE format('DROP TRIGGER IF EXISTS trg_prevent_%I_modification ON public.%I;', log_tbl, log_tbl);
        EXECUTE format('CREATE TRIGGER trg_prevent_%I_modification BEFORE UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_log_modification();', log_tbl, log_tbl);
      END IF;
    END LOOP;
  END IF;
END $$;

-- 7. Backfill & Enforce NOT NULL on purchase_request_lines.tenant_id
DO $$
BEGIN
  IF to_regclass('public.purchase_request_lines') IS NOT NULL THEN
    UPDATE public.purchase_request_lines prl
       SET tenant_id = pr.tenant_id
      FROM public.purchase_requests pr
     WHERE prl.request_id = pr.id AND prl.tenant_id IS NULL;
    ALTER TABLE public.purchase_request_lines ALTER COLUMN tenant_id SET NOT NULL;
  END IF;
END $$;
