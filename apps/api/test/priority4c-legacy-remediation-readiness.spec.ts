import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import {
  createDatabaseClient,
  tenants,
  groups,
  legalEntities,
  chartOfAccounts,
  accountMappings,
  fiscalYears,
  fiscalPeriods,
  branches,
  warehouses,
  documentSequences,
  documentNumberAllocations,
  idempotencyKeys,
  auditLogs,
  onboardingProgress,
  pdplConsents,
  tenantIndustryPacks,
  tenantSubscriptions,
  users,
  roles,
  permissions,
  rolePermissions,
  userMemberships,
  membershipScopes,
  companyRemediationLogs,
} from '@restaurant-cloud/database';
import { and, eq, inArray } from 'drizzle-orm';
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseService } from '../src/database/database.service';
import { AuditService } from '../src/modules/audit/audit.service';
import { OperationsFrameworkService } from '../src/common/operations/operations-framework.service';
import { CoaProvisioningService } from '../src/common/operations/coa-provisioning.service';
import { CompanyInitializationService } from '../src/common/operations/company-initialization.service';
import { CompanyReadinessService } from '../src/modules/company-readiness/company-readiness.service';
import { CompanyRemediationService } from '../src/modules/company-readiness/company-remediation.service';
import { RemediationActionType } from '@restaurant-cloud/domain-kernel';
import { cleanupTestTenants } from './helpers/cleanup-test-tenant';

const API_URL = process.env.API_URL || 'http://127.0.0.1:4000/api/v1';

function loadDbUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const envPath = path.resolve(__dirname, '../../../.env');
  if (!fs.existsSync(envPath)) throw new Error('.env file not found');
  const content = fs.readFileSync(envPath, 'utf8');
  const match = content.match(/^DATABASE_URL=(.+)$/m);
  if (!match) throw new Error('DATABASE_URL not found');
  return match[1]!.trim().replace(/^["']|["']$/g, '');
}

async function apiCall(
  endpoint: string,
  options: { method?: string; token?: string; body?: any; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  const res = await fetch(`${API_URL}${endpoint}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json };
}

describe('Priority 4C — Company Readiness & Controlled Legacy Remediation (Staging)', () => {
  const uniqueSuffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  let db: ReturnType<typeof createDatabaseClient>['db'];
  let sqlClient: ReturnType<typeof createDatabaseClient>['sqlClient'];
  let withTenantContext: ReturnType<typeof createDatabaseClient>['withTenantContext'];
  const createdUserIds: string[] = [];

  let tokenA = '';
  let tenantAId = '';
  let adminAUserId = '';
  let readyEntityId = '';
  let branchA1Id = '';

  let tenantBId = '';
  let adminBUserId = '';
  let entityB1Id = '';

  let unauthToken = '';
  let branchScopedToken = '';

  beforeAll(async () => {
    const client = createDatabaseClient({ connectionString: loadDbUrl() });
    db = client.db;
    sqlClient = client.sqlClient;
    withTenantContext = client.withTenantContext;

    // 1. Onboard Tenant A (readyEntityId starts fully READY)
    const obA = await apiCall('/tenants/onboard', {
      method: 'POST',
      body: {
        displayName: `P4C Tenant A ${uniqueSuffix}`,
        initialLegalEntity: {
          legalName: `P4C Ready Co ${uniqueSuffix}`,
          vatNumber: '310811111100003',
        },
        initialAdminUser: {
          email: `p4c.a.${uniqueSuffix}@example.sa`,
          displayName: 'P4C Admin A',
          password: 'NumPassword2026!',
        },
      },
    });
    expect(obA.status, JSON.stringify(obA.body)).toBe(201);
    tokenA = obA.body.data.token;
    tenantAId = obA.body.data.tenant.id;
    adminAUserId = obA.body.data.user.id;
    readyEntityId = obA.body.data.legalEntity.id;
    branchA1Id = obA.body.data.branch.id;

    // 2. Onboard Tenant B for cross-tenant isolation tests
    const obB = await apiCall('/tenants/onboard', {
      method: 'POST',
      body: {
        displayName: `P4C Tenant B ${uniqueSuffix}`,
        initialLegalEntity: {
          legalName: `P4C Tenant B Co ${uniqueSuffix}`,
          vatNumber: '310822222200003',
        },
        initialAdminUser: {
          email: `p4c.b.${uniqueSuffix}@example.sa`,
          displayName: 'P4C Admin B',
          password: 'NumPassword2026!',
        },
      },
    });
    expect(obB.status, JSON.stringify(obB.body)).toBe(201);
    tenantBId = obB.body.data.tenant.id;
    adminBUserId = obB.body.data.user.id;
    entityB1Id = obB.body.data.legalEntity.id;
    createdUserIds.push(adminAUserId, adminBUserId);

    // 3. Create restricted users in Tenant A: (a) unauthorized (0 perms), (b) branch-scoped WITH all 4 company.* perms
    const [adminRow] = await db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, adminAUserId))
      .limit(1);

    const unauthEmail = `p4c.unauth.${uniqueSuffix}@example.sa`;
    const branchEmail = `p4c.branch.${uniqueSuffix}@example.sa`;
    const [u1] = await db
      .insert(users)
      .values({ email: unauthEmail, displayName: 'P4C Unauth', passwordHash: adminRow!.passwordHash })
      .returning();
    const [u2] = await db
      .insert(users)
      .values({ email: branchEmail, displayName: 'P4C BranchScoped', passwordHash: adminRow!.passwordHash })
      .returning();
    createdUserIds.push(u1!.id, u2!.id);

    await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, async (tx) => {
      const [r1] = await tx
        .insert(roles)
        .values({ tenantId: tenantAId, code: `P4C_NONE_${uniqueSuffix}`, name: 'No Perms' })
        .returning();
      const [m1] = await tx
        .insert(userMemberships)
        .values({ tenantId: tenantAId, userId: u1!.id, roleId: r1!.id, status: 'ACTIVE' })
        .returning();
      await tx.insert(membershipScopes).values({ membershipId: m1!.id, scopeType: 'TENANT', scopeId: tenantAId });

      const [r2] = await tx
        .insert(roles)
        .values({ tenantId: tenantAId, code: `P4C_BR_${uniqueSuffix}`, name: 'Branch Remediation Attempt' })
        .returning();
      for (const code of [
        'company.readiness.view',
        'company.remediation.preview',
        'company.remediation.execute',
        'company.remediation.history.view',
      ]) {
        const [p] = await tx.select().from(permissions).where(eq(permissions.code, code)).limit(1);
        expect(p, `Permission ${code} must be seeded by Migration 0040`).toBeDefined();
        await tx.insert(rolePermissions).values({ roleId: r2!.id, permissionId: p!.id }).onConflictDoNothing();
      }
      const [m2] = await tx
        .insert(userMemberships)
        .values({ tenantId: tenantAId, userId: u2!.id, roleId: r2!.id, status: 'ACTIVE' })
        .returning();
      await tx.insert(membershipScopes).values({ membershipId: m2!.id, scopeType: 'BRANCH', scopeId: branchA1Id });
    });

    const l1 = await apiCall('/auth/login', {
      method: 'POST',
      body: { email: unauthEmail, password: 'NumPassword2026!', tenantId: tenantAId },
    });
    const l2 = await apiCall('/auth/login', {
      method: 'POST',
      body: { email: branchEmail, password: 'NumPassword2026!', tenantId: tenantAId },
    });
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
        tenants: [
          { tenantId: tenantAId, userId: adminAUserId },
          { tenantId: tenantBId, userId: adminBUserId },
        ].filter((t) => t.tenantId && t.userId),
        userIds: createdUserIds,
      });
    } finally {
      if (sqlClient) await sqlClient.end();
    }
  }, 60000);

  it('1. Readiness Engine evaluates READY, NOT_READY, READY_WITH_WARNINGS, REQUIRES_REVIEW & supports server-side filtering/pagination', async () => {
    // 1A. Ready entity -> READY
    const rReady = await apiCall(`/legal-entities/${readyEntityId}/readiness`, { token: tokenA });
    expect(rReady.status, JSON.stringify(rReady.body)).toBe(200);
    expect(rReady.body.data.readinessStatus).toBe('READY');
    expect(rReady.body.data.counts.critical).toBe(0);
    expect(rReady.body.data.details.accounting.coaCount).toBe(47);
    expect(rReady.body.data.details.security.rlsVerified).toBe(true);
    expect(rReady.body.data.details.security.forceRlsVerified).toBe(true);

    // 1B. Holding company (no default branch/warehouse) -> READY_WITH_WARNINGS
    const rHoldCreate = await apiCall('/legal-entities', {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4c-hold-${uniqueSuffix}` },
      body: {
        legalName: `P4C Holding ${uniqueSuffix}`,
        vatNumber: '310811111200003',
        functionalCurrency: 'SAR',
        createDefaultBranch: false,
        createDefaultWarehouse: false,
      },
    });
    expect(rHoldCreate.status, JSON.stringify(rHoldCreate.body)).toBe(201);
    const holdingId = rHoldCreate.body.data.id;

    const rHold = await apiCall(`/legal-entities/${holdingId}/readiness`, { token: tokenA });
    expect(rHold.status).toBe(200);
    expect(rHold.body.data.readinessStatus).toBe('READY_WITH_WARNINGS');
    expect(rHold.body.data.missingComponents).toContain('BRANCH');
    expect(rHold.body.data.missingComponents).toContain('WAREHOUSE');

    // 1C. Bare legacy-like test entity (0 COA, 0 mappings, 0 FY, 0 branch, 0 warehouse, 0 seq) -> NOT_READY
    let bareId = '';
    let partialFyId = '';
    await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, async (tx) => {
      const [le1] = await tx
        .insert(legalEntities)
        .values({
          tenantId: tenantAId,
          legalName: `P4C Bare LegacySim ${uniqueSuffix}`,
          vatNumber: '310811111300003',
          functionalCurrency: 'SAR',
        })
        .returning();
      bareId = le1!.id;

      const [le2] = await tx
        .insert(legalEntities)
        .values({
          tenantId: tenantAId,
          legalName: `P4C PartialFY ${uniqueSuffix}`,
          vatNumber: '310811111400003',
          functionalCurrency: 'SAR',
          initializationStatus: 'PARTIALLY_INITIALIZED',
        })
        .returning();
      partialFyId = le2!.id;
    });

    const rBare = await apiCall(`/legal-entities/${bareId}/readiness`, { token: tokenA });
    expect(rBare.status).toBe(200);
    expect(rBare.body.data.readinessStatus).toBe('NOT_READY');
    expect(rBare.body.data.missingComponents).toEqual(
      expect.arrayContaining(['COA', 'ACCOUNT_MAPPINGS', 'FISCAL_YEAR', 'BRANCH', 'WAREHOUSE', 'DOCUMENT_SEQUENCES']),
    );

    const rPartial = await apiCall(`/legal-entities/${partialFyId}/readiness`, { token: tokenA });
    expect(rPartial.status).toBe(200);
    expect(rPartial.body.data.readinessStatus).toBe('REQUIRES_REVIEW');

    // 1D. Tenant-wide Readiness List: summary, search, status filter, server-side pagination
    const rList = await apiCall('/legal-entities/readiness?page=1&pageSize=2', { token: tokenA });
    expect(rList.status, JSON.stringify(rList.body)).toBe(200);
    expect(rList.body.data.summary.totalLegalEntities).toBeGreaterThanOrEqual(4);
    expect(rList.body.data.summary.ready).toBeGreaterThanOrEqual(1);
    expect(rList.body.data.summary.readyWithWarnings).toBeGreaterThanOrEqual(1);
    expect(rList.body.data.summary.notReady).toBeGreaterThanOrEqual(1);
    expect(rList.body.data.summary.requiresReview).toBeGreaterThanOrEqual(1);
    expect(rList.body.data.items.length).toBe(2);
    expect(rList.body.data.pagination.totalPages).toBeGreaterThanOrEqual(2);

    const rFilter = await apiCall(
      `/legal-entities/readiness?readinessStatus=NOT_READY&search=${encodeURIComponent('Bare LegacySim')}`,
      { token: tokenA },
    );
    expect(rFilter.status).toBe(200);
    expect(rFilter.body.data.items.length).toBe(1);
    expect(rFilter.body.data.items[0].legalEntityId).toBe(bareId);
  }, 120000);

  it('2. Controlled Remediation Preview (zero writes), Stale Preview Rejection (409), Step-by-Step Execution & Immutable History', async () => {
    // Create dedicated bare test entity
    let targetId = '';
    await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, async (tx) => {
      const [le] = await tx
        .insert(legalEntities)
        .values({
          tenantId: tenantAId,
          legalName: `P4C Remediate Target ${uniqueSuffix}`,
          vatNumber: '310811111500003',
          functionalCurrency: 'SAR',
        })
        .returning();
      targetId = le!.id;
    });

    // 2A. Preview PROVISION_MISSING_COA -> ZERO writes
    const prev1 = await apiCall(`/legal-entities/${targetId}/remediation/preview`, {
      method: 'POST',
      token: tokenA,
      body: { actionType: RemediationActionType.PROVISION_MISSING_COA },
    });
    expect(prev1.status, JSON.stringify(prev1.body)).toBe(201);
    expect(prev1.body.data.canExecute).toBe(true);
    const staleHash = prev1.body.data.previewHash;
    expect(staleHash).toBeTruthy();

    // Verify ZERO DB writes during preview
    const afterPrevCoa = await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, (tx) =>
      tx.select({ id: chartOfAccounts.id }).from(chartOfAccounts).where(eq(chartOfAccounts.legalEntityId, targetId)),
    );
    expect(afterPrevCoa.length).toBe(0);

    // 2B. Mutate entity state between preview and execute -> STALE_PREVIEW (409)!
    await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, async (tx) => {
      await tx.insert(branches).values({
        tenantId: tenantAId,
        legalEntityId: targetId,
        code: 'BR-MUT',
        name: 'Concurrent Mutation Branch',
        businessType: 'RESTAURANT',
        timezone: 'Asia/Riyadh',
      });
    });

    const staleExec = await apiCall(`/legal-entities/${targetId}/remediation/execute`, {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4c-stale-${uniqueSuffix}` },
      body: {
        actionType: RemediationActionType.PROVISION_MISSING_COA,
        previewHash: staleHash,
        confirmed: true,
      },
    });
    expect(staleExec.status, JSON.stringify(staleExec.body)).toBe(409);

    // 2C. Fresh preview -> Execute PROVISION_MISSING_COA
    const prev2 = await apiCall(`/legal-entities/${targetId}/remediation/preview`, {
      method: 'POST',
      token: tokenA,
      body: { actionType: RemediationActionType.PROVISION_MISSING_COA },
    });
    expect(prev2.status).toBe(201);
    expect(prev2.body.data.previewHash).not.toBe(staleHash);

    const execCoa = await apiCall(`/legal-entities/${targetId}/remediation/execute`, {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4c-coa-${uniqueSuffix}` },
      body: {
        actionType: RemediationActionType.PROVISION_MISSING_COA,
        previewHash: prev2.body.data.previewHash,
        confirmed: true,
        reason: 'Controlled Staging test COA remediation',
      },
    });
    expect(execCoa.status, JSON.stringify(execCoa.body)).toBe(201);
    expect(execCoa.body.data.idempotentHit).toBe(false);
    expect(execCoa.body.data.appliedState.provisioning.accountsCreated).toBe(47);

    // 2D. Idempotency replay (identical payload + key) -> returns same remediationId, zero duplicate execution
    const execCoaReplay = await apiCall(`/legal-entities/${targetId}/remediation/execute`, {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4c-coa-${uniqueSuffix}` },
      body: {
        actionType: RemediationActionType.PROVISION_MISSING_COA,
        previewHash: prev2.body.data.previewHash,
        confirmed: true,
        reason: 'Controlled Staging test COA remediation',
      },
    });
    expect(execCoaReplay.status, JSON.stringify(execCoaReplay.body)).toBe(201);
    expect(execCoaReplay.body.data.remediationId).toBe(execCoa.body.data.remediationId);

    // 2E. Preview & Execute CREATE_FISCAL_YEAR and CREATE_DEFAULT_WAREHOUSE -> becomes READY!
    const prevFy = await apiCall(`/legal-entities/${targetId}/remediation/preview`, {
      method: 'POST',
      token: tokenA,
      body: { actionType: RemediationActionType.CREATE_FISCAL_YEAR },
    });
    expect(prevFy.status).toBe(201);
    expect(prevFy.body.data.canExecute).toBe(true);

    const execFy = await apiCall(`/legal-entities/${targetId}/remediation/execute`, {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4c-fy-${uniqueSuffix}` },
      body: {
        actionType: RemediationActionType.CREATE_FISCAL_YEAR,
        previewHash: prevFy.body.data.previewHash,
        confirmed: true,
      },
    });
    expect(execFy.status, JSON.stringify(execFy.body)).toBe(201);
    expect(execFy.body.data.appliedState.periodsCreated).toBe(12);

    const prevWh = await apiCall(`/legal-entities/${targetId}/remediation/preview`, {
      method: 'POST',
      token: tokenA,
      body: { actionType: RemediationActionType.CREATE_DEFAULT_WAREHOUSE },
    });
    expect(prevWh.status).toBe(201);
    expect(prevWh.body.data.canExecute).toBe(true);

    const execWh = await apiCall(`/legal-entities/${targetId}/remediation/execute`, {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4c-wh-${uniqueSuffix}` },
      body: {
        actionType: RemediationActionType.CREATE_DEFAULT_WAREHOUSE,
        previewHash: prevWh.body.data.previewHash,
        confirmed: true,
      },
    });
    expect(execWh.status, JSON.stringify(execWh.body)).toBe(201);
    expect(execWh.body.data.readinessAfter).toBe('READY');

    // 2F. Verify immutable remediation history
    const hist = await apiCall(`/legal-entities/${targetId}/remediation/history`, { token: tokenA });
    expect(hist.status).toBe(200);
    expect(hist.body.data.items.length).toBe(3);
  }, 150000);

  it('3. Invalid Account Mapping Remediation, Type Validation, Concurrency & Transactional Rollback on Failure', async () => {
    // Create a clean entity, then simulate legacy invalid mapping (inactive account) directly in DB
    const cr = await apiCall('/legal-entities', {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4c-map-entity-${uniqueSuffix}` },
      body: { legalName: `P4C Map Test ${uniqueSuffix}`, vatNumber: '310811111600003', functionalCurrency: 'SAR' },
    });
    expect(cr.status).toBe(201);
    const mapEntityId = cr.body.data.id;

    let badMappingId = '';
    let validAltAccountId = '';
    let wrongTypeAccountId = '';

    await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, async (tx) => {
      const [cashMap] = await tx
        .select()
        .from(accountMappings)
        .where(and(eq(accountMappings.legalEntityId, mapEntityId), eq(accountMappings.mappingKey, 'CASH_VAULT')))
        .limit(1);
      badMappingId = cashMap!.id;

      // Deactivate mapped account directly to simulate legacy corruption
      await tx
        .update(chartOfAccounts)
        .set({ status: 'INACTIVE' })
        .where(eq(chartOfAccounts.id, cashMap!.accountId));

      // Create a valid active postable ASSET/DEBIT replacement account
      const [altAcc] = await tx
        .insert(chartOfAccounts)
        .values({
          tenantId: tenantAId,
          legalEntityId: mapEntityId,
          accountCode: '111109',
          name: 'صندوق بديل معتمد',
          accountType: 'ASSET',
          normalBalance: 'DEBIT',
          level: 3,
          isPostable: true,
          status: 'ACTIVE',
          currency: 'SAR',
        })
        .returning();
      validAltAccountId = altAcc!.id;

      // Pick a REVENUE account (wrong type for CASH_VAULT)
      const [revAcc] = await tx
        .select()
        .from(chartOfAccounts)
        .where(and(eq(chartOfAccounts.legalEntityId, mapEntityId), eq(chartOfAccounts.accountCode, '411000')))
        .limit(1);
      wrongTypeAccountId = revAcc!.id;
    });

    // 3A. Readiness must detect invalid mapping
    const rBefore = await apiCall(`/legal-entities/${mapEntityId}/readiness`, { token: tokenA });
    expect(rBefore.status).toBe(200);
    expect(rBefore.body.data.details.accounting.invalidMappings.length).toBe(1);

    // 3B. Preview with WRONG accountType -> blocked (canExecute: false)
    const pWrong = await apiCall(`/legal-entities/${mapEntityId}/remediation/preview`, {
      method: 'POST',
      token: tokenA,
      body: {
        actionType: RemediationActionType.REMAP_INVALID_MAPPING,
        mappingId: badMappingId,
        targetAccountId: wrongTypeAccountId,
      },
    });
    expect(pWrong.status).toBe(201);
    expect(pWrong.body.data.canExecute).toBe(false);
    expect(pWrong.body.data.requiresReview).toBe(true);

    // 3C. Preview & Execute with VALID replacement account -> READY!
    const pGood = await apiCall(`/legal-entities/${mapEntityId}/remediation/preview`, {
      method: 'POST',
      token: tokenA,
      body: {
        actionType: RemediationActionType.REMAP_INVALID_MAPPING,
        mappingId: badMappingId,
        targetAccountId: validAltAccountId,
      },
    });
    expect(pGood.status).toBe(201);
    expect(pGood.body.data.canExecute).toBe(true);

    const execRemap = await apiCall(`/legal-entities/${mapEntityId}/remediation/execute`, {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4c-remap-${uniqueSuffix}` },
      body: {
        actionType: RemediationActionType.REMAP_INVALID_MAPPING,
        mappingId: badMappingId,
        targetAccountId: validAltAccountId,
        previewHash: pGood.body.data.previewHash,
        confirmed: true,
      },
    });
    expect(execRemap.status, JSON.stringify(execRemap.body)).toBe(201);
    expect(execRemap.body.data.readinessAfter).toBe('READY');
    expect(execRemap.body.data.appliedState.newAccountId).toBe(validAltAccountId);

    // 3D. Transactional Rollback via Vitest spy on auditService.log
    const dbService = new DatabaseService();
    await dbService.onModuleInit();
    const auditService = new AuditService(dbService);
    const opsFramework = new OperationsFrameworkService(dbService, auditService);
    const coaProv = new CoaProvisioningService(auditService);
    const compInit = new CompanyInitializationService(dbService, auditService, opsFramework, coaProv);
    const readinessSvc = new CompanyReadinessService(dbService, compInit);
    const remedSvc = new CompanyRemediationService(dbService, auditService, readinessSvc, coaProv, compInit);

    try {
      let rbEntityId = '';
      await withTenantContext({ tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any, async (tx) => {
        const [le] = await tx
          .insert(legalEntities)
          .values({
            tenantId: tenantAId,
            legalName: `P4C Rollback ${uniqueSuffix}`,
            vatNumber: '310811111700003',
            functionalCurrency: 'SAR',
          })
          .returning();
        rbEntityId = le!.id;
      });

      const ctx = { tenantId: tenantAId, userId: adminAUserId, scopes: ['*'] } as any;
      const prevRb = await remedSvc.previewRemediation(ctx, rbEntityId, {
        actionType: RemediationActionType.CREATE_DEFAULT_BRANCH,
      });

      const spy = vi.spyOn(auditService, 'log').mockRejectedValueOnce(new Error('SIMULATED_REMED_FAIL'));
      await expect(
        remedSvc.executeRemediation(ctx, rbEntityId, {
          actionType: RemediationActionType.CREATE_DEFAULT_BRANCH,
          previewHash: prevRb.previewHash,
          confirmed: true,
          idempotencyKey: `p4c-rb-${uniqueSuffix}`,
        }),
      ).rejects.toThrow('SIMULATED_REMED_FAIL');
      spy.mockRestore();

      // Verify zero orphan branches & zero remediation logs persisted
      const [brAfterFail, logsAfterFail] = await withTenantContext(ctx, async (tx) =>
        Promise.all([
          tx.select().from(branches).where(eq(branches.legalEntityId, rbEntityId)),
          tx.select().from(companyRemediationLogs).where(eq(companyRemediationLogs.legalEntityId, rbEntityId)),
        ]),
      );
      expect(brAfterFail.length).toBe(0);
      expect(logsAfterFail.length).toBe(0);

      // Retry with SAME idempotency key succeeds cleanly!
      const retryOk = await remedSvc.executeRemediation(ctx, rbEntityId, {
        actionType: RemediationActionType.CREATE_DEFAULT_BRANCH,
        previewHash: prevRb.previewHash,
        confirmed: true,
        idempotencyKey: `p4c-rb-${uniqueSuffix}`,
      });
      expect(retryOk.status).toBe('EXECUTED');

      // 3E. Real Concurrent Remediation Execution (3x parallel HTTP requests with same previewHash & distinct keys)
      let concEntityId = '';
      await withTenantContext(ctx, async (tx) => {
        const [le] = await tx
          .insert(legalEntities)
          .values({
            tenantId: tenantAId,
            legalName: `P4C Concurrent ${uniqueSuffix}`,
            vatNumber: '310811111800003',
            functionalCurrency: 'SAR',
          })
          .returning();
        concEntityId = le!.id;
      });
      const prevConc = await apiCall(`/legal-entities/${concEntityId}/remediation/preview`, {
        method: 'POST',
        token: tokenA,
        body: { actionType: RemediationActionType.CREATE_DEFAULT_BRANCH },
      });
      expect(prevConc.status).toBe(201);

      const concResults = await Promise.all(
        [1, 2, 3].map((idx) =>
          apiCall(`/legal-entities/${concEntityId}/remediation/execute`, {
            method: 'POST',
            token: tokenA,
            headers: { 'Idempotency-Key': `p4c-conc-${idx}-${uniqueSuffix}` },
            body: {
              actionType: RemediationActionType.CREATE_DEFAULT_BRANCH,
              previewHash: prevConc.body.data.previewHash,
              confirmed: true,
            },
          }),
        ),
      );
      const succeeded = concResults.filter((r) => r.status === 201);
      const rejectedStale = concResults.filter((r) => r.status === 409);
      expect(succeeded.length, JSON.stringify(concResults)).toBe(1);
      expect(rejectedStale.length, JSON.stringify(concResults)).toBe(2);
      expect(concResults.every((r) => r.status < 500)).toBe(true);
    } finally {
      await dbService.onModuleDestroy();
    }
  }, 150000);

  it('4. Security: rejects unauthorized (403), branch-scoped (403), cross-tenant (404), and unconfirmed (400) requests', async () => {
    // 4A. Unauthorized user -> 403
    expect((await apiCall('/legal-entities/readiness', { token: unauthToken })).status).toBe(403);
    expect((await apiCall(`/legal-entities/${readyEntityId}/readiness`, { token: unauthToken })).status).toBe(403);
    expect(
      (
        await apiCall(`/legal-entities/${readyEntityId}/remediation/preview`, {
          method: 'POST',
          token: unauthToken,
          body: { actionType: RemediationActionType.PROVISION_MISSING_COA },
        })
      ).status,
    ).toBe(403);

    // 4B. Branch-scoped user WITH all 4 company.* permissions -> STILL 403 (fail-closed scope enforcement!)
    expect((await apiCall('/legal-entities/readiness', { token: branchScopedToken })).status).toBe(403);
    expect((await apiCall(`/legal-entities/${readyEntityId}/readiness`, { token: branchScopedToken })).status).toBe(403);
    expect(
      (
        await apiCall(`/legal-entities/${readyEntityId}/remediation/preview`, {
          method: 'POST',
          token: branchScopedToken,
          body: { actionType: RemediationActionType.PROVISION_MISSING_COA },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiCall(`/legal-entities/${readyEntityId}/remediation/execute`, {
          method: 'POST',
          token: branchScopedToken,
          headers: { 'Idempotency-Key': `p4c-sec-br-${uniqueSuffix}` },
          body: {
            actionType: RemediationActionType.PROVISION_MISSING_COA,
            previewHash: '0123456789abcdef0123456789abcdef',
            confirmed: true,
          },
        })
      ).status,
    ).toBe(403);
    expect((await apiCall(`/legal-entities/${readyEntityId}/remediation/history`, { token: branchScopedToken })).status).toBe(403);

    // 4C. Cross-tenant isolation (Tenant A accessing Tenant B's entity) -> 404
    expect((await apiCall(`/legal-entities/${entityB1Id}/readiness`, { token: tokenA })).status).toBe(404);
    expect(
      (
        await apiCall(`/legal-entities/${entityB1Id}/remediation/preview`, {
          method: 'POST',
          token: tokenA,
          body: { actionType: RemediationActionType.PROVISION_MISSING_COA },
        })
      ).status,
    ).toBe(404);
    expect((await apiCall(`/legal-entities/${entityB1Id}/remediation/history`, { token: tokenA })).status).toBe(404);

    // 4D. Missing explicit confirmation -> 400
    const unconfirmed = await apiCall(`/legal-entities/${readyEntityId}/remediation/execute`, {
      method: 'POST',
      token: tokenA,
      headers: { 'Idempotency-Key': `p4c-unconf-${uniqueSuffix}` },
      body: {
        actionType: RemediationActionType.PROVISION_MISSING_COA,
        previewHash: '0123456789abcdef0123456789abcdef',
        confirmed: false,
      },
    });
    expect(unconfirmed.status).toBe(400);
  }, 60000);
});
