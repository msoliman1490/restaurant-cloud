import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq, gte, lte, sql } from 'drizzle-orm';
import {
  legalEntities,
  branches,
  warehouses,
  fiscalYears,
  fiscalPeriods,
} from '@restaurant-cloud/database';
import {
  BusinessType,
  CompanyInitializationStatus,
  FiscalPeriodStatus,
  FiscalYearStatus,
  TenantContext,
} from '@restaurant-cloud/domain-kernel';
import { DatabaseService } from '../../database/database.service';
import { AuditService } from '../../modules/audit/audit.service';
import { OperationsFrameworkService } from './operations-framework.service';
import { CoaProvisioningService, CoaProvisionResult } from './coa-provisioning.service';

export interface InitializeLegalEntityOptions {
  tenantId: string;
  legalEntityId: string;
  actorId?: string | null;
  currency?: string;
  timezone?: string;
  fiscalYearStartMonth?: number;
  fiscalYearStartDay?: number;
  initializeFiscalYear?: boolean;
  createDefaultBranch?: boolean;
  createDefaultWarehouse?: boolean;
  defaultBranchBusinessType?: BusinessType | string;
  defaultBranchCode?: string;
  defaultBranchName?: string;
  defaultWarehouseName?: string;
  idempotencyKey?: string | null;
  referenceDate?: Date;
}

export interface CompanyInitializationResult {
  legalEntityId: string;
  initializationStatus: CompanyInitializationStatus;
  idempotentHit: boolean;
  alreadyInitialized: boolean;
  coa: CoaProvisionResult | null;
  fiscalYear: {
    id: string;
    yearCode: string;
    startDate: Date;
    endDate: Date;
    created: boolean;
    periodsCount: number;
    periodsCreated: number;
  } | null;
  branch: {
    id: string;
    code: string;
    name: string;
    created: boolean;
  } | null;
  warehouse: {
    id: string;
    code: string;
    name: string;
    branchId: string | null;
    created: boolean;
  } | null;
  warnings: string[];
}

@Injectable()
export class CompanyInitializationService {
  constructor(
    private readonly dbService: DatabaseService,
    private readonly auditService: AuditService,
    private readonly opsFramework: OperationsFrameworkService,
    private readonly coaProvisioning: CoaProvisioningService,
  ) {}

  /**
   * Computes exact fiscal year boundaries [startDate, endDate] covering `refDate`
   * based on configurable (startMonth: 1..12, startDay: 1..28), never hardcoding Jan 1.
   */
  computeFiscalYearRange(startMonth: number, startDay: number, refDate: Date = new Date()) {
    const m = Math.min(12, Math.max(1, Math.trunc(startMonth || 1)));
    const d = Math.min(28, Math.max(1, Math.trunc(startDay || 1)));

    const refYear = refDate.getUTCFullYear();
    const candidateStart = new Date(Date.UTC(refYear, m - 1, d, 0, 0, 0, 0));
    const fyStartYear = refDate >= candidateStart ? refYear : refYear - 1;

    const startDate = new Date(Date.UTC(fyStartYear, m - 1, d, 0, 0, 0, 0));
    const nextYearStart = new Date(Date.UTC(fyStartYear + 1, m - 1, d, 0, 0, 0, 0));
    const endDate = new Date(nextYearStart.getTime() - 1); // 23:59:59.999Z of previous day

    const endYear = endDate.getUTCFullYear();
    const yearCode = fyStartYear === endYear ? `FY${fyStartYear}` : `FY${fyStartYear}-${endYear}`;
    const yearName =
      fyStartYear === endYear
        ? `السنة المالية ${fyStartYear}`
        : `السنة المالية ${fyStartYear}/${endYear}`;

    return { startDate, endDate, yearCode, yearName, startMonth: m, startDay: d };
  }

  /**
   * Generates 12 contiguous monthly accounting period boundaries within [startDate, endDate].
   */
  compute12PeriodRanges(startDate: Date, endDate: Date, yearCode: string) {
    const periods: Array<{
      periodNumber: number;
      periodName: string;
      startDate: Date;
      endDate: Date;
    }> = [];

    const baseYear = startDate.getUTCFullYear();
    const baseMonth = startDate.getUTCMonth();
    const baseDay = startDate.getUTCDate();

    for (let idx = 0; idx < 12; idx++) {
      const pStart = new Date(Date.UTC(baseYear, baseMonth + idx, baseDay, 0, 0, 0, 0));
      const nextStart = new Date(Date.UTC(baseYear, baseMonth + idx + 1, baseDay, 0, 0, 0, 0));
      const pEnd = idx === 11 ? endDate : new Date(nextStart.getTime() - 1);
      periods.push({
        periodNumber: idx + 1,
        periodName: `${yearCode}-P${String(idx + 1).padStart(2, '0')}`,
        startDate: pStart,
        endDate: pEnd,
      });
    }

    return periods;
  }

  /**
   * Core atomic initialization orchestrator executed inside the caller's transaction (`tx`).
   * Used by both `TenantService.onboardTenant` and `TenantService.createLegalEntity`,
   * as well as standalone `initializeLegalEntity`.
   */
  async initializeLegalEntityInTx(
    tx: any,
    opts: InitializeLegalEntityOptions,
  ): Promise<CompanyInitializationResult> {
    const warnings: string[] = [];

    // 1. Company-scoped transaction advisory lock + row lock on legal_entities
    const lockScope = `company-init:${opts.tenantId}:${opts.legalEntityId}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockScope}))`);

    const [entity] = await tx
      .select()
      .from(legalEntities)
      .where(
        and(
          eq(legalEntities.tenantId, opts.tenantId),
          eq(legalEntities.id, opts.legalEntityId),
        ),
      )
      .for('update')
      .limit(1);

    if (!entity) {
      throw new NotFoundException(`المنشأة القانونية '${opts.legalEntityId}' غير موجودة`);
    }

    const cleanIdempKey = opts.idempotencyKey?.trim() || null;

    // 2. Idempotency check: same key on already INITIALIZED entity -> return cached summary
    if (
      cleanIdempKey &&
      entity.initializationIdempotencyKey === cleanIdempKey &&
      entity.initializationStatus === CompanyInitializationStatus.INITIALIZED
    ) {
      return await this.buildCurrentStateSummaryInTx(tx, entity, true, true, null, warnings);
    }

    // If already INITIALIZED (different key or no key) -> safe idempotent no-op without duplicating anything
    if (entity.initializationStatus === CompanyInitializationStatus.INITIALIZED) {
      return await this.buildCurrentStateSummaryInTx(tx, entity, false, true, null, warnings);
    }

    const now = new Date();

    // 3. Mark INITIALIZING inside the atomic transaction
    await tx
      .update(legalEntities)
      .set({
        initializationStatus: CompanyInitializationStatus.INITIALIZING,
        initializationLastAttemptAt: now,
        initializationError: null,
      })
      .where(eq(legalEntities.id, entity.id));

    const currency = opts.currency || entity.functionalCurrency || 'SAR';
    const timezone = opts.timezone || entity.timezone || 'Asia/Riyadh';

    // 4. Step A — COA, Account Mappings & Document Sequences (reuses CoaProvisioningService)
    const coaResult = await this.coaProvisioning.provisionLegalEntityDefaultsInTx(tx, {
      tenantId: opts.tenantId,
      legalEntityId: entity.id,
      actorId: opts.actorId ?? null,
      currency,
    });

    // 5. Step B — Configurable Fiscal Year & 12 Periods (never overwrites existing FY/periods)
    let fySummary: CompanyInitializationResult['fiscalYear'] = null;
    let partialFiscalState = false;

    if (opts.initializeFiscalYear !== false) {
      const startMonth = opts.fiscalYearStartMonth ?? entity.fiscalYearStartMonth ?? 1;
      const startDay = opts.fiscalYearStartDay ?? entity.fiscalYearStartDay ?? 1;

      const existingFys = await tx
        .select()
        .from(fiscalYears)
        .where(
          and(
            eq(fiscalYears.tenantId, opts.tenantId),
            eq(fiscalYears.legalEntityId, entity.id),
          ),
        )
        .orderBy(asc(fiscalYears.startDate));

      if (existingFys.length > 0) {
        // Respect existing fiscal year — never overwrite or recreate
        const activeFy = existingFys[existingFys.length - 1]!;
        const existingPeriods = await tx
          .select()
          .from(fiscalPeriods)
          .where(
            and(
              eq(fiscalPeriods.tenantId, opts.tenantId),
              eq(fiscalPeriods.legalEntityId, entity.id),
              eq(fiscalPeriods.fiscalYearId, activeFy.id),
            ),
          );

        let periodsCreated = 0;
        if (existingPeriods.length === 0) {
          const ranges = this.compute12PeriodRanges(
            new Date(activeFy.startDate),
            new Date(activeFy.endDate),
            activeFy.yearCode,
          );
          for (const r of ranges) {
            const [insP] = await tx
              .insert(fiscalPeriods)
              .values({
                tenantId: opts.tenantId,
                legalEntityId: entity.id,
                fiscalYearId: activeFy.id,
                periodNumber: r.periodNumber,
                periodName: r.periodName,
                startDate: r.startDate,
                endDate: r.endDate,
                status: FiscalPeriodStatus.OPEN,
              })
              .onConflictDoNothing()
              .returning({ id: fiscalPeriods.id });
            if (insP) periodsCreated++;
          }
        } else if (existingPeriods.length < 12) {
          partialFiscalState = true;
          warnings.push(
            `السنة المالية '${activeFy.yearCode}' تحتوي على ${existingPeriods.length} فترات فقط (أقل من 12)؛ لم يتم تعديلها تلقائياً للحفاظ على سلامة البيانات.`,
          );
        }

        fySummary = {
          id: activeFy.id,
          yearCode: activeFy.yearCode,
          startDate: new Date(activeFy.startDate),
          endDate: new Date(activeFy.endDate),
          created: false,
          periodsCount: existingPeriods.length + periodsCreated,
          periodsCreated,
        };
      } else {
        const range = this.computeFiscalYearRange(startMonth, startDay, opts.referenceDate);

        // Guard: if orphan fiscal_periods already exist overlapping this range, do not overwrite them
        const overlappingPeriods = await tx
          .select({ id: fiscalPeriods.id })
          .from(fiscalPeriods)
          .where(
            and(
              eq(fiscalPeriods.tenantId, opts.tenantId),
              eq(fiscalPeriods.legalEntityId, entity.id),
              lte(fiscalPeriods.startDate, range.endDate),
              gte(fiscalPeriods.endDate, range.startDate),
            ),
          );

        if (overlappingPeriods.length > 0) {
          partialFiscalState = true;
          warnings.push(
            `توجد ${overlappingPeriods.length} فترات مالية مسبقة متداخلة مع '${range.yearCode}' دون سجل سنة مالية؛ يتطلب الأمر معالجة يدوية محكومة.`,
          );
        } else {
          const [insertedFy] = await tx
            .insert(fiscalYears)
            .values({
              tenantId: opts.tenantId,
              legalEntityId: entity.id,
              yearCode: range.yearCode,
              yearName: range.yearName,
              startDate: range.startDate,
              endDate: range.endDate,
              status: FiscalYearStatus.OPEN,
              createdBy: opts.actorId ?? null,
            })
            .onConflictDoNothing()
            .returning();

          const fy =
            insertedFy ??
            (
              await tx
                .select()
                .from(fiscalYears)
                .where(
                  and(
                    eq(fiscalYears.tenantId, opts.tenantId),
                    eq(fiscalYears.legalEntityId, entity.id),
                    eq(fiscalYears.yearCode, range.yearCode),
                  ),
                )
                .limit(1)
            )[0];

          if (!fy) {
            throw new BadRequestException('تعذر إنشاء السنة المالية الافتراضية للشركة');
          }

          const ranges = this.compute12PeriodRanges(range.startDate, range.endDate, fy.yearCode);
          let periodsCreated = 0;
          for (const r of ranges) {
            const [insP] = await tx
              .insert(fiscalPeriods)
              .values({
                tenantId: opts.tenantId,
                legalEntityId: entity.id,
                fiscalYearId: fy.id,
                periodNumber: r.periodNumber,
                periodName: r.periodName,
                startDate: r.startDate,
                endDate: r.endDate,
                status: FiscalPeriodStatus.OPEN,
              })
              .onConflictDoNothing()
              .returning({ id: fiscalPeriods.id });
            if (insP) periodsCreated++;
          }

          fySummary = {
            id: fy.id,
            yearCode: fy.yearCode,
            startDate: new Date(fy.startDate),
            endDate: new Date(fy.endDate),
            created: Boolean(insertedFy),
            periodsCount: periodsCreated,
            periodsCreated,
          };
        }
      }
    }

    // 6. Step C — Default Branch Initialization (reuses existing valid branch if present)
    let branchSummary: CompanyInitializationResult['branch'] = null;
    const existingBranches = await tx
      .select()
      .from(branches)
      .where(
        and(
          eq(branches.tenantId, opts.tenantId),
          eq(branches.legalEntityId, entity.id),
        ),
      )
      .orderBy(asc(branches.createdAt));

    if (existingBranches.length > 0) {
      const br = existingBranches[0]!;
      branchSummary = { id: br.id, code: br.code, name: br.name, created: false };
    } else if (opts.createDefaultBranch !== false) {
      const brCode = opts.defaultBranchCode?.trim() || 'BR-01';
      const brName = opts.defaultBranchName?.trim() || 'الفرع الرئيسي';
      const [insBr] = await tx
        .insert(branches)
        .values({
          tenantId: opts.tenantId,
          legalEntityId: entity.id,
          code: brCode,
          name: brName,
          businessType: (opts.defaultBranchBusinessType as any) || BusinessType.RESTAURANT,
          timezone,
        })
        .onConflictDoNothing()
        .returning();

      const br =
        insBr ??
        (
          await tx
            .select()
            .from(branches)
            .where(
              and(
                eq(branches.tenantId, opts.tenantId),
                eq(branches.legalEntityId, entity.id),
                eq(branches.code, brCode),
              ),
            )
            .limit(1)
        )[0];

      if (!br) {
        throw new BadRequestException('تعذر إنشاء الفرع الافتراضي للشركة');
      }
      branchSummary = { id: br.id, code: br.code, name: br.name, created: Boolean(insBr) };
    }

    // 7. Step D — Default Warehouse Initialization (respects tenant-wide unique warehouse code)
    let warehouseSummary: CompanyInitializationResult['warehouse'] = null;
    const existingWarehouses = await tx
      .select()
      .from(warehouses)
      .where(
        and(
          eq(warehouses.tenantId, opts.tenantId),
          eq(warehouses.legalEntityId, entity.id),
        ),
      )
      .orderBy(asc(warehouses.createdAt));

    if (existingWarehouses.length > 0) {
      const wh = existingWarehouses[0]!;
      warehouseSummary = {
        id: wh.id,
        code: wh.code,
        name: wh.name,
        branchId: wh.branchId ?? null,
        created: false,
      };
    } else if (opts.createDefaultWarehouse !== false) {
      // Serialize tenant-wide warehouse code allocation (idx_warehouses_tenant_code is tenant-scoped)
      const whLockScope = `warehouse-code:${opts.tenantId}`;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${whLockScope}))`);

      // Re-check if this entity already has a warehouse after acquiring lock
      const [existingEntityWh] = await tx
        .select()
        .from(warehouses)
        .where(and(eq(warehouses.tenantId, opts.tenantId), eq(warehouses.legalEntityId, entity.id)))
        .limit(1);

      if (existingEntityWh) {
        warehouseSummary = {
          id: existingEntityWh.id,
          code: existingEntityWh.code,
          name: existingEntityWh.name,
          branchId: existingEntityWh.branchId ?? null,
          created: false,
        };
      } else {
        const [wh01Taken] = await tx
          .select({ id: warehouses.id })
          .from(warehouses)
          .where(and(eq(warehouses.tenantId, opts.tenantId), eq(warehouses.code, 'WH-01')))
          .limit(1);

        const entityFallbackCode = `WH-${entity.id.replace(/-/g, '').slice(0, 6).toUpperCase()}`;
        const whCode = wh01Taken ? entityFallbackCode : 'WH-01';
        const whName = opts.defaultWarehouseName?.trim() || 'المستودع الرئيسي';

        const [insWh] = await tx
          .insert(warehouses)
          .values({
            tenantId: opts.tenantId,
            legalEntityId: entity.id,
            branchId: branchSummary?.id ?? null,
            code: whCode,
            name: whName,
            nameAr: whName,
            nameEn: 'Main Warehouse',
            status: 'ACTIVE',
            allowReceiving: true,
            allowIssuing: true,
            allowTransfer: true,
          })
          .onConflictDoNothing()
          .returning();

        const wh =
          insWh ??
          (
            await tx
              .select()
              .from(warehouses)
              .where(
                and(
                  eq(warehouses.tenantId, opts.tenantId),
                  eq(warehouses.legalEntityId, entity.id),
                ),
              )
              .limit(1)
          )[0];

        if (!wh) {
          throw new BadRequestException('تعذر إنشاء المستودع الافتراضي للشركة');
        }
        warehouseSummary = {
          id: wh.id,
          code: wh.code,
          name: wh.name,
          branchId: wh.branchId ?? null,
          created: Boolean(insWh),
        };
      }
    }

    // 8. Persist Final Initialization Status & Audit Log
    const finalStatus = partialFiscalState
      ? CompanyInitializationStatus.PARTIALLY_INITIALIZED
      : CompanyInitializationStatus.INITIALIZED;

    await tx
      .update(legalEntities)
      .set({
        fiscalYearStartMonth: opts.fiscalYearStartMonth ?? entity.fiscalYearStartMonth ?? 1,
        fiscalYearStartDay: opts.fiscalYearStartDay ?? entity.fiscalYearStartDay ?? 1,
        initializationStatus: finalStatus,
        initializedAt: finalStatus === CompanyInitializationStatus.INITIALIZED ? new Date() : null,
        initializationLastAttemptAt: now,
        initializationError: warnings.length > 0 ? warnings.join(' | ').slice(0, 500) : null,
        initializedBy: opts.actorId ?? null,
        initializationIdempotencyKey: cleanIdempKey ?? entity.initializationIdempotencyKey ?? null,
      })
      .where(eq(legalEntities.id, entity.id));

    await this.auditService.log(
      {
        tenantId: opts.tenantId,
        actorId: opts.actorId || undefined,
        action: 'COMPANY_INITIALIZED',
        entityType: 'legal_entity',
        entityId: entity.id,
        afterState: {
          initializationStatus: finalStatus,
          coa: coaResult,
          fiscalYearCode: fySummary?.yearCode ?? null,
          periodsCount: fySummary?.periodsCount ?? 0,
          branchCode: branchSummary?.code ?? null,
          warehouseCode: warehouseSummary?.code ?? null,
          warnings,
        },
      },
      tx,
    );

    return {
      legalEntityId: entity.id,
      initializationStatus: finalStatus,
      idempotentHit: false,
      alreadyInitialized: false,
      coa: coaResult,
      fiscalYear: fySummary,
      branch: branchSummary,
      warehouse: warehouseSummary,
      warnings,
    };
  }

  /**
   * Standalone transactional, RBAC- and scope-validated initialization entry point.
   */
  async initializeLegalEntity(
    context: TenantContext,
    legalEntityId: string,
    options?: Partial<
      Pick<
        InitializeLegalEntityOptions,
        | 'fiscalYearStartMonth'
        | 'fiscalYearStartDay'
        | 'initializeFiscalYear'
        | 'createDefaultBranch'
        | 'createDefaultWarehouse'
        | 'defaultBranchBusinessType'
        | 'idempotencyKey'
        | 'referenceDate'
      >
    >,
  ): Promise<CompanyInitializationResult> {
    // Enforce server-side scope: must have TENANT or matching LEGAL_ENTITY scope (never branch-only)
    this.assertLegalEntityAdminScope(context, legalEntityId);

    return await this.dbService.withTenantContext(context, async (tx) => {
      return await this.initializeLegalEntityInTx(tx, {
        tenantId: context.tenantId,
        legalEntityId,
        actorId: context.userId,
        fiscalYearStartMonth: options?.fiscalYearStartMonth,
        fiscalYearStartDay: options?.fiscalYearStartDay,
        initializeFiscalYear: options?.initializeFiscalYear,
        createDefaultBranch: options?.createDefaultBranch,
        createDefaultWarehouse: options?.createDefaultWarehouse,
        defaultBranchBusinessType: options?.defaultBranchBusinessType,
        idempotencyKey: options?.idempotencyKey,
        referenceDate: options?.referenceDate,
      });
    });
  }

  /**
   * Verifies that the caller is authorized at TENANT or matching LEGAL_ENTITY level
   * (branch-restricted users cannot initialize or create companies).
   */
  assertLegalEntityAdminScope(context: TenantContext, legalEntityId?: string) {
    if ((context.scopes || []).includes('*')) return;

    const userScopes = (context.userScopes || []).filter((s: any) => s?.accessMode !== 'DENY');
    if (userScopes.length === 0) {
      throw new ForbiddenException(
        'المستخدم ليس لديه نطاق صلاحيات محدد في هذا المستأجر (مطلوب نطاق TENANT أو LEGAL_ENTITY).',
      );
    }

    if (legalEntityId) {
      this.opsFramework.verifyScope(context, userScopes, { legalEntityId });
    }

    const hasBroadScope = userScopes.some(
      (s) =>
        s.scopeType === 'GLOBAL' ||
        s.scopeType === 'TENANT' ||
        (legalEntityId &&
          s.scopeType === 'LEGAL_ENTITY' &&
          (s.scopeId === legalEntityId || s.scopeEntityId === legalEntityId)),
    );
    if (!hasBroadScope) {
      throw new ForbiddenException(
        'المستخدم المقيد بفرع أو نطاق مختلف لا يملك صلاحية إنشاء أو تهيئة شركة قانونية.',
      );
    }
  }

  private async buildCurrentStateSummaryInTx(
    tx: any,
    entity: any,
    idempotentHit: boolean,
    alreadyInitialized: boolean,
    coa: CoaProvisionResult | null,
    warnings: string[],
  ): Promise<CompanyInitializationResult> {
    const [fy] = await tx
      .select()
      .from(fiscalYears)
      .where(
        and(
          eq(fiscalYears.tenantId, entity.tenantId),
          eq(fiscalYears.legalEntityId, entity.id),
        ),
      )
      .orderBy(asc(fiscalYears.startDate))
      .limit(1);

    const periodsCnt = fy
      ? (
          await tx
            .select({ cnt: sql<number>`count(*)::int` })
            .from(fiscalPeriods)
            .where(
              and(
                eq(fiscalPeriods.tenantId, entity.tenantId),
                eq(fiscalPeriods.fiscalYearId, fy.id),
              ),
            )
        )[0]?.cnt ?? 0
      : 0;

    const [br] = await tx
      .select()
      .from(branches)
      .where(and(eq(branches.tenantId, entity.tenantId), eq(branches.legalEntityId, entity.id)))
      .orderBy(asc(branches.createdAt))
      .limit(1);

    const [wh] = await tx
      .select()
      .from(warehouses)
      .where(and(eq(warehouses.tenantId, entity.tenantId), eq(warehouses.legalEntityId, entity.id)))
      .orderBy(asc(warehouses.createdAt))
      .limit(1);

    return {
      legalEntityId: entity.id,
      initializationStatus: entity.initializationStatus as CompanyInitializationStatus,
      idempotentHit,
      alreadyInitialized,
      coa,
      fiscalYear: fy
        ? {
            id: fy.id,
            yearCode: fy.yearCode,
            startDate: new Date(fy.startDate),
            endDate: new Date(fy.endDate),
            created: false,
            periodsCount: periodsCnt,
            periodsCreated: 0,
          }
        : null,
      branch: br ? { id: br.id, code: br.code, name: br.name, created: false } : null,
      warehouse: wh
        ? { id: wh.id, code: wh.code, name: wh.name, branchId: wh.branchId ?? null, created: false }
        : null,
      warnings,
    };
  }
}
