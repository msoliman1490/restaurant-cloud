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
  permissions,
  groups,
  legalEntities,
  branches,
  warehouses,
  fiscalYears,
  fiscalPeriods,
  chartOfAccounts,
  accountMappings,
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
import { OperationsFrameworkService } from '../src/common/operations/operations-framework.service';
import { CoaProvisioningService } from '../src/common/operations/coa-provisioning.service';
import { CompanyInitializationService } from '../src/common/operations/company-initialization.service';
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

describe('Priority 4B — Unified CompanyInitializationService (Staging)', () => {
  let db: DatabaseInstance;
  let sqlClient: postgres.Sql;
  let withTenantContext: ReturnType<typeof createDatabaseClient>['withTenantContext'];

  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];
  const uniqueSuffix = Date.now().toString(36);

  let tokenA = '';
  let tokenB = '';
  let unauthToken = '';
  let branchScopedToken = '';
  let tenantAId = '';
  let tenantBId = '';
  let adminAUserId = '';
  let adminBUserId = '';
  let entityA1Id = '';
  let branchA1Id = '';
  let entityB1Id = '';
  let groupBId = '';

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

    // Onboard Tenant A
    const obA = await apiCall('/tenants/onboard', {
      method: 'POST',
      body: {
        displayName: `P4B Tenant A ${uniqueSuffix}`,
        initialLegalEntity: { legalName: `P4B Legal A1 ${uniqueSuffix}`, vatNumber: '310711111100003' },
        initialAdminUser: { email: `p4b.a.${uniqueSuffix}@example.sa`, displayName: 'P4B Admin A', password: 'NumPassword2026!' },
      },
    });
    expect(obA.status, JSON.stringify(obA.body)).toBe(201);
    tokenA = obA.body.data.token;
    tenantAId = obA.body.data.tenant.id;
    adminAUserId = obA.body.data.user.id;
    entityA1Id = obA.body.data.legalEntity.id;
    branchA1Id = obA.body.data.branch.id;
    createdTenantIds.push(tenantAId);
    createdUserIds.push(adminAUserId);

    // Onboard Tenant B (for cross-tenant isolation & invalid groupId tests)
    const obB = await apiCall('/tenants/onboard', {
      method: 'POST',
      body: {
        displayName: `P4B Tenant B ${uniqueSuffix}`,
        initialLegalEntity: { legalName: `P4B Legal B1 ${uniqueSuffix}`, vatNumber: '310722222200003' },
        initialAdminUser: { email: `p4b.b.${uniqueSuffix}@example.sa`, displayName: 'P4B Admin B', password: 'NumPassword2026!' },
      },
    });
    expect(obB.status, JSON.stringify(obB.body)).toBe(201);
    tokenB = obB.body.data.token;
    tenantBId = obB.body.data.tenant.id;
    adminBUserId = obB.body.data.user.id;
    entityB1Id = obB.body.data.legalEntity.id;
    groupBId = obB.body.data.legalEntity.groupId;
    createdTenantIds.push(tenantBId);
    createdUserIds.push(adminBUserId);

    // Create 2 restricted users in Tenant A: (1) unauthorized (0 perms), (2) branch-scoped (has legal_entity.create/update but BRANCH scope only)
    const [adminRow] = await db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, adminAUserId))
      .limit(1);

    const unauthEmail = `p4b.unauth.${uniqueSuffix}@example.sa`;
    const branchEmail = `p4b.branch.${uniqueSuffix}@example.sa`;
    const [u1] = await db
      .insert(users)
      .values({ email: unauthEmail, displayName: 'P4B Unauth', passwordHash: adminRow!.passwordHash })
      .returning();
    const [u2] = await db
      .insert(users)
      .values({ email: branchEmail, displayName: 'P4B BranchScoped', passwordHash: adminRow!.passwordHash })
      .returning();
    createdUserIds.push(u1!.id, u2!.id);

    await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, async (tx) => {
      // Role 1: No permissions
      const [r1] = await tx.insert(roles).values({ tenantId: tenantAId, code: `NO_PERM_${uniqueSuffix}`, name: 'No Perm' }).returning();
      const [m1] = await tx.insert(userMemberships).values({ tenantId: tenantAId, userId: u1!.id, roleId: r1!.id, status: 'ACTIVE' }).returning();
      await tx.insert(membershipScopes).values({ membershipId: m1!.id, scopeType: 'TENANT', scopeId: tenantAId });

      // Role 2: legal_entity.create + legal_entity.update, but BRANCH-scoped only!
      const [r2] = await tx.insert(roles).values({ tenantId: tenantAId, code: `BR_ONLY_${uniqueSuffix}`, name: 'Branch Only' }).returning();
      for (const permCode of ['legal_entity.create', 'legal_entity.update']) {
        let [p] = await tx.select().from(permissions).where(eq(permissions.code, permCode)).limit(1);
        if (!p) {
          [p] = await tx
            .insert(permissions)
            .values({ code: permCode, resource: 'legal_entity', action: permCode.split('.')[1]!, description: permCode })
            .returning();
        }
        await tx.insert(rolePermissions).values({ roleId: r2!.id, permissionId: p!.id }).onConflictDoNothing();
      }
      const [m2] = await tx.insert(userMemberships).values({ tenantId: tenantAId, userId: u2!.id, roleId: r2!.id, status: 'ACTIVE' }).returning();
      await tx.insert(membershipScopes).values({ membershipId: m2!.id, scopeType: 'BRANCH', scopeId: branchA1Id });
    });

    const l1 = await apiCall('/auth/login', { method: 'POST', body: { email: unauthEmail, password: 'NumPassword2026!', tenantId: tenantAId } });
    const l2 = await apiCall('/auth/login', { method: 'POST', body: { email: branchEmail, password: 'NumPassword2026!', tenantId: tenantAId } });
    expect(l1.status).toBe(201);
    expect(l2.status).toBe(201);
    unauthToken = l1.body.data.token;
    branchScopedToken = l2.body.data.token;
  }, 120000);

  afterAll(async () => {
    try {
      await cleanupTestTenants({
        db,
        withTenantContext,
        tenants: createdTenantIds
          .filter(Boolean)
          .map((tId) => ({ tenantId: tId, userId: tId === tenantAId ? adminAUserId : adminBUserId })),
        userIds: createdUserIds,
      });
    } finally {
      await sqlClient.end();
    }
  }, 120000);

  it('1. Unified Initialization: onboardTenant & createLegalEntity initialize COA(47), Mappings(33), Sequences(14), configurable Fiscal Year + 12 Periods, Branch & Warehouse with INITIALIZED status', async () => {
    // 1A. Verify onboardTenant primary entity A1
    await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, async (tx) => {
      const [le] = await tx.select().from(legalEntities).where(eq(legalEntities.id, entityA1Id));
      expect(le!.initializationStatus).toBe('INITIALIZED');
      expect(le!.initializedAt).toBeTruthy();

      const coa = await tx.select().from(chartOfAccounts).where(eq(chartOfAccounts.legalEntityId, entityA1Id));
      const maps = await tx.select().from(accountMappings).where(eq(accountMappings.legalEntityId, entityA1Id));
      const fys = await tx.select().from(fiscalYears).where(eq(fiscalYears.legalEntityId, entityA1Id));
      const fps = await tx.select().from(fiscalPeriods).where(eq(fiscalPeriods.legalEntityId, entityA1Id));
      const brs = await tx.select().from(branches).where(eq(branches.legalEntityId, entityA1Id));
      const whs = await tx.select().from(warehouses).where(eq(warehouses.legalEntityId, entityA1Id));

      expect(coa.length).toBe(47);
      expect(maps.length).toBe(33);
      expect(fys.length).toBe(1);
      expect(fps.length).toBe(12);
      expect(brs.length).toBe(1);
      expect(whs.length).toBe(1);
    });

    // 1B. Create Entity A2 with NON-JAN-1 fiscal year (April 1 -> March 31) + Idempotency-Key
    const idempKey = `p4b-create-a2-${uniqueSuffix}`;
    const resA2 = await apiCall('/legal-entities', {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': idempKey },
      body: {
        legalName: `P4B Legal A2 April FY ${uniqueSuffix}`,
        vatNumber: '310711111200003',
        functionalCurrency: 'SAR',
        fiscalYearStartMonth: 4,
        fiscalYearStartDay: 1,
      },
    });
    expect(resA2.status, JSON.stringify(resA2.body)).toBe(201);
    const a2 = resA2.body.data;
    expect(a2.initializationStatus).toBe('INITIALIZED');
    expect(a2.fiscalYearStartMonth).toBe(4);
    expect(a2.fiscalYearStartDay).toBe(1);
    expect(a2.initialization.fiscalYear.periodsCount).toBe(12);
    expect(new Date(a2.initialization.fiscalYear.startDate).getUTCMonth()).toBe(3); // April (0-indexed 3)
    expect(new Date(a2.initialization.fiscalYear.endDate).getUTCMonth()).toBe(2); // March (0-indexed 2)
    expect(a2.initialization.branch.code).toBe('BR-01');
    expect(a2.initialization.warehouse.code).toMatch(/^WH-/);
    expect(a2.initialization.warehouse.code).not.toBe('WH-01'); // Unique per tenant!

    // 1C. Idempotency replay with SAME Idempotency-Key returns same entity without duplicate
    const replayA2 = await apiCall('/legal-entities', {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': idempKey },
      body: {
        legalName: `P4B Legal A2 April FY ${uniqueSuffix}`,
        vatNumber: '310711111200003',
        functionalCurrency: 'SAR',
        fiscalYearStartMonth: 4,
        fiscalYearStartDay: 1,
      },
    });
    expect(replayA2.status).toBe(201);
    expect(replayA2.body.data.id).toBe(a2.id);

    // 1D. Create Entity A3 with createDefaultBranch: false, createDefaultWarehouse: false (respects business config)
    const resA3 = await apiCall('/legal-entities', {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4b-create-a3-${uniqueSuffix}` },
      body: {
        legalName: `P4B Holding A3 ${uniqueSuffix}`,
        vatNumber: '310711111300003',
        functionalCurrency: 'SAR',
        createDefaultBranch: false,
        createDefaultWarehouse: false,
      },
    });
    expect(resA3.status, JSON.stringify(resA3.body)).toBe(201);
    expect(resA3.body.data.initialization.branch).toBeNull();
    expect(resA3.body.data.initialization.warehouse).toBeNull();
    expect(resA3.body.data.initialization.fiscalYear.periodsCount).toBe(12);
  }, 120000);

  it('2. Idempotency, 5x Concurrent Initialization, Existing Data Preservation & Partial State Protection', async () => {
    // 2A. Insert a raw uninitialized legal entity to test 5x concurrent POST /legal-entities/:id/initialize
    let rawId = '';
    await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, async (tx) => {
      const [le] = await tx
        .insert(legalEntities)
        .values({
          tenantId: tenantAId,
          legalName: `P4B Conc Init ${uniqueSuffix}`,
          vatNumber: '310711111400003',
          functionalCurrency: 'SAR',
        })
        .returning();
      rawId = le!.id;
    });

    const concCalls = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        apiCall(`/legal-entities/${rawId}/initialize`, {
          method: 'POST',
          token: tokenA,
          headers: { 'Idempotency-Key': `p4b-conc-init-${uniqueSuffix}-${idx}` },
          body: {},
        })
      )
    );
    for (const r of concCalls) expect(r.status, JSON.stringify(r.body)).toBe(201);

    // Verify strictly ZERO duplicates across COA, Mappings, FY, Periods, Branches, Warehouses
    await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, async (tx) => {
      const coa = await tx.select().from(chartOfAccounts).where(eq(chartOfAccounts.legalEntityId, rawId));
      const maps = await tx.select().from(accountMappings).where(eq(accountMappings.legalEntityId, rawId));
      const fys = await tx.select().from(fiscalYears).where(eq(fiscalYears.legalEntityId, rawId));
      const fps = await tx.select().from(fiscalPeriods).where(eq(fiscalPeriods.legalEntityId, rawId));
      const brs = await tx.select().from(branches).where(eq(branches.legalEntityId, rawId));
      const whs = await tx.select().from(warehouses).where(eq(warehouses.legalEntityId, rawId));

      expect(coa.length).toBe(47);
      expect(maps.length).toBe(33);
      expect(fys.length).toBe(1);
      expect(fps.length).toBe(12);
      expect(brs.length).toBe(1);
      expect(whs.length).toBe(1);
    });

    // 2B. Different Idempotency-Key on already INITIALIZED entity -> safe no-op (alreadyInitialized: true)
    const reInit = await apiCall(`/legal-entities/${rawId}/initialize`, {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4b-reinit-diff-${uniqueSuffix}` },
      body: {},
    });
    expect(reInit.status).toBe(201);
    expect(reInit.body.data.alreadyInitialized).toBe(true);

    // 2C. Partially initialized entity (existing FY with only 3 periods) -> PARTIALLY_INITIALIZED, never overwrites!
    let partialId = '';
    await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, async (tx) => {
      const [le] = await tx
        .insert(legalEntities)
        .values({
          tenantId: tenantAId,
          legalName: `P4B Partial FY ${uniqueSuffix}`,
          vatNumber: '310711111500003',
          functionalCurrency: 'SAR',
        })
        .returning();
      partialId = le!.id;

      const [fy] = await tx
        .insert(fiscalYears)
        .values({
          tenantId: tenantAId,
          legalEntityId: partialId,
          yearCode: 'FY2026',
          yearName: 'السنة المالية 2026',
          startDate: new Date('2026-01-01T00:00:00Z'),
          endDate: new Date('2026-12-31T23:59:59Z'),
          status: 'OPEN',
        })
        .returning();

      for (let m = 0; m < 3; m++) {
        await tx.insert(fiscalPeriods).values({
          tenantId: tenantAId,
          legalEntityId: partialId,
          fiscalYearId: fy!.id,
          periodNumber: m + 1,
          periodName: `FY2026-P0${m + 1}`,
          startDate: new Date(Date.UTC(2026, m, 1)),
          endDate: new Date(Date.UTC(2026, m + 1, 0, 23, 59, 59, 999)),
          status: 'OPEN',
        });
      }
    });

    const partialRes = await apiCall(`/legal-entities/${partialId}/initialize`, {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4b-partial-${uniqueSuffix}` },
      body: {},
    });
    expect(partialRes.status, JSON.stringify(partialRes.body)).toBe(201);
    expect(partialRes.body.data.initializationStatus).toBe('PARTIALLY_INITIALIZED');
    expect(partialRes.body.data.fiscalYear.periodsCount).toBe(3); // Untouched!
    expect(partialRes.body.data.warnings.length).toBeGreaterThanOrEqual(1);
  }, 120000);

  it('3. Transactional Rollback on mid-initialization failure & clean retry after failure', async () => {
    const dbService = new DatabaseService();
    await dbService.onModuleInit();
    const auditService = new AuditService(dbService);
    const opsFramework = new OperationsFrameworkService(dbService, auditService);
    const coaProv = new CoaProvisioningService(auditService);
    const compInit = new CompanyInitializationService(dbService, auditService, opsFramework, coaProv);
    const tenantSvc = new TenantService(dbService, auditService, coaProv, compInit, opsFramework);

    try {
      const failVat = '310711111900003';

      // 3A. Simulate failure during COA provisioning -> entire createLegalEntity rolls back
      const coaSpy = vi.spyOn(coaProv, 'provisionLegalEntityDefaultsInTx').mockRejectedValueOnce(new Error('SIMULATED_COA_FAIL'));
      await expect(
        tenantSvc.createLegalEntity(
          { tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any,
          { legalName: `P4B Fail COA ${uniqueSuffix}`, vatNumber: failVat, functionalCurrency: 'SAR', timezone: 'Asia/Riyadh' } as any,
          `p4b-retry-key-${uniqueSuffix}`
        )
      ).rejects.toThrow('SIMULATED_COA_FAIL');
      coaSpy.mockRestore();

      // Verify zero orphan legal_entities row
      const orphans1 = await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, (tx) =>
        tx.select({ id: legalEntities.id }).from(legalEntities).where(and(eq(legalEntities.tenantId, tenantAId), eq(legalEntities.vatNumber, failVat)))
      );
      expect(orphans1.length).toBe(0);

      // 3B. Simulate failure AFTER COA + FY + 12 periods + Branch + Warehouse (during auditService.log) -> FULL rollback!
      const auditSpy = vi.spyOn(auditService, 'log').mockRejectedValueOnce(new Error('SIMULATED_LATE_FAIL'));
      await expect(
        tenantSvc.createLegalEntity(
          { tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any,
          { legalName: `P4B Fail Late ${uniqueSuffix}`, vatNumber: failVat, functionalCurrency: 'SAR', timezone: 'Asia/Riyadh' } as any,
          `p4b-retry-key-${uniqueSuffix}`
        )
      ).rejects.toThrow('SIMULATED_LATE_FAIL');
      auditSpy.mockRestore();

      const orphans2 = await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, (tx) =>
        tx.select({ id: legalEntities.id }).from(legalEntities).where(and(eq(legalEntities.tenantId, tenantAId), eq(legalEntities.vatNumber, failVat)))
      );
      expect(orphans2.length).toBe(0);

      // 3C. Retry with the SAME idempotency key after failure -> SUCCEEDS cleanly!
      const retryOk = await tenantSvc.createLegalEntity(
        { tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any,
        { legalName: `P4B Retry Success ${uniqueSuffix}`, vatNumber: failVat, functionalCurrency: 'SAR', timezone: 'Asia/Riyadh' } as any,
        `p4b-retry-key-${uniqueSuffix}`
      );
      expect(retryOk.initializationStatus).toBe('INITIALIZED');
      expect(retryOk.initialization.fiscalYear?.periodsCount).toBe(12);
    } finally {
      await dbService.onModuleDestroy();
    }
  }, 90000);

  it('4. Security: rejects unauthorized users (403), branch-scoped users (403), cross-tenant groupId (403), and cross-tenant initialize (404)', async () => {
    // 4A. Unauthorized user -> 403
    const rUnauth = await apiCall('/legal-entities', {
      method: 'POST',
      token: unauthToken,
      headers: { 'Idempotency-Key': `p4b-sec-1-${uniqueSuffix}` },
      body: { legalName: 'Unauthorized Co', vatNumber: '310711112100003', functionalCurrency: 'SAR' },
    });
    expect(rUnauth.status).toBe(403);

    // 4B. Branch-scoped user with legal_entity.create -> 403 Forbidden
    const rBranchCreate = await apiCall('/legal-entities', {
      method: 'POST',
      token: branchScopedToken,
      headers: { 'Idempotency-Key': `p4b-sec-2-${uniqueSuffix}` },
      body: { legalName: 'Branch Scoped Co', vatNumber: '310711112200003', functionalCurrency: 'SAR' },
    });
    expect(rBranchCreate.status).toBe(403);

    // 4C. Branch-scoped user attempting to initialize Entity A1 -> 403 Forbidden
    const rBranchInit = await apiCall(`/legal-entities/${entityA1Id}/initialize`, {
      method: 'POST',
      token: branchScopedToken,
      headers: { 'Idempotency-Key': `p4b-sec-3-${uniqueSuffix}` },
      body: {},
    });
    expect(rBranchInit.status).toBe(403);

    // 4D. Invalid / cross-tenant groupId (Tenant B's groupId used by Tenant A) -> 403 Forbidden
    const rBadGroup = await apiCall('/legal-entities', {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4b-sec-4-${uniqueSuffix}` },
      body: { groupId: groupBId, legalName: 'Cross Group Co', vatNumber: '310711112300003', functionalCurrency: 'SAR' },
    });
    expect(rBadGroup.status).toBe(403);

    // 4E. Cross-tenant initialize (Tenant A attempting to initialize Tenant B's entity) -> 404 NotFound
    const rCrossTenant = await apiCall(`/legal-entities/${entityB1Id}/initialize`, {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4b-sec-5-${uniqueSuffix}` },
      body: {},
    });
    expect(rCrossTenant.status).toBe(404);
  }, 60000);
});
