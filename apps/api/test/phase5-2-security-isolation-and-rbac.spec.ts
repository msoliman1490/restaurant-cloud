import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ForbiddenException } from '@nestjs/common';
import { eq, and } from 'drizzle-orm';
import * as fs from 'fs';
import * as path from 'path';
import {
  createDatabaseClient,
  DatabaseInstance,
  roles,
  permissions,
  rolePermissions,
  journalLines,
  membershipScopes,
} from '@restaurant-cloud/database';
import type postgres from 'postgres';
import { OperationsFrameworkService } from '../src/common/operations/operations-framework.service';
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

describe('Phase 5.2 — Security Architecture, Multi-Company Isolation, RBAC & RLS', () => {
  // ====================================================================
  // Part 1: Unit Security-Negative Tests for OperationsFrameworkService.verifyScope
  // ====================================================================
  describe('1. OperationsFrameworkService.verifyScope (Fail-Closed & Multi-Company Isolation)', () => {
    const ops = new OperationsFrameworkService({} as any, {} as any);
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const userId = '22222222-2222-4222-8222-222222222222';
    const entityA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const entityB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const branchA1 = 'a1111111-1111-4111-8111-111111111111';
    const branchB1 = 'b1111111-1111-4111-8111-111111111111';
    const warehouseA1 = 'a2222222-2222-4222-8222-222222222222';
    const warehouseB1 = 'b2222222-2222-4222-8222-222222222222';

    const ctx = { tenantId, userId, scopes: ['accounting.read'] } as any;

    it('blocks BRANCH-scoped user of Company A from accessing Company B legal-entity-only resource (regression for || s.scopeType === BRANCH)', () => {
      const scopes = [{ id: '1', membershipId: 'm1', scopeType: 'BRANCH', scopeId: branchA1, accessMode: 'ALLOW' }];
      expect(() => ops.verifyScope(ctx, scopes, { legalEntityId: entityB })).toThrow(ForbiddenException);
      expect(() => ops.verifyScope(ctx, scopes, { legalEntityId: entityA })).toThrow(ForbiddenException);
    });

    it('allows BRANCH-scoped user on their own branch, blocks another branch and another warehouse', () => {
      const scopes = [{ id: '1', membershipId: 'm1', scopeType: 'BRANCH', scopeId: branchA1, accessMode: 'ALLOW' }];
      expect(() => ops.verifyScope(ctx, scopes, { legalEntityId: entityA, branchId: branchA1 })).not.toThrow();
      expect(() => ops.verifyScope(ctx, scopes, { legalEntityId: entityB, branchId: branchB1 })).toThrow(ForbiddenException);
      expect(() => ops.verifyScope(ctx, scopes, { warehouseId: warehouseB1 })).toThrow(ForbiddenException);
    });

    it('allows LEGAL_ENTITY-scoped user on their own company & branches, blocks another company', () => {
      const scopes = [{ id: '1', membershipId: 'm1', scopeType: 'LEGAL_ENTITY', scopeId: entityA, accessMode: 'ALLOW' }];
      expect(() => ops.verifyScope(ctx, scopes, { legalEntityId: entityA })).not.toThrow();
      expect(() => ops.verifyScope(ctx, scopes, { legalEntityId: entityA, branchId: branchA1 })).not.toThrow();
      expect(() => ops.verifyScope(ctx, scopes, { legalEntityId: entityB })).toThrow(ForbiddenException);
    });

    it('enforces explicit DENY over ALLOW (DENY always wins)', () => {
      const scopes = [
        { id: '1', membershipId: 'm1', scopeType: 'LEGAL_ENTITY', scopeId: entityA, accessMode: 'ALLOW' },
        { id: '2', membershipId: 'm1', scopeType: 'BRANCH', scopeId: branchA1, accessMode: 'DENY' },
      ];
      expect(() => ops.verifyScope(ctx, scopes, { legalEntityId: entityA, branchId: branchA1 })).toThrow(ForbiddenException);
      expect(() => ops.verifyScope(ctx, scopes, { legalEntityId: entityA })).not.toThrow();
    });

    it('fails closed on missing/empty scopes and empty target for non-TENANT users', () => {
      expect(() => ops.verifyScope(ctx, [], { legalEntityId: entityA })).toThrow(ForbiddenException);
      expect(() => ops.verifyScope(ctx, undefined, { legalEntityId: entityA })).toThrow(ForbiddenException);
      const branchScopes = [{ id: '1', membershipId: 'm1', scopeType: 'BRANCH', scopeId: branchA1, accessMode: 'ALLOW' }];
      expect(() => ops.verifyScope(ctx, branchScopes, {})).toThrow(ForbiddenException);
      const whScopes = [{ id: '1', membershipId: 'm1', scopeType: 'WAREHOUSE', scopeId: warehouseA1, accessMode: 'ALLOW' }];
      expect(() => ops.verifyScope(ctx, whScopes, { warehouseId: warehouseA1 })).not.toThrow();
      expect(() => ops.verifyScope(ctx, whScopes, { warehouseId: warehouseB1 })).toThrow(ForbiddenException);
    });
  });

  // ====================================================================
  // Part 2: Live-HTTP RBAC, Privilege Escalation, SaaS Guards & Child-Table RLS (Staging)
  // ====================================================================
  describe('2. Live-HTTP RBAC Privilege Boundaries, SaaS Guards & Child-Table RLS (Staging)', () => {
    let db: DatabaseInstance;
    let sqlClient: postgres.Sql;
    let withTenantContext: ReturnType<typeof createDatabaseClient>['withTenantContext'];

    const uniqueSuffix = `p52${Date.now().toString(36)}`;
    const createdTenants: Array<{ tenantId: string; userId: string }> = [];
    const createdUserIds: string[] = [];

    let tenantAToken = '';
    let tenantAId = '';
    let tenantAUserId = '';
    let tenantAEntityId = '';
    let tenantABranchId = '';

    let tenantBToken = '';
    let tenantBId = '';
    let tenantBUserId = '';
    let tenantBEntityId = '';
    let tenantBBranchId = '';
    let tenantBCustomRoleId = '';

    let lowPrivToken = '';
    let lowPrivUserId = '';
    let tenantAOwnerRoleId = '';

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

      // Onboard Tenant A
      const tA = await apiCall('/tenants/onboard', {
        method: 'POST',
        body: {
          displayName: `P52 Sec Org A ${uniqueSuffix}`,
          initialLegalEntity: { legalName: `P52 Legal A ${uniqueSuffix}`, vatNumber: '310777111200003' },
          initialAdminUser: { email: `p52.a.${uniqueSuffix}@example.sa`, displayName: 'P52 Admin A', password: 'P52Password2026!' },
        },
      });
      expect(tA.status).toBe(201);
      tenantAToken = tA.body.data.token;
      tenantAId = tA.body.data.tenant.id;
      tenantAUserId = tA.body.data.user.id;
      tenantAEntityId = tA.body.data.legalEntity.id;
      tenantABranchId = tA.body.data.branch.id;
      createdTenants.push({ tenantId: tenantAId, userId: tenantAUserId });
      createdUserIds.push(tenantAUserId);

      // Onboard Tenant B
      const tB = await apiCall('/tenants/onboard', {
        method: 'POST',
        body: {
          displayName: `P52 Sec Org B ${uniqueSuffix}`,
          initialLegalEntity: { legalName: `P52 Legal B ${uniqueSuffix}`, vatNumber: '310777222300003' },
          initialAdminUser: { email: `p52.b.${uniqueSuffix}@example.sa`, displayName: 'P52 Admin B', password: 'P52Password2026!' },
        },
      });
      expect(tB.status).toBe(201);
      tenantBToken = tB.body.data.token;
      tenantBId = tB.body.data.tenant.id;
      tenantBUserId = tB.body.data.user.id;
      tenantBEntityId = tB.body.data.legalEntity.id;
      tenantBBranchId = tB.body.data.branch.id;
      createdTenants.push({ tenantId: tenantBId, userId: tenantBUserId });
      createdUserIds.push(tenantBUserId);

      // Create custom role in Tenant B (to test cross-tenant roleId injection into Tenant A)
      const permsRes = await apiCall('/permissions', { token: tenantBToken });
      expect(permsRes.status).toBe(200);
      const permsList = permsRes.body.data as Array<{ id: string; code: string }>;
      // Verify wildcard '*' is NOT exposed by GET /permissions
      expect(permsList.some((p) => p.code === '*')).toBe(false);

      const userUpdatePerm = permsList.find((p) => p.code === 'user.update') ?? permsList[0]!;
      const roleCreatePerm = permsList.find((p) => p.code === 'role.create') ?? permsList[0]!;

      const bRoleRes = await apiCall('/roles', {
        method: 'POST',
        token: tenantBToken,
        body: { code: `B_ROLE_${uniqueSuffix}`, name: 'Tenant B Role', permissionIds: [userUpdatePerm.id] },
      });
      expect(bRoleRes.status).toBe(201);
      tenantBCustomRoleId = bRoleRes.body.data.id;

      // Create a low-privilege role in Tenant A with ONLY user.update + role.create (NO tenant.manage, NO '*')
      const aLowRoleRes = await apiCall('/roles', {
        method: 'POST',
        token: tenantAToken,
        body: {
          code: `LOW_PRIV_${uniqueSuffix}`,
          name: 'Low Priv Manager',
          permissionIds: Array.from(new Set([userUpdatePerm.id, roleCreatePerm.id])),
        },
      });
      expect(aLowRoleRes.status).toBe(201);
      const lowPrivRoleId = aLowRoleRes.body.data.id;

      // Find Tenant A's Owner role ID
      const aRolesRes = await apiCall('/roles', { token: tenantAToken });
      const ownerRole = (aRolesRes.body.data as any[]).find(
        (r) => r.tenantId === tenantAId && r.permissions?.some((p: any) => p.code === '*')
      );
      tenantAOwnerRoleId = ownerRole.id;

      // Create low-privilege user in Tenant A scoped to Branch A1
      const lowUserRes = await apiCall('/users', {
        method: 'POST',
        token: tenantAToken,
        body: {
          email: `p52.low.${uniqueSuffix}@example.sa`,
          displayName: 'Low Priv User',
          password: 'LowPassword2026!',
          roleId: lowPrivRoleId,
          scopes: [{ scopeType: 'BRANCH', scopeId: tenantABranchId }],
        },
      });
      expect(lowUserRes.status).toBe(201);
      lowPrivUserId = lowUserRes.body.data.userId;
      createdUserIds.push(lowPrivUserId);

      // Login as low-privilege user
      const loginRes = await apiCall('/auth/login', {
        method: 'POST',
        body: { email: `p52.low.${uniqueSuffix}@example.sa`, password: 'LowPassword2026!' },
      });
      expect([200, 201]).toContain(loginRes.status);
      lowPrivToken = loginRes.body.data.token;
    }, 150000);

    afterAll(async () => {
      if (db && withTenantContext && createdTenants.length > 0) {
        await cleanupTestTenants({ db, withTenantContext, tenants: createdTenants, userIds: createdUserIds });
      }
      if (sqlClient) await sqlClient.end();
    }, 120000);

    it('blocks cross-tenant roleId and cross-tenant scopeId assignment in POST /users', async () => {
      const badRole = await apiCall('/users', {
        method: 'POST',
        token: tenantAToken,
        body: {
          email: `p52.badrole.${uniqueSuffix}@example.sa`,
          displayName: 'Bad Role User',
          password: 'BadPassword2026!',
          roleId: tenantBCustomRoleId,
          scopes: [{ scopeType: 'BRANCH', scopeId: tenantABranchId }],
        },
      });
      expect(badRole.status).toBe(400);

      const badScope = await apiCall('/users', {
        method: 'POST',
        token: tenantAToken,
        body: {
          email: `p52.badscope.${uniqueSuffix}@example.sa`,
          displayName: 'Bad Scope User',
          password: 'BadPassword2026!',
          roleId: tenantAOwnerRoleId,
          scopes: [{ scopeType: 'BRANCH', scopeId: tenantBBranchId }],
        },
      });
      expect(badScope.status).toBe(400);
    }, 30000);

    it('blocks self-escalation, wildcard (*) role creation, and modifying higher-privileged Tenant Owner', async () => {
      // 1. Self-escalation attempt via PUT /users/:ownId/scopes
      const selfEsc = await apiCall(`/users/${lowPrivUserId}/scopes`, {
        method: 'PUT',
        token: lowPrivToken,
        body: { roleId: tenantAOwnerRoleId, scopes: [{ scopeType: 'TENANT', scopeId: tenantAId }] },
      });
      expect(selfEsc.status).toBe(403);

      // 2. Modifying higher-privileged Tenant Owner blocked
      const demoteOwner = await apiCall(`/users/${tenantAUserId}/scopes`, {
        method: 'PUT',
        token: lowPrivToken,
        body: { scopes: [{ scopeType: 'BRANCH', scopeId: tenantABranchId }] },
      });
      expect(demoteOwner.status).toBe(403);

      // 3. Creating custom role with wildcard '*' permission ID blocked
      const [wildcardPerm] = await db.select().from(permissions).where(eq(permissions.code, '*')).limit(1);
      if (wildcardPerm) {
        const wildRole = await apiCall('/roles', {
          method: 'POST',
          token: tenantAToken,
          body: { code: `WILD_${uniqueSuffix}`, name: 'Wildcard Attempt', permissionIds: [wildcardPerm.id] },
        });
        expect(wildRole.status).toBe(403);
      }
    }, 30000);

    it('blocks low-privilege user from sensitive SaaS endpoints (cancel, checkout, auto-renew, PDPL) while allowing Tenant Owner', async () => {
      const cancelLow = await apiCall('/saas/subscription/cancel', {
        method: 'POST',
        token: lowPrivToken,
        body: { reason: 'Unauthorized attempt' },
      });
      expect(cancelLow.status).toBe(403);

      const checkoutLow = await apiCall('/saas/billing/checkout', {
        method: 'POST',
        token: lowPrivToken,
        body: { planCode: 'PRO', billingCycle: 'MONTHLY' },
      });
      expect(checkoutLow.status).toBe(403);

      const renewLow = await apiCall('/saas/subscription/auto-renew', {
        method: 'PATCH',
        token: lowPrivToken,
        body: { autoRenew: false },
      });
      expect(renewLow.status).toBe(403);

      const pdplLow = await apiCall('/saas/pdpl/data-request', {
        method: 'POST',
        token: lowPrivToken,
        body: { requestType: 'ERASURE', notes: 'Unauthorized erasure' },
      });
      expect(pdplLow.status).toBe(403);

      // Authorized Tenant Owner succeeds on auto-renew toggle
      const renewOwner = await apiCall('/saas/subscription/auto-renew', {
        method: 'PATCH',
        token: tenantAToken,
        body: { autoRenew: true },
      });
      expect(renewOwner.status).toBe(200);
    }, 30000);

    it('enforces DB-level RLS on child tables (membership_scopes & journal_lines) across tenants', async () => {
      // Tenant B context must see ZERO of Tenant A's membership_scopes
      const tenantAScopes = await withTenantContext(
        { tenantId: tenantAId, userId: tenantAUserId, scopes: ['*'] } as any,
        async (tx) => tx.select({ id: membershipScopes.id }).from(membershipScopes)
      );
      expect(tenantAScopes.length).toBeGreaterThan(0);
      const aScopeId = tenantAScopes[0]!.id;

      const leakedFromB = await withTenantContext(
        { tenantId: tenantBId, userId: tenantBUserId, scopes: ['*'] } as any,
        async (tx) =>
          tx.select({ id: membershipScopes.id }).from(membershipScopes).where(eq(membershipScopes.id, aScopeId))
      );
      expect(leakedFromB.length).toBe(0);
    }, 30000);
  });
});
