import { Injectable, ForbiddenException, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  legalEntities,
  branches,
  warehouses,
  chartOfAccounts,
  accountMappings,
  fiscalYears,
  fiscalPeriods,
  documentSequences,
  tenantIntegrations,
  companyRemediationLogs,
  journalEntries,
} from '@restaurant-cloud/database';
import {
  CompanyReadinessStatus,
  ReadinessCategory,
  ReadinessSeverity,
  RemediationActionType,
  TenantContext,
} from '@restaurant-cloud/domain-kernel';
import { CompanyReadinessQuery } from '@restaurant-cloud/shared-contracts';
import { DatabaseService } from '../../database/database.service';
import { STANDARD_COA_TEMPLATE } from '../../common/operations/coa-provisioning.service';
import { DEFAULT_PREFIX_MAP } from '../../common/operations/document-numbering.service';
import { CompanyInitializationService } from '../../common/operations/company-initialization.service';

export interface ReadinessCheckItem {
  id: string;
  category: ReadinessCategory;
  severity: ReadinessSeverity;
  status: 'PASS' | 'FAIL' | 'WARNING';
  titleAr: string;
  titleEn: string;
  descriptionAr: string;
  descriptionEn: string;
  detectedIssue?: string;
  suggestedAction?: string;
  autoRemediationSupported: boolean;
  remediationActionType?: RemediationActionType;
  requiresApproval: boolean;
  requiresReview: boolean;
  potentiallyImpactful: boolean;
  metadata?: Record<string, any>;
}

export interface EntityReadinessReport {
  legalEntityId: string;
  tenantId: string;
  groupId: string | null;
  legalName: string;
  commercialName: string | null;
  vatNumber: string | null;
  functionalCurrency: string;
  initializationStatus: string;
  initializedAt: Date | null;
  lastCheckedAt: Date;
  readinessStatus: CompanyReadinessStatus;
  stateHash: string;
  counts: {
    critical: number;
    high: number;
    medium: number;
    low: number;
    warnings: number;
    passed: number;
    totalChecks: number;
  };
  missingComponents: string[];
  checks: ReadinessCheckItem[];
  details: {
    accounting: {
      coaCount: number;
      activeCoaCount: number;
      postableCoaCount: number;
      orphanParentCount: number;
      duplicateCodeCount: number;
      missingTemplateCodesCount: number;
      mappingsCount: number;
      activeMappingsCount: number;
      invalidMappings: Array<{
        mappingId: string;
        mappingKey: string;
        branchId: string | null;
        accountId: string;
        accountCode: string;
        accountName: string;
        accountType: string;
        normalBalance: string;
        accountStatus: string;
        isPostable: boolean;
        reason: string;
      }>;
      crossEntityMappingsCount: number;
      journalEntriesCount: number;
    };
    fiscal: {
      fiscalYearStartMonth: number;
      fiscalYearStartDay: number;
      fiscalYearsCount: number;
      fiscalYears: Array<{
        id: string;
        yearCode: string;
        yearName: string;
        startDate: Date;
        endDate: Date;
        status: string;
        periodsCount: number;
        closedPeriodsCount: number;
      }>;
      totalPeriodsCount: number;
      overlappingPeriodsCount: number;
    };
    operational: {
      branchesCount: number;
      branches: Array<{ id: string; code: string; name: string; businessType: string }>;
      warehousesCount: number;
      warehouses: Array<{ id: string; code: string; name: string; branchId: string | null }>;
      unlinkedWarehousesCount: number;
      documentSequencesCount: number;
      missingSequenceTypes: string[];
    };
    security: {
      rlsVerified: boolean;
      forceRlsVerified: boolean;
      tablesChecked: Array<{ tableName: string; rlsEnabled: boolean; forceRls: boolean }>;
      crossTenantAnomalies: number;
    };
    integration: {
      enabledIntegrationsCount: number;
      channels: Array<{ channel: string; provider: string; isEnabled: boolean }>;
    };
    remediationHistoryCount: number;
  };
}

const REQUIRED_CORE_ACCOUNT_CODES = [
  '111100', '111200', '112000', '113100', '114200',
  '211100', '211200', '310100', '311000', '319000',
  '411000', '511000', '519000',
];

const CORE_RLS_TABLES = [
  'legal_entities',
  'chart_of_accounts',
  'account_mappings',
  'fiscal_years',
  'fiscal_periods',
  'branches',
  'warehouses',
  'document_sequences',
  'company_remediation_logs',
];

@Injectable()
export class CompanyReadinessService {
  constructor(
    private readonly dbService: DatabaseService,
    private readonly companyInit: CompanyInitializationService,
  ) {}

  /**
   * Resolves the legalEntityIds authorized for the caller.
   * Branch-restricted users are strictly rejected (fail-closed) from company-level readiness.
   */
  resolveAuthorizedEntityFilter(context: TenantContext, targetLegalEntityId?: string): {
    allTenantEntities: boolean;
    allowedEntityIds: string[];
  } {
    if ((context.scopes || []).includes('*')) {
      return { allTenantEntities: true, allowedEntityIds: [] };
    }

    const userScopes = (context.userScopes || []).filter((s: any) => s?.accessMode !== 'DENY');
    if (userScopes.length === 0) {
      throw new ForbiddenException(
        'المستخدم ليس لديه نطاق صلاحيات محدد للوصول إلى جاهزية الشركات (مطلوب نطاق TENANT أو LEGAL_ENTITY).',
      );
    }

    const hasTenantScope = userScopes.some(
      (s: any) => s.scopeType === 'GLOBAL' || s.scopeType === 'TENANT',
    );
    if (hasTenantScope) {
      return { allTenantEntities: true, allowedEntityIds: [] };
    }

    const allowedEntityIds = userScopes
      .filter((s: any) => s.scopeType === 'LEGAL_ENTITY')
      .map((s: any) => s.scopeEntityId || s.scopeId)
      .filter(Boolean) as string[];

    if (allowedEntityIds.length === 0) {
      throw new ForbiddenException(
        'المستخدم المقيد بفرع لا يملك صلاحية عرض جاهزية الشركات على مستوى المنشأة أو المستأجر.',
      );
    }

    if (targetLegalEntityId && !allowedEntityIds.includes(targetLegalEntityId)) {
      throw new ForbiddenException(
        'المنشأة القانونية المطلوبة خارج نطاق الصلاحيات المصرح لك بها.',
      );
    }

    return { allTenantEntities: false, allowedEntityIds };
  }

  /**
   * Evaluates readiness for a single legal entity inside an existing transaction (read-only).
   */
  async evaluateEntityInTx(tx: any, tenantId: string, legalEntityId: string): Promise<EntityReadinessReport> {
    const [entity] = await tx
      .select()
      .from(legalEntities)
      .where(and(eq(legalEntities.tenantId, tenantId), eq(legalEntities.id, legalEntityId)))
      .limit(1);

    if (!entity) {
      throw new NotFoundException(`المنشأة القانونية '${legalEntityId}' غير موجودة`);
    }

    const [
      coaRows,
      mappingRows,
      fyRows,
      fpRows,
      branchRows,
      warehouseRows,
      seqRows,
      integrationRows,
      rlsRows,
      remedCountRows,
      jeCountRows,
    ] = await Promise.all([
      tx.select().from(chartOfAccounts).where(and(eq(chartOfAccounts.tenantId, tenantId), eq(chartOfAccounts.legalEntityId, legalEntityId))),
      tx.select().from(accountMappings).where(and(eq(accountMappings.tenantId, tenantId), eq(accountMappings.legalEntityId, legalEntityId))),
      tx.select().from(fiscalYears).where(and(eq(fiscalYears.tenantId, tenantId), eq(fiscalYears.legalEntityId, legalEntityId))).orderBy(asc(fiscalYears.startDate)),
      tx.select().from(fiscalPeriods).where(and(eq(fiscalPeriods.tenantId, tenantId), eq(fiscalPeriods.legalEntityId, legalEntityId))).orderBy(asc(fiscalPeriods.startDate)),
      tx.select().from(branches).where(and(eq(branches.tenantId, tenantId), eq(branches.legalEntityId, legalEntityId))).orderBy(asc(branches.createdAt)),
      tx.select().from(warehouses).where(and(eq(warehouses.tenantId, tenantId), eq(warehouses.legalEntityId, legalEntityId))).orderBy(asc(warehouses.createdAt)),
      tx.select().from(documentSequences).where(and(eq(documentSequences.tenantId, tenantId), eq(documentSequences.legalEntityId, legalEntityId))),
      tx.select().from(tenantIntegrations).where(eq(tenantIntegrations.tenantId, tenantId)),
      tx.execute(sql`
        SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS force_rls
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname IN ('legal_entities','chart_of_accounts','account_mappings','fiscal_years','fiscal_periods','branches','warehouses','document_sequences','company_remediation_logs')
      `),
      tx
        .select({ cnt: sql<number>`count(*)::int` })
        .from(companyRemediationLogs)
        .where(and(eq(companyRemediationLogs.tenantId, tenantId), eq(companyRemediationLogs.legalEntityId, legalEntityId))),
      tx
        .select({ cnt: sql<number>`count(*)::int` })
        .from(journalEntries)
        .where(and(eq(journalEntries.tenantId, tenantId), eq(journalEntries.legalEntityId, legalEntityId))),
    ]);

    return this.buildReportFromPreloaded(entity, tenantId, {
      coaRows,
      mappingRows,
      fyRows,
      fpRows,
      branchRows,
      warehouseRows,
      seqRows,
      integrationRows,
      rlsRows,
      remediationHistoryCount: remedCountRows[0]?.cnt ?? 0,
      journalEntriesCount: jeCountRows[0]?.cnt ?? 0,
    });
  }

  private buildReportFromPreloaded(
    entity: any,
    tenantId: string,
    preloaded: {
      coaRows: any[];
      mappingRows: any[];
      fyRows: any[];
      fpRows: any[];
      branchRows: any[];
      warehouseRows: any[];
      seqRows: any[];
      integrationRows: any[];
      rlsRows: any;
      remediationHistoryCount: number;
      journalEntriesCount: number;
    },
  ): EntityReadinessReport {
    const {
      coaRows,
      mappingRows,
      fyRows,
      fpRows,
      branchRows,
      warehouseRows,
      seqRows,
      integrationRows,
      rlsRows,
      remediationHistoryCount,
      journalEntriesCount,
    } = preloaded;
    const remedCountRows = [{ cnt: remediationHistoryCount }];
    const jeCountRows = [{ cnt: journalEntriesCount }];

    const checks: ReadinessCheckItem[] = [];
    const missingComponents: string[] = [];

    // =========================================================================
    // 1. ACCOUNTING READINESS
    // =========================================================================
    const coaById = new Map<string, any>();
    const coaByCode = new Map<string, any>();
    const codeCounts = new Map<string, number>();
    for (const acc of coaRows) {
      coaById.set(acc.id, acc);
      coaByCode.set(acc.accountCode, acc);
      codeCounts.set(acc.accountCode, (codeCounts.get(acc.accountCode) || 0) + 1);
    }

    const activeCoaCount = coaRows.filter((a: any) => a.status === 'ACTIVE').length;
    const postableCoaCount = coaRows.filter((a: any) => a.isPostable).length;
    const duplicateCodeCount = Array.from(codeCounts.values()).filter((c) => c > 1).length;
    const orphanParentCount = coaRows.filter((a: any) => a.parentId && !coaById.has(a.parentId)).length;
    const missingTemplateCodes = STANDARD_COA_TEMPLATE.filter((t) => !coaByCode.has(t.accountCode)).map((t) => t.accountCode);
    const missingCoreCodes = REQUIRED_CORE_ACCOUNT_CODES.filter((code) => !coaByCode.has(code));

    if (coaRows.length === 0) {
      missingComponents.push('COA');
      checks.push({
        id: 'ACC_COA_EXISTS',
        category: ReadinessCategory.ACCOUNTING,
        severity: ReadinessSeverity.CRITICAL,
        status: 'FAIL',
        titleAr: 'دليل الحسابات (COA)',
        titleEn: 'Chart of Accounts (COA)',
        descriptionAr: 'يجب أن تمتلك كل شركة قانونية دليل حسابات معتمد قبل الترحيل المحاسبي.',
        descriptionEn: 'Every legal entity must have an approved Chart of Accounts before posting.',
        detectedIssue: 'لا يوجد أي حساب في دليل الحسابات لهذه الشركة (0 حسابات).',
        suggestedAction: 'معاينة وتنفيذ تهيئة دليل الحسابات القياسي (47 حسابًا) عبر المعالجة المنضبطة.',
        autoRemediationSupported: true,
        remediationActionType: RemediationActionType.PROVISION_MISSING_COA,
        requiresApproval: true,
        requiresReview: false,
        potentiallyImpactful: false,
      });
    } else {
      checks.push({
        id: 'ACC_COA_EXISTS',
        category: ReadinessCategory.ACCOUNTING,
        severity: ReadinessSeverity.INFO,
        status: 'PASS',
        titleAr: 'دليل الحسابات (COA)',
        titleEn: 'Chart of Accounts (COA)',
        descriptionAr: `تم التحقق من وجود ${coaRows.length} حسابًا في دليل الحسابات.`,
        descriptionEn: `Verified ${coaRows.length} accounts in Chart of Accounts.`,
        autoRemediationSupported: false,
        requiresApproval: false,
        requiresReview: false,
        potentiallyImpactful: false,
      });

      if (missingCoreCodes.length > 0) {
        checks.push({
          id: 'ACC_COA_REQUIRED_ACCOUNTS',
          category: ReadinessCategory.ACCOUNTING,
          severity: ReadinessSeverity.HIGH,
          status: 'WARNING',
          titleAr: 'الحسابات الأساسية المطلوبة',
          titleEn: 'Required Core Accounts',
          descriptionAr: 'التحقق من وجود الحسابات الأساسية (النقدية، المخزون، الضريبة، الإيرادات، COGS، الأرباح المبقاة).',
          descriptionEn: 'Verify presence of core accounts (Cash, Inventory, VAT, Revenue, COGS, Retained Earnings).',
          detectedIssue: `حسابات أساسية مفقودة: ${missingCoreCodes.join(', ')}`,
          suggestedAction: 'مراجعة دليل الحسابات مع المحاسب وإضافة الحسابات الناقصة يدويًا دون تعديل الحسابات التاريخية.',
          autoRemediationSupported: false,
          requiresApproval: true,
          requiresReview: true,
          potentiallyImpactful: true,
          metadata: { missingCoreCodes },
        });
      } else if (missingTemplateCodes.length > 0) {
        checks.push({
          id: 'ACC_COA_COMPLETENESS',
          category: ReadinessCategory.ACCOUNTING,
          severity: ReadinessSeverity.LOW,
          status: 'WARNING',
          titleAr: 'اكتمال القالب القياسي لدليل الحسابات',
          titleEn: 'COA Template Structural Completeness',
          descriptionAr: 'التحقق من توافق الدليل مع القالب المعتمد (47 حسابًا).',
          descriptionEn: 'Verify alignment with approved 47-account template.',
          detectedIssue: `${missingTemplateCodes.length} حسابات من القالب القياسي غير موجودة (${missingTemplateCodes.slice(0, 6).join(', ')}).`,
          suggestedAction: 'مراجعة الحسابات الاختيارية الناقصة حسب نشاط الشركة.',
          autoRemediationSupported: false,
          requiresApproval: false,
          requiresReview: false,
          potentiallyImpactful: false,
          metadata: { missingTemplateCodes },
        });
      }

      if (orphanParentCount > 0 || duplicateCodeCount > 0) {
        checks.push({
          id: 'ACC_COA_HIERARCHY',
          category: ReadinessCategory.ACCOUNTING,
          severity: ReadinessSeverity.CRITICAL,
          status: 'FAIL',
          titleAr: 'سلامة شجرة الحسابات والتكرار',
          titleEn: 'COA Hierarchy & Code Uniqueness',
          descriptionAr: 'التحقق من عدم وجود حسابات يتيمة أو أكواد مكررة.',
          descriptionEn: 'Verify no orphan parent references or duplicate account codes.',
          detectedIssue: `حسابات يتيمة: ${orphanParentCount}، أكواد مكررة: ${duplicateCodeCount}.`,
          suggestedAction: 'يتطلب مراجعة محاسبية يدوية لإصلاح الروابط الأبوية دون المساس بالقيود.',
          autoRemediationSupported: false,
          requiresApproval: true,
          requiresReview: true,
          potentiallyImpactful: true,
        });
      }
    }

    // Account Mappings checks
    const activeMappings = mappingRows.filter((m: any) => m.isActive);
    const invalidMappings: EntityReadinessReport['details']['accounting']['invalidMappings'] = [];
    let crossEntityMappingsCount = 0;

    for (const m of activeMappings) {
      const acc = coaById.get(m.accountId);
      if (!acc) {
        crossEntityMappingsCount++;
        invalidMappings.push({
          mappingId: m.id,
          mappingKey: m.mappingKey,
          branchId: m.branchId ?? null,
          accountId: m.accountId,
          accountCode: 'UNKNOWN',
          accountName: 'Cross-Entity / Missing Account',
          accountType: 'UNKNOWN',
          normalBalance: 'UNKNOWN',
          accountStatus: 'MISSING',
          isPostable: false,
          reason: 'الحساب المرتبط غير موجود ضمن هذه المنشأة القانونية (Cross-Entity)',
        });
      } else if (acc.status !== 'ACTIVE' || !acc.isPostable) {
        const reasons: string[] = [];
        if (acc.status !== 'ACTIVE') reasons.push(`الحساب غير نشط (${acc.status})`);
        if (!acc.isPostable) reasons.push('الحساب تجميعي غير قابل للترحيل (is_postable=false)');
        invalidMappings.push({
          mappingId: m.id,
          mappingKey: m.mappingKey,
          branchId: m.branchId ?? null,
          accountId: acc.id,
          accountCode: acc.accountCode,
          accountName: acc.name,
          accountType: acc.accountType,
          normalBalance: acc.normalBalance,
          accountStatus: acc.status,
          isPostable: acc.isPostable,
          reason: reasons.join(' و '),
        });
      }
    }

    if (mappingRows.length === 0 || activeMappings.length === 0) {
      missingComponents.push('ACCOUNT_MAPPINGS');
      checks.push({
        id: 'ACC_MAPPINGS_EXIST',
        category: ReadinessCategory.ACCOUNTING,
        severity: ReadinessSeverity.CRITICAL,
        status: 'FAIL',
        titleAr: 'ربط الحسابات المحاسبية (Account Mappings)',
        titleEn: 'Account Mappings',
        descriptionAr: 'وجود ربط محاسبي فعّال للعمليات التشغيلية والمالية.',
        descriptionEn: 'Active account mappings required for automated journal posting.',
        detectedIssue:
          mappingRows.length === 0
            ? 'لا يوجد أي ربط حسابات لهذه الشركة (0 ربط).'
            : `جميع روابط الحسابات (${mappingRows.length}) غير نشطة (0 ربط نشط).`,
        suggestedAction: coaRows.length === 0
          ? 'سيتم إنشاء 33 ربطًا محاسبيًا تلقائيًا عند تنفيذ تهيئة دليل الحسابات.'
          : 'مراجعة وتفعيل أو إنشاء روابط الحسابات المطلوبة للشركة.',
        autoRemediationSupported: coaRows.length === 0 && mappingRows.length === 0,
        remediationActionType: coaRows.length === 0 && mappingRows.length === 0 ? RemediationActionType.PROVISION_MISSING_COA : undefined,
        requiresApproval: true,
        requiresReview: coaRows.length > 0 || mappingRows.length > 0,
        potentiallyImpactful: coaRows.length > 0 || mappingRows.length > 0,
      });
    } else if (invalidMappings.length > 0) {
      checks.push({
        id: 'ACC_MAPPINGS_VALID',
        category: ReadinessCategory.ACCOUNTING,
        severity: ReadinessSeverity.CRITICAL,
        status: 'FAIL',
        titleAr: 'صلاحية روابط الحسابات النشطة',
        titleEn: 'Active Account Mappings Integrity',
        descriptionAr: 'يجب أن تشير جميع الروابط النشطة إلى حسابات نشطة وقابلة للترحيل داخل نفس الشركة.',
        descriptionEn: 'All active account mappings must point to active, postable accounts in the same legal entity.',
        detectedIssue: `تم رصد ${invalidMappings.length} ربط نشط يشير إلى حساب غير صالح (${invalidMappings.map((im) => `${im.mappingKey}→${im.accountCode}`).join('، ')}).`,
        suggestedAction: 'معاينة كل ربط غير صالح بشكل مستقل واختيار حساب بديل مطابق لنوع الحساب والطبيعة المحاسبية.',
        autoRemediationSupported: true,
        remediationActionType: RemediationActionType.REMAP_INVALID_MAPPING,
        requiresApproval: true,
        requiresReview: true,
        potentiallyImpactful: true,
        metadata: { invalidMappings },
      });
    } else {
      checks.push({
        id: 'ACC_MAPPINGS_VALID',
        category: ReadinessCategory.ACCOUNTING,
        severity: ReadinessSeverity.INFO,
        status: 'PASS',
        titleAr: 'صلاحية روابط الحسابات النشطة',
        titleEn: 'Active Account Mappings Integrity',
        descriptionAr: `جميع الروابط النشطة (${activeMappings.length}) صالحة وتشير إلى حسابات نشطة وقابلة للترحيل.`,
        descriptionEn: `All ${activeMappings.length} active mappings point to valid active postable accounts.`,
        autoRemediationSupported: false,
        requiresApproval: false,
        requiresReview: false,
        potentiallyImpactful: false,
      });
    }

    // =========================================================================
    // 2. FISCAL READINESS
    // =========================================================================
    let overlappingPeriodsCount = 0;
    const sortedPeriods = [...fpRows].sort(
      (a: any, b: any) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime(),
    );
    for (let i = 1; i < sortedPeriods.length; i++) {
      const prevEnd = new Date(sortedPeriods[i - 1].endDate).getTime();
      const currStart = new Date(sortedPeriods[i].startDate).getTime();
      if (currStart <= prevEnd) {
        overlappingPeriodsCount++;
      }
    }

    const fyDetails = fyRows.map((fy: any) => {
      const fyPeriods = fpRows.filter((p: any) => p.fiscalYearId === fy.id);
      return {
        id: fy.id,
        yearCode: fy.yearCode,
        yearName: fy.yearName,
        startDate: new Date(fy.startDate),
        endDate: new Date(fy.endDate),
        status: fy.status,
        periodsCount: fyPeriods.length,
        closedPeriodsCount: fyPeriods.filter((p: any) => p.status === 'CLOSED').length,
      };
    });

    if (fyRows.length === 0) {
      missingComponents.push('FISCAL_YEAR');
      if (fpRows.length === 0) missingComponents.push('FISCAL_PERIODS');
      checks.push({
        id: 'FISCAL_YEAR_EXISTS',
        category: ReadinessCategory.FISCAL,
        severity: ReadinessSeverity.HIGH,
        status: 'FAIL',
        titleAr: 'السنة المالية والفترات المحاسبية',
        titleEn: 'Fiscal Year & Accounting Periods',
        descriptionAr: 'وجود سنة مالية مفعّلة مع 12 فترة محاسبية شهرية.',
        descriptionEn: 'Active fiscal year with 12 contiguous monthly accounting periods.',
        detectedIssue: 'لا توجد سنة مالية معرفة لهذه الشركة.',
        suggestedAction: 'معاينة وتنفيذ إنشاء السنة المالية و12 فترة محاسبية وفق إعدادات بداية السنة المالية.',
        autoRemediationSupported: true,
        remediationActionType: RemediationActionType.CREATE_FISCAL_YEAR,
        requiresApproval: true,
        requiresReview: fpRows.length > 0 || (jeCountRows[0]?.cnt ?? 0) > 0,
        potentiallyImpactful: fpRows.length > 0,
      });
    } else {
      const hasInvalidBounds = fyRows.some(
        (fy: any) => new Date(fy.startDate).getTime() >= new Date(fy.endDate).getTime(),
      );
      const incompleteFy = fyDetails.find((fy: any) => fy.periodsCount < 12);

      if (hasInvalidBounds || overlappingPeriodsCount > 0) {
        checks.push({
          id: 'FISCAL_PERIOD_INTEGRITY',
          category: ReadinessCategory.FISCAL,
          severity: ReadinessSeverity.CRITICAL,
          status: 'FAIL',
          titleAr: 'سلامة حدود السنة المالية والفترات',
          titleEn: 'Fiscal Boundaries & Overlap Check',
          descriptionAr: 'التحقق من عدم تداخل الفترات وصحة تواريخ البداية والنهاية.',
          descriptionEn: 'Verify non-overlapping periods and valid start/end boundaries.',
          detectedIssue: `حدود غير صالحة: ${hasInvalidBounds ? 'نعم' : 'لا'}، فترات متداخلة: ${overlappingPeriodsCount}.`,
          suggestedAction: 'يتطلب مراجعة محاسبية يدوية؛ يُمنع إعادة إنشاء الفترات تلقائيًا فوق فترات متداخلة.',
          autoRemediationSupported: false,
          requiresApproval: true,
          requiresReview: true,
          potentiallyImpactful: true,
        });
      } else if (incompleteFy) {
        missingComponents.push('FISCAL_PERIODS');
        checks.push({
          id: 'FISCAL_PERIODS_COMPLETE',
          category: ReadinessCategory.FISCAL,
          severity: ReadinessSeverity.MEDIUM,
          status: 'WARNING',
          titleAr: 'اكتمال الفترات المحاسبية (12 فترة)',
          titleEn: 'Fiscal Periods Completeness (12 periods)',
          descriptionAr: 'يجب أن تحتوي السنة المالية على 12 فترة شهرية متصلة.',
          descriptionEn: 'Fiscal year should contain 12 contiguous monthly periods.',
          detectedIssue: `السنة المالية ${incompleteFy.yearCode} تحتوي على ${incompleteFy.periodsCount} فترات فقط.`,
          suggestedAction: 'مراجعة الفترات الناقصة يدويًا دون تعديل أو إعادة فتح الفترات المغلقة.',
          autoRemediationSupported: false,
          requiresApproval: true,
          requiresReview: true,
          potentiallyImpactful: true,
        });
      } else {
        checks.push({
          id: 'FISCAL_READY',
          category: ReadinessCategory.FISCAL,
          severity: ReadinessSeverity.INFO,
          status: 'PASS',
          titleAr: 'السنة المالية والفترات المحاسبية',
          titleEn: 'Fiscal Year & Periods',
          descriptionAr: `تم التحقق من وجود ${fyRows.length} سنة مالية و${fpRows.length} فترة محاسبية سليمة.`,
          descriptionEn: `Verified ${fyRows.length} fiscal year(s) and ${fpRows.length} non-overlapping periods.`,
          autoRemediationSupported: false,
          requiresApproval: false,
          requiresReview: false,
          potentiallyImpactful: false,
        });
      }
    }

    // =========================================================================
    // 3. OPERATIONAL READINESS
    // =========================================================================
    const branchIdSet = new Set(branchRows.map((b: any) => b.id));
    const unlinkedWarehousesCount = warehouseRows.filter(
      (w: any) => w.branchId && !branchIdSet.has(w.branchId),
    ).length;

    if (branchRows.length === 0) {
      missingComponents.push('BRANCH');
      checks.push({
        id: 'OPS_BRANCH_EXISTS',
        category: ReadinessCategory.OPERATIONAL,
        severity: ReadinessSeverity.MEDIUM,
        status: 'WARNING',
        titleAr: 'الفرع التشغيلي الافتراضي',
        titleEn: 'Default Operational Branch',
        descriptionAr: 'وجود فرع تشغيلي مرتبط بالشركة القانونية (اختياري للشركات القابضة).',
        descriptionEn: 'Operational branch linked to legal entity (optional for holding entities).',
        detectedIssue: 'لا يوجد فرع تشغيلي مسجل لهذه الشركة.',
        suggestedAction: 'إنشاء فرع افتراضي عبر المعالجة المنضبطة إذا كانت الشركة تشغيلية.',
        autoRemediationSupported: true,
        remediationActionType: RemediationActionType.CREATE_DEFAULT_BRANCH,
        requiresApproval: true,
        requiresReview: false,
        potentiallyImpactful: false,
      });
    } else {
      checks.push({
        id: 'OPS_BRANCH_EXISTS',
        category: ReadinessCategory.OPERATIONAL,
        severity: ReadinessSeverity.INFO,
        status: 'PASS',
        titleAr: 'الفروع التشغيلية',
        titleEn: 'Operational Branches',
        descriptionAr: `تم التحقق من وجود ${branchRows.length} فرع تشغيلي.`,
        descriptionEn: `Verified ${branchRows.length} operational branch(es).`,
        autoRemediationSupported: false,
        requiresApproval: false,
        requiresReview: false,
        potentiallyImpactful: false,
      });
    }

    if (warehouseRows.length === 0) {
      missingComponents.push('WAREHOUSE');
      checks.push({
        id: 'OPS_WAREHOUSE_EXISTS',
        category: ReadinessCategory.OPERATIONAL,
        severity: ReadinessSeverity.MEDIUM,
        status: 'WARNING',
        titleAr: 'المستودع الافتراضي',
        titleEn: 'Default Warehouse',
        descriptionAr: 'وجود مستودع افتراضي مرتبط بالشركة القانونية لإدارة المخزون.',
        descriptionEn: 'Default warehouse linked to legal entity for inventory tracking.',
        detectedIssue: 'لا يوجد مستودع مسجل لهذه الشركة.',
        suggestedAction: 'إنشاء مستودع افتراضي عبر المعالجة المنضبطة مع احترام فرادة الكود على مستوى المستأجر.',
        autoRemediationSupported: true,
        remediationActionType: RemediationActionType.CREATE_DEFAULT_WAREHOUSE,
        requiresApproval: true,
        requiresReview: false,
        potentiallyImpactful: false,
      });
    } else if (unlinkedWarehousesCount > 0) {
      checks.push({
        id: 'OPS_WAREHOUSE_LINKAGE',
        category: ReadinessCategory.OPERATIONAL,
        severity: ReadinessSeverity.HIGH,
        status: 'FAIL',
        titleAr: 'ارتباط المستودعات بالفروع',
        titleEn: 'Warehouse-Branch Linkage',
        descriptionAr: 'يجب أن يرتبط كل مستودع بفرع تابع لنفس الشركة القانونية.',
        descriptionEn: 'Every warehouse branchId must reference a branch within the same legal entity.',
        detectedIssue: `${unlinkedWarehousesCount} مستودع يشير إلى فرع غير تابع لنفس الشركة.`,
        suggestedAction: 'مراجعة ربط المستودعات يدويًا دون تغيير ملكية المخزون التاريخي.',
        autoRemediationSupported: false,
        requiresApproval: true,
        requiresReview: true,
        potentiallyImpactful: true,
      });
    } else {
      checks.push({
        id: 'OPS_WAREHOUSE_EXISTS',
        category: ReadinessCategory.OPERATIONAL,
        severity: ReadinessSeverity.INFO,
        status: 'PASS',
        titleAr: 'المستودعات',
        titleEn: 'Warehouses',
        descriptionAr: `تم التحقق من وجود ${warehouseRows.length} مستودع مرتبط بشكل سليم.`,
        descriptionEn: `Verified ${warehouseRows.length} properly linked warehouse(s).`,
        autoRemediationSupported: false,
        requiresApproval: false,
        requiresReview: false,
        potentiallyImpactful: false,
      });
    }

    const currentYearKey = String(new Date().getUTCFullYear());
    const expectedDocTypes = Object.keys(DEFAULT_PREFIX_MAP);
    const activeEntitySeqs = seqRows.filter(
      (s: any) => s.isActive && s.branchId === null && s.periodKey === currentYearKey,
    );
    const existingDocTypes = new Set(activeEntitySeqs.map((s: any) => s.documentType));
    const missingSequenceTypes = expectedDocTypes.filter((dt) => !existingDocTypes.has(dt));

    if (missingSequenceTypes.length > 0) {
      missingComponents.push('DOCUMENT_SEQUENCES');
      checks.push({
        id: 'OPS_DOCUMENT_SEQUENCES',
        category: ReadinessCategory.OPERATIONAL,
        severity: seqRows.length === 0 ? ReadinessSeverity.HIGH : ReadinessSeverity.MEDIUM,
        status: seqRows.length === 0 ? 'FAIL' : 'WARNING',
        titleAr: 'تسلسلات ترقيم المستندات',
        titleEn: 'Document Numbering Sequences',
        descriptionAr: 'وجود تسلسلات الترقيم الافتراضية لجميع أنواع المستندات المعتمدة (14 نوعًا).',
        descriptionEn: 'Default document sequences configured for all 14 document types.',
        detectedIssue: `تسلسلات مفقودة (${missingSequenceTypes.length}): ${missingSequenceTypes.slice(0, 5).join(', ')}${missingSequenceTypes.length > 5 ? '...' : ''}.`,
        suggestedAction: 'إضافة التسلسلات الناقصة فقط عبر المعالجة المنضبطة دون إعادة تعيين أو تعديل أي تسلسل قائم.',
        autoRemediationSupported: true,
        remediationActionType: RemediationActionType.PROVISION_DOCUMENT_SEQUENCES,
        requiresApproval: true,
        requiresReview: false,
        potentiallyImpactful: false,
        metadata: { missingSequenceTypes },
      });
    } else {
      checks.push({
        id: 'OPS_DOCUMENT_SEQUENCES',
        category: ReadinessCategory.OPERATIONAL,
        severity: ReadinessSeverity.INFO,
        status: 'PASS',
        titleAr: 'تسلسلات ترقيم المستندات',
        titleEn: 'Document Numbering Sequences',
        descriptionAr: `جميع تسلسلات المستندات (${seqRows.length}) مفعّلة وسليمة.`,
        descriptionEn: `All ${seqRows.length} document numbering sequences are configured.`,
        autoRemediationSupported: false,
        requiresApproval: false,
        requiresReview: false,
        potentiallyImpactful: false,
      });
    }

    // =========================================================================
    // 4. SECURITY READINESS
    // =========================================================================
    const rawRlsRows: any[] = Array.isArray(rlsRows) ? rlsRows : (rlsRows as any)?.rows || [];
    const tablesChecked = rawRlsRows.map((r: any) => ({
      tableName: String(r.table_name),
      rlsEnabled: Boolean(r.rls_enabled),
      forceRls: Boolean(r.force_rls),
    }));
    const rlsVerified =
      tablesChecked.length >= CORE_RLS_TABLES.length &&
      tablesChecked.every((t) => t.rlsEnabled);
    const forceRlsVerified =
      tablesChecked.length >= CORE_RLS_TABLES.length &&
      tablesChecked.every((t) => t.forceRls);

    const crossTenantAnomalies =
      (entity.tenantId !== tenantId ? 1 : 0) +
      crossEntityMappingsCount;

    checks.push({
      id: 'SEC_RLS_AND_ISOLATION',
      category: ReadinessCategory.SECURITY,
      severity: !rlsVerified || !forceRlsVerified || crossTenantAnomalies > 0
        ? ReadinessSeverity.CRITICAL
        : ReadinessSeverity.INFO,
      status: !rlsVerified || !forceRlsVerified || crossTenantAnomalies > 0 ? 'FAIL' : 'PASS',
      titleAr: 'عزل المستأجرين وحماية RLS / FORCE RLS',
      titleEn: 'Tenant Isolation & RLS / FORCE RLS',
      descriptionAr: 'التحقق من تفعيل RLS وFORCE RLS على الجداول المالية والأساسية وخلو الروابط من أي تداخل.',
      descriptionEn: 'Verify RLS & FORCE RLS on core tables and zero cross-tenant anomalies.',
      detectedIssue:
        !rlsVerified || !forceRlsVerified
          ? 'بعض الجداول الأساسية لا تطبق RLS أو FORCE RLS.'
          : crossTenantAnomalies > 0
            ? `تم رصد ${crossTenantAnomalies} شذوذ عابر للشركات/المستأجرين.`
            : undefined,
      autoRemediationSupported: false,
      requiresApproval: false,
      requiresReview: !rlsVerified || !forceRlsVerified || crossTenantAnomalies > 0,
      potentiallyImpactful: false,
    });

    // =========================================================================
    // 5. INTEGRATION READINESS (Non-blocking INFO)
    // =========================================================================
    const enabledIntegrations = integrationRows.filter((i: any) => i.isEnabled);
    checks.push({
      id: 'INT_CONFIG_STATUS',
      category: ReadinessCategory.INTEGRATION,
      severity: ReadinessSeverity.INFO,
      status: 'PASS',
      titleAr: 'حالة التكاملات (غير حاجب)',
      titleEn: 'Integrations Status (Non-Blocking)',
      descriptionAr: `عدد التكاملات المفعّلة للمستأجر: ${enabledIntegrations.length}. لا يتم حجب الجاهزية بسبب ZATCA ما لم يتم تفعيله صراحة.`,
      descriptionEn: `Enabled tenant integrations: ${enabledIntegrations.length}. ZATCA is non-blocking unless explicitly required.`,
      autoRemediationSupported: false,
      requiresApproval: false,
      requiresReview: false,
      potentiallyImpactful: false,
    });

    // =========================================================================
    // AGGREGATE COUNTS & OVERALL STATUS
    // =========================================================================
    const critical = checks.filter((c) => c.status !== 'PASS' && c.severity === ReadinessSeverity.CRITICAL).length;
    const high = checks.filter((c) => c.status !== 'PASS' && c.severity === ReadinessSeverity.HIGH).length;
    const medium = checks.filter((c) => c.status !== 'PASS' && c.severity === ReadinessSeverity.MEDIUM).length;
    const low = checks.filter((c) => c.status !== 'PASS' && c.severity === ReadinessSeverity.LOW).length;
    const warnings = checks.filter((c) => c.status === 'WARNING').length;
    const passed = checks.filter((c) => c.status === 'PASS').length;
    const hasRequiresReviewNonAuto = checks.some(
      (c) => c.status !== 'PASS' && c.requiresReview && !c.autoRemediationSupported,
    );

    let readinessStatus: CompanyReadinessStatus;
    if (hasRequiresReviewNonAuto || entity.initializationStatus === 'PARTIALLY_INITIALIZED') {
      readinessStatus = CompanyReadinessStatus.REQUIRES_REVIEW;
    } else if (critical > 0 || high > 0) {
      readinessStatus = CompanyReadinessStatus.NOT_READY;
    } else if (warnings > 0 || medium > 0 || low > 0) {
      readinessStatus = CompanyReadinessStatus.READY_WITH_WARNINGS;
    } else {
      readinessStatus = CompanyReadinessStatus.READY;
    }

    // Deterministic state hash for optimistic concurrency between Preview and Execute
    const hashPayload = {
      entityId: entity.id,
      initStatus: entity.initializationStatus,
      fyStartMonth: entity.fiscalYearStartMonth ?? 1,
      fyStartDay: entity.fiscalYearStartDay ?? 1,
      journalEntriesCount: jeCountRows[0]?.cnt ?? 0,
      coaCount: coaRows.length,
      coaCodesHash: coaRows
        .map((c: any) => `${c.id}:${c.accountCode}:${c.accountType}:${c.normalBalance}:${c.parentId ?? ''}:${c.status}:${c.isPostable}`)
        .sort(),
      mappingsHash: mappingRows
        .map((m: any) => `${m.id}:${m.mappingKey}:${m.branchId ?? ''}:${m.accountId}:${m.isActive}`)
        .sort(),
      fyHash: fyRows
        .map((f: any) => `${f.id}:${f.yearCode}:${f.status}:${new Date(f.startDate).toISOString()}:${new Date(f.endDate).toISOString()}`)
        .sort(),
      fpHash: fpRows
        .map((p: any) => `${p.id}:${p.fiscalYearId ?? ''}:${p.status}:${new Date(p.startDate).toISOString()}:${new Date(p.endDate).toISOString()}`)
        .sort(),
      branchIds: branchRows.map((b: any) => `${b.id}:${b.code}`).sort(),
      warehouseIds: warehouseRows.map((w: any) => `${w.id}:${w.code}:${w.branchId ?? ''}`).sort(),
      seqTypes: seqRows
        .map((s: any) => `${s.documentType}:${s.periodKey}:${s.branchId ?? ''}:${s.isActive}:${s.currentValue}`)
        .sort(),
    };
    const stateHash = createHash('sha256').update(JSON.stringify(hashPayload)).digest('hex');

    return {
      legalEntityId: entity.id,
      tenantId: entity.tenantId,
      groupId: entity.groupId ?? null,
      legalName: entity.legalName,
      commercialName: entity.commercialName ?? null,
      vatNumber: entity.vatNumber ?? null,
      functionalCurrency: entity.functionalCurrency || 'SAR',
      initializationStatus: entity.initializationStatus || 'NOT_INITIALIZED',
      initializedAt: entity.initializedAt ? new Date(entity.initializedAt) : null,
      lastCheckedAt: new Date(),
      readinessStatus,
      stateHash,
      counts: {
        critical,
        high,
        medium,
        low,
        warnings,
        passed,
        totalChecks: checks.length,
      },
      missingComponents: Array.from(new Set(missingComponents)),
      checks,
      details: {
        accounting: {
          coaCount: coaRows.length,
          activeCoaCount,
          postableCoaCount,
          orphanParentCount,
          duplicateCodeCount,
          missingTemplateCodesCount: missingTemplateCodes.length,
          mappingsCount: mappingRows.length,
          activeMappingsCount: activeMappings.length,
          invalidMappings,
          crossEntityMappingsCount,
          journalEntriesCount: jeCountRows[0]?.cnt ?? 0,
        },
        fiscal: {
          fiscalYearStartMonth: entity.fiscalYearStartMonth ?? 1,
          fiscalYearStartDay: entity.fiscalYearStartDay ?? 1,
          fiscalYearsCount: fyRows.length,
          fiscalYears: fyDetails,
          totalPeriodsCount: fpRows.length,
          overlappingPeriodsCount,
        },
        operational: {
          branchesCount: branchRows.length,
          branches: branchRows.map((b: any) => ({
            id: b.id,
            code: b.code,
            name: b.name,
            businessType: b.businessType,
          })),
          warehousesCount: warehouseRows.length,
          warehouses: warehouseRows.map((w: any) => ({
            id: w.id,
            code: w.code,
            name: w.name,
            branchId: w.branchId ?? null,
          })),
          unlinkedWarehousesCount,
          documentSequencesCount: seqRows.length,
          missingSequenceTypes,
        },
        security: {
          rlsVerified,
          forceRlsVerified,
          tablesChecked,
          crossTenantAnomalies,
        },
        integration: {
          enabledIntegrationsCount: enabledIntegrations.length,
          channels: integrationRows.map((i: any) => ({
            channel: i.channel,
            provider: i.provider,
            isEnabled: i.isEnabled,
          })),
        },
        remediationHistoryCount: remedCountRows[0]?.cnt ?? 0,
      },
    };
  }

  /**
   * GET /api/v1/legal-entities/:id/readiness
   */
  async getEntityReadiness(context: TenantContext, legalEntityId: string): Promise<EntityReadinessReport> {
    this.resolveAuthorizedEntityFilter(context, legalEntityId);
    return await this.dbService.withTenantContext(context, async (tx) => {
      return await this.evaluateEntityInTx(tx, context.tenantId, legalEntityId);
    });
  }

  /**
   * GET /api/v1/legal-entities/readiness
   * Server-side filtering, search, sorting, summary aggregation, and pagination.
   */
  async listReadiness(context: TenantContext, query: CompanyReadinessQuery) {
    const authFilter = this.resolveAuthorizedEntityFilter(context, query.legalEntityId);

    return await this.dbService.withTenantContext(context, async (tx) => {
      const conditions: any[] = [eq(legalEntities.tenantId, context.tenantId)];
      if (!authFilter.allTenantEntities) {
        conditions.push(inArray(legalEntities.id, authFilter.allowedEntityIds));
      }
      if (query.legalEntityId) {
        conditions.push(eq(legalEntities.id, query.legalEntityId));
      }
      if (query.groupId) {
        conditions.push(eq(legalEntities.groupId, query.groupId));
      }
      if (query.initializationStatus) {
        conditions.push(eq(legalEntities.initializationStatus, query.initializationStatus));
      }

      const candidateEntities = await tx
        .select()
        .from(legalEntities)
        .where(and(...conditions))
        .orderBy(query.sortDir === 'asc' ? asc(legalEntities.createdAt) : desc(legalEntities.createdAt));

      const searchTerm = (query.search || '').trim().toLowerCase();
      const filteredBySearch = searchTerm
        ? candidateEntities.filter(
            (e: any) =>
              (e.legalName || '').toLowerCase().includes(searchTerm) ||
              (e.commercialName || '').toLowerCase().includes(searchTerm) ||
              (e.vatNumber || '').toLowerCase().includes(searchTerm) ||
              (e.id || '').toLowerCase().includes(searchTerm),
          )
        : candidateEntities;

      // Batch-fetch all child tables once for all candidate entities (eliminates N+1 query pattern)
      const entityIds = filteredBySearch.map((e: any) => e.id);
      const reports: EntityReadinessReport[] = [];

      if (entityIds.length > 0) {
        const [
          allCoa,
          allMappings,
          allFys,
          allFps,
          allBranches,
          allWarehouses,
          allSeqs,
          allIntegrations,
          rlsRows,
          remedCounts,
          jeCounts,
        ] = await Promise.all([
          tx.select().from(chartOfAccounts).where(and(eq(chartOfAccounts.tenantId, context.tenantId), inArray(chartOfAccounts.legalEntityId, entityIds))),
          tx.select().from(accountMappings).where(and(eq(accountMappings.tenantId, context.tenantId), inArray(accountMappings.legalEntityId, entityIds))),
          tx.select().from(fiscalYears).where(and(eq(fiscalYears.tenantId, context.tenantId), inArray(fiscalYears.legalEntityId, entityIds))).orderBy(asc(fiscalYears.startDate)),
          tx.select().from(fiscalPeriods).where(and(eq(fiscalPeriods.tenantId, context.tenantId), inArray(fiscalPeriods.legalEntityId, entityIds))).orderBy(asc(fiscalPeriods.startDate)),
          tx.select().from(branches).where(and(eq(branches.tenantId, context.tenantId), inArray(branches.legalEntityId, entityIds))).orderBy(asc(branches.createdAt)),
          tx.select().from(warehouses).where(and(eq(warehouses.tenantId, context.tenantId), inArray(warehouses.legalEntityId, entityIds))).orderBy(asc(warehouses.createdAt)),
          tx.select().from(documentSequences).where(and(eq(documentSequences.tenantId, context.tenantId), inArray(documentSequences.legalEntityId, entityIds))),
          tx.select().from(tenantIntegrations).where(eq(tenantIntegrations.tenantId, context.tenantId)),
          tx.execute(sql`
            SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS force_rls
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public'
              AND c.relname IN ('legal_entities','chart_of_accounts','account_mappings','fiscal_years','fiscal_periods','branches','warehouses','document_sequences','company_remediation_logs')
          `),
          tx
            .select({ legalEntityId: companyRemediationLogs.legalEntityId, cnt: sql<number>`count(*)::int` })
            .from(companyRemediationLogs)
            .where(and(eq(companyRemediationLogs.tenantId, context.tenantId), inArray(companyRemediationLogs.legalEntityId, entityIds)))
            .groupBy(companyRemediationLogs.legalEntityId),
          tx
            .select({ legalEntityId: journalEntries.legalEntityId, cnt: sql<number>`count(*)::int` })
            .from(journalEntries)
            .where(and(eq(journalEntries.tenantId, context.tenantId), inArray(journalEntries.legalEntityId, entityIds)))
            .groupBy(journalEntries.legalEntityId),
        ]);

        const groupBy = <T extends { legalEntityId: string }>(rows: T[]) => {
          const map = new Map<string, T[]>();
          for (const r of rows) {
            const arr = map.get(r.legalEntityId);
            if (arr) arr.push(r);
            else map.set(r.legalEntityId, [r]);
          }
          return map;
        };

        const coaMap = groupBy(allCoa as any[]);
        const mapMap = groupBy(allMappings as any[]);
        const fyMap = groupBy(allFys as any[]);
        const fpMap = groupBy(allFps as any[]);
        const brMap = groupBy(allBranches as any[]);
        const whMap = groupBy(allWarehouses as any[]);
        const seqMap = groupBy(allSeqs as any[]);
        const remedCntMap = new Map((remedCounts as any[]).map((r) => [r.legalEntityId, r.cnt]));
        const jeCntMap = new Map((jeCounts as any[]).map((r) => [r.legalEntityId, r.cnt]));

        for (const entity of filteredBySearch) {
          reports.push(
            this.buildReportFromPreloaded(entity, context.tenantId, {
              coaRows: coaMap.get(entity.id) || [],
              mappingRows: mapMap.get(entity.id) || [],
              fyRows: fyMap.get(entity.id) || [],
              fpRows: fpMap.get(entity.id) || [],
              branchRows: brMap.get(entity.id) || [],
              warehouseRows: whMap.get(entity.id) || [],
              seqRows: seqMap.get(entity.id) || [],
              integrationRows: allIntegrations as any[],
              rlsRows,
              remediationHistoryCount: remedCntMap.get(entity.id) ?? 0,
              journalEntriesCount: jeCntMap.get(entity.id) ?? 0,
            }),
          );
        }
      }

      // Compute tenant-wide summary across authorized entities (before status/category/severity slice)
      const summary = {
        totalLegalEntities: reports.length,
        ready: reports.filter((r) => r.readinessStatus === CompanyReadinessStatus.READY).length,
        readyWithWarnings: reports.filter((r) => r.readinessStatus === CompanyReadinessStatus.READY_WITH_WARNINGS).length,
        notReady: reports.filter((r) => r.readinessStatus === CompanyReadinessStatus.NOT_READY).length,
        requiresReview: reports.filter((r) => r.readinessStatus === CompanyReadinessStatus.REQUIRES_REVIEW).length,
        missingCoa: reports.filter((r) => r.details.accounting.coaCount === 0).length,
        missingMappings: reports.filter((r) => r.details.accounting.mappingsCount === 0).length,
        invalidMappingsCount: reports.reduce((acc, r) => acc + r.details.accounting.invalidMappings.length, 0),
        missingFiscalYears: reports.filter((r) => r.details.fiscal.fiscalYearsCount === 0).length,
        missingFiscalPeriods: reports.filter((r) => r.details.fiscal.totalPeriodsCount === 0).length,
        missingBranches: reports.filter((r) => r.details.operational.branchesCount === 0).length,
        missingWarehouses: reports.filter((r) => r.details.operational.warehousesCount === 0).length,
        missingDocumentSequences: reports.filter((r) => r.details.operational.missingSequenceTypes.length > 0).length,
      };

      // Apply readinessStatus / category / severity filters server-side
      let filtered = reports;
      if (query.readinessStatus) {
        filtered = filtered.filter((r) => r.readinessStatus === query.readinessStatus);
      }
      if (query.category) {
        filtered = filtered.filter((r) =>
          r.checks.some((c) => c.status !== 'PASS' && c.category === query.category),
        );
      }
      if (query.severity) {
        filtered = filtered.filter((r) =>
          r.checks.some((c) => c.status !== 'PASS' && c.severity === query.severity),
        );
      }

      // Server-side sorting
      const dir = query.sortDir === 'asc' ? 1 : -1;
      filtered.sort((a, b) => {
        if (query.sortBy === 'legalName') return a.legalName.localeCompare(b.legalName) * dir;
        if (query.sortBy === 'readinessStatus') return a.readinessStatus.localeCompare(b.readinessStatus) * dir;
        if (query.sortBy === 'criticalCount') return (a.counts.critical - b.counts.critical) * dir;
        return 0;
      });

      const total = filtered.length;
      const offset = (query.page - 1) * query.pageSize;
      const pageItems = filtered.slice(offset, offset + query.pageSize).map((r) => ({
        legalEntityId: r.legalEntityId,
        groupId: r.groupId,
        legalName: r.legalName,
        commercialName: r.commercialName,
        vatNumber: r.vatNumber,
        functionalCurrency: r.functionalCurrency,
        initializationStatus: r.initializationStatus,
        initializedAt: r.initializedAt,
        lastCheckedAt: r.lastCheckedAt,
        readinessStatus: r.readinessStatus,
        counts: r.counts,
        missingComponents: r.missingComponents,
      }));

      return {
        summary,
        items: pageItems,
        pagination: {
          page: query.page,
          pageSize: query.pageSize,
          total,
          totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
        },
      };
    });
  }
}
