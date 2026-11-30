import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  BadRequestException,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuthService } from '../src/modules/iam/auth.service';
import { EmailDeliveryService } from '../src/modules/iam/email-delivery.service';
import { CryptoUtil } from '../src/modules/iam/crypto.util';
import { OperationsFrameworkService } from '../src/common/operations/operations-framework.service';
import { RateLimitGuard } from '../src/common/guards/rate-limit.guard';
import { InMemoryRateLimitStore, RateLimitStore } from '../src/common/rate-limit/rate-limit.store';
import { resolveRateLimitPolicy, extractTrustedClientIp } from '../src/common/rate-limit/rate-limit.policy';
import { ScopeType, TenantContext } from '@restaurant-cloud/domain-kernel';

/**
 * In-memory serialized transactional simulator that faithfully models PostgreSQL
 * `SELECT ... FOR UPDATE` row-level serialization on `tenants`, `tenant_subscriptions`,
 * `users`, `user_memberships`, `membership_scopes`, `roles`, `permissions`, `branches`, `legal_entities`.
 */
function createTransactionalIamHarness(opts: { maxUsers: number; initialActiveUsers: number }) {
  const tenantA = '11111111-1111-4111-8111-111111111111';
  const tenantB = '22222222-2222-4222-8222-222222222222';
  const branchA1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const branchA2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  const branchB1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  const legalEntityA1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
  const legalEntityB1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  const roleCashier = 'eeeeeee1-eeee-4eee-8eee-eeeeeeeeeee1';
  const roleOwner = 'eeeeeee2-eeee-4eee-8eee-eeeeeeeeeee2';

  const state = {
    maxUsers: opts.maxUsers,
    users: new Map<string, { id: string; email: string; displayName: string; status: string; isPlatformAdmin: boolean }>(),
    memberships: new Map<string, { id: string; tenantId: string; userId: string; roleId: string; status: string }>(),
    scopes: [] as Array<{ membershipId: string; scopeType: string; scopeId: string; accessMode: string }>,
    audits: [] as any[],
  };

  let seq = 1;
  // Seed initial active users for tenantA
  for (let i = 0; i < opts.initialActiveUsers; i++) {
    const uid = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    const mid = `00000000-0000-4000-9000-${String(i + 1).padStart(12, '0')}`;
    state.users.set(uid, {
      id: uid,
      email: `seed${i + 1}@tenant-a.sa`,
      displayName: `Seed User ${i + 1}`,
      status: 'ACTIVE',
      isPlatformAdmin: false,
    });
    state.memberships.set(mid, {
      id: mid,
      tenantId: tenantA,
      userId: uid,
      roleId: i === 0 ? roleOwner : roleCashier,
      status: 'ACTIVE',
    });
  }

  // Mutex queue simulating PostgreSQL FOR UPDATE row lock on `tenants`
  let lockChain = Promise.resolve();
  const acquireLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    let release!: () => void;
    const prev = lockChain;
    lockChain = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const getTableName = (tbl: any): string => {
    if (!tbl || typeof tbl !== 'object') return '';
    for (const sym of Object.getOwnPropertySymbols(tbl)) {
      if (String(sym).includes('Name') && typeof tbl[sym] === 'string') {
        return tbl[sym];
      }
    }
    return tbl._?.name || '';
  };

  const extractStringValues = (expr: any, out: string[] = []): string[] => {
    if (!expr) return out;
    if (typeof expr === 'string') {
      out.push(expr);
      return out;
    }
    if (Array.isArray(expr)) {
      for (const item of expr) extractStringValues(item, out);
      return out;
    }
    if (typeof expr === 'object') {
      if ('value' in expr && typeof expr.value === 'string') {
        out.push(expr.value);
      }
      if (Array.isArray(expr.queryChunks)) {
        for (const c of expr.queryChunks) extractStringValues(c, out);
      }
    }
    return out;
  };

  const makeTx = () => ({
    select: (fields?: any) => ({
      from: (table: any) => {
        const tableName = getTableName(table);
        const executeSelect = async (whereExpr?: any, joined?: boolean) => {
          const vals = extractStringValues(whereExpr);

          if (tableName === 'tenants') {
            return [{ id: tenantA }];
          }
          if (tableName === 'tenant_subscriptions') {
            return [{ maxUsers: state.maxUsers }];
          }
          if (tableName === 'roles') {
            const rid = vals.find((v) => v === roleCashier || v === roleOwner);
            if (rid === roleCashier) return [{ id: roleCashier, tenantId: tenantA, code: 'CASHIER' }];
            if (rid === roleOwner) return [{ id: roleOwner, tenantId: tenantA, code: 'OWNER' }];
            return [];
          }
          if (tableName === 'role_permissions') {
            if (vals.includes(roleOwner)) return [{ code: '*' }];
            return [{ code: 'sales.order.create' }];
          }
          if (tableName === 'branches') {
            if (vals.includes(branchA1) && vals.includes(tenantA)) {
              return [{ id: branchA1, legalEntityId: legalEntityA1 }];
            }
            if (vals.includes(branchA2) && vals.includes(tenantA)) {
              return [{ id: branchA2, legalEntityId: legalEntityA1 }];
            }
            return [];
          }
          if (tableName === 'legal_entities') {
            if (vals.includes(legalEntityA1) && vals.includes(tenantA)) {
              return [{ id: legalEntityA1 }];
            }
            return [];
          }
          if (tableName === 'users') {
            const found = Array.from(state.users.values()).find(
              (u) => vals.includes(u.id) || vals.includes(u.email)
            );
            return found ? [found] : [];
          }
          if (tableName === 'user_memberships') {
            if (fields && 'activeCount' in fields) {
              const count = Array.from(state.memberships.values()).filter((m) => {
                const u = state.users.get(m.userId);
                return m.tenantId === tenantA && m.status === 'ACTIVE' && u?.status === 'ACTIVE';
              }).length;
              return [{ activeCount: count }];
            }
            const found = Array.from(state.memberships.values()).find(
              (m) => vals.includes(m.tenantId) && vals.includes(m.userId)
            );
            return found ? [found] : [];
          }
          if (tableName === 'membership_scopes') {
            return state.scopes.filter((s) => vals.includes(s.membershipId));
          }
          return [];
        };

        const buildChain = (joined = false) => ({
          innerJoin: () => buildChain(true),
          where: (whereExpr: any) => {
            const p = executeSelect(whereExpr, joined);
            return Object.assign(p, {
              limit: () =>
                Object.assign(p, {
                  for: async () => p,
                }),
            });
          },
        });
        return buildChain(false);
      },
    }),
    insert: (table: any) => ({
      values: (vals: any) => {
        const tableName = getTableName(table);
        const run = async () => {
          if (tableName === 'users') {
            const id = `10000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
            const row = {
              id,
              email: vals.email,
              displayName: vals.displayName,
              status: 'ACTIVE',
              isPlatformAdmin: false,
            };
            state.users.set(id, row);
            return [row];
          }
          if (tableName === 'user_memberships') {
            const id = `20000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
            const row = {
              id,
              tenantId: vals.tenantId,
              userId: vals.userId,
              roleId: vals.roleId,
              status: vals.status,
            };
            state.memberships.set(id, row);
            return [row];
          }
          if (tableName === 'membership_scopes') {
            state.scopes.push({
              membershipId: vals.membershipId,
              scopeType: vals.scopeType,
              scopeId: vals.scopeId,
              accessMode: vals.accessMode ?? 'ALLOW',
            });
            return [vals];
          }
          return [];
        };
        const promise = run();
        return Object.assign(promise, {
          returning: async () => promise,
        });
      },
    }),
    update: (table: any) => ({
      set: (vals: any) => ({
        where: (whereExpr: any) => {
          const tableName = getTableName(table);
          const idList = extractStringValues(whereExpr);
          const run = async () => {
            if (tableName === 'user_memberships') {
              const target = Array.from(state.memberships.values()).find((m) =>
                idList.includes(m.id)
              );
              if (target) {
                if (vals.status) target.status = vals.status;
                if (vals.roleId) target.roleId = vals.roleId;
                return [target];
              }
            }
            return [];
          };
          const promise = run();
          return Object.assign(promise, { returning: async () => promise });
        },
      }),
    }),
    delete: (table: any) => ({
      where: async (whereExpr: any) => {
        const tableName = getTableName(table);
        const idList = extractStringValues(whereExpr);
        if (tableName === 'membership_scopes') {
          state.scopes = state.scopes.filter((s) => !idList.includes(s.membershipId));
        }
      },
    }),
  });

  const dbService = {
    db: makeTx(),
    withTenantContext: async (_ctx: TenantContext, fn: (tx: any) => Promise<any>) => {
      return acquireLock(async () => {
        // Snapshot for rollback on error
        const snapUsers = new Map(Array.from(state.users.entries()).map(([k, v]) => [k, { ...v }]));
        const snapMembers = new Map(
          Array.from(state.memberships.entries()).map(([k, v]) => [k, { ...v }])
        );
        const snapScopes = state.scopes.map((s) => ({ ...s }));
        try {
          return await fn(makeTx());
        } catch (err) {
          state.users = snapUsers;
          state.memberships = snapMembers;
          state.scopes = snapScopes;
          throw err;
        }
      });
    },
  };

  const auditService = {
    log: async (entry: any) => {
      state.audits.push(entry);
    },
  };

  const authService = new AuthService(
    dbService as any,
    auditService as any,
    new EmailDeliveryService()
  );

  const ownerContext: TenantContext = {
    tenantId: tenantA,
    userId: '00000000-0000-4000-8000-000000000001',
    scopes: ['*'],
    userScopes: [{ scopeType: 'TENANT', scopeId: tenantA, accessMode: 'ALLOW' }],
  };

  const cashierManagerContext: TenantContext = {
    tenantId: tenantA,
    userId: '00000000-0000-4000-8000-000000000002',
    scopes: ['user.create', 'user.update', 'sales.order.create'],
    userScopes: [{ scopeType: 'BRANCH', scopeId: branchA1, accessMode: 'ALLOW' }],
  };

  return {
    authService,
    state,
    ownerContext,
    cashierManagerContext,
    ids: {
      tenantA,
      tenantB,
      branchA1,
      branchA2,
      branchB1,
      legalEntityA1,
      legalEntityB1,
      roleCashier,
      roleOwner,
    },
  };
}

describe('Phase 12A.2 — Atomic User Quotas, Explicit Scopes & Centralized API Rate Limiting', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('1. Atomic maxUsers Quota & Concurrency Enforcement', () => {
    it('allows exactly 1 user when maxUsers=10 and currentUsers=9 under 5 concurrent createUser requests (zero orphans)', async () => {
      const { authService, state, ownerContext, ids } = createTransactionalIamHarness({
        maxUsers: 10,
        initialActiveUsers: 9,
      });

      const results = await Promise.allSettled(
        [1, 2, 3, 4, 5].map((n) =>
          authService.createUser(ownerContext, {
            email: `concurrent${n}@tenant-a.sa`,
            displayName: `Concurrent User ${n}`,
            password: 'StrongPassword123!',
            roleId: ids.roleCashier,
            scopes: [{ scopeType: ScopeType.BRANCH, scopeId: ids.branchA1 }],
          })
        )
      );

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(4);
      for (const rej of rejected) {
        expect(rej.reason).toBeInstanceOf(ForbiddenException);
        expect((rej.reason as ForbiddenException).getResponse()).toMatchObject({
          code: 'USER_QUOTA_EXCEEDED',
          limit: 10,
          current: 10,
        });
      }

      // Final active memberships = 10 and total users = 10 (zero orphaned user rows!)
      expect(state.memberships.size).toBe(10);
      expect(state.users.size).toBe(10);
    });

    it('rejects ALL concurrent createUser requests when maxUsers=10 and currentUsers=10', async () => {
      const { authService, state, ownerContext, ids } = createTransactionalIamHarness({
        maxUsers: 10,
        initialActiveUsers: 10,
      });

      const results = await Promise.allSettled(
        [1, 2, 3].map((n) =>
          authService.createUser(ownerContext, {
            email: `full${n}@tenant-a.sa`,
            displayName: `Full User ${n}`,
            password: 'StrongPassword123!',
            roleId: ids.roleCashier,
            scopes: [],
          })
        )
      );

      expect(results.every((r) => r.status === 'rejected')).toBe(true);
      expect(state.memberships.size).toBe(10);
      expect(state.users.size).toBe(10);
    });

    it('enforces atomic reactivation quota: allows below limit, blocks at limit, and serializes concurrent reactivations', async () => {
      const { authService, state, ownerContext, ids } = createTransactionalIamHarness({
        maxUsers: 10,
        initialActiveUsers: 10,
      });

      // Suspend 2 users -> active drops to 8
      const members = Array.from(state.memberships.values());
      const m8 = members[7]!;
      const m9 = members[8]!;
      const m10 = members[9]!;
      await authService.updateUserStatus(ownerContext, m9.userId, { status: 'SUSPENDED' });
      await authService.updateUserStatus(ownerContext, m10.userId, { status: 'SUSPENDED' });

      // Reactivate m9 -> active becomes 9 (below limit 10 -> succeeds)
      const reactivated = await authService.updateUserStatus(ownerContext, m9.userId, {
        status: 'ACTIVE',
      });
      expect(reactivated?.status).toBe('ACTIVE');

      // Suspend m8 as well -> active = 8, now m8 and m10 are suspended, maxUsers = 10
      await authService.updateUserStatus(ownerContext, m8.userId, { status: 'SUSPENDED' });
      // Fill 1 seat via createUser -> active = 9, 1 seat remaining
      await authService.createUser(ownerContext, {
        email: 'seat9@tenant-a.sa',
        displayName: 'Seat 9',
        password: 'StrongPassword123!',
        roleId: ids.roleCashier,
        scopes: [],
      });

      // Concurrent reactivation of m8 + m10 + createUser competing for the SINGLE remaining seat
      const race = await Promise.allSettled([
        authService.updateUserStatus(ownerContext, m8.userId, { status: 'ACTIVE' }),
        authService.updateUserStatus(ownerContext, m10.userId, { status: 'ACTIVE' }),
        authService.createUser(ownerContext, {
          email: 'seat11@tenant-a.sa',
          displayName: 'Seat 11',
          password: 'StrongPassword123!',
          roleId: ids.roleCashier,
          scopes: [],
        }),
      ]);

      const winners = race.filter((r) => r.status === 'fulfilled');
      const losers = race.filter((r) => r.status === 'rejected');
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(2);

      const activeCount = Array.from(state.memberships.values()).filter(
        (m) => m.status === 'ACTIVE'
      ).length;
      expect(activeCount).toBe(10);
    });
  });

  describe('2. Direct API Authority — Explicit Tenant Scope, PUT /users/:id/scopes & Empty Branch Scope', () => {
    it('rejects cross-tenant branch, legal entity, and tenant scopes; prevents role/self/platform-admin escalation; deduplicates scopes', async () => {
      const { authService, state, ownerContext, cashierManagerContext, ids } =
        createTransactionalIamHarness({
          maxUsers: 10,
          initialActiveUsers: 4,
        });

      const targetUserId = '00000000-0000-4000-8000-000000000003';
      const platformUserId = '00000000-0000-4000-8000-000000000004';
      state.users.get(platformUserId)!.isPlatformAdmin = true;

      // 1. Cross-tenant branch ID rejected
      await expect(
        authService.updateUserScopes(ownerContext, targetUserId, {
          scopes: [{ scopeType: ScopeType.BRANCH, scopeId: ids.branchB1 }],
        })
      ).rejects.toThrow(BadRequestException);

      // 2. Cross-tenant legal entity ID rejected
      await expect(
        authService.updateUserScopes(ownerContext, targetUserId, {
          scopes: [{ scopeType: ScopeType.LEGAL_ENTITY, scopeId: ids.legalEntityB1 }],
        })
      ).rejects.toThrow(BadRequestException);

      // 3. Wrong tenant ID in TENANT scope rejected
      await expect(
        authService.updateUserScopes(ownerContext, targetUserId, {
          scopes: [{ scopeType: ScopeType.TENANT, scopeId: ids.tenantB }],
        })
      ).rejects.toThrow(BadRequestException);

      // 4. Role escalation (cashier manager trying to assign OWNER wildcard role) rejected
      await expect(
        authService.updateUserScopes(cashierManagerContext, targetUserId, {
          roleId: ids.roleOwner,
          scopes: [{ scopeType: ScopeType.BRANCH, scopeId: ids.branchA1 }],
        })
      ).rejects.toThrow(ForbiddenException);

      // 5. Scope escalation (branch-scoped manager trying to assign TENANT scope) rejected
      await expect(
        authService.updateUserScopes(cashierManagerContext, targetUserId, {
          scopes: [{ scopeType: ScopeType.TENANT, scopeId: ids.tenantA }],
        })
      ).rejects.toThrow(ForbiddenException);

      // 6. Self-modification rejected
      await expect(
        authService.updateUserScopes(ownerContext, ownerContext.userId, {
          scopes: [{ scopeType: ScopeType.TENANT, scopeId: ids.tenantA }],
        })
      ).rejects.toThrow(ForbiddenException);

      // 7. Tenant admin attempting to modify a Platform Admin rejected
      await expect(
        authService.updateUserScopes(ownerContext, platformUserId, {
          scopes: [],
        })
      ).rejects.toThrow(ForbiddenException);

      // 8. Duplicate scopes deduplicated idempotently + audit event recorded
      const updated = await authService.updateUserScopes(ownerContext, targetUserId, {
        scopes: [
          { scopeType: ScopeType.BRANCH, scopeId: ids.branchA1 },
          { scopeType: ScopeType.BRANCH, scopeId: ids.branchA1 },
          { scopeType: ScopeType.BRANCH, scopeId: ids.branchA2 },
        ],
      });
      expect(updated.scopes).toHaveLength(2);
      const targetMembership = Array.from(state.memberships.values()).find(
        (m) => m.userId === targetUserId
      )!;
      expect(state.scopes.filter((s) => s.membershipId === targetMembership.id)).toHaveLength(2);
      expect(state.audits.some((a) => a.action === 'USER_SCOPES_UPDATED')).toBe(true);

      // 9. Lateral cross-branch tampering blocked: manager scoped to branchA1 cannot suspend peer on branchA2
      await authService.updateUserScopes(ownerContext, targetUserId, {
        scopes: [{ scopeType: ScopeType.BRANCH, scopeId: ids.branchA2 }],
      });
      await expect(
        authService.updateUserStatus(cashierManagerContext, targetUserId, { status: 'SUSPENDED' })
      ).rejects.toThrow(ForbiddenException);

      // 10. Empty branch scope = NO branch access (fail-closed in OperationsFrameworkService)
      await authService.updateUserScopes(ownerContext, targetUserId, { scopes: [] });
      expect(state.scopes.filter((s) => s.membershipId === targetMembership.id)).toHaveLength(0);

      const opsFramework = new OperationsFrameworkService({} as any);
      expect(() =>
        opsFramework.verifyScope(
          { tenantId: ids.tenantA, userId: targetUserId, scopes: ['sales.order.create'] },
          [],
          { branchId: ids.branchA1 }
        )
      ).toThrow(ForbiddenException);
    });
  });

  describe('3. Centralized Server-Side API Rate Limiting', () => {
    const createHttpContext = (req: any, headersOut: Record<string, string> = {}): ExecutionContext =>
      ({
        switchToHttp: () => ({
          getRequest: () => req,
          getResponse: () => ({
            header: (k: string, v: string) => {
              headersOut[k] = v;
            },
          }),
        }),
      }) as unknown as ExecutionContext;

    it('resolves distinct risk-based policies for LOGIN, OTP, PASSWORD_RESET, EXPENSIVE, UPLOAD, WEBHOOK, and GENERAL', () => {
      expect(resolveRateLimitPolicy('/api/v1/auth/login').category).toBe('LOGIN');
      expect(resolveRateLimitPolicy('/api/v1/auth/request-verification').category).toBe('OTP');
      expect(resolveRateLimitPolicy('/api/v1/auth/forgot-password').category).toBe('PASSWORD_RESET');
      expect(resolveRateLimitPolicy('/api/v1/accounting/trial-balance').category).toBe('EXPENSIVE');
      expect(resolveRateLimitPolicy('/api/v1/media/upload').category).toBe('UPLOAD');
      expect(resolveRateLimitPolicy('/api/v1/saas/webhooks/payment').category).toBe('WEBHOOK');
      expect(resolveRateLimitPolicy('/api/v1/catalog/products').category).toBe('GENERAL');
    });

    it('enforces atomic limits under concurrent bursts, emits standard headers + 429 contract, and resets after window expiry', async () => {
      process.env.ENABLE_RATE_LIMIT_IN_TEST = 'true';
      process.env.RATE_LIMIT_EXPENSIVE_MAX = '3';
      process.env.RATE_LIMIT_EXPENSIVE_WINDOW_MS = '2000';

      const store = new InMemoryRateLimitStore();
      const guard = new RateLimitGuard(store);
      const headers: Record<string, string> = {};

      // Fire 6 concurrent requests to an expensive report route
      const outcomes = await Promise.allSettled(
        Array.from({ length: 6 }, () =>
          guard.canActivate(
            createHttpContext({ url: '/api/v1/reports/vat', ip: '203.0.113.10', headers: {} }, headers)
          )
        )
      );

      const allowed = outcomes.filter((o) => o.status === 'fulfilled');
      const blocked = outcomes.filter((o) => o.status === 'rejected') as PromiseRejectedResult[];

      expect(allowed).toHaveLength(3);
      expect(blocked).toHaveLength(3);
      expect(blocked[0]!.reason).toBeInstanceOf(HttpException);
      expect((blocked[0]!.reason as HttpException).getStatus()).toBe(429);
      expect((blocked[0]!.reason as HttpException).getResponse()).toMatchObject({
        statusCode: 429,
        errorCode: 'RATE_LIMIT_EXCEEDED',
      });
      expect(headers['Retry-After']).toBeTruthy();
      expect(headers['RateLimit-Limit']).toBe('3');
      expect(headers['RateLimit-Remaining']).toBe('0');

      // Window expiry reset check directly on atomic store
      const t0 = Date.now();
      const s2 = new InMemoryRateLimitStore();
      expect(s2.consume('k1', 1, 1000, t0).allowed).toBe(true);
      expect(s2.consume('k1', 1, 1000, t0 + 500).allowed).toBe(false);
      expect(s2.consume('k1', 1, 1000, t0 + 1001).allowed).toBe(true);
    });

    it('blocks IP-rotation bypass on LOGIN via dual-key account bucket and ignores spoofed X-Forwarded-For when TRUST_PROXY is false', async () => {
      process.env.ENABLE_RATE_LIMIT_IN_TEST = 'true';
      process.env.RATE_LIMIT_LOGIN_MAX = '2';
      process.env.TRUST_PROXY = 'false';

      const guard = new RateLimitGuard(new InMemoryRateLimitStore());

      // Rotating client IPs targeting the SAME email -> blocked on 3rd attempt by account bucket!
      await expect(
        guard.canActivate(
          createHttpContext({
            url: '/api/v1/auth/login',
            ip: '198.51.100.1',
            body: { email: 'victim@restaurant.sa' },
            headers: {},
          })
        )
      ).resolves.toBe(true);

      await expect(
        guard.canActivate(
          createHttpContext({
            url: '/api/v1/auth/login',
            ip: '198.51.100.2',
            body: { email: 'VICTIM@restaurant.sa' },
            headers: {},
          })
        )
      ).resolves.toBe(true);

      await expect(
        guard.canActivate(
          createHttpContext({
            url: '/api/v1/auth/login',
            ip: '198.51.100.3',
            body: { email: 'victim@restaurant.sa' },
            headers: {},
          })
        )
      ).rejects.toThrow(HttpException);

      // Spoofed X-Forwarded-For with TRUST_PROXY=false cannot bypass IP limit on general endpoint
      process.env.RATE_LIMIT_GENERAL_MAX = '1';
      const guard2 = new RateLimitGuard(new InMemoryRateLimitStore());
      await expect(
        guard2.canActivate(
          createHttpContext({
            url: '/api/v1/public/catalog',
            ip: '10.0.0.5',
            headers: { 'x-forwarded-for': '1.2.3.4' },
          })
        )
      ).resolves.toBe(true);
      await expect(
        guard2.canActivate(
          createHttpContext({
            url: '/api/v1/public/catalog',
            ip: '10.0.0.5',
            headers: { 'x-forwarded-for': '5.6.7.8' },
          })
        )
      ).rejects.toThrow(HttpException);
    });

    it('isolates authenticated tenants and fails closed (503) on sensitive routes when store fails or multi-instance lacks distributed store', async () => {
      process.env.ENABLE_RATE_LIMIT_IN_TEST = 'true';
      process.env.RATE_LIMIT_GENERAL_MAX = '1';

      const guard = new RateLimitGuard(new InMemoryRateLimitStore());
      const tokenA = CryptoUtil.signToken({ userId: 'u-a', tenantId: 't-a' }, 300);
      const tokenB = CryptoUtil.signToken({ userId: 'u-b', tenantId: 't-b' }, 300);

      // Tenant A exhausts its limit -> Tenant B from the SAME IP is unaffected
      await expect(
        guard.canActivate(
          createHttpContext({
            url: '/api/v1/sales/orders',
            ip: '203.0.113.50',
            headers: { authorization: `Bearer ${tokenA}` },
          })
        )
      ).resolves.toBe(true);
      await expect(
        guard.canActivate(
          createHttpContext({
            url: '/api/v1/sales/orders',
            ip: '203.0.113.50',
            headers: { authorization: `Bearer ${tokenA}` },
          })
        )
      ).rejects.toThrow(HttpException);
      await expect(
        guard.canActivate(
          createHttpContext({
            url: '/api/v1/sales/orders',
            ip: '203.0.113.50',
            headers: { authorization: `Bearer ${tokenB}` },
          })
        )
      ).resolves.toBe(true);

      // Failing store -> sensitive LOGIN route fails CLOSED with 503; GENERAL route fails open
      const brokenStore: RateLimitStore = {
        isDistributed: true,
        consume: () => {
          throw new Error('Redis connection refused');
        },
      };
      const brokenGuard = new RateLimitGuard(brokenStore);

      await expect(
        brokenGuard.canActivate(
          createHttpContext({ url: '/api/v1/auth/login', ip: '1.1.1.1', headers: {} })
        )
      ).rejects.toThrow(ServiceUnavailableException);

      await expect(
        brokenGuard.canActivate(
          createHttpContext({ url: '/api/v1/catalog/items', ip: '1.1.1.1', headers: {} })
        )
      ).resolves.toBe(true);

      // Multi-instance mode without distributed store fails CLOSED on sensitive routes
      process.env.RATE_LIMIT_MULTI_INSTANCE = 'true';
      const multiGuard = new RateLimitGuard(new InMemoryRateLimitStore());
      await expect(
        multiGuard.canActivate(
          createHttpContext({ url: '/api/v1/auth/request-verification', ip: '1.1.1.1', headers: {} })
        )
      ).rejects.toThrow(ServiceUnavailableException);

      // Right-most X-Forwarded-For hop extraction when TRUST_PROXY=true (prevents left-most client spoofing)
      process.env.TRUST_PROXY = 'true';
      process.env.TRUST_PROXY_HOPS = '1';
      process.env.TRUST_CLOUDFLARE_PROXY = 'false';
      expect(
        extractTrustedClientIp({
          ip: '127.0.0.1',
          headers: {
            'cf-connecting-ip': '9.9.9.9',
            'x-forwarded-for': '1.2.3.4, 203.0.113.77',
          },
        })
      ).toBe('203.0.113.77');

      process.env.TRUST_CLOUDFLARE_PROXY = 'true';
      expect(
        extractTrustedClientIp({
          ip: '127.0.0.1',
          headers: {
            'cf-connecting-ip': '198.51.100.88',
            'x-forwarded-for': '1.2.3.4, 203.0.113.77',
          },
        })
      ).toBe('198.51.100.88');
    });
  });
});
