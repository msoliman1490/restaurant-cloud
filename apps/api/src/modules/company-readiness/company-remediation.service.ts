import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import {
  legalEntities,
  chartOfAccounts,
  accountMappings,
  fiscalYears,
  fiscalPeriods,
  branches,
  warehouses,
  documentSequences,
  companyRemediationLogs,
  journalEntries,
} from '@restaurant-cloud/database';
import {
  BusinessType,
  CompanyInitializationStatus,
  FiscalPeriodStatus,
  FiscalYearStatus,
  RemediationActionType,
  RemediationExecutionStatus,
  TenantContext,
} from '@restaurant-cloud/domain-kernel';
import {
  RemediationExecuteRequest,
  RemediationPreviewRequest,
} from '@restaurant-cloud/shared-contracts';
import { DatabaseService } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import {
  CoaProvisioningService,
  STANDARD_COA_TEMPLATE,
} from '../../common/operations/coa-provisioning.service';
import { CompanyInitializationService } from '../../common/operations/company-initialization.service';
import { DEFAULT_PREFIX_MAP } from '../../common/operations/document-numbering.service';
import { CompanyReadinessService, EntityReadinessReport } from './company-readiness.service';

export interface RemediationPreviewPlan {
  previewHash: string;
  actionType: RemediationActionType;
  legalEntityId: string;
  legalName: string;
  canExecute: boolean;
  requiresReview: boolean;
  requiresReviewReason?: string;
  readinessBefore: string;
  currentState: Record<string, any>;
  proposedState: Record<string, any>;
  recordsToCreate: Array<{ entity: string; count: number; summary: string }>;
  recordsToModify: Array<{ entity: string; id?: string; summary: string }>;
  untouchedRecords: string[];
  risks: string[];
  dependencies: string[];
  expectedReadinessImprovement: string;
  candidates?: Array<{
    accountId: string;
    accountCode: string;
    name: string;
    accountType: string;
    normalBalance: string;
    confidence: 'HIGH' | 'MEDIUM';
  }>;
}

@Injectable()
export class CompanyRemediationService {
  constructor(
    private readonly dbService: DatabaseService,
    private readonly auditService: AuditService,
    private readonly readinessService: CompanyReadinessService,
    private readonly coaProvisioning: CoaProvisioningService,
    private readonly companyInit: CompanyInitializationService,
  ) {}

  private computePreviewHash(
    stateHash: string,
    dto: RemediationPreviewRequest,
  ): string {
    const normalized = {
      stateHash,
      actionType: dto.actionType,
      mappingId: dto.mappingId ?? null,
      targetAccountId: dto.targetAccountId ?? null,
      fiscalYearStartMonth: dto.fiscalYearStartMonth ?? null,
      fiscalYearStartDay: dto.fiscalYearStartDay ?? null,
      branchCode: dto.branchCode ?? null,
      branchName: dto.branchName ?? null,
      warehouseCode: dto.warehouseCode ?? null,
      warehouseName: dto.warehouseName ?? null,
    };
    return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  }

  /**
   * Mode 2: Pure Read-Only Preview / Dry Run inside caller's transaction.
   * ZERO database writes.
   */
  async buildPreviewInTx(
    tx: any,
    tenantId: string,
    legalEntityId: string,
    dto: RemediationPreviewRequest,
  ): Promise<{ plan: RemediationPreviewPlan; readiness: EntityReadinessReport }> {
    const readiness = await this.readinessService.evaluateEntityInTx(tx, tenantId, legalEntityId);
    const previewHash = this.computePreviewHash(readiness.stateHash, dto);

    const baseUntouched = [
      'القيود المحاسبية التاريخية (journal_entries / journal_lines)',
      'الأرصدة المحاسبية ودفتر الأستاذ التاريخي',
      'أرقام المستندات المخصصة مسبقًا وسجلات ZATCA',
      'حركات المخزون التاريخية',
    ];

    // =========================================================================
    // 1. PROVISION_MISSING_COA
    // =========================================================================
    if (dto.actionType === RemediationActionType.PROVISION_MISSING_COA) {
      const hasCoa = readiness.details.accounting.coaCount > 0;
      const hasMappings = readiness.details.accounting.mappingsCount > 0;
      const hasJournals = readiness.details.accounting.journalEntriesCount > 0;

      const blockedReasons: string[] = [];
      if (hasCoa) blockedReasons.push(`الشركة تمتلك بالفعل ${readiness.details.accounting.coaCount} حسابًا — يُمنع استبدال أو إعادة إنشاء دليل حسابات قائم.`);
      if (hasMappings) blockedReasons.push(`الشركة تمتلك بالفعل ${readiness.details.accounting.mappingsCount} ربط حسابات.`);
      if (hasJournals) blockedReasons.push(`توجد ${readiness.details.accounting.journalEntriesCount} قيود محاسبية تاريخية.`);

      const canExecute = blockedReasons.length === 0;
      const missingSeqCount = readiness.details.operational.missingSequenceTypes.length;

      return {
        readiness,
        plan: {
          previewHash,
          actionType: dto.actionType,
          legalEntityId,
          legalName: readiness.legalName,
          canExecute,
          requiresReview: !canExecute,
          requiresReviewReason: blockedReasons.join(' ') || undefined,
          readinessBefore: readiness.readinessStatus,
          currentState: {
            coaCount: readiness.details.accounting.coaCount,
            mappingsCount: readiness.details.accounting.mappingsCount,
            sequencesCount: readiness.details.operational.documentSequencesCount,
            journalEntriesCount: readiness.details.accounting.journalEntriesCount,
          },
          proposedState: canExecute
            ? {
                coaCount: STANDARD_COA_TEMPLATE.length,
                mappingsCount: STANDARD_COA_TEMPLATE.filter((n) => n.mappingKey).length,
                sequencesCount: Object.keys(DEFAULT_PREFIX_MAP).length,
              }
            : { unchanged: true },
          recordsToCreate: canExecute
            ? [
                { entity: 'chart_of_accounts', count: STANDARD_COA_TEMPLATE.length, summary: `إنشاء ${STANDARD_COA_TEMPLATE.length} حسابًا وفق قالب المرحلة 4A المعتمد` },
                { entity: 'account_mappings', count: STANDARD_COA_TEMPLATE.filter((n) => n.mappingKey).length, summary: 'إنشاء روابط الحسابات القياسية الـ 33' },
                ...(missingSeqCount > 0
                  ? [{ entity: 'document_sequences', count: missingSeqCount, summary: `إنشاء ${missingSeqCount} تسلسل ترقيم مفقود` }]
                  : []),
              ]
            : [],
          recordsToModify: [],
          untouchedRecords: [...baseUntouched, 'السنوات المالية والفترات القائمة', 'الفروع والمستودعات القائمة'],
          risks: canExecute
            ? ['منخفض: الشركة لا تحتوي على دليل حسابات أو قيود تاريخية.']
            : ['محجوب: وجود حسابات أو قيود قائمة يمنع التهيئة الآلية لحماية البيانات التاريخية.'],
          dependencies: ['CoaProvisioningService (Phase 4A 47-account template)'],
          expectedReadinessImprovement: canExecute
            ? 'حل فحص ACC_COA_EXISTS وACC_MAPPINGS_EXIST وOPS_DOCUMENT_SEQUENCES'
            : 'لا يوجد تغيير (يتطلب مراجعة)',
        },
      };
    }

    // =========================================================================
    // 2. REMAP_INVALID_MAPPING
    // =========================================================================
    if (dto.actionType === RemediationActionType.REMAP_INVALID_MAPPING) {
      if (!dto.mappingId) {
        throw new BadRequestException('يجب تحديد معرف الربط المحاسبي (mappingId) لمعاينة معالجة الربط غير الصالح.');
      }

      const invalidItem = readiness.details.accounting.invalidMappings.find(
        (m) => m.mappingId === dto.mappingId,
      );
      if (!invalidItem) {
        return {
          readiness,
          plan: {
            previewHash,
            actionType: dto.actionType,
            legalEntityId,
            legalName: readiness.legalName,
            canExecute: false,
            requiresReview: true,
            requiresReviewReason: 'الربط المحدد غير موجود أو صالح بالفعل.',
            readinessBefore: readiness.readinessStatus,
            currentState: { mappingId: dto.mappingId },
            proposedState: { unchanged: true },
            recordsToCreate: [],
            recordsToModify: [],
            untouchedRecords: baseUntouched,
            risks: [],
            dependencies: [],
            expectedReadinessImprovement: 'لا يوجد تغيير',
          },
        };
      }

      const templateSpec = STANDARD_COA_TEMPLATE.find((t) => t.mappingKey === invalidItem.mappingKey);
      const expectedType = templateSpec?.accountType ?? invalidItem.accountType;
      const expectedNormal = templateSpec?.normalBalance ?? invalidItem.normalBalance;
      const isUnknownCustom = !templateSpec && (expectedType === 'UNKNOWN' || expectedNormal === 'UNKNOWN');

      const allEntityCoa = await tx
        .select()
        .from(chartOfAccounts)
        .where(
          and(
            eq(chartOfAccounts.tenantId, tenantId),
            eq(chartOfAccounts.legalEntityId, legalEntityId),
            eq(chartOfAccounts.status, 'ACTIVE'),
            eq(chartOfAccounts.isPostable, true),
          ),
        );

      const matchingCandidates = allEntityCoa
        .filter(
          (acc: any) =>
            acc.id !== invalidItem.accountId &&
            (isUnknownCustom || (acc.accountType === expectedType && acc.normalBalance === expectedNormal)),
        )
        .map((acc: any) => ({
          accountId: acc.id,
          accountCode: acc.accountCode,
          name: acc.name,
          accountType: acc.accountType,
          normalBalance: acc.normalBalance,
          confidence: (!isUnknownCustom && templateSpec && acc.accountCode === templateSpec.accountCode ? 'HIGH' : 'MEDIUM') as 'HIGH' | 'MEDIUM',
        }));

      let chosenAccount: any = null;
      let requiresReviewReason: string | undefined;

      if (dto.targetAccountId) {
        const explicit = allEntityCoa.find((a: any) => a.id === dto.targetAccountId);
        if (!explicit) {
          requiresReviewReason = 'الحساب البديل المختار غير موجود في هذه الشركة أو غير نشط أو غير قابل للترحيل.';
        } else if (!isUnknownCustom && (explicit.accountType !== expectedType || explicit.normalBalance !== expectedNormal)) {
          requiresReviewReason = `عدم تطابق نوع الحساب أو الطبيعة المحاسبية: المطلوب (${expectedType}/${expectedNormal}) بينما المختار (${explicit.accountType}/${explicit.normalBalance}).`;
        } else {
          chosenAccount = explicit;
        }
      } else {
        const highConf = matchingCandidates.filter((c: any) => c.confidence === 'HIGH');
        if (!isUnknownCustom && highConf.length === 1) {
          chosenAccount = allEntityCoa.find((a: any) => a.id === highConf[0].accountId);
        } else if (!isUnknownCustom && matchingCandidates.length === 1) {
          chosenAccount = allEntityCoa.find((a: any) => a.id === matchingCandidates[0].accountId);
        } else {
          requiresReviewReason =
            matchingCandidates.length === 0
              ? `لا يوجد حساب بديل نشط وقابل للترحيل مطابق للنوع (${expectedType}/${expectedNormal}) — يتطلب مراجعة محاسبية (REQUIRES_REVIEW).`
              : `يوجد ${matchingCandidates.length} حسابات مرشحة متطابقة؛ يجب على المحاسب تحديد targetAccountId صراحة (لا يتم التخمين آليًا).`;
        }
      }

      const canExecute = Boolean(chosenAccount) && !requiresReviewReason;

      return {
        readiness,
        plan: {
          previewHash,
          actionType: dto.actionType,
          legalEntityId,
          legalName: readiness.legalName,
          canExecute,
          requiresReview: !canExecute,
          requiresReviewReason,
          readinessBefore: readiness.readinessStatus,
          currentState: {
            mappingId: invalidItem.mappingId,
            mappingKey: invalidItem.mappingKey,
            branchId: invalidItem.branchId,
            currentAccountId: invalidItem.accountId,
            currentAccountCode: invalidItem.accountCode,
            currentAccountName: invalidItem.accountName,
            invalidReason: invalidItem.reason,
          },
          proposedState: chosenAccount
            ? {
                mappingId: invalidItem.mappingId,
                mappingKey: invalidItem.mappingKey,
                newAccountId: chosenAccount.id,
                newAccountCode: chosenAccount.accountCode,
                newAccountName: chosenAccount.name,
                accountType: chosenAccount.accountType,
                normalBalance: chosenAccount.normalBalance,
              }
            : { status: 'REQUIRES_REVIEW' },
          recordsToCreate: [],
          recordsToModify: chosenAccount
            ? [
                {
                  entity: 'account_mappings',
                  id: invalidItem.mappingId,
                  summary: `تحديث ربط ${invalidItem.mappingKey} من ${invalidItem.accountCode} إلى ${chosenAccount.accountCode} (${chosenAccount.name})`,
                },
              ]
            : [],
          untouchedRecords: [
            ...baseUntouched,
            'جميع القيود المرحلة سابقًا على الحساب القديم تبقى كما هي دون تعديل رجعي',
          ],
          risks: [
            'تؤثر العملية فقط على القيود المحاسبية المستقبلية لمفتاح الربط المحدد.',
            'لن يتم تعديل أو إعادة ترحيل أي قيد محاسبي تاريخي.',
          ],
          dependencies: ['التحقق من تطابق AccountType وNormalBalance وisPostable=true وstatus=ACTIVE'],
          expectedReadinessImprovement: canExecute
            ? `إزالة الربط غير الصالح للمفتاح ${invalidItem.mappingKey} من قائمة أخطاء الجاهزية`
            : 'يتطلب تحديد حساب بديل معتمد من المحاسب',
          candidates: matchingCandidates,
        },
      };
    }

    // =========================================================================
    // 3. CREATE_FISCAL_YEAR
    // =========================================================================
    if (dto.actionType === RemediationActionType.CREATE_FISCAL_YEAR) {
      const hasFy = readiness.details.fiscal.fiscalYearsCount > 0;
      const hasPeriods = readiness.details.fiscal.totalPeriodsCount > 0;
      const hasJournals = readiness.details.accounting.journalEntriesCount > 0;
      const startMonth = dto.fiscalYearStartMonth ?? readiness.details.fiscal.fiscalYearStartMonth ?? 1;
      const startDay = dto.fiscalYearStartDay ?? readiness.details.fiscal.fiscalYearStartDay ?? 1;
      const fyRange = this.companyInit.computeFiscalYearRange(startMonth, startDay, new Date());
      const fyPreviewHash = createHash('sha256').update(`${previewHash}:${fyRange.yearCode}`).digest('hex');

      const blockedReasons: string[] = [];
      if (hasFy) blockedReasons.push('توجد سنة مالية قائمة بالفعل — يُمنع استبدال أو إعادة كتابة سنة مالية قائمة.');
      if (hasPeriods) blockedReasons.push(`توجد ${readiness.details.fiscal.totalPeriodsCount} فترات محاسبية قائمة بدون سنة مالية — يتطلب مراجعة يدوية لمنع التداخل.`);
      if (hasJournals) blockedReasons.push(`توجد ${readiness.details.accounting.journalEntriesCount} قيود محاسبية مرحلة بدون سنة مالية — يتطلب مراجعة محاسبية (REQUIRES_REVIEW).`);

      const canExecute = blockedReasons.length === 0;

      return {
        readiness,
        plan: {
          previewHash: fyPreviewHash,
          actionType: dto.actionType,
          legalEntityId,
          legalName: readiness.legalName,
          canExecute,
          requiresReview: !canExecute,
          requiresReviewReason: blockedReasons.join(' ') || undefined,
          readinessBefore: readiness.readinessStatus,
          currentState: {
            fiscalYearsCount: readiness.details.fiscal.fiscalYearsCount,
            totalPeriodsCount: readiness.details.fiscal.totalPeriodsCount,
            fiscalYearStartMonth: startMonth,
            fiscalYearStartDay: startDay,
          },
          proposedState: canExecute
            ? {
                yearCode: fyRange.yearCode,
                yearName: fyRange.yearName,
                startDate: fyRange.startDate,
                endDate: fyRange.endDate,
                periodsToCreate: 12,
              }
            : { unchanged: true },
          recordsToCreate: canExecute
            ? [
                { entity: 'fiscal_years', count: 1, summary: `إنشاء السنة المالية ${fyRange.yearCode}` },
                { entity: 'fiscal_periods', count: 12, summary: `إنشاء 12 فترة محاسبية شهرية متصلة للسنة ${fyRange.yearCode}` },
              ]
            : [],
          recordsToModify: [],
          untouchedRecords: [...baseUntouched, 'الفترات المغلقة وعمليات الإقفال التاريخية'],
          risks: canExecute
            ? ['منخفض: لا توجد سنوات مالية أو فترات متداخلة.']
            : ['محجوب: وجود سنوات أو فترات قائمة يتطلب مراجعة محاسبية.'],
          dependencies: ['CompanyInitializationService.computeFiscalYearRange'],
          expectedReadinessImprovement: canExecute
            ? 'حل فحص FISCAL_YEAR_EXISTS وتوفير 12 فترة محاسبية مفتوحة'
            : 'لا يوجد تغيير (يتطلب مراجعة)',
        },
      };
    }

    // =========================================================================
    // 4. CREATE_DEFAULT_BRANCH
    // =========================================================================
    if (dto.actionType === RemediationActionType.CREATE_DEFAULT_BRANCH) {
      const hasBranch = readiness.details.operational.branchesCount > 0;
      const canExecute = !hasBranch;
      const branchCode = (dto.branchCode || 'BR-01').trim();
      const branchName = (dto.branchName || `الفرع الرئيسي - ${readiness.legalName}`).trim();

      return {
        readiness,
        plan: {
          previewHash,
          actionType: dto.actionType,
          legalEntityId,
          legalName: readiness.legalName,
          canExecute,
          requiresReview: !canExecute,
          requiresReviewReason: hasBranch ? 'يوجد فرع قائم بالفعل لهذه الشركة — يُمنع إنشاء فرع افتراضي مكرر.' : undefined,
          readinessBefore: readiness.readinessStatus,
          currentState: { branchesCount: readiness.details.operational.branchesCount },
          proposedState: canExecute ? { code: branchCode, name: branchName } : { unchanged: true },
          recordsToCreate: canExecute
            ? [{ entity: 'branches', count: 1, summary: `إنشاء فرع افتراضي (${branchCode})` }]
            : [],
          recordsToModify: [],
          untouchedRecords: baseUntouched,
          risks: ['منخفض: إضافة فرع جديد دون تعديل أي بيانات قائمة.'],
          dependencies: ['idx_branches_entity_code'],
          expectedReadinessImprovement: canExecute ? 'حل تحذير OPS_BRANCH_EXISTS' : 'لا يوجد تغيير',
        },
      };
    }

    // =========================================================================
    // 5. CREATE_DEFAULT_WAREHOUSE
    // =========================================================================
    if (dto.actionType === RemediationActionType.CREATE_DEFAULT_WAREHOUSE) {
      const hasWarehouse = readiness.details.operational.warehousesCount > 0;
      const canExecute = !hasWarehouse;
      const linkedBranchId = readiness.details.operational.branches[0]?.id ?? null;

      const existingWhCodes = await tx
        .select({ code: warehouses.code })
        .from(warehouses)
        .where(eq(warehouses.tenantId, tenantId));
      const usedCodes = new Set(existingWhCodes.map((w: any) => w.code));
      const fallbackCode = `WH-${legalEntityId.replace(/-/g, '').slice(0, 6).toUpperCase()}`;
      const proposedCode = dto.warehouseCode?.trim() || (usedCodes.has('WH-01') ? fallbackCode : 'WH-01');
      const codeCollision = usedCodes.has(proposedCode);

      return {
        readiness,
        plan: {
          previewHash,
          actionType: dto.actionType,
          legalEntityId,
          legalName: readiness.legalName,
          canExecute: canExecute && !codeCollision,
          requiresReview: !canExecute || codeCollision,
          requiresReviewReason: hasWarehouse
            ? 'يوجد مستودع قائم بالفعل لهذه الشركة.'
            : codeCollision
              ? `كود المستودع '${proposedCode}' مستخدم مسبقًا في هذا المستأجر.`
              : undefined,
          readinessBefore: readiness.readinessStatus,
          currentState: { warehousesCount: readiness.details.operational.warehousesCount },
          proposedState: canExecute && !codeCollision
            ? { code: proposedCode, name: dto.warehouseName || `المستودع الرئيسي - ${readiness.legalName}`, branchId: linkedBranchId }
            : { unchanged: true },
          recordsToCreate: canExecute && !codeCollision
            ? [{ entity: 'warehouses', count: 1, summary: `إنشاء مستودع افتراضي (${proposedCode})` }]
            : [],
          recordsToModify: [],
          untouchedRecords: [...baseUntouched, 'أرصدة وملكية المخزون القائمة'],
          risks: ['منخفض: إضافة مستودع جديد دون المساس بالمخزون التاريخي.'],
          dependencies: ['idx_warehouses_tenant_code (فرادة الكود على مستوى المستأجر)'],
          expectedReadinessImprovement: canExecute && !codeCollision ? 'حل تحذير OPS_WAREHOUSE_EXISTS' : 'لا يوجد تغيير',
        },
      };
    }

    // =========================================================================
    // 6. PROVISION_DOCUMENT_SEQUENCES
    // =========================================================================
    if (dto.actionType === RemediationActionType.PROVISION_DOCUMENT_SEQUENCES) {
      const missingTypes = readiness.details.operational.missingSequenceTypes;
      const canExecute = missingTypes.length > 0;

      return {
        readiness,
        plan: {
          previewHash,
          actionType: dto.actionType,
          legalEntityId,
          legalName: readiness.legalName,
          canExecute,
          requiresReview: false,
          requiresReviewReason: !canExecute ? 'جميع تسلسلات المستندات الافتراضية موجودة بالفعل.' : undefined,
          readinessBefore: readiness.readinessStatus,
          currentState: {
            existingSequencesCount: readiness.details.operational.documentSequencesCount,
            missingSequenceTypes: missingTypes,
          },
          proposedState: canExecute
            ? { sequencesToAdd: missingTypes }
            : { unchanged: true },
          recordsToCreate: canExecute
            ? [{ entity: 'document_sequences', count: missingTypes.length, summary: `إضافة ${missingTypes.length} تسلسل ترقيم ناقص فقط` }]
            : [],
          recordsToModify: [],
          untouchedRecords: [
            ...baseUntouched,
            'جميع التسلسلات القائمة وأرقامها الحالية (currentNumber) تبقى دون أي تعديل أو تصفير',
          ],
          risks: ['منخفض: يتم إنشاء التسلسلات المفقودة فقط دون إعادة ترقيم أو تصفير أي تسلسل قائم.'],
          dependencies: ['DEFAULT_PREFIX_MAP (DocumentNumberingService)'],
          expectedReadinessImprovement: canExecute ? 'حل فحص OPS_DOCUMENT_SEQUENCES' : 'لا يوجد تغيير',
        },
      };
    }

    throw new BadRequestException(`نوع المعالجة غير مدعوم: ${dto.actionType}`);
  }

  /**
   * POST /api/v1/legal-entities/:id/remediation/preview
   * Mode 2 — Strict Read-Only Dry Run.
   */
  async previewRemediation(
    context: TenantContext,
    legalEntityId: string,
    dto: RemediationPreviewRequest,
  ): Promise<RemediationPreviewPlan> {
    this.companyInit.assertLegalEntityAdminScope(context, legalEntityId);
    return await this.dbService.withTenantContext(context, async (tx) => {
      const { plan } = await this.buildPreviewInTx(tx, context.tenantId, legalEntityId, dto);
      return plan;
    });
  }

  /**
   * POST /api/v1/legal-entities/:id/remediation/execute
   * Mode 3 — Transactional, Locked, Optimistic-Concurrency (previewHash), Idempotent Execution.
   */
  async executeRemediation(
    context: TenantContext,
    legalEntityId: string,
    dto: RemediationExecuteRequest,
    headerIdempotencyKey?: string,
  ) {
    this.companyInit.assertLegalEntityAdminScope(context, legalEntityId);

    const effectiveIdempKey = (headerIdempotencyKey || dto.idempotencyKey || '').trim();
    if (!effectiveIdempKey) {
      throw new BadRequestException('مفتاح عدم التكرار (Idempotency-Key) إلزامي لتنفيذ المعالجة.');
    }

    return await this.dbService.withTenantContext(context, async (tx) => {
      // 1. Entity-scoped transaction advisory lock + row lock on legal_entities
      const lockScope = `company-remed:${context.tenantId}:${legalEntityId}`;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockScope}))`);

      const [entity] = await tx
        .select()
        .from(legalEntities)
        .where(and(eq(legalEntities.tenantId, context.tenantId), eq(legalEntities.id, legalEntityId)))
        .for('update')
        .limit(1);

      if (!entity) {
        throw new NotFoundException(`المنشأة القانونية '${legalEntityId}' غير موجودة`);
      }

      // 2. Idempotency replay check inside lock
      const [existingLog] = await tx
        .select()
        .from(companyRemediationLogs)
        .where(
          and(
            eq(companyRemediationLogs.tenantId, context.tenantId),
            eq(companyRemediationLogs.legalEntityId, legalEntityId),
            eq(companyRemediationLogs.idempotencyKey, effectiveIdempKey),
          ),
        )
        .limit(1);

      if (existingLog) {
        return {
          remediationId: existingLog.id,
          idempotentHit: true,
          status: existingLog.status,
          remediationType: existingLog.remediationType,
          readinessBefore: existingLog.readinessBefore,
          readinessAfter: existingLog.readinessAfter,
          beforeState: existingLog.beforeState,
          appliedState: existingLog.appliedState,
          createdAt: existingLog.createdAt,
        };
      }

      // 3. Recompute fresh preview inside locked transaction & enforce optimistic concurrency
      const { plan: freshPlan, readiness: readinessBeforeReport } = await this.buildPreviewInTx(
        tx,
        context.tenantId,
        legalEntityId,
        dto,
      );

      if (freshPlan.previewHash !== dto.previewHash) {
        throw new ConflictException({
          code: 'STALE_PREVIEW',
          message:
            'تغيرت حالة قاعدة البيانات منذ آخر معاينة. يرجى إنشاء معاينة جديدة (Preview) قبل التنفيذ.',
          currentPreviewHash: freshPlan.previewHash,
        });
      }

      if (!freshPlan.canExecute) {
        throw new BadRequestException(
          freshPlan.requiresReviewReason ||
            'لا يمكن تنفيذ هذه المعالجة آليًا في الحالة الحالية — تتطلب مراجعة.',
        );
      }

      // 4. Execute ONLY the single explicitly selected action
      let appliedState: Record<string, any> = {};

      if (dto.actionType === RemediationActionType.PROVISION_MISSING_COA) {
        const prov = await this.coaProvisioning.provisionLegalEntityDefaultsInTx(tx, {
          tenantId: context.tenantId,
          legalEntityId,
          actorId: context.userId,
          currency: entity.functionalCurrency || 'SAR',
        });
        appliedState = { provisioning: prov };
      } else if (dto.actionType === RemediationActionType.REMAP_INVALID_MAPPING) {
        const mappingId = freshPlan.proposedState.mappingId;
        const newAccountId = freshPlan.proposedState.newAccountId;

        // Lock target chart_of_accounts row (FOR UPDATE) to prevent race with concurrent updateAccount
        const [lockedTarget] = await tx
          .select()
          .from(chartOfAccounts)
          .where(
            and(
              eq(chartOfAccounts.id, newAccountId),
              eq(chartOfAccounts.tenantId, context.tenantId),
              eq(chartOfAccounts.legalEntityId, legalEntityId),
            ),
          )
          .for('update')
          .limit(1);

        if (!lockedTarget || lockedTarget.status !== 'ACTIVE' || !lockedTarget.isPostable) {
          throw new ConflictException({
            code: 'STALE_PREVIEW',
            message: 'الحساب البديل المختار لم يعد نشطًا أو قابلًا للترحيل — يرجى إجراء معاينة جديدة.',
          });
        }

        const [updated] = await tx
          .update(accountMappings)
          .set({
            accountId: newAccountId,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(accountMappings.id, mappingId),
              eq(accountMappings.tenantId, context.tenantId),
              eq(accountMappings.legalEntityId, legalEntityId),
            ),
          )
          .returning();
        appliedState = {
          mappingId: updated?.id,
          mappingKey: updated?.mappingKey,
          oldAccountId: freshPlan.currentState.currentAccountId,
          newAccountId: updated?.accountId,
          newAccountCode: freshPlan.proposedState.newAccountCode,
        };
      } else if (dto.actionType === RemediationActionType.CREATE_FISCAL_YEAR) {
        const startMonth = dto.fiscalYearStartMonth ?? entity.fiscalYearStartMonth ?? 1;
        const startDay = dto.fiscalYearStartDay ?? entity.fiscalYearStartDay ?? 1;
        const fyRange = this.companyInit.computeFiscalYearRange(startMonth, startDay, new Date());
        if (dto.fiscalYearStartMonth !== undefined || dto.fiscalYearStartDay !== undefined) {
          await tx
            .update(legalEntities)
            .set({ fiscalYearStartMonth: startMonth, fiscalYearStartDay: startDay })
            .where(and(eq(legalEntities.tenantId, context.tenantId), eq(legalEntities.id, legalEntityId)));
        }
        const [createdFy] = await tx
          .insert(fiscalYears)
          .values({
            tenantId: context.tenantId,
            legalEntityId,
            yearCode: fyRange.yearCode,
            yearName: fyRange.yearName,
            startDate: fyRange.startDate,
            endDate: fyRange.endDate,
            status: FiscalYearStatus.OPEN,
            createdBy: context.userId,
          })
          .returning();

        const periodDefs = this.companyInit.compute12PeriodRanges(
          fyRange.startDate,
          fyRange.endDate,
          fyRange.yearCode,
        );
        for (const p of periodDefs) {
          await tx.insert(fiscalPeriods).values({
            tenantId: context.tenantId,
            legalEntityId,
            fiscalYearId: createdFy!.id,
            periodNumber: p.periodNumber,
            periodName: p.periodName,
            startDate: p.startDate,
            endDate: p.endDate,
            status: FiscalPeriodStatus.OPEN,
          });
        }
        appliedState = {
          fiscalYearId: createdFy!.id,
          yearCode: createdFy!.yearCode,
          periodsCreated: periodDefs.length,
        };
      } else if (dto.actionType === RemediationActionType.CREATE_DEFAULT_BRANCH) {
        const [createdBranch] = await tx
          .insert(branches)
          .values({
            tenantId: context.tenantId,
            legalEntityId,
            code: freshPlan.proposedState.code,
            name: freshPlan.proposedState.name,
            businessType: BusinessType.RESTAURANT,
            timezone: entity.timezone || 'Asia/Riyadh',
          })
          .returning();
        appliedState = {
          branchId: createdBranch!.id,
          code: createdBranch!.code,
          name: createdBranch!.name,
        };
      } else if (dto.actionType === RemediationActionType.CREATE_DEFAULT_WAREHOUSE) {
        const [createdWh] = await tx
          .insert(warehouses)
          .values({
            tenantId: context.tenantId,
            legalEntityId,
            branchId: freshPlan.proposedState.branchId ?? null,
            code: freshPlan.proposedState.code,
            name: freshPlan.proposedState.name,
          })
          .returning();
        appliedState = {
          warehouseId: createdWh!.id,
          code: createdWh!.code,
          name: createdWh!.name,
          branchId: createdWh!.branchId,
        };
      } else if (dto.actionType === RemediationActionType.PROVISION_DOCUMENT_SEQUENCES) {
        const missingTypes: string[] = freshPlan.proposedState.sequencesToAdd || [];
        const periodKey = String(new Date().getUTCFullYear());
        let created = 0;
        for (const docType of missingTypes) {
          const prefix = (DEFAULT_PREFIX_MAP as Record<string, string>)[docType] || 'DOC';
          const inserted = await tx
            .insert(documentSequences)
            .values({
              tenantId: context.tenantId,
              legalEntityId,
              branchId: null,
              documentType: docType,
              periodKey,
              prefix,
              startingNumber: 1,
              currentValue: 0,
              padding: 6,
              fiscalYearFormat: 'YYYY',
              annualResetPolicy: 'ANNUAL',
              isActive: true,
              isLockedByUsage: false,
            })
            .onConflictDoNothing()
            .returning({ id: documentSequences.id });
          if (inserted.length > 0) created++;
        }
        appliedState = { sequencesCreated: created, documentTypes: missingTypes };
      }

      // 5. Re-run readiness inside the same transaction
      let readinessAfterReport = await this.readinessService.evaluateEntityInTx(
        tx,
        context.tenantId,
        legalEntityId,
      );

      // Promote NOT_INITIALIZED -> INITIALIZED only when readiness reached READY or READY_WITH_WARNINGS
      if (
        entity.initializationStatus === CompanyInitializationStatus.NOT_INITIALIZED &&
        (readinessAfterReport.readinessStatus === 'READY' ||
          readinessAfterReport.readinessStatus === 'READY_WITH_WARNINGS')
      ) {
        await tx
          .update(legalEntities)
          .set({
            initializationStatus: CompanyInitializationStatus.INITIALIZED,
            initializedAt: entity.initializedAt ?? new Date(),
            initializationLastAttemptAt: new Date(),
            initializedBy: context.userId,
          })
          .where(and(eq(legalEntities.tenantId, context.tenantId), eq(legalEntities.id, legalEntityId)));

        readinessAfterReport = await this.readinessService.evaluateEntityInTx(
          tx,
          context.tenantId,
          legalEntityId,
        );
      }

      // 6. Persist immutable remediation history row
      const [logRow] = await tx
        .insert(companyRemediationLogs)
        .values({
          tenantId: context.tenantId,
          legalEntityId,
          actorId: context.userId,
          action: `REMEDIATE_${dto.actionType}`,
          remediationType: dto.actionType,
          previewHash: dto.previewHash,
          beforeState: freshPlan.currentState,
          proposedState: freshPlan.proposedState,
          appliedState,
          idempotencyKey: effectiveIdempKey,
          status: RemediationExecutionStatus.EXECUTED,
          failureReason: null,
          readinessBefore: readinessBeforeReport.readinessStatus,
          readinessAfter: readinessAfterReport.readinessStatus,
        })
        .returning();

      // 7. Also emit immutable global audit_logs entry
      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'COMPANY_REMEDIATION_EXECUTED',
          entityType: 'legal_entity',
          entityId: legalEntityId,
          beforeState: {
            readinessStatus: readinessBeforeReport.readinessStatus,
            ...freshPlan.currentState,
          },
          afterState: {
            remediationId: logRow!.id,
            remediationType: dto.actionType,
            readinessStatus: readinessAfterReport.readinessStatus,
            appliedState,
            reason: dto.reason ?? null,
          },
        },
        tx,
      );

      return {
        remediationId: logRow!.id,
        idempotentHit: false,
        status: logRow!.status,
        remediationType: dto.actionType,
        readinessBefore: readinessBeforeReport.readinessStatus,
        readinessAfter: readinessAfterReport.readinessStatus,
        beforeState: freshPlan.currentState,
        appliedState,
        readinessReport: readinessAfterReport,
        createdAt: logRow!.createdAt,
      };
    });
  }

  /**
   * GET /api/v1/legal-entities/:id/remediation/history
   */
  async getRemediationHistory(
    context: TenantContext,
    legalEntityId: string,
    page = 1,
    pageSize = 20,
  ) {
    this.companyInit.assertLegalEntityAdminScope(context, legalEntityId);

    const safePage = Math.max(1, Math.trunc(page || 1));
    const safePageSize = Math.min(100, Math.max(1, Math.trunc(pageSize || 20)));
    const offset = (safePage - 1) * safePageSize;

    return await this.dbService.withTenantContext(context, async (tx) => {
      const [entity] = await tx
        .select({ id: legalEntities.id })
        .from(legalEntities)
        .where(and(eq(legalEntities.tenantId, context.tenantId), eq(legalEntities.id, legalEntityId)))
        .limit(1);

      if (!entity) {
        throw new NotFoundException(`المنشأة القانونية '${legalEntityId}' غير موجودة`);
      }

      const [countRow] = await tx
        .select({ cnt: sql<number>`count(*)::int` })
        .from(companyRemediationLogs)
        .where(
          and(
            eq(companyRemediationLogs.tenantId, context.tenantId),
            eq(companyRemediationLogs.legalEntityId, legalEntityId),
          ),
        );

      const rows = await tx
        .select()
        .from(companyRemediationLogs)
        .where(
          and(
            eq(companyRemediationLogs.tenantId, context.tenantId),
            eq(companyRemediationLogs.legalEntityId, legalEntityId),
          ),
        )
        .orderBy(desc(companyRemediationLogs.createdAt))
        .limit(safePageSize)
        .offset(offset);

      const total = countRow?.cnt ?? 0;
      return {
        items: rows,
        pagination: {
          page: safePage,
          pageSize: safePageSize,
          total,
          totalPages: Math.max(1, Math.ceil(total / safePageSize)),
        },
      };
    });
  }
}
