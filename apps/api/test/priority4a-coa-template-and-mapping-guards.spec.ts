import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { eq, and, inArray } from 'drizzle-orm';
import * as fs from 'fs';
import * as path from 'path';
import {
  createDatabaseClient,
  DatabaseInstance,
  tenants,
  users,
  userMemberships,
  membershipScopes,
  roles,
  rolePermissions,
  groups,
  legalEntities,
  branches,
  warehouses,
  chartOfAccounts,
  accountMappings,
  journalEntries,
  journalLines,
  fiscalYears,
  fiscalPeriods,
  idempotencyKeys,
  documentSequences,
  documentNumberAllocations,
  auditLogs,
  tenantSubscriptions,
  tenantIndustryPacks,
  pdplConsents,
  onboardingProgress,
} from '@restaurant-cloud/database';
import type postgres from 'postgres';
import { DatabaseService } from '../src/database/database.service';
import { AuditService } from '../src/modules/audit/audit.service';
import { CoaProvisioningService, STANDARD_COA_TEMPLATE } from '../src/common/operations/coa-provisioning.service';
import { TenantService } from '../src/modules/tenant/tenant.service';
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

describe('Priority 4A — COA Template Corrections, Mapping Integrity Guards & Provisioning Concurrency (Staging)', () => {
  let db: DatabaseInstance;
  let sqlClient: postgres.Sql;
  let withTenantContext: ReturnType<typeof createDatabaseClient>['withTenantContext'];

  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];
  const uniqueSuffix = Date.now().toString(36);

  let token = '';
  let tenantId = '';
  let userId = '';
  let entityAId = '';
  let entityBId = '';
  let branchAId = '';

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
    const client = createDatabaseClient({ connectionString: loadDbUrl(), maxConnections: 10 });
    db = client.db;
    sqlClient = client.sqlClient;
    withTenantContext = client.withTenantContext;

    const onboard = await apiCall('/tenants/onboard', {
      method: 'POST',
      body: {
        displayName: `P4A Tenant ${uniqueSuffix}`,
        initialLegalEntity: { legalName: `P4A Legal A ${uniqueSuffix}`, vatNumber: '310666777100003' },
        initialAdminUser: { email: `p4a.${uniqueSuffix}@example.sa`, displayName: 'P4A Admin', password: 'NumPassword2026!' },
      },
    });
    expect(onboard.status, JSON.stringify(onboard.body)).toBe(201);
    token = onboard.body.data.token;
    tenantId = onboard.body.data.tenant.id;
    userId = onboard.body.data.user.id;
    entityAId = onboard.body.data.legalEntity.id;
    branchAId = onboard.body.data.branch.id;
    createdTenantIds.push(tenantId);
    createdUserIds.push(userId);

    const leB = await apiCall('/legal-entities', {
      method: 'POST',
      token,
      headers: { 'Idempotency-Key': `p4a-leb-${uniqueSuffix}` },
      body: {
        legalName: `P4A Legal B ${uniqueSuffix}`,
        vatNumber: '310666777200003',
        functionalCurrency: 'SAR',
      },
    });
    expect(leB.status, JSON.stringify(leB.body)).toBe(201);
    entityBId = (leB.body.data ?? leB.body).id;
  }, 90000);

  afterAll(async () => {
    try {
      await cleanupTestTenants({
        db,
        withTenantContext,
        tenants: createdTenantIds.filter(Boolean).map((tId) => ({ tenantId: tId, userId })),
        userIds: createdUserIds,
      });
    } finally {
      await sqlClient.end();
    }
  }, 45000);

  it('1. COA Template: 511000 uses AccountType.COGS, 310100/319000/213000/120000 exist with exact hierarchy, types, normal balances, and postability', async () => {
    const accounts = await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, (tx) =>
      tx
        .select()
        .from(chartOfAccounts)
        .where(and(eq(chartOfAccounts.tenantId, tenantId), eq(chartOfAccounts.legalEntityId, entityBId)))
    );

    expect(accounts.length).toBe(STANDARD_COA_TEMPLATE.length);
    expect(accounts.length).toBe(47);

    const byCode = new Map(accounts.map((a) => [a.accountCode, a]));
    const byId = new Map(accounts.map((a) => [a.id, a]));

    // 511000 -> COGS
    const cogs = byCode.get('511000')!;
    expect(cogs).toBeTruthy();
    expect(cogs.accountType).toBe('COGS');
    expect(cogs.normalBalance).toBe('DEBIT');
    expect(cogs.isPostable).toBe(true);
    expect(cogs.level).toBe(3);
    expect(byId.get(cogs.parentId!)?.accountCode).toBe('510000');

    // 120000 -> Non-Current Assets (non-postable parent group under 100000)
    const nca = byCode.get('120000')!;
    expect(nca).toBeTruthy();
    expect(nca.accountType).toBe('ASSET');
    expect(nca.normalBalance).toBe('DEBIT');
    expect(nca.isPostable).toBe(false);
    expect(nca.level).toBe(2);
    expect(byId.get(nca.parentId!)?.accountCode).toBe('100000');

    // 213000 -> Customer Advances (postable liability under 210000)
    const custAdv = byCode.get('213000')!;
    expect(custAdv).toBeTruthy();
    expect(custAdv.accountType).toBe('LIABILITY');
    expect(custAdv.normalBalance).toBe('CREDIT');
    expect(custAdv.isPostable).toBe(true);
    expect(custAdv.level).toBe(3);
    expect(byId.get(custAdv.parentId!)?.accountCode).toBe('210000');

    // 310100 -> Paid-in Capital (postable equity under 310000)
    const capital = byCode.get('310100')!;
    expect(capital).toBeTruthy();
    expect(capital.accountType).toBe('EQUITY');
    expect(capital.normalBalance).toBe('CREDIT');
    expect(capital.isPostable).toBe(true);
    expect(capital.level).toBe(3);
    expect(byId.get(capital.parentId!)?.accountCode).toBe('310000');

    // 319000 -> Opening Balance Equity (postable equity under 310000)
    const openEq = byCode.get('319000')!;
    expect(openEq).toBeTruthy();
    expect(openEq.accountType).toBe('EQUITY');
    expect(openEq.normalBalance).toBe('CREDIT');
    expect(openEq.isPostable).toBe(true);
    expect(openEq.level).toBe(3);
    expect(byId.get(openEq.parentId!)?.accountCode).toBe('310000');
  }, 45000);

  it('2. Account Mapping Integrity Guard: blocks deactivation, non-postable & parent conversion on active mapped accounts, allows after reassign/disable, isolates across companies, and stays safe under concurrency', async () => {
    const accountsA = await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, (tx) =>
      tx
        .select()
        .from(chartOfAccounts)
        .where(and(eq(chartOfAccounts.tenantId, tenantId), eq(chartOfAccounts.legalEntityId, entityAId)))
    );
    const byCodeA = new Map(accountsA.map((a) => [a.accountCode, a]));
    const generalExpAcc = byCodeA.get('519000')!; // Mapped to GENERAL_EXPENSE
    const expGroupAcc = byCodeA.get('510000')!;
    const unmappedOpenEqA = byCodeA.get('319000')!; // Unmapped

    // 2.1 Active mapped account CANNOT be deactivated -> 400 Bad Request
    const deactRes = await apiCall(`/accounting/accounts/${generalExpAcc.id}`, {
      method: 'PUT',
      token,
      body: { status: 'INACTIVE' },
    });
    expect(deactRes.status, JSON.stringify(deactRes.body)).toBe(400);
    expect(String(deactRes.body?.error?.message || deactRes.body?.message)).toContain('GENERAL_EXPENSE');

    // 2.2 Active mapped account CANNOT become non-postable -> 400 Bad Request
    const nonPostRes = await apiCall(`/accounting/accounts/${generalExpAcc.id}`, {
      method: 'PUT',
      token,
      body: { isPostable: false },
    });
    expect(nonPostRes.status, JSON.stringify(nonPostRes.body)).toBe(400);
    expect(String(nonPostRes.body?.error?.message || nonPostRes.body?.message)).toContain('GENERAL_EXPENSE');

    // 2.3 Active mapped account CANNOT become a parent/group account -> 400 Bad Request
    const childUnderMapped = await apiCall('/accounting/accounts', {
      method: 'POST',
      token,
      body: {
        legalEntityId: entityAId,
        parentId: generalExpAcc.id,
        accountCode: '519001',
        name: 'مصروف فرعي اختباري',
        nameAr: 'مصروف فرعي اختباري',
        accountType: 'EXPENSE',
        normalBalance: 'DEBIT',
        isPostable: true,
      },
    });
    expect(childUnderMapped.status, JSON.stringify(childUnderMapped.body)).toBe(400);
    expect(String(childUnderMapped.body?.error?.message || childUnderMapped.body?.message)).toContain('GENERAL_EXPENSE');

    // 2.4 Unmapped account CAN be deactivated -> 200 OK
    const unmappedDeact = await apiCall(`/accounting/accounts/${unmappedOpenEqA.id}`, {
      method: 'PUT',
      token,
      body: { status: 'INACTIVE' },
    });
    expect(unmappedDeact.status, JSON.stringify(unmappedDeact.body)).toBe(200);

    // 2.5 Create replacement expense account & reassign GENERAL_EXPENSE mapping -> deactivation of 519000 NOW SUCCEEDS
    const replExp = await apiCall('/accounting/accounts', {
      method: 'POST',
      token,
      body: {
        legalEntityId: entityAId,
        parentId: expGroupAcc.id,
        accountCode: '519500',
        name: 'مصروفات تشغيلية بديلة',
        nameAr: 'مصروفات تشغيلية بديلة',
        accountType: 'EXPENSE',
        normalBalance: 'DEBIT',
        isPostable: true,
      },
    });
    expect(replExp.status, JSON.stringify(replExp.body)).toBe(201);
    const replExpId = replExp.body.data.id;

    const reassignRes = await apiCall('/accounting/account-mappings', {
      method: 'POST',
      token,
      body: {
        legalEntityId: entityAId,
        mappingKey: 'GENERAL_EXPENSE',
        accountId: replExpId,
      },
    });
    expect([200, 201]).toContain(reassignRes.status);

    const deactAfterReassign = await apiCall(`/accounting/accounts/${generalExpAcc.id}`, {
      method: 'PUT',
      token,
      body: { status: 'INACTIVE' },
    });
    expect(deactAfterReassign.status, JSON.stringify(deactAfterReassign.body)).toBe(200);

    // 2.6 Cross-company isolation: Entity B's 519000 is STILL mapped in Entity B -> cannot be deactivated,
    //     while disabling Entity B's mapping allows deactivating Entity B's 519000 without affecting Entity A.
    const accountsB = await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, (tx) =>
      tx
        .select()
        .from(chartOfAccounts)
        .where(and(eq(chartOfAccounts.tenantId, tenantId), eq(chartOfAccounts.legalEntityId, entityBId)))
    );
    const genExpB = accountsB.find((a) => a.accountCode === '519000')!;
    const deactBBlocked = await apiCall(`/accounting/accounts/${genExpB.id}`, {
      method: 'PUT',
      token,
      body: { status: 'INACTIVE' },
    });
    expect(deactBBlocked.status).toBe(400);

    // Disable Entity B's GENERAL_EXPENSE mapping -> deactivation now succeeds
    await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, (tx) =>
      tx
        .update(accountMappings)
        .set({ isActive: false })
        .where(
          and(
            eq(accountMappings.tenantId, tenantId),
            eq(accountMappings.legalEntityId, entityBId),
            eq(accountMappings.mappingKey, 'GENERAL_EXPENSE')
          )
        )
    );
    const deactBAfterDisable = await apiCall(`/accounting/accounts/${genExpB.id}`, {
      method: 'PUT',
      token,
      body: { status: 'INACTIVE' },
    });
    expect(deactBAfterDisable.status, JSON.stringify(deactBAfterDisable.body)).toBe(200);

    // 2.7 Concurrency race: simultaneous deactivation of a new expense account + mapping GENERAL_EXPENSE to it
    const raceAccRes = await apiCall('/accounting/accounts', {
      method: 'POST',
      token,
      body: {
        legalEntityId: entityAId,
        parentId: expGroupAcc.id,
        accountCode: '519600',
        name: 'حساب اختبار التزامن',
        nameAr: 'حساب اختبار التزامن',
        accountType: 'EXPENSE',
        normalBalance: 'DEBIT',
        isPostable: true,
      },
    });
    expect(raceAccRes.status).toBe(201);
    const raceAccId = raceAccRes.body.data.id;

    await Promise.all([
      apiCall(`/accounting/accounts/${raceAccId}`, {
        method: 'PUT',
        token,
        body: { status: 'INACTIVE' },
      }),
      apiCall('/accounting/account-mappings', {
        method: 'POST',
        token,
        body: {
          legalEntityId: entityAId,
          mappingKey: 'GENERAL_EXPENSE',
          accountId: raceAccId,
        },
      }),
    ]);

    // Invariant MUST hold: NEVER an active mapping pointing to an INACTIVE account!
    const invalidState = await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, (tx) =>
      tx
        .select({ id: accountMappings.id, status: chartOfAccounts.status })
        .from(accountMappings)
        .innerJoin(chartOfAccounts, eq(accountMappings.accountId, chartOfAccounts.id))
        .where(
          and(
            eq(accountMappings.tenantId, tenantId),
            eq(accountMappings.legalEntityId, entityAId),
            eq(accountMappings.accountId, raceAccId),
            eq(accountMappings.isActive, true)
          )
        )
    );
    for (const row of invalidState) {
      expect(row.status).toBe('ACTIVE');
    }
  }, 90000);

  it('3. Provisioning Concurrency, Idempotency & Rollback (via test spy — no prod test flags)', async () => {
    const dbService = new DatabaseService();
    await dbService.onModuleInit();
    const auditService = new AuditService(dbService);
    const coaProv = new CoaProvisioningService(auditService);
    const tenantSvc = new TenantService(dbService, auditService, coaProv);

    try {
      // 3.1 Create two fresh legal entities WITHOUT pre-provisioned COA (insert directly to test pure concurrent provisioning)
      let rawEntity1Id = '';
      let rawEntity2Id = '';
      await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, async (tx) => {
        const [e1] = await tx
          .insert(legalEntities)
          .values({
            tenantId,
            legalName: `P4A Conc Entity 1 ${uniqueSuffix}`,
            vatNumber: '310666777300003',
            functionalCurrency: 'SAR',
          })
          .returning();
        const [e2] = await tx
          .insert(legalEntities)
          .values({
            tenantId,
            legalName: `P4A Conc Entity 2 ${uniqueSuffix}`,
            vatNumber: '310666777400003',
            functionalCurrency: 'SAR',
          })
          .returning();
        rawEntity1Id = e1!.id;
        rawEntity2Id = e2!.id;
      });

      // 3.2 Run 5x CONCURRENT provisioning on rawEntity1Id + 2x on rawEntity2Id simultaneously
      const calls = [
        ...Array.from({ length: 5 }, () =>
          withTenantContext({ tenantId, userId, scopes: ['*'] } as any, (tx) =>
            coaProv.provisionLegalEntityDefaultsInTx(tx, {
              tenantId,
              legalEntityId: rawEntity1Id,
              actorId: userId,
              currency: 'SAR',
            })
          )
        ),
        ...Array.from({ length: 2 }, () =>
          withTenantContext({ tenantId, userId, scopes: ['*'] } as any, (tx) =>
            coaProv.provisionLegalEntityDefaultsInTx(tx, {
              tenantId,
              legalEntityId: rawEntity2Id,
              actorId: userId,
              currency: 'SAR',
            })
          )
        ),
      ];
      const results = await Promise.all(calls);
      const e1Results = results.slice(0, 5);
      const e2Results = results.slice(5, 7);

      // Exact deterministic totals: exactly ONE call creates 47 accounts & 33 mappings; remaining 4 see 0 created & 47 existing!
      expect(e1Results.reduce((s, r) => s + r.accountsCreated, 0)).toBe(47);
      expect(e1Results.reduce((s, r) => s + r.mappingsCreated, 0)).toBe(33);
      expect(e1Results.reduce((s, r) => s + r.sequencesCreated, 0)).toBe(14);
      expect(e1Results.filter((r) => r.accountsCreated === 47).length).toBe(1);
      expect(e1Results.filter((r) => r.accountsCreated === 0 && r.accountsExisting === 47).length).toBe(4);

      expect(e2Results.reduce((s, r) => s + r.accountsCreated, 0)).toBe(47);
      expect(e2Results.reduce((s, r) => s + r.mappingsCreated, 0)).toBe(33);

      // 3.3 Idempotent re-execution
      const idempRes = await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, (tx) =>
        coaProv.provisionLegalEntityDefaultsInTx(tx, {
          tenantId,
          legalEntityId: rawEntity1Id,
          actorId: userId,
          currency: 'SAR',
        })
      );
      expect(idempRes).toEqual({
        accountsCreated: 0,
        accountsExisting: 47,
        mappingsCreated: 0,
        mappingsExisting: 33,
        sequencesCreated: 0,
      });

      // 3.4 Rollback on failure using Vitest spy (no production test flag!)
      const failVat = '310666777900003';
      const spy = vi.spyOn(auditService, 'log').mockRejectedValueOnce(new Error('SIMULATED_TX_FAILURE'));
      await expect(
        tenantSvc.createLegalEntity(
          { tenantId, userId, scopes: ['*'] } as any,
          {
            legalName: `P4A Rollback Entity ${uniqueSuffix}`,
            vatNumber: failVat,
            functionalCurrency: 'SAR',
            timezone: 'Asia/Riyadh',
          } as any
        )
      ).rejects.toThrow('SIMULATED_TX_FAILURE');
      spy.mockRestore();

      // Verify ZERO orphan legal_entities row persisted
      const orphans = await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, (tx) =>
        tx
          .select({ id: legalEntities.id })
          .from(legalEntities)
          .where(and(eq(legalEntities.tenantId, tenantId), eq(legalEntities.vatNumber, failVat)))
      );
      expect(orphans.length).toBe(0);
    } finally {
      await dbService.onModuleDestroy();
    }
  }, 90000);

  it('4. Accounting Regression: Income Statement accurately separates COGS (511000) from Operating Expenses and computes Gross Profit & Net Profit', async () => {
    const accountsB = await withTenantContext({ tenantId, userId, scopes: ['*'] } as any, (tx) =>
      tx
        .select()
        .from(chartOfAccounts)
        .where(and(eq(chartOfAccounts.tenantId, tenantId), eq(chartOfAccounts.legalEntityId, entityBId)))
    );
    const byCodeB = new Map(accountsB.map((a) => [a.accountCode, a]));
    const cashB = byCodeB.get('111100')!;
    const salesB = byCodeB.get('411000')!;
    const cogsB = byCodeB.get('511000')!;
    const invB = byCodeB.get('112000')!;
    const gwFeeB = byCodeB.get('512100')!; // Operating expense (still ACTIVE)

    // Post Sales = 1000, COGS = 400, Operating Expense = 250
    const jeRes = await apiCall('/accounting/journal-entries', {
      method: 'POST',
      token,
      headers: { 'Idempotency-Key': `p4a-is-${uniqueSuffix}` },
      body: {
        legalEntityId: entityBId,
        journalNumber: 'AUTO',
        journalType: 'GENERAL',
        description: 'اختبار قائمة الدخل ومجمل الربح',
        lines: [
          { accountId: cashB.id, debit: '750.0000', credit: '0.0000' },
          { accountId: cogsB.id, debit: '400.0000', credit: '0.0000' },
          { accountId: gwFeeB.id, debit: '250.0000', credit: '0.0000' },
          { accountId: salesB.id, debit: '0.0000', credit: '1000.0000' },
          { accountId: invB.id, debit: '0.0000', credit: '400.0000' },
        ],
      },
    });
    expect(jeRes.status, JSON.stringify(jeRes.body)).toBe(201);

    const isRes = await apiCall(`/accounting/reports/income-statement?legalEntityId=${entityBId}`, {
      token,
    });
    expect(isRes.status, JSON.stringify(isRes.body)).toBe(200);
    const pnl = isRes.body.data;
    expect(pnl.totalRevenue).toBe('1000.0000');
    expect(pnl.totalCogs).toBe('400.0000');
    expect(pnl.grossProfit).toBe('600.0000'); // 1000 - 400
    expect(pnl.totalExpense).toBe('250.0000'); // Excludes COGS!
    expect(pnl.operatingIncome).toBe('350.0000'); // 600 - 250
    expect(pnl.netProfit).toBe('350.0000');
  }, 60000);
});
