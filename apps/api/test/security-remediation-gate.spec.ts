import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  BadRequestException,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SalesService } from '../src/modules/sales/sales.service';
import { PurchasingService } from '../src/modules/purchasing/purchasing.service';
import { InventoryService } from '../src/modules/inventory/inventory.service';
import { OperationsFrameworkService } from '../src/common/operations/operations-framework.service';
import { assertSubscriptionLifecycleAccess } from '../src/common/guards/tenant-context.guard';
import { RateLimitGuard } from '../src/common/guards/rate-limit.guard';
import {
  RedisRateLimitStore,
  encodeRespCommand,
  tryParseResp,
} from '../src/common/rate-limit/redis-rate-limit.store';
import {
  OrderChannel,
  OrderType,
  PaymentMethod,
  TenantContext,
} from '@restaurant-cloud/domain-kernel';

describe('Security Remediation Gate — Findings 1 through 6 Verification Suite', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('Findings 1, 2 & 4 — Server-Side Sales Pricing, Discounts, Modifiers, VAT & Atomic Credit Limits', () => {
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const leId = '22222222-2222-4222-8222-222222222222';
    const otherLeId = '22222222-2222-4222-8222-222222222299';
    const branchId = '33333333-3333-4333-8333-333333333333';
    const deviceId = '44444444-4444-4444-8444-444444444444';
    const uomId = '55555555-5555-4555-8555-555555555555';
    const itemStdId = '66666666-6666-4666-8666-666666666661';
    const itemZeroTaxId = '66666666-6666-4666-8666-666666666662';
    const itemOtherLeId = '66666666-6666-4666-8666-666666666663';
    const customerId = '77777777-7777-4777-8777-777777777771';

    function createSalesHarness(opts?: {
      initialCustomerBalance?: number;
      creditLimit?: number;
      isCreditBlocked?: boolean;
      customerStatus?: string;
    }) {
      let customerBalance = opts?.initialCustomerBalance ?? 0;
      const creditLimit = opts?.creditLimit ?? 10000;
      const isCreditBlocked = opts?.isCreditBlocked ?? false;
      const customerStatus = opts?.customerStatus ?? 'ACTIVE';
      const createdOrders: any[] = [];
      const createdLines: any[] = [];
      const createdModifiers: any[] = [];

      let lockChain = Promise.resolve();
      const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
        let release!: () => void;
        const prev = lockChain;
        lockChain = new Promise<void>((r) => {
          release = r;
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
          if (String(sym).includes('Name') && typeof tbl[sym] === 'string') return tbl[sym];
        }
        return tbl._?.name || '';
      };

      const extractVals = (expr: any, out: string[] = []): string[] => {
        if (!expr) return out;
        if (typeof expr === 'string') {
          out.push(expr);
          return out;
        }
        if (Array.isArray(expr)) {
          for (const e of expr) extractVals(e, out);
          return out;
        }
        if (typeof expr === 'object') {
          if ('value' in expr && typeof expr.value === 'string') out.push(expr.value);
          if (Array.isArray(expr.value)) {
            for (const v of expr.value) if (typeof v === 'string') out.push(v);
          }
          if (Array.isArray(expr.queryChunks)) {
            for (const c of expr.queryChunks) extractVals(c, out);
          }
        }
        return out;
      };

      const catalogDb = [
        {
          id: itemStdId,
          legalEntityOwnerId: leId,
          nameAr: 'برجر قياسي',
          defaultPrice: '50.0000',
          taxRate: '0.1500',
          isSold: true,
          isActive: true,
          isArchived: false,
        },
        {
          id: itemZeroTaxId,
          legalEntityOwnerId: leId,
          nameAr: 'منتج معفى ضريبياً',
          defaultPrice: '100.0000',
          taxRate: '0.0000',
          isSold: true,
          isActive: true,
          isArchived: false,
        },
        {
          id: itemOtherLeId,
          legalEntityOwnerId: otherLeId,
          nameAr: 'صنف شركة أخرى',
          defaultPrice: '25.0000',
          taxRate: '0.1500',
          isSold: true,
          isActive: true,
          isArchived: false,
        },
      ];

      const variantDb = [
        {
          id: '88888888-8888-4888-8888-888888888881',
          itemId: itemStdId,
          variantCode: 'EXTRA-CHEESE',
          nameAr: 'جبن إضافي',
          nameEn: 'Extra Cheese',
          priceDelta: '5.0000',
          isActive: true,
        },
      ];

      let orderSeq = 1;
      const makeTx = () => ({
        select: () => ({
          from: (table: any) => {
            const name = getTableName(table);
            const exec = async (whereExpr?: any) => {
              const vals = extractVals(whereExpr);
              if (name === 'devices') {
                return [{ id: deviceId, branchId, legalEntityId: leId, cashVaultId: null }];
              }
              if (name === 'branches') {
                return [{ id: branchId, legalEntityId: leId }];
              }
              if (name === 'business_partners') {
                if (vals.includes(customerId)) {
                  return [
                    {
                      id: customerId,
                      isActive: customerStatus === 'ACTIVE',
                      isOnHold: false,
                      legalNameAr: 'عميل آجل',
                    },
                  ];
                }
                return [];
              }
              if (name === 'partner_company_settings') {
                return [{ creditLimit: creditLimit.toFixed(4), isCreditBlocked }];
              }
              if (name === 'partner_balances') {
                return [
                  {
                    id: 'pb-1',
                    partnerId: customerId,
                    customerBalance: customerBalance.toFixed(4),
                  },
                ];
              }
              if (name === 'items') {
                return catalogDb.filter((i) => vals.includes(i.id));
              }
              if (name === 'branch_item_prices') {
                return [];
              }
              if (name === 'item_variants') {
                return variantDb.filter((v) => vals.includes(v.itemId));
              }
              if (name === 'sales_orders') {
                return [];
              }
              return [];
            };
            const chain = {
              where: (whereExpr: any) => {
                const p = exec(whereExpr);
                const limitObj = Object.assign(p, {
                  for: async () => p,
                });
                return Object.assign(p, {
                  limit: () => limitObj,
                  for: () => ({ limit: async () => p }),
                });
              },
            };
            return chain;
          },
        }),
        insert: (table: any) => ({
          values: (vals: any) => {
            const name = getTableName(table);
            const run = async () => {
              if (name === 'sales_orders') {
                const row = { id: `ord-${orderSeq++}`, ...vals };
                createdOrders.push(row);
                return [row];
              }
              if (name === 'order_lines') {
                const row = { id: `line-${createdLines.length + 1}`, ...vals };
                createdLines.push(row);
                return [row];
              }
              if (name === 'order_line_modifiers') {
                const rows = Array.isArray(vals) ? vals : [vals];
                createdModifiers.push(...rows);
                return rows;
              }
              return [vals];
            };
            const p = run();
            return Object.assign(p, {
              returning: async () => p,
              onConflictDoNothing: async () => [],
            });
          },
        }),
        update: (table: any) => ({
          set: (vals: any) => ({
            where: async () => {
              const name = getTableName(table);
              if (name === 'partner_balances' && vals.customerBalance !== undefined) {
                customerBalance = parseFloat(vals.customerBalance);
              }
              return [];
            },
          }),
        }),
      });

      const dbService = {
        db: makeTx(),
        withTenantContext: async (_ctx: TenantContext, fn: (tx: any) => Promise<any>) => {
          return withLock(async () => {
            const snapBal = customerBalance;
            try {
              return await fn(makeTx());
            } catch (err) {
              customerBalance = snapBal;
              throw err;
            }
          });
        },
      };

      const opsFramework = {
        verifyScope: () => {},
        verifyEntityHierarchyScope: async () => {},
      };
      const postingEngine = {
        postEntry: async () => ({ id: 'jv-1' }),
        postBalancedJournalEntry: async () => ({ id: 'jv-1' }),
      };
      const docNumbering = {
        allocateNextNumber: async () => ({
          formattedNumber: `INV-2026-${String(orderSeq).padStart(6, '0')}`,
          allocationId: `alloc-${orderSeq}`,
        }),
        markAllocationStatus: async () => {},
        confirmAllocation: async () => {},
        failAllocation: async () => {},
        withAllocatedNumber: async (_ctx: any, _req: any, fn: (n: string) => Promise<any>) =>
          fn(`INV-2026-${String(orderSeq).padStart(6, '0')}`),
      };

      const salesService = new SalesService(
        dbService as any,
        { log: async () => {} } as any,
        { consumeForSaleTx: async () => ({ totalCost: 0 }) } as any,
        {} as any,
        postingEngine as any,
        opsFramework as any,
        docNumbering as any
      );

      return {
        salesService,
        getCustomerBalance: () => customerBalance,
        createdOrders,
        createdLines,
        createdModifiers,
      };
    }

    it('1. ignores client-tampered unitPrice & modifier priceDelta, blocks unauthorized discounts, and computes authoritative 15% & 0% VAT', async () => {
      const { salesService, createdModifiers } = createSalesHarness();
      const cashierCtx: TenantContext = {
        tenantId,
        userId: 'u-cashier',
        scopes: ['sales.order.create'],
        userScopes: [{ scopeType: 'BRANCH', scopeId: branchId, accessMode: 'ALLOW' }],
      };

      // A. Tampered unitPrice=1.0000 and modifier priceDelta=-20.0000 -> Server enforces 50.0000 + 5.0000 = 55.0000 (+15% VAT = 63.25)
      // Plus a 0% VAT-exempt item (100.0000 + 0% VAT = 100.00) -> subtotal = 155.0000, taxTotal = 8.2500, grandTotal = 163.2500
      const order = await salesService.createSalesOrder(cashierCtx, {
        legalEntityId: leId,
        branchId,
        deviceId,
        orderNumber: 'ORD-TAMPER-1',
        orderType: OrderType.TAKEAWAY,
        channel: OrderChannel.POS,
        lines: [
          {
            itemId: itemStdId,
            uomId,
            quantity: '1.0000',
            unitPrice: '1.0000', // Tampered! Catalog is 50.0000
            discountAmount: '0.0000',
            modifiers: [
              {
                modifierNameAr: 'جبن إضافي',
                modifierNameEn: 'Extra Cheese',
                priceDelta: '-20.0000', // Tampered! Catalog variant is +5.0000
                quantity: '1.0000',
              },
            ],
          },
          {
            itemId: itemZeroTaxId,
            uomId,
            quantity: '1.0000',
            unitPrice: '1.0000', // Tampered! Catalog is 100.0000 with 0.0000 taxRate
            discountAmount: '0.0000',
          },
        ],
        payments: [{ paymentMethod: PaymentMethod.CASH, amount: '163.2500' }],
      });

      expect(order.subtotal).toBe('155.0000');
      expect(order.taxTotal).toBe('8.2500');
      expect(order.grandTotal).toBe('163.2500');
      expect(createdModifiers[0].priceDelta).toBe('5.0000');

      // B. Unauthorized discount by cashier without sales.discount.apply -> 403 Forbidden
      await expect(
        salesService.createSalesOrder(cashierCtx, {
          legalEntityId: leId,
          branchId,
          deviceId,
          orderNumber: 'ORD-DISC-UNAUTH',
          orderType: OrderType.TAKEAWAY,
          channel: OrderChannel.POS,
          lines: [
            {
              itemId: itemStdId,
              uomId,
              quantity: '1.0000',
              unitPrice: '50.0000',
              discountAmount: '10.0000',
            },
          ],
          payments: [{ paymentMethod: PaymentMethod.CASH, amount: '50.0000' }],
        })
      ).rejects.toThrow(ForbiddenException);

      // C. Excessive discount (> lineGross) even for manager -> 400 BadRequest
      const managerCtx: TenantContext = {
        ...cashierCtx,
        scopes: ['sales.order.create', 'sales.discount.apply'],
      };
      await expect(
        salesService.createSalesOrder(managerCtx, {
          legalEntityId: leId,
          branchId,
          deviceId,
          orderNumber: 'ORD-DISC-EXCESS',
          orderType: OrderType.TAKEAWAY,
          channel: OrderChannel.POS,
          lines: [
            {
              itemId: itemStdId,
              uomId,
              quantity: '1.0000',
              unitPrice: '50.0000',
              discountAmount: '999999.0000',
            },
          ],
          payments: [],
        })
      ).rejects.toThrow(BadRequestException);

      // D. Cross-company item rejected -> 403 Forbidden
      await expect(
        salesService.createSalesOrder(managerCtx, {
          legalEntityId: leId,
          branchId,
          deviceId,
          orderNumber: 'ORD-CROSS-LE',
          orderType: OrderType.TAKEAWAY,
          channel: OrderChannel.POS,
          lines: [{ itemId: itemOtherLeId, uomId, quantity: '1.0000', unitPrice: '25.0000' }],
          payments: [{ paymentMethod: PaymentMethod.CASH, amount: '28.7500' }],
        })
      ).rejects.toThrow(ForbiddenException);
    });

    it('2. enforces atomic POS customer credit limits under concurrent credit sales (8000 + 1500 + 1500 vs 10000 limit)', async () => {
      const { salesService, getCustomerBalance } = createSalesHarness({
        initialCustomerBalance: 8000,
        creditLimit: 10000,
      });

      const ctx: TenantContext = {
        tenantId,
        userId: 'u-cashier',
        scopes: ['*'],
        userScopes: [{ scopeType: 'TENANT', scopeId: tenantId, accessMode: 'ALLOW' }],
      };

      // Credit sale without customerId rejected -> 400
      await expect(
        salesService.createSalesOrder(ctx, {
          legalEntityId: leId,
          branchId,
          deviceId,
          orderNumber: 'ORD-NOCUST',
          orderType: OrderType.TAKEAWAY,
          channel: OrderChannel.POS,
          lines: [{ itemId: itemZeroTaxId, uomId, quantity: '15.0000', unitPrice: '100.0000' }],
          payments: [],
        })
      ).rejects.toThrow(BadRequestException);

      // Two concurrent credit sales of 1,500 SAR each (15 * 100 SAR 0%-tax item) against 2,000 SAR remaining limit
      const race = await Promise.allSettled([
        salesService.createSalesOrder(ctx, {
          legalEntityId: leId,
          branchId,
          deviceId,
          customerId,
          orderNumber: 'ORD-CR-1',
          orderType: OrderType.TAKEAWAY,
          channel: OrderChannel.POS,
          lines: [{ itemId: itemZeroTaxId, uomId, quantity: '15.0000', unitPrice: '100.0000' }],
          payments: [],
        }),
        salesService.createSalesOrder(ctx, {
          legalEntityId: leId,
          branchId,
          deviceId,
          customerId,
          orderNumber: 'ORD-CR-2',
          orderType: OrderType.TAKEAWAY,
          channel: OrderChannel.POS,
          lines: [{ itemId: itemZeroTaxId, uomId, quantity: '15.0000', unitPrice: '100.0000' }],
          payments: [],
        }),
      ]);

      const succeeded = race.filter((r) => r.status === 'fulfilled');
      const failed = race.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(succeeded).toHaveLength(1);
      expect(failed).toHaveLength(1);
      expect(failed[0]!.reason).toBeInstanceOf(BadRequestException);
      expect((failed[0]!.reason as BadRequestException).getResponse()).toMatchObject({
        code: 'CREDIT_LIMIT_EXCEEDED',
      });
      expect(getCustomerBalance()).toBe(9500);
    });
  });

  describe('Finding 3 — Scope Enforcement across Purchasing, Inventory & Sales Void/Refund', () => {
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const leA = '22222222-2222-4222-8222-222222222221';
    const leB = '22222222-2222-4222-8222-222222222222';
    const branchA = '33333333-3333-4333-8333-333333333331';
    const branchB = '33333333-3333-4333-8333-333333333332';
    const whB = '44444444-4444-4444-8444-444444444442';

    const scopedUserCtx: TenantContext = {
      tenantId,
      userId: 'u-branch-a',
      scopes: ['purchasing.order.create', 'purchasing.invoice.create', 'inventory.receive', 'sales.void'],
      userScopes: [{ scopeType: 'BRANCH', scopeId: branchA, accessMode: 'ALLOW' }],
    };

    it('3. blocks cross-entity/cross-warehouse Purchasing mutations and unpermissioned allowVarianceOverride', async () => {
      const opsFramework = new OperationsFrameworkService({} as any);
      const purchasingService = new PurchasingService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        opsFramework
      );

      // Cross-entity/warehouse PO rejected before any DB write
      await expect(
        purchasingService.createPurchaseOrder(scopedUserCtx, {
          legalEntityId: leB,
          supplierId: 'sup-1',
          warehouseId: whB,
          lines: [],
        } as any)
      ).rejects.toThrow(ForbiddenException);

      // Unpermissioned allowVarianceOverride rejected
      const entityScopedCtx: TenantContext = {
        ...scopedUserCtx,
        userScopes: [{ scopeType: 'LEGAL_ENTITY', scopeId: leA, accessMode: 'ALLOW' }],
      };
      await expect(
        purchasingService.createSupplierInvoice(entityScopedCtx, {
          legalEntityId: leA,
          allowVarianceOverride: true,
          lines: [],
        } as any)
      ).rejects.toThrow(ForbiddenException);
    });

    it('4. blocks cross-branch Inventory receiveStock and Sales voidSalesOrder', async () => {
      const opsFramework = new OperationsFrameworkService({} as any);
      const invDb = {
        withTenantContext: async (_ctx: any, fn: (tx: any) => Promise<any>) =>
          fn({
            select: () => ({
              from: () => ({
                where: async () => [
                  { id: whB, legalEntityId: leB, branchId: branchB, status: 'ACTIVE', allowReceiving: true },
                ],
              }),
            }),
          }),
      };
      const inventoryService = new InventoryService(invDb as any, {} as any, {} as any, opsFramework);
      await expect(
        inventoryService.receiveStock(scopedUserCtx, {
          warehouseId: whB,
          itemId: 'item-1',
          quantity: '5',
          unitCost: '10',
        } as any)
      ).rejects.toThrow(ForbiddenException);

      const salesDb = {
        withTenantContext: async (_ctx: any, fn: (tx: any) => Promise<any>) =>
          fn({
            select: () => ({
              from: () => ({
                where: () => ({
                  for: () => ({
                    limit: async () => [
                      { id: 'ord-b', legalEntityId: leB, branchId: branchB, status: 'PAID' },
                    ],
                  }),
                }),
              }),
            }),
          }),
      };
      const salesService = new SalesService(
        salesDb as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        opsFramework
      );
      await expect(
        salesService.voidSalesOrder(scopedUserCtx, 'ord-b', 'test', 'fake-approver')
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('Finding 5 — Subscription Lifecycle Enforcement & Owner Escape Hatches', () => {
    const past = new Date(Date.now() - 86_400_000);
    const future = new Date(Date.now() + 86_400_000);

    it('5. enforces TRIAL expiry, PAST_DUE, SUSPENDED, CANCELLED, ARCHIVED and honors @AllowBillingAccess & @AllowExpiredReadOnly', () => {
      // Active & valid Trial pass
      expect(() =>
        assertSubscriptionLifecycleAccess('ACTIVE', { status: 'ACTIVE', trialEndsAt: null, graceEndsAt: null }, { method: 'POST' })
      ).not.toThrow();
      expect(() =>
        assertSubscriptionLifecycleAccess('TRIAL', { status: 'TRIAL', trialEndsAt: future, graceEndsAt: null }, { method: 'POST' })
      ).not.toThrow();

      // Expired Trial -> blocks operational POST/GET, allows Billing & ExpiredReadOnly GET, blocks ExpiredReadOnly POST
      expect(() =>
        assertSubscriptionLifecycleAccess('TRIAL', { status: 'TRIAL', trialEndsAt: past, graceEndsAt: null }, { method: 'POST' })
      ).toThrow(ForbiddenException);
      expect(() =>
        assertSubscriptionLifecycleAccess('TRIAL', { status: 'TRIAL', trialEndsAt: past, graceEndsAt: null }, { method: 'POST', allowBillingAccess: true })
      ).not.toThrow();
      expect(() =>
        assertSubscriptionLifecycleAccess('TRIAL', { status: 'TRIAL', trialEndsAt: past, graceEndsAt: null }, { method: 'GET', allowExpiredReadOnly: true })
      ).not.toThrow();
      expect(() =>
        assertSubscriptionLifecycleAccess('TRIAL', { status: 'TRIAL', trialEndsAt: past, graceEndsAt: null }, { method: 'POST', allowExpiredReadOnly: true })
      ).toThrow(ForbiddenException);

      // PAST_DUE -> allows GET & billing POST, blocks operational POST
      expect(() =>
        assertSubscriptionLifecycleAccess('ACTIVE', { status: 'PAST_DUE', trialEndsAt: null, graceEndsAt: null }, { method: 'GET' })
      ).not.toThrow();
      expect(() =>
        assertSubscriptionLifecycleAccess('ACTIVE', { status: 'PAST_DUE', trialEndsAt: null, graceEndsAt: null }, { method: 'POST' })
      ).toThrow(ForbiddenException);
      expect(() =>
        assertSubscriptionLifecycleAccess('ACTIVE', { status: 'PAST_DUE', trialEndsAt: null, graceEndsAt: null }, { method: 'POST', allowBillingAccess: true })
      ).not.toThrow();

      // SUSPENDED -> blocks operational GET/POST, allows Billing escape hatch
      expect(() =>
        assertSubscriptionLifecycleAccess('SUSPENDED', { status: 'SUSPENDED', trialEndsAt: null, graceEndsAt: null }, { method: 'GET' })
      ).toThrow(ForbiddenException);
      expect(() =>
        assertSubscriptionLifecycleAccess('SUSPENDED', { status: 'SUSPENDED', trialEndsAt: null, graceEndsAt: null }, { method: 'POST', allowBillingAccess: true })
      ).not.toThrow();

      // ARCHIVED -> blocks billing POST, allows statutory GET export only
      expect(() =>
        assertSubscriptionLifecycleAccess('ARCHIVED', { status: 'ARCHIVED', trialEndsAt: null, graceEndsAt: null }, { method: 'POST', allowBillingAccess: true })
      ).toThrow(ForbiddenException);
      expect(() =>
        assertSubscriptionLifecycleAccess('ARCHIVED', { status: 'ARCHIVED', trialEndsAt: null, graceEndsAt: null }, { method: 'GET', allowExpiredReadOnly: true })
      ).not.toThrow();
    });
  });

  describe('Finding 6 — Shared Distributed Redis RateLimitStore (Multi-Instance & Fail-Closed)', () => {
    const createHttpContext = (req: any): ExecutionContext =>
      ({
        switchToHttp: () => ({
          getRequest: () => req,
          getResponse: () => ({ header: () => {} }),
        }),
      }) as unknown as ExecutionContext;

    it('6. enforces one shared limit across Instance A and Instance B via shared RedisRateLimitStore, and fails closed (503) on outage', async () => {
      process.env.ENABLE_RATE_LIMIT_IN_TEST = 'true';
      process.env.RATE_LIMIT_MULTI_INSTANCE = 'true';
      process.env.RATE_LIMIT_LOGIN_MAX = '3';
      process.env.RATE_LIMIT_LOGIN_WINDOW_MS = '10000';

      // Shared atomic Redis simulator backing both Instance A and Instance B
      const sharedCounters = new Map<string, { count: number; expiresAt: number }>();
      let redisOnline = true;
      const sharedExecutor = async (cmd: string[]): Promise<unknown> => {
        if (!redisOnline) {
          throw new Error('Redis connection refused');
        }
        if (cmd[0] === 'PING') return 'PONG';
        if (cmd[0] === 'EVAL') {
          const key = cmd[3] || '';
          const windowMs = Number.parseInt(cmd[4] || '60000', 10);
          const now = Date.now();
          let entry = sharedCounters.get(key);
          if (!entry || entry.expiresAt <= now) {
            entry = { count: 0, expiresAt: now + windowMs };
          }
          entry.count += 1;
          sharedCounters.set(key, entry);
          return [entry.count, Math.max(1, entry.expiresAt - now)];
        }
        throw new Error(`Unsupported command ${cmd[0]}`);
      };

      const storeA = new RedisRateLimitStore({
        url: 'rediss://:secret-redis-pass@redis.internal:6380/0',
        timeoutMs: 1000,
        commandExecutor: sharedExecutor,
      });
      const storeB = new RedisRateLimitStore({
        url: 'rediss://:secret-redis-pass@redis.internal:6380/0',
        timeoutMs: 1000,
        commandExecutor: sharedExecutor,
      });
      expect(await storeA.ping()).toBe(true);
      expect(storeA.isDistributed).toBe(true);

      const instanceA = new RateLimitGuard(storeA);
      const instanceB = new RateLimitGuard(storeB);

      const req = {
        url: '/api/v1/auth/login',
        ip: '203.0.113.99',
        body: { email: 'shared@restaurant.sa' },
        headers: {},
      };

      // 3 requests split across Instance A -> Instance B -> Instance A succeed
      await expect(instanceA.canActivate(createHttpContext(req))).resolves.toBe(true);
      await expect(instanceB.canActivate(createHttpContext(req))).resolves.toBe(true);
      await expect(instanceA.canActivate(createHttpContext(req))).resolves.toBe(true);

      // 4th request on Instance B is blocked (429) because the limit is shared in Redis!
      await expect(instanceB.canActivate(createHttpContext(req))).rejects.toThrow(HttpException);

      // Simulate Redis outage -> sensitive route MUST fail closed with 503
      redisOnline = false;
      await expect(instanceA.canActivate(createHttpContext(req))).rejects.toThrow(
        ServiceUnavailableException
      );

      // Invalid URL format fails fast on construction
      expect(() => new RedisRateLimitStore({ url: 'http://invalid-protocol:6379' })).toThrow();

      // Verify RESP2 encoder & parser directly (AUTH, PING, EVAL array, errors)
      expect(encodeRespCommand(['AUTH', 'secret']).toString('utf8')).toBe(
        '*2\r\n$4\r\nAUTH\r\n$6\r\nsecret\r\n'
      );
      expect(tryParseResp(Buffer.from('+PONG\r\n'))?.value).toBe('PONG');
      expect(tryParseResp(Buffer.from('*2\r\n:3\r\n:9500\r\n'))?.value).toEqual([3, 9500]);
      expect(tryParseResp(Buffer.from('-WRONGPASS invalid\r\n'))?.value).toBeInstanceOf(Error);
    });
  });
});
