import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, and } from 'drizzle-orm';
import * as fs from 'fs';
import * as path from 'path';
import {
  createDatabaseClient,
  DatabaseInstance,
  unitsOfMeasure,
  categories,
  items,
  suppliers,
  businessPartners,
  apInvoices,
  partnerBalances,
  journalEntries,
} from '@restaurant-cloud/database';
import type postgres from 'postgres';
import { cleanupTestTenants } from './helpers/cleanup-test-tenant';

const API_BASE = 'http://127.0.0.1:4000/api/v1';

function loadDbUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const envPath = path.resolve(__dirname, '../../../.env');
  if (fs.existsSync(envPath)) {
    const content = fs.readFileSync(envPath, 'utf8');
    const match = content.match(/^DATABASE_URL=(.+)$/m);
    if (match?.[1]) return match[1].trim().replace(/^["']|["']$/g, '');
  }
  throw new Error('DATABASE_URL not found');
}

describe('Phase 6 — Operational Integrity, AP Unification, Real AR/AP Aging, Global Guards & Reconciliation (Staging)', () => {
  let db: DatabaseInstance;
  let sqlClient: postgres.Sql;
  let withTenantContext: ReturnType<typeof createDatabaseClient>['withTenantContext'];

  const uniqueSuffix = `p6${Date.now().toString(36)}`;
  const createdTenants: Array<{ tenantId: string; userId: string }> = [];
  const createdUserIds: string[] = [];

  let token = '';
  let tenantId = '';
  let userId = '';
  let legalEntityId = '';
  let branchId = '';
  let warehouseId = '';
  let uomId = '';
  let itemId = '';
  let supplierId = '';

  async function apiCall(
    endpoint: string,
    options: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown; rawUrl?: boolean } = {}
  ) {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    const url = options.rawUrl ? endpoint : `${API_BASE}${endpoint}`;
    const res = await fetch(url, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const json = (await res.json().catch(() => ({}))) as any;
    return { status: res.status, body: json };
  }

  beforeAll(async () => {
    const client = createDatabaseClient({ connectionString: loadDbUrl(), maxConnections: 5 });
    db = client.db;
    sqlClient = client.sqlClient;
    withTenantContext = client.withTenantContext;

    const onboard = await apiCall('/tenants/onboard', {
      method: 'POST',
      body: {
        displayName: `Phase6 Org ${uniqueSuffix}`,
        initialLegalEntity: { legalName: `Phase6 Legal ${uniqueSuffix}`, vatNumber: '310606060600003' },
        initialAdminUser: { email: `p6.${uniqueSuffix}@example.sa`, displayName: 'Phase6 CFO', password: 'Phase6Password2026!' },
      },
    });
    expect(onboard.status).toBe(201);
    token = onboard.body.data.token;
    tenantId = onboard.body.data.tenant.id;
    userId = onboard.body.data.user.id;
    legalEntityId = onboard.body.data.legalEntity.id;
    branchId = onboard.body.data.branch.id;
    warehouseId = onboard.body.data.warehouse.id;
    createdTenants.push({ tenantId, userId });
    createdUserIds.push(userId);

    await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, async (tx) => {
      const [uom] = await tx
        .insert(unitsOfMeasure)
        .values({ tenantId, code: `P6${uniqueSuffix.slice(-3)}`, nameAr: 'حبة', nameEn: 'Piece' })
        .returning();
      uomId = uom!.id;

      const [cat] = await tx
        .insert(categories)
        .values({ tenantId, code: `C6${uniqueSuffix.slice(-3)}`, nameAr: 'مواد', nameEn: 'Materials' })
        .returning();

      const [itm] = await tx
        .insert(items)
        .values({
          tenantId,
          legalEntityOwnerId: legalEntityId,
          sku: `SKU6-${uniqueSuffix}`,
          nameAr: 'صنف المرحلة 6',
          nameEn: 'Phase 6 Item',
          categoryId: cat!.id,
          baseUomId: uomId,
          defaultCost: '50.0000',
          defaultPrice: '100.0000',
          taxRate: '0.1500',
        })
        .returning();
      itemId = itm!.id;

      const [sup] = await tx
        .insert(suppliers)
        .values({
          tenantId,
          code: `SUP6-${uniqueSuffix.slice(-5)}`,
          name: 'مورد المرحلة 6 الموحد',
          vatNumber: '310666999000003',
        })
        .returning();
      supplierId = sup!.id;
    });
  }, 120000);

  afterAll(async () => {
    if (db && withTenantContext && createdTenants.length > 0) {
      await cleanupTestTenants({ db, withTenantContext, tenants: createdTenants, userIds: createdUserIds });
    }
    if (sqlClient) await sqlClient.end();
  }, 120000);

  it('1. Workstream D — Global Default-Deny Guards: @Public() routes succeed without token while protected routes fail 401', async () => {
    // Public routes succeed without Authorization header
    const health = await apiCall('http://127.0.0.1:4000/health', { rawUrl: true });
    expect(health.status).toBe(200);
    const readiness = await apiCall('/health/readiness');
    expect(readiness.status).toBe(200);
    const plans = await apiCall('/saas/public/plans');
    expect(plans.status).toBe(200);
    const policies = await apiCall('/saas/public/policies');
    expect(policies.status).toBe(200);

    // Protected routes reject unauthenticated calls with 401 (default-deny global TenantContextGuard)
    const meUnauth = await apiCall('/auth/me');
    expect(meUnauth.status).toBe(401);
    const agingUnauth = await apiCall(`/accounting/reports/aging?legalEntityId=${legalEntityId}&entityType=CUSTOMER`);
    expect(agingUnauth.status).toBe(401);
    const subUnauth = await apiCall('/saas/subscription');
    expect(subUnauth.status).toBe(401);
    const adminUnauth = await apiCall('/super-admin/overview');
    expect(adminUnauth.status).toBe(401);

    // Authenticated /auth/me succeeds (no @RequirePermissions needed)
    const meAuth = await apiCall('/auth/me', { token });
    expect(meAuth.status).toBe(200);
  }, 30000);

  it('2. Workstream B — Real AR Aging (5 buckets + Credit Note + Invoice Drill-Down + 1:1 Subledger & GL Reconciliation)', async () => {
    const custRes = await apiCall('/partners', {
      method: 'POST',
      token,
      body: {
        partnerNumber: `P6-CUST-${uniqueSuffix}`,
        partnerType: 'CORPORATE',
        legalNameAr: 'عميل أعمار الديون',
        taxIdentificationNumber: '310111222300003',
        roles: ['CUSTOMER'],
      },
    });
    expect(custRes.status).toBe(201);
    const partnerId = custRes.body.data.id ?? custRes.body.data.partner?.id;

    // Post 3 AR invoices with distinct due dates relative to asOfDate = 2026-08-15:
    // Inv 1: due 2026-09-01 (Not Due) -> 1000 + 150 VAT = 1150
    // Inv 2: due 2026-07-25 (21 days overdue -> days1_30) -> 500 + 75 VAT = 575
    // Inv 3: due 2026-05-01 (106 days overdue -> days90Plus) -> 400 + 60 VAT = 460
    // Credit Note: issued 2026-08-01 -> -200 - 30 VAT = -230 (reduces notDue & total)
    // Expected Total = 1150 + 575 + 460 - 230 = 1955.0000
    const specs = [
      { num: `AR1-${uniqueSuffix}`, type: 'TAX_INVOICE', issue: '2026-08-01', due: '2026-09-01', qty: '10' },
      { num: `AR2-${uniqueSuffix}`, type: 'TAX_INVOICE', issue: '2026-07-01', due: '2026-07-25', qty: '5' },
      { num: `AR3-${uniqueSuffix}`, type: 'TAX_INVOICE', issue: '2026-04-01', due: '2026-05-01', qty: '4' },
      { num: `ARCN-${uniqueSuffix}`, type: 'CREDIT_NOTE', issue: '2026-08-01', due: '2026-08-01', qty: '2' },
    ];

    for (const s of specs) {
      const c = await apiCall('/subledger/ar/invoices', {
        method: 'POST',
        token,
        body: {
          legalEntityId,
          branchId,
          partnerId,
          invoiceNumber: s.num,
          invoiceType: s.type,
          issueDate: `${s.issue}T00:00:00.000Z`,
          dueDate: `${s.due}T00:00:00.000Z`,
          currency: 'SAR',
          lines: [{ itemId, uomId, description: s.num, quantity: s.qty, unitPrice: '100', taxRate: '0.15' }],
        },
      });
      expect(c.status).toBe(201);
      const p = await apiCall(`/subledger/ar/invoices/${c.body.data.id}/post`, { method: 'POST', token });
      expect([200, 201]).toContain(p.status);
    }

    const agingRes = await apiCall(
      `/accounting/reports/aging?legalEntityId=${legalEntityId}&entityType=CUSTOMER&asOfDate=2026-08-15`,
      { token }
    );
    expect(agingRes.status).toBe(200);
    const d = agingRes.body.data;

    expect(parseFloat(d.buckets.notDue)).toBeCloseTo(920, 4); // 1150 - 230 credit note
    expect(parseFloat(d.buckets.current)).toBeCloseTo(920, 4);
    expect(parseFloat(d.buckets.days1_30)).toBeCloseTo(575, 4);
    expect(parseFloat(d.buckets.days31_60)).toBeCloseTo(0, 4);
    expect(parseFloat(d.buckets.days61_90)).toBeCloseTo(0, 4);
    expect(parseFloat(d.buckets.days90Plus)).toBeCloseTo(460, 4);
    expect(parseFloat(d.summary.totalOutstanding)).toBeCloseTo(1955, 4);
    expect(parseFloat(d.summary.totalOverdue)).toBeCloseTo(1035, 4);
    expect(d.entities.length).toBe(1);
    expect(d.entities[0].invoices.length).toBe(4);

    // Subledger & GL Control Account Reconciliation (note: posted today in Nov 2026 so test reconciliation as of today)
    const agingToday = await apiCall(
      `/accounting/reports/aging?legalEntityId=${legalEntityId}&entityType=CUSTOMER`,
      { token }
    );
    expect(agingToday.status).toBe(200);
    expect(parseFloat(agingToday.body.data.reconciliation.agingTotal)).toBeCloseTo(1955, 4);
    expect(parseFloat(agingToday.body.data.reconciliation.subledgerTotal)).toBeCloseTo(1955, 4);
    expect(parseFloat(agingToday.body.data.reconciliation.glControlAccount.balance)).toBeCloseTo(1955, 4);
    expect(agingToday.body.data.reconciliation.isReconciled).toBe(true);

    // SubledgerReconciliationService /subledger/reconciliation/ar also reports zero drift (no hardcoded 113000!)
    const arRec = await apiCall(`/subledger/reconciliation/ar?legalEntityId=${legalEntityId}`, { token });
    expect(arRec.status).toBe(200);
    expect(arRec.body.data.isBalanced).toBe(true);
  }, 90000);

  it('3. Workstreams A & C — Unified AP Write-Through (/purchasing/invoices -> ap_invoices + partner_balances) + Real AP Aging + GL Reconciliation', async () => {
    // 1. Post Supplier Invoice via legacy /purchasing/invoices route (1000 + 150 VAT = 1150)
    const invNum = `SINV-P6-${uniqueSuffix}`;
    const invRes = await apiCall('/purchasing/invoices', {
      method: 'POST',
      token,
      headers: { 'Idempotency-Key': `p6-sinv-${uniqueSuffix}` },
      body: {
        legalEntityId,
        supplierId,
        invoiceNumber: invNum,
        invoiceDate: '2026-06-01T00:00:00.000Z',
        dueDate: '2026-07-01T00:00:00.000Z',
        currency: 'SAR',
        lines: [{ itemId, quantity: '10', unitPrice: '100', taxRate: '0.15' }],
      },
    });
    expect(invRes.status).toBe(201);
    const legacyInvId = invRes.body.data.id;

    // Verify authoritative business_partners + ap_invoices + partner_balances were populated atomically
    const { bp, apInv, pb } = await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, async (tx) => {
      const [bpRow] = await tx
        .select()
        .from(businessPartners)
        .where(and(eq(businessPartners.tenantId, tenantId), eq(businessPartners.legacySupplierId, supplierId)));
      const [apRow] = await tx
        .select()
        .from(apInvoices)
        .where(and(eq(apInvoices.tenantId, tenantId), eq(apInvoices.legacySupplierInvoiceId, legacyInvId)));
      const [pbRow] = bpRow
        ? await tx
            .select()
            .from(partnerBalances)
            .where(and(eq(partnerBalances.legalEntityId, legalEntityId), eq(partnerBalances.partnerId, bpRow.id)))
        : [undefined];
      return { bp: bpRow, apInv: apRow, pb: pbRow };
    });

    expect(bp).toBeDefined();
    expect(apInv).toBeDefined();
    expect(apInv!.status).toBe('POSTED');
    expect(parseFloat(apInv!.remainingAmount)).toBeCloseTo(1150, 4);
    expect(parseFloat(pb!.vendorBalance)).toBeCloseTo(1150, 4);

    // 2. Make a partial supplier payment of 400 SAR -> remaining AP must be 750 SAR
    const payRes = await apiCall('/purchasing/payments', {
      method: 'POST',
      token,
      headers: { 'Idempotency-Key': `p6-spay-${uniqueSuffix}` },
      body: {
        legalEntityId,
        supplierId,
        invoiceId: legacyInvId,
        paymentNumber: `SPAY-P6-${uniqueSuffix}`,
        amount: '400.0000',
        paymentMethod: 'BANK_TRANSFER',
      },
    });
    expect(payRes.status).toBe(201);

    // 3. Query Real AP Aging as of today -> due 2026-07-01 -> >90 days overdue -> days90Plus = 750, 1:1 reconciled!
    const apAging = await apiCall(
      `/accounting/reports/aging?legalEntityId=${legalEntityId}&entityType=SUPPLIER`,
      { token }
    );
    expect(apAging.status).toBe(200);
    expect(parseFloat(apAging.body.data.buckets.days90Plus)).toBeCloseTo(750, 4);
    expect(parseFloat(apAging.body.data.summary.totalOutstanding)).toBeCloseTo(750, 4);
    expect(apAging.body.data.reconciliation.isReconciled).toBe(true);

    const apRec = await apiCall(`/subledger/reconciliation/ap?legalEntityId=${legalEntityId}`, { token });
    expect(apRec.status).toBe(200);
    expect(parseFloat(apRec.body.data.subledger.openInvoicesTotal)).toBeCloseTo(750, 4);
    expect(parseFloat(apRec.body.data.generalLedger.netBalance)).toBeCloseTo(750, 4);
    expect(apRec.body.data.isBalanced).toBe(true);
  }, 90000);

  it('4. Workstreams E & F — Stock Shortage Adjustment Posts Balanced GL Entry (Dr INVENTORY_DAMAGE_LOSS / Cr INVENTORY)', async () => {
    // 1. Receive 10 units @ 50 SAR = 500 SAR
    const recRes = await apiCall('/inventory/receive', {
      method: 'POST',
      token,
      body: {
        legalEntityId,
        warehouseId,
        itemId,
        uomId,
        quantity: '10.0000',
        unitCost: '50.0000',
        movementType: 'PURCHASE_RECEIPT',
      },
    });
    expect(recRes.status).toBe(201);

    // 2. Post stock adjustment reducing count from 10 to 8 (-2 units * 50 = 100 SAR shortage)
    const adjNum = `ADJ-P6-${uniqueSuffix}`;
    const adjRes = await apiCall('/inventory/adjustments', {
      method: 'POST',
      token,
      body: {
        legalEntityId,
        warehouseId,
        adjustmentNumber: adjNum,
        reason: 'DAMAGE',
        lines: [{ itemId, uomId, countedQuantity: '8.0000' }],
      },
    });
    expect(adjRes.status).toBe(201);

    // 3. Verify balanced GL entry posted for stock_adjustment (100.0000 Dr / 100.0000 Cr)
    const adjJes = await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, async (tx) =>
      tx
        .select()
        .from(journalEntries)
        .where(
          and(
            eq(journalEntries.tenantId, tenantId),
            eq(journalEntries.sourceType, 'stock_adjustment'),
            eq(journalEntries.sourceId, adjRes.body.data.id)
          )
        )
    );
    expect(adjJes.length).toBe(1);
    expect(parseFloat(adjJes[0]!.debitTotal)).toBeCloseTo(100, 4);
    expect(parseFloat(adjJes[0]!.creditTotal)).toBeCloseTo(100, 4);
  }, 60000);
});
