import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq, and } from 'drizzle-orm';
import * as fs from 'fs';
import * as path from 'path';
import {
  createDatabaseClient,
  DatabaseInstance,
  chartOfAccounts,
  journalEntries,
  journalLines,
  partnerBalances,
  unitsOfMeasure,
  categories,
  items,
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

describe('Phase 5.3 — Accounting Integrity, Immutability, Reports, VAT & AR/AP Credit Notes (Staging)', () => {
  let db: DatabaseInstance;
  let sqlClient: postgres.Sql;
  let withTenantContext: ReturnType<typeof createDatabaseClient>['withTenantContext'];

  const uniqueSuffix = `p53${Date.now().toString(36)}`;
  const createdTenants: Array<{ tenantId: string; userId: string }> = [];
  const createdUserIds: string[] = [];

  let token = '';
  let tenantId = '';
  let userId = '';
  let legalEntityId = '';
  let branchId = '';

  let cashAccId = '';
  let revenueAccId = '';
  let salesDiscountAccId = '';
  let vatOutputAccId = '';
  let vatInputAccId = '';
  let cogsAccId = '';
  let uomId = '';
  let itemId = '';

  async function apiCall(
    endpoint: string,
    options: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown } = {}
  ) {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    const res = await fetch(`${API_BASE}${endpoint}`, {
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
        displayName: `P53 Acct Org ${uniqueSuffix}`,
        initialLegalEntity: { legalName: `P53 Acct Legal ${uniqueSuffix}`, vatNumber: '310888111200003' },
        initialAdminUser: { email: `p53.${uniqueSuffix}@example.sa`, displayName: 'P53 CFO', password: 'P53Password2026!' },
      },
    });
    expect(onboard.status).toBe(201);
    token = onboard.body.data.token;
    tenantId = onboard.body.data.tenant.id;
    userId = onboard.body.data.user.id;
    legalEntityId = onboard.body.data.legalEntity.id;
    branchId = onboard.body.data.branch.id;
    createdTenants.push({ tenantId, userId });
    createdUserIds.push(userId);

    await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, async (tx) => {
      const coa = await tx
        .select()
        .from(chartOfAccounts)
        .where(and(eq(chartOfAccounts.tenantId, tenantId), eq(chartOfAccounts.legalEntityId, legalEntityId)));
      const byCode = (code: string) => coa.find((a) => a.accountCode === code)!.id;
      cashAccId = byCode('111100');
      revenueAccId = byCode('411000');
      salesDiscountAccId = byCode('412000');
      vatOutputAccId = byCode('211200');
      vatInputAccId = byCode('114200');
      cogsAccId = byCode('511000');

      const [uom] = await tx
        .insert(unitsOfMeasure)
        .values({ tenantId, code: `U${uniqueSuffix.slice(-4)}`, nameAr: 'حبة', nameEn: 'Piece' })
        .returning();
      uomId = uom!.id;
      const [cat] = await tx
        .insert(categories)
        .values({ tenantId, code: `C${uniqueSuffix.slice(-4)}`, nameAr: 'أصناف', nameEn: 'Items' })
        .returning();
      const [itm] = await tx
        .insert(items)
        .values({
          tenantId,
          legalEntityOwnerId: legalEntityId,
          sku: `SKU-${uniqueSuffix}`,
          nameAr: 'صنف اختبار',
          nameEn: 'Test Item',
          categoryId: cat!.id,
          baseUomId: uomId,
          defaultPrice: '100.0000',
          taxRate: '0.1500',
        })
        .returning();
      itemId = itm!.id;
    });
  }, 120000);

  afterAll(async () => {
    if (db && withTenantContext && createdTenants.length > 0) {
      await cleanupTestTenants({ db, withTenantContext, tenants: createdTenants, userIds: createdUserIds });
    }
    if (sqlClient) await sqlClient.end();
  }, 120000);

  it('1. Blocks DRAFT -> POSTED bypass via PUT /journal-entries/:id, blocks reversing DRAFT, and enforces DB immutability on POSTED entries', async () => {
    // Create a DRAFT journal entry
    const draftRes = await apiCall('/accounting/journal-entries', {
      method: 'POST',
      token,
      body: {
        legalEntityId,
        branchId,
        journalNumber: `DRF-${uniqueSuffix}`,
        journalType: 'GENERAL',
        status: 'DRAFT',
        description: 'Draft entry for bypass test',
        entryDate: '2026-02-15T12:00:00.000Z',
        lines: [
          { accountId: cashAccId, debit: '500.0000', credit: '0.0000' },
          { accountId: revenueAccId, debit: '0.0000', credit: '500.0000' },
        ],
      },
    });
    expect(draftRes.status).toBe(201);
    const draftId = draftRes.body.data.id;
    expect(draftRes.body.data.status).toBe('DRAFT');

    // Attempt direct DRAFT -> POSTED bypass via PUT
    const bypassRes = await apiCall(`/accounting/journal-entries/${draftId}`, {
      method: 'PUT',
      token,
      body: { status: 'POSTED', description: 'Bypass attempt' },
    });
    expect([200, 400]).toContain(bypassRes.status);

    // Verify in DB that status is STILL 'DRAFT' (never bypassed PostingEngine!)
    const [afterBypass] = await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, async (tx) =>
      tx.select().from(journalEntries).where(eq(journalEntries.id, draftId))
    );
    expect(afterBypass!.status).toBe('DRAFT');

    // Attempt to reverse a DRAFT entry -> must be rejected (400)
    const revDraftRes = await apiCall('/accounting/journal-entries/reverse', {
      method: 'POST',
      token,
      body: { journalEntryId: draftId, reversalReason: 'Cannot reverse draft', newJournalNumber: `REVD-${uniqueSuffix}` },
    });
    expect(revDraftRes.status).toBe(400);

    // Post the draft cleanly through PostingEngine
    const postRes = await apiCall(`/accounting/journal-entries/${draftId}/post`, {
      method: 'POST',
      token,
    });
    expect(postRes.status).toBe(201);
    const postedId = postRes.body.data.id;

    // DB-level immutability trigger: direct UPDATE and DELETE on POSTED journal_entries & journal_lines MUST throw P0001
    await expect(
      withTenantContext({ tenantId, userId, scopes: ['*'] } as any, async (tx) => {
        await tx.update(journalEntries).set({ description: 'Tampered' }).where(eq(journalEntries.id, postedId));
      })
    ).rejects.toThrow(/Financial Integrity Violation/i);

    await expect(
      withTenantContext({ tenantId, userId, scopes: ['*'] } as any, async (tx) => {
        await tx.delete(journalLines).where(eq(journalLines.journalEntryId, postedId));
      })
    ).rejects.toThrow(/Financial Integrity Violation/i);

    // Reverse the posted entry -> original stays POSTED, reversal has reversalOfId, TB nets to 0.0000
    const revRes = await apiCall('/accounting/journal-entries/reverse', {
      method: 'POST',
      token,
      body: { journalEntryId: postedId, reversalReason: 'Legitimate reversal', newJournalNumber: `REV1-${uniqueSuffix}` },
    });
    expect([200, 201]).toContain(revRes.status);
    expect(revRes.body.data.reversalOfId).toBe(postedId);

    // Duplicate reversal must fail with 409 Conflict
    const dupRevRes = await apiCall('/accounting/journal-entries/reverse', {
      method: 'POST',
      token,
      body: { journalEntryId: postedId, reversalReason: 'Duplicate reversal', newJournalNumber: `REV2-${uniqueSuffix}` },
    });
    expect(dupRevRes.status).toBe(409);

    // Original entry status remained POSTED (immutable!)
    const [origAfterRev] = await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, async (tx) =>
      tx.select().from(journalEntries).where(eq(journalEntries.id, postedId))
    );
    expect(origAfterRev!.status).toBe('POSTED');

    // Trial Balance after posting + reversal MUST net to 0.0000 (proves zero phantom double-reversal!)
    const tbRes = await apiCall(`/accounting/trial-balance?legalEntityId=${legalEntityId}`, { token });
    expect(tbRes.status).toBe(200);
    const revAccRow = tbRes.body.data.accounts.find((a: any) => a.accountId === revenueAccId);
    expect(parseFloat(revAccRow.netBalance)).toBeCloseTo(0, 4);
  }, 60000);

  it('2. Income Statement & Balance Sheet respect signed contra balances (no Math.abs bug) and date filters', async () => {
    // Post Q2 entry (2026-05-10): Sales Revenue Cr 1000, Sales Discount (contra-revenue) Dr 150, Cash Dr 850
    const q2Res = await apiCall('/accounting/journal-entries', {
      method: 'POST',
      token,
      body: {
        legalEntityId,
        branchId,
        journalNumber: `Q2-${uniqueSuffix}`,
        journalType: 'GENERAL',
        status: 'POSTED',
        description: 'Q2 Sale with contra-revenue discount',
        entryDate: '2026-05-10T10:00:00.000Z',
        lines: [
          { accountId: cashAccId, debit: '850.0000', credit: '0.0000' },
          { accountId: salesDiscountAccId, debit: '150.0000', credit: '0.0000' },
          { accountId: revenueAccId, debit: '0.0000', credit: '1000.0000' },
        ],
      },
    });
    expect(q2Res.status).toBe(201);

    // Post Q3 entry (2026-08-10): COGS Dr 200, Cash Cr 200 (must be excluded by Q2 date filter!)
    const q3Res = await apiCall('/accounting/journal-entries', {
      method: 'POST',
      token,
      body: {
        legalEntityId,
        branchId,
        journalNumber: `Q3-${uniqueSuffix}`,
        journalType: 'GENERAL',
        status: 'POSTED',
        description: 'Q3 COGS entry',
        entryDate: '2026-08-10T10:00:00.000Z',
        lines: [
          { accountId: cogsAccId, debit: '200.0000', credit: '0.0000' },
          { accountId: cashAccId, debit: '0.0000', credit: '200.0000' },
        ],
      },
    });
    expect(q3Res.status).toBe(201);

    // Query Income Statement for Q2 ONLY (2026-04-01..2026-06-30):
    // Net Revenue MUST be 1000 - 150 = 850 (NOT 1000 + 150 = 1150 from Math.abs!) and COGS MUST be 0 (Q3 excluded!)
    const isQ2 = await apiCall(
      `/accounting/reports/income-statement?legalEntityId=${legalEntityId}&startDate=2026-04-01T00:00:00.000Z&endDate=2026-06-30T23:59:59.000Z`,
      { token }
    );
    expect(isQ2.status).toBe(200);
    expect(parseFloat(isQ2.body.data.totalRevenue)).toBeCloseTo(850, 4);
    expect(parseFloat(isQ2.body.data.totalCogs)).toBeCloseTo(0, 4);
    expect(parseFloat(isQ2.body.data.netProfit)).toBeCloseTo(850, 4);

    // Query Balance Sheet as of 2026-06-30 -> cumulative Assets = 500 (Q1 Feb 15) + 850 (Q2 May 10) = 1350
    // (Q3 Aug 10 COGS -200 and Q4 Nov 28 reversal -500 are strictly excluded as of 2026-06-30)
    const bsQ2 = await apiCall(
      `/accounting/reports/balance-sheet?legalEntityId=${legalEntityId}&asOfDate=2026-06-30T23:59:59.000Z`,
      { token }
    );
    expect(bsQ2.status).toBe(200);
    expect(bsQ2.body.data.isBalanced).toBe(true);
    expect(parseFloat(bsQ2.body.data.totalAssets)).toBeCloseTo(1350, 4);
    expect(parseFloat(bsQ2.body.data.totalLiabilitiesAndEquity)).toBeCloseTo(1350, 4);
  }, 60000);

  it('3. ZATCA VAT Return respects date range, excludes DRAFT entries, and nets VAT debits/credits', async () => {
    // Post Q2 VAT entry (2026-05-15): Output VAT Cr 150, Input VAT Dr 45
    const vatQ2 = await apiCall('/accounting/journal-entries', {
      method: 'POST',
      token,
      body: {
        legalEntityId,
        branchId,
        journalNumber: `VAT-Q2-${uniqueSuffix}`,
        journalType: 'GENERAL',
        status: 'POSTED',
        entryDate: '2026-05-15T10:00:00.000Z',
        lines: [
          { accountId: cashAccId, debit: '105.0000', credit: '0.0000' },
          { accountId: vatInputAccId, debit: '45.0000', credit: '0.0000' },
          { accountId: vatOutputAccId, debit: '0.0000', credit: '150.0000' },
        ],
      },
    });
    expect(vatQ2.status).toBe(201);

    // Post Q2 VAT adjustment (sales return reducing Output VAT by Dr 30)
    const vatAdj = await apiCall('/accounting/journal-entries', {
      method: 'POST',
      token,
      body: {
        legalEntityId,
        branchId,
        journalNumber: `VAT-ADJ-${uniqueSuffix}`,
        journalType: 'GENERAL',
        status: 'POSTED',
        entryDate: '2026-05-20T10:00:00.000Z',
        lines: [
          { accountId: vatOutputAccId, debit: '30.0000', credit: '0.0000' },
          { accountId: cashAccId, debit: '0.0000', credit: '30.0000' },
        ],
      },
    });
    expect(vatAdj.status).toBe(201);

    // Create a DRAFT VAT entry in Q2 (Output VAT Cr 999) — MUST be excluded!
    const vatDraft = await apiCall('/accounting/journal-entries', {
      method: 'POST',
      token,
      body: {
        legalEntityId,
        branchId,
        journalNumber: `VAT-DRF-${uniqueSuffix}`,
        journalType: 'GENERAL',
        status: 'DRAFT',
        entryDate: '2026-05-22T10:00:00.000Z',
        lines: [
          { accountId: cashAccId, debit: '999.0000', credit: '0.0000' },
          { accountId: vatOutputAccId, debit: '0.0000', credit: '999.0000' },
        ],
      },
    });
    expect(vatDraft.status).toBe(201);

    // Post Q4 VAT entry (2026-11-01, Output VAT Cr 500) — MUST be excluded from Q2 query!
    const vatQ4 = await apiCall('/accounting/journal-entries', {
      method: 'POST',
      token,
      body: {
        legalEntityId,
        branchId,
        journalNumber: `VAT-Q4-${uniqueSuffix}`,
        journalType: 'GENERAL',
        status: 'POSTED',
        entryDate: '2026-11-01T10:00:00.000Z',
        lines: [
          { accountId: cashAccId, debit: '500.0000', credit: '0.0000' },
          { accountId: vatOutputAccId, debit: '0.0000', credit: '500.0000' },
        ],
      },
    });
    expect(vatQ4.status).toBe(201);

    const vatRes = await apiCall(
      `/accounting/reports/vat-return?legalEntityId=${legalEntityId}&startDate=2026-05-01T00:00:00.000Z&endDate=2026-05-31T23:59:59.000Z`,
      { token }
    );
    expect(vatRes.status).toBe(200);
    // Net Output VAT = 150 - 30 = 120 (DRAFT 999 and Q4 500 excluded!)
    expect(parseFloat(vatRes.body.data.totalOutputVat)).toBeCloseTo(120, 4);
    expect(parseFloat(vatRes.body.data.totalInputVat)).toBeCloseTo(45, 4);
    expect(parseFloat(vatRes.body.data.netVatPayableOrRefund)).toBeCloseTo(75, 4);
  }, 60000);

  it('4. AR Credit Note reduces customerBalance and credits AR Control (not backwards)', async () => {
    // Create customer partner
    const custRes = await apiCall('/partners', {
      method: 'POST',
      token,
      body: {
        partnerNumber: `P53-C-${uniqueSuffix}`,
        partnerType: 'CORPORATE',
        legalNameAr: 'عميل اختبار إشعار دائن',
        taxIdentificationNumber: '310999888700003',
        roles: ['CUSTOMER'],
      },
    });
    expect(custRes.status).toBe(201);
    const partnerId = custRes.body.data.id ?? custRes.body.data.partner?.id;

    // 1. Create & post AR Invoice (1000 + 150 VAT = 1150)
    const invCreate = await apiCall('/subledger/ar/invoices', {
      method: 'POST',
      token,
      body: {
        legalEntityId,
        branchId,
        partnerId,
        invoiceNumber: `INV-${uniqueSuffix}`,
        invoiceType: 'TAX_INVOICE',
        issueDate: '2026-06-01T00:00:00.000Z',
        dueDate: '2026-07-01T00:00:00.000Z',
        currency: 'SAR',
        lines: [{ itemId, uomId, description: 'Item A', quantity: '10', unitPrice: '100', taxRate: '0.15' }],
      },
    });
    expect(invCreate.status).toBe(201);
    const invId = invCreate.body.data.id;

    const invPost = await apiCall(`/subledger/ar/invoices/${invId}/post`, { method: 'POST', token });
    expect([200, 201]).toContain(invPost.status);

    // 2. Create & post AR Credit Note (200 + 30 VAT = 230)
    const cnCreate = await apiCall('/subledger/ar/invoices', {
      method: 'POST',
      token,
      body: {
        legalEntityId,
        branchId,
        partnerId,
        invoiceNumber: `CN-${uniqueSuffix}`,
        invoiceType: 'CREDIT_NOTE',
        issueDate: '2026-06-02T00:00:00.000Z',
        dueDate: '2026-06-02T00:00:00.000Z',
        currency: 'SAR',
        lines: [{ itemId, uomId, description: 'Returned Item A', quantity: '2', unitPrice: '100', taxRate: '0.15' }],
      },
    });
    expect(cnCreate.status).toBe(201);
    const cnId = cnCreate.body.data.id;

    const cnPost = await apiCall(`/subledger/ar/invoices/${cnId}/post`, { method: 'POST', token });
    expect([200, 201]).toContain(cnPost.status);

    // 3. Customer balance MUST be 1150 - 230 = 920.0000 (NOT 1150 + 230 = 1380!)
    const [bal] = await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, async (tx) =>
      tx
        .select()
        .from(partnerBalances)
        .where(and(eq(partnerBalances.legalEntityId, legalEntityId), eq(partnerBalances.partnerId, partnerId)))
    );
    expect(parseFloat(bal!.customerBalance)).toBeCloseTo(920, 4);
  }, 60000);
});
