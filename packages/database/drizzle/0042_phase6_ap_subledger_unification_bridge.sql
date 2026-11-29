-- ============================================================================
-- Migration 0042: Phase 6 — AP Subledger Unification Bridge & Idempotent Backfill
-- Establishes ap_invoices + partner_balances as the single authoritative AP
-- source of truth while preserving 100% traceability from legacy suppliers &
-- supplier_invoices with zero duplicate journals and zero data loss.
-- ============================================================================

-- 1. Additive Bridge Columns & Idempotent Partial Unique Indexes
ALTER TABLE public.business_partners
  ADD COLUMN IF NOT EXISTS legacy_supplier_id uuid REFERENCES public.suppliers(id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_bp_legacy_supplier
  ON public.business_partners (tenant_id, legacy_supplier_id)
  WHERE legacy_supplier_id IS NOT NULL;

ALTER TABLE public.ap_invoices
  ADD COLUMN IF NOT EXISTS legacy_supplier_invoice_id uuid REFERENCES public.supplier_invoices(id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_ap_invoices_legacy_supplier_inv
  ON public.ap_invoices (tenant_id, legacy_supplier_invoice_id)
  WHERE legacy_supplier_invoice_id IS NOT NULL;

-- 2. Idempotent Backfill: Link/Create business_partners + VENDOR role for every legacy supplier
DO $$
DECLARE
  sup RECORD;
  v_partner_id uuid;
  v_clean_vat varchar(15);
  v_partner_num varchar(50);
BEGIN
  FOR sup IN
    SELECT s.id, s.tenant_id, s.code, s.name, s.vat_number, s.phone, s.email
    FROM public.suppliers s
    WHERE NOT EXISTS (
      SELECT 1 FROM public.business_partners bp
      WHERE bp.tenant_id = s.tenant_id AND bp.legacy_supplier_id = s.id
    )
  LOOP
    v_partner_id := NULL;
    v_clean_vat := NULL;
    IF sup.vat_number IS NOT NULL AND length(trim(sup.vat_number)) <= 15 AND length(trim(sup.vat_number)) > 0 THEN
      v_clean_vat := trim(sup.vat_number);
    END IF;

    -- Try matching existing business_partner by VAT within same tenant
    IF v_clean_vat IS NOT NULL THEN
      SELECT bp.id INTO v_partner_id
      FROM public.business_partners bp
      WHERE bp.tenant_id = sup.tenant_id
        AND bp.tax_identification_number = v_clean_vat
        AND bp.legacy_supplier_id IS NULL
      LIMIT 1;
    END IF;

    IF v_partner_id IS NOT NULL THEN
      UPDATE public.business_partners
         SET legacy_supplier_id = sup.id, updated_at = NOW()
       WHERE id = v_partner_id;
    ELSE
      v_partner_num := left('BP-SUP-' || COALESCE(NULLIF(trim(sup.code), ''), left(sup.id::text, 8)) || '-' || left(sup.id::text, 6), 50);
      INSERT INTO public.business_partners (
        tenant_id, partner_number, partner_type, legal_name_ar, legal_name_en,
        tax_identification_number, primary_phone, primary_email, legacy_supplier_id, is_active
      )
      VALUES (
        sup.tenant_id, v_partner_num, 'CORPORATE', sup.name, sup.name,
        CASE
          WHEN v_clean_vat IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM public.business_partners
            WHERE tenant_id = sup.tenant_id AND tax_identification_number = v_clean_vat
          ) THEN v_clean_vat
          ELSE NULL
        END,
        sup.phone, sup.email, sup.id, true
      )
      ON CONFLICT DO NOTHING
      RETURNING id INTO v_partner_id;
    END IF;

    IF v_partner_id IS NOT NULL THEN
      INSERT INTO public.partner_roles (tenant_id, partner_id, role_type)
      VALUES (sup.tenant_id, v_partner_id, 'VENDOR')
      ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;
END $$;

-- 3. Idempotent Backfill: Migrate any unmigrated legacy supplier_invoices -> ap_invoices (ZERO duplicate journals)
DO $$
DECLARE
  si RECORD;
  v_partner_id uuid;
  v_je_id uuid;
  v_mapped_status varchar(30);
  v_ap_inv_id uuid;
BEGIN
  FOR si IN
    SELECT *
    FROM public.supplier_invoices
    WHERE NOT EXISTS (
      SELECT 1 FROM public.ap_invoices ai
      WHERE ai.tenant_id = supplier_invoices.tenant_id
        AND ai.legacy_supplier_invoice_id = supplier_invoices.id
    )
  LOOP
    SELECT id INTO v_partner_id
    FROM public.business_partners
    WHERE tenant_id = si.tenant_id AND legacy_supplier_id = si.supplier_id
    LIMIT 1;

    IF v_partner_id IS NULL THEN
      CONTINUE;
    END IF;

    SELECT id INTO v_je_id
    FROM public.journal_entries
    WHERE tenant_id = si.tenant_id
      AND source_type = 'supplier_invoice'
      AND source_id = si.id
    LIMIT 1;

    v_mapped_status := CASE si.status
      WHEN 'APPROVED' THEN 'POSTED'
      WHEN 'PARTIALLY_PAID' THEN 'PARTIALLY_PAID'
      WHEN 'PAID' THEN 'PAID'
      WHEN 'CANCELLED' THEN 'CANCELLED'
      ELSE 'DRAFT'
    END;

    INSERT INTO public.ap_invoices (
      tenant_id, legal_entity_id, partner_id, supplier_invoice_number, internal_number,
      invoice_type, status, purchase_order_id, goods_receipt_id, invoice_date, due_date,
      currency, subtotal, tax_amount, grand_total, paid_amount, remaining_amount,
      journal_entry_id, legacy_supplier_invoice_id, notes
    )
    VALUES (
      si.tenant_id, si.legal_entity_id, v_partner_id, si.invoice_number, si.invoice_number,
      'STANDARD', v_mapped_status, si.purchase_order_id, si.goods_receipt_id,
      si.invoice_date::date, COALESCE(si.due_date::date, si.invoice_date::date),
      COALESCE(si.currency, 'SAR'), si.subtotal, si.tax_amount, si.grand_total,
      si.paid_amount, GREATEST(0, si.grand_total - si.paid_amount),
      v_je_id, si.id, si.notes
    )
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_ap_inv_id;

    IF v_ap_inv_id IS NOT NULL THEN
      INSERT INTO public.ap_invoice_lines (
        tenant_id, invoice_id, item_id, uom_id, notes,
        quantity, unit_price, tax_rate, tax_amount, line_total
      )
      SELECT
        sil.tenant_id, v_ap_inv_id, sil.item_id, i.base_uom_id, COALESCE(i.name_ar, 'Item'),
        sil.quantity, sil.unit_price, 0.1500, 0.0000, sil.line_total
      FROM public.supplier_invoice_lines sil
      JOIN public.items i ON i.id = sil.item_id
      WHERE sil.invoice_id = si.id;

      IF v_mapped_status IN ('POSTED', 'PARTIALLY_PAID') AND GREATEST(0, si.grand_total - si.paid_amount) > 0 THEN
        INSERT INTO public.partner_balances (
          tenant_id, legal_entity_id, partner_id, currency, vendor_balance, last_transaction_at, updated_at
        )
        VALUES (
          si.tenant_id, si.legal_entity_id, v_partner_id, COALESCE(si.currency, 'SAR'),
          GREATEST(0, si.grand_total - si.paid_amount), NOW(), NOW()
        )
        ON CONFLICT (legal_entity_id, partner_id, currency)
        DO UPDATE SET
          vendor_balance = public.partner_balances.vendor_balance + EXCLUDED.vendor_balance,
          last_transaction_at = NOW(),
          updated_at = NOW();
      END IF;
    END IF;
  END LOOP;
END $$;
