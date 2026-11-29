import React, { useState, useEffect, useCallback } from 'react';
import { apiClient } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useLocale } from '../context/LocaleContext';
import { useToast } from '../context/ToastContext';
import { PageHeader } from './ui/PageHeader';
import {
  ShieldCheck,
  AlertTriangle,
  XCircle,
  CheckCircle2,
  Eye,
  RefreshCw,
  Search,
  ChevronLeft,
  ChevronRight,
  Building2,
  BookOpen,
  Calendar,
  GitBranch,
  Warehouse,
  Hash,
  Lock,
  History,
  Wrench,
  Loader2,
  X,
} from 'lucide-react';

interface ReadinessSummary {
  totalLegalEntities: number;
  ready: number;
  readyWithWarnings: number;
  notReady: number;
  requiresReview: number;
  missingCoa: number;
  missingMappings: number;
  invalidMappingsCount: number;
  missingFiscalYears: number;
  missingFiscalPeriods: number;
  missingBranches: number;
  missingWarehouses: number;
  missingDocumentSequences: number;
}

interface ReadinessListItem {
  legalEntityId: string;
  groupId: string | null;
  legalName: string;
  commercialName: string | null;
  vatNumber: string | null;
  functionalCurrency: string;
  initializationStatus: string;
  initializedAt: string | null;
  lastCheckedAt: string;
  readinessStatus: 'READY' | 'READY_WITH_WARNINGS' | 'NOT_READY' | 'REQUIRES_REVIEW';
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
}

interface ReadinessCheckItem {
  id: string;
  category: string;
  severity: string;
  status: 'PASS' | 'FAIL' | 'WARNING';
  titleAr: string;
  titleEn: string;
  descriptionAr: string;
  descriptionEn: string;
  detectedIssue?: string;
  suggestedAction?: string;
  autoRemediationSupported: boolean;
  remediationActionType?: string;
  requiresApproval: boolean;
  requiresReview: boolean;
  potentiallyImpactful: boolean;
  metadata?: Record<string, any>;
}

interface EntityReadinessDetail extends ReadinessListItem {
  stateHash: string;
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
        startDate: string;
        endDate: string;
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

interface RemediationPreviewPlan {
  previewHash: string;
  actionType: string;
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

interface RemediationHistoryItem {
  id: string;
  action: string;
  remediationType: string;
  previewHash: string;
  status: string;
  readinessBefore: string;
  readinessAfter: string;
  createdAt: string;
  beforeState: Record<string, any>;
  appliedState: Record<string, any>;
}

type DetailTab =
  | 'overview'
  | 'accounting'
  | 'fiscal'
  | 'branches'
  | 'warehouses'
  | 'sequences'
  | 'security'
  | 'findings'
  | 'history';

export const CompanyReadinessView: React.FC = () => {
  const { hasPermission } = useAuth();
  const canPreview = hasPermission('company.remediation.preview');
  const canExecutePerm = hasPermission('company.remediation.execute');
  const canViewHistory = hasPermission('company.remediation.history.view');
  const { locale, dir } = useLocale();
  const isEn = locale === 'en';
  const toast = useToast();

  // List & Dashboard State
  const [summary, setSummary] = useState<ReadinessSummary | null>(null);
  const [items, setItems] = useState<ReadinessListItem[]>([]);
  const [pagination, setPagination] = useState({ page: 1, pageSize: 10, total: 0, totalPages: 1 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Server-side filters
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [severityFilter, setSeverityFilter] = useState('');
  const [sortBy, setSortBy] = useState<'createdAt' | 'legalName' | 'readinessStatus' | 'criticalCount'>('createdAt');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);

  // Selected entity detail
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [detail, setDetail] = useState<EntityReadinessDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [activeTab, setActiveTab] = useState<DetailTab>('overview');
  const [history, setHistory] = useState<RemediationHistoryItem[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  // Controlled Remediation Preview & Execute Modal
  const [previewPlan, setPreviewPlan] = useState<RemediationPreviewPlan | null>(null);
  const [previewParams, setPreviewParams] = useState<Record<string, any> | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string>('');
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState('');
  const [executing, setExecuting] = useState(false);
  const [stalePreviewError, setStalePreviewError] = useState<string | null>(null);

  const fetchList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      params.set('page', String(page));
      params.set('pageSize', '10');
      params.set('sortBy', sortBy);
      params.set('sortDir', sortDir);
      if (search.trim()) params.set('search', search.trim());
      if (statusFilter) params.set('readinessStatus', statusFilter);
      if (categoryFilter) params.set('category', categoryFilter);
      if (severityFilter) params.set('severity', severityFilter);

      const data = await apiClient.get<{
        summary: ReadinessSummary;
        items: ReadinessListItem[];
        pagination: typeof pagination;
      }>(`/legal-entities/readiness?${params.toString()}`);

      setSummary(data.summary);
      setItems(data.items);
      setPagination(data.pagination);
    } catch (err: any) {
      setError(err?.message || (isEn ? 'Failed to load company readiness' : 'فشل تحميل جاهزية الشركات'));
    } finally {
      setLoading(false);
    }
  }, [page, search, statusFilter, categoryFilter, severityFilter, sortBy, sortDir, isEn]);

  useEffect(() => {
    fetchList();
  }, [fetchList]);

  const fetchEntityDetail = useCallback(async (id: string) => {
    setDetailLoading(true);
    try {
      const data = await apiClient.get<EntityReadinessDetail>(`/legal-entities/${id}/readiness`);
      setDetail(data);
    } catch (err: any) {
      toast.error(err?.message || (isEn ? 'Failed to load entity details' : 'فشل تحميل تفاصيل الشركة'));
    } finally {
      setDetailLoading(false);
    }
  }, [isEn, toast]);

  const fetchHistory = useCallback(async (id: string) => {
    if (!canViewHistory) {
      setHistory([]);
      return;
    }
    setHistoryLoading(true);
    try {
      const data = await apiClient.get<{ items: RemediationHistoryItem[] }>(
        `/legal-entities/${id}/remediation/history?page=1&pageSize=20`,
      );
      setHistory(data.items || []);
    } catch {
      setHistory([]);
    } finally {
      setHistoryLoading(false);
    }
  }, [canViewHistory]);

  const handleSelectEntity = (id: string) => {
    setSelectedEntityId(id);
    setActiveTab('overview');
    fetchEntityDetail(id);
    if (canViewHistory) fetchHistory(id);
  };

  const handlePreviewAction = async (
    entityId: string,
    payload: Record<string, any>,
  ) => {
    setPreviewLoading(true);
    setConfirmed(false);
    setStalePreviewError(null);
    setReason('');
    setPreviewParams(payload);
    try {
      const plan = await apiClient.post<RemediationPreviewPlan>(
        `/legal-entities/${entityId}/remediation/preview`,
        payload,
      );
      setPreviewPlan(plan);
      if (plan.proposedState?.newAccountId) {
        setSelectedCandidateId(plan.proposedState.newAccountId);
      } else {
        setSelectedCandidateId(payload.targetAccountId || '');
      }
    } catch (err: any) {
      toast.error(err?.message || (isEn ? 'Preview failed' : 'فشلت معاينة المعالجة'));
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleExecuteRemediation = async () => {
    if (!previewPlan || !previewParams || !confirmed) return;
    setExecuting(true);
    setStalePreviewError(null);
    try {
      const idempKey = `ui-remed-${previewPlan.legalEntityId}-${previewPlan.actionType}-${Date.now()}`;
      // Send exact previewParams so previewHash matches server-side computation (no STALE_PREVIEW mismatch)
      const body = {
        ...previewParams,
        previewHash: previewPlan.previewHash,
        confirmed: true,
        idempotencyKey: idempKey,
        reason: reason.trim() || undefined,
      };
      await apiClient.post(
        `/legal-entities/${previewPlan.legalEntityId}/remediation/execute`,
        body,
        { headers: { 'Idempotency-Key': idempKey } },
      );
      toast.success(
        isEn
          ? 'Remediation executed transactionally and readiness refreshed.'
          : 'تم تنفيذ المعالجة بنجاح داخل معاملة ذرية وتحديث الجاهزية.',
      );
      const targetId = previewPlan.legalEntityId;
      setPreviewPlan(null);
      setPreviewParams(null);
      await Promise.all([
        fetchList(),
        fetchEntityDetail(targetId),
        ...(canViewHistory ? [fetchHistory(targetId)] : []),
      ]);
    } catch (err: any) {
      const isStale =
        err?.statusCode === 409 ||
        err?.status === 409 ||
        err?.code === 'STALE_PREVIEW' ||
        String(err?.message || '').includes('STALE_PREVIEW');
      if (isStale) {
        setConfirmed(false);
        setStalePreviewError(
          isEn
            ? 'Database state changed since this preview was generated. Refresh the preview before executing.'
            : 'تغيرت حالة قاعدة البيانات منذ إنشاء هذه المعاينة. يرجى تحديث المعاينة قبل التنفيذ.',
        );
      }
      toast.error(err?.message || (isEn ? 'Execution failed' : 'فشل تنفيذ المعالجة'));
    } finally {
      setExecuting(false);
    }
  };

  const statusBadge = (status: string) => {
    switch (status) {
      case 'READY':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
            <CheckCircle2 className="w-3.5 h-3.5" />
            {isEn ? 'Ready' : 'جاهز'}
          </span>
        );
      case 'READY_WITH_WARNINGS':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-50 text-amber-700 border border-amber-200">
            <AlertTriangle className="w-3.5 h-3.5" />
            {isEn ? 'Warnings' : 'جاهز مع تحذيرات'}
          </span>
        );
      case 'REQUIRES_REVIEW':
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-purple-50 text-purple-700 border border-purple-200">
            <Eye className="w-3.5 h-3.5" />
            {isEn ? 'Requires Review' : 'يتطلب مراجعة'}
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-rose-50 text-rose-700 border border-rose-200">
            <XCircle className="w-3.5 h-3.5" />
            {isEn ? 'Not Ready' : 'غير جاهز'}
          </span>
        );
    }
  };

  const severityBadge = (sev: string) => {
    const cls: Record<string, string> = {
      CRITICAL: 'bg-rose-100 text-rose-800',
      HIGH: 'bg-orange-100 text-orange-800',
      MEDIUM: 'bg-amber-100 text-amber-800',
      LOW: 'bg-sky-100 text-sky-800',
      INFO: 'bg-slate-100 text-slate-700',
    };
    return (
      <span className={`px-2 py-0.5 rounded text-[11px] font-bold ${cls[sev] || cls.INFO}`}>
        {sev}
      </span>
    );
  };

  const detailTabs: Array<{ id: DetailTab; labelAr: string; labelEn: string; icon: React.ReactNode }> = [
    { id: 'overview', labelAr: 'نظرة عامة', labelEn: 'Overview', icon: <Building2 className="w-4 h-4" /> },
    { id: 'accounting', labelAr: 'المحاسبة', labelEn: 'Accounting', icon: <BookOpen className="w-4 h-4" /> },
    { id: 'fiscal', labelAr: 'السنة المالية', labelEn: 'Fiscal Year', icon: <Calendar className="w-4 h-4" /> },
    { id: 'branches', labelAr: 'الفروع', labelEn: 'Branches', icon: <GitBranch className="w-4 h-4" /> },
    { id: 'warehouses', labelAr: 'المستودعات', labelEn: 'Warehouses', icon: <Warehouse className="w-4 h-4" /> },
    { id: 'sequences', labelAr: 'ترقيم المستندات', labelEn: 'Sequences', icon: <Hash className="w-4 h-4" /> },
    { id: 'security', labelAr: 'الأمان وRLS', labelEn: 'Security', icon: <Lock className="w-4 h-4" /> },
    { id: 'findings', labelAr: 'نتائج الفحص', labelEn: 'Findings', icon: <AlertTriangle className="w-4 h-4" /> },
    { id: 'history', labelAr: 'سجل المعالجة', labelEn: 'History', icon: <History className="w-4 h-4" /> },
  ];

  return (
    <div className="space-y-6" dir={dir}>
      <PageHeader
        title={isEn ? 'Company Readiness & Controlled Remediation' : 'جاهزية الشركات والمعالجة المنضبطة'}
        subtitle={
          isEn
            ? 'Server-side initialization readiness evaluation with dry-run previews and audited per-action remediation.'
            : 'تقييم مركزي لجاهزية الشركات القانونية مع معاينة مسبقة (Dry Run) ومعالجة منضبطة وموثقة لكل إجراء.'
        }
        actions={
          <button
            type="button"
            onClick={() => {
              fetchList();
              if (selectedEntityId) fetchEntityDetail(selectedEntityId);
            }}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#0D6E4F] hover:bg-[#0a5a40] text-white text-sm font-medium transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            {isEn ? 'Refresh' : 'تحديث'}
          </button>
        }
      />

      {/* Dashboard KPI Cards */}
      {summary && (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
          <div className="bg-white rounded-2xl p-4 border border-slate-200 shadow-sm">
            <div className="text-xs font-medium text-slate-500">{isEn ? 'Total Companies' : 'إجمالي الشركات'}</div>
            <div className="text-2xl font-bold text-slate-900 mt-1">{summary.totalLegalEntities}</div>
          </div>
          <div className="bg-white rounded-2xl p-4 border border-emerald-200 shadow-sm">
            <div className="text-xs font-medium text-emerald-700">{isEn ? 'Ready' : 'جاهز بالكامل'}</div>
            <div className="text-2xl font-bold text-emerald-700 mt-1">{summary.ready}</div>
          </div>
          <div className="bg-white rounded-2xl p-4 border border-amber-200 shadow-sm">
            <div className="text-xs font-medium text-amber-700">{isEn ? 'Ready with Warnings' : 'جاهز مع تحذيرات'}</div>
            <div className="text-2xl font-bold text-amber-700 mt-1">{summary.readyWithWarnings}</div>
          </div>
          <div className="bg-white rounded-2xl p-4 border border-rose-200 shadow-sm">
            <div className="text-xs font-medium text-rose-700">{isEn ? 'Not Ready' : 'غير جاهز'}</div>
            <div className="text-2xl font-bold text-rose-700 mt-1">{summary.notReady}</div>
          </div>
          <div className="bg-white rounded-2xl p-4 border border-purple-200 shadow-sm">
            <div className="text-xs font-medium text-purple-700">{isEn ? 'Requires Review' : 'يتطلب مراجعة'}</div>
            <div className="text-2xl font-bold text-purple-700 mt-1">{summary.requiresReview}</div>
          </div>
        </div>
      )}

      {/* Filters & Search Bar (Server-Side) */}
      <div className="bg-white rounded-2xl p-4 border border-slate-200 shadow-sm flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-4 h-4 text-slate-400 absolute top-1/2 -translate-y-1/2 start-3" />
          <input
            type="text"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder={isEn ? 'Search company name or VAT...' : 'بحث باسم الشركة أو الرقم الضريبي...'}
            className="w-full ps-9 pe-3 py-2 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-[#0D6E4F]/30"
          />
        </div>

        <select
          value={statusFilter}
          onChange={(e) => {
            setStatusFilter(e.target.value);
            setPage(1);
          }}
          className="px-3 py-2 rounded-xl border border-slate-200 text-sm bg-white"
        >
          <option value="">{isEn ? 'All Statuses' : 'جميع الحالات'}</option>
          <option value="READY">{isEn ? 'Ready' : 'جاهز'}</option>
          <option value="READY_WITH_WARNINGS">{isEn ? 'Ready with Warnings' : 'جاهز مع تحذيرات'}</option>
          <option value="NOT_READY">{isEn ? 'Not Ready' : 'غير جاهز'}</option>
          <option value="REQUIRES_REVIEW">{isEn ? 'Requires Review' : 'يتطلب مراجعة'}</option>
        </select>

        <select
          value={categoryFilter}
          onChange={(e) => {
            setCategoryFilter(e.target.value);
            setPage(1);
          }}
          className="px-3 py-2 rounded-xl border border-slate-200 text-sm bg-white"
        >
          <option value="">{isEn ? 'All Categories' : 'جميع الفئات'}</option>
          <option value="ACCOUNTING">{isEn ? 'Accounting' : 'المحاسبة'}</option>
          <option value="FISCAL">{isEn ? 'Fiscal' : 'السنة المالية'}</option>
          <option value="OPERATIONAL">{isEn ? 'Operational' : 'التشغيل'}</option>
          <option value="SECURITY">{isEn ? 'Security' : 'الأمان'}</option>
        </select>

        <select
          value={severityFilter}
          onChange={(e) => {
            setSeverityFilter(e.target.value);
            setPage(1);
          }}
          className="px-3 py-2 rounded-xl border border-slate-200 text-sm bg-white"
        >
          <option value="">{isEn ? 'All Severities' : 'جميع مستويات الخطورة'}</option>
          <option value="CRITICAL">CRITICAL</option>
          <option value="HIGH">HIGH</option>
          <option value="MEDIUM">MEDIUM</option>
          <option value="LOW">LOW</option>
        </select>

        <select
          value={`${sortBy}:${sortDir}`}
          onChange={(e) => {
            const [s, d] = e.target.value.split(':') as any;
            setSortBy(s);
            setSortDir(d);
            setPage(1);
          }}
          className="px-3 py-2 rounded-xl border border-slate-200 text-sm bg-white"
        >
          <option value="createdAt:desc">{isEn ? 'Newest First' : 'الأحدث أولاً'}</option>
          <option value="criticalCount:desc">{isEn ? 'Most Critical First' : 'الأكثر حرجًا أولاً'}</option>
          <option value="legalName:asc">{isEn ? 'Name A-Z' : 'الاسم أ-ي'}</option>
        </select>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-sm">
          {error}
        </div>
      )}

      {/* Company List Table */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="text-start px-4 py-3 font-semibold">{isEn ? 'Company' : 'الشركة القانونية'}</th>
                <th className="text-start px-4 py-3 font-semibold">{isEn ? 'Init Status' : 'حالة التهيئة'}</th>
                <th className="text-start px-4 py-3 font-semibold">{isEn ? 'Readiness' : 'الجاهزية'}</th>
                <th className="text-start px-4 py-3 font-semibold">{isEn ? 'Critical / Warn' : 'حرج / تحذيرات'}</th>
                <th className="text-start px-4 py-3 font-semibold">{isEn ? 'Missing Components' : 'المكونات الناقصة'}</th>
                <th className="text-end px-4 py-3 font-semibold">{isEn ? 'Actions' : 'إجراء'}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-slate-500">
                    <Loader2 className="w-6 h-6 animate-spin mx-auto text-[#0D6E4F]" />
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-slate-500">
                    {isEn ? 'No legal entities matched the filters.' : 'لا توجد شركات مطابقة لمعايير البحث.'}
                  </td>
                </tr>
              ) : (
                items.map((item) => (
                  <tr
                    key={item.legalEntityId}
                    className={`hover:bg-slate-50 transition-colors ${selectedEntityId === item.legalEntityId ? 'bg-emerald-50/40' : ''}`}
                  >
                    <td className="px-4 py-3">
                      <div className="font-semibold text-slate-900">{item.legalName}</div>
                      <div className="text-xs text-slate-500">{item.vatNumber || item.legalEntityId.slice(0, 8)}</div>
                    </td>
                    <td className="px-4 py-3">
                      <span className="text-xs font-mono px-2 py-0.5 rounded bg-slate-100 text-slate-700">
                        {item.initializationStatus}
                      </span>
                    </td>
                    <td className="px-4 py-3">{statusBadge(item.readinessStatus)}</td>
                    <td className="px-4 py-3">
                      <span className="font-bold text-rose-600">{item.counts.critical + item.counts.high}</span>
                      {' / '}
                      <span className="font-semibold text-amber-600">{item.counts.warnings}</span>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1">
                        {item.missingComponents.length === 0 ? (
                          <span className="text-xs text-emerald-600">—</span>
                        ) : (
                          item.missingComponents.map((mc) => (
                            <span key={mc} className="text-[11px] px-2 py-0.5 rounded bg-slate-100 text-slate-700">
                              {mc}
                            </span>
                          ))
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-end">
                      <button
                        type="button"
                        onClick={() => handleSelectEntity(item.legalEntityId)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 hover:border-[#0D6E4F] hover:text-[#0D6E4F] text-xs font-medium transition-colors cursor-pointer"
                      >
                        <ShieldCheck className="w-3.5 h-3.5" />
                        {isEn ? 'Inspect' : 'فحص التفاصيل'}
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Server-Side Pagination */}
        <div className="px-4 py-3 border-t border-slate-200 flex items-center justify-between text-xs text-slate-600">
          <span>
            {isEn
              ? `Page ${pagination.page} of ${pagination.totalPages} (${pagination.total} companies)`
              : `صفحة ${pagination.page} من ${pagination.totalPages} (${pagination.total} شركة)`}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="p-1.5 rounded-lg border border-slate-200 disabled:opacity-40 cursor-pointer"
            >
              {isEn ? <ChevronLeft className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
            </button>
            <button
              type="button"
              disabled={page >= pagination.totalPages}
              onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
              className="p-1.5 rounded-lg border border-slate-200 disabled:opacity-40 cursor-pointer"
            >
              {isEn ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </div>

      {/* Selected Company Detail Panel (9 Tabs) */}
      {selectedEntityId && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
          {detailLoading || !detail ? (
            <div className="p-10 text-center">
              <Loader2 className="w-6 h-6 animate-spin mx-auto text-[#0D6E4F]" />
            </div>
          ) : (
            <>
              <div className="p-5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-lg font-bold text-slate-900">{detail.legalName}</h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {detail.legalEntityId} • {detail.functionalCurrency} • {detail.initializationStatus}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  {statusBadge(detail.readinessStatus)}
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedEntityId(null);
                      setDetail(null);
                    }}
                    className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-500 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* 9 Tabs Navigation */}
              <div className="flex overflow-x-auto border-b border-slate-200 bg-slate-50/70 px-3">
                {detailTabs.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setActiveTab(t.id)}
                    className={`inline-flex items-center gap-1.5 px-3.5 py-2.5 text-xs font-semibold border-b-2 whitespace-nowrap transition-colors cursor-pointer ${
                      activeTab === t.id
                        ? 'border-[#0D6E4F] text-[#0D6E4F] bg-white'
                        : 'border-transparent text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {t.icon}
                    {isEn ? t.labelEn : t.labelAr}
                  </button>
                ))}
              </div>

              {/* Tab Content */}
              <div className="p-5 space-y-4">
                {activeTab === 'overview' && (
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-sm">
                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                      <div className="text-xs text-slate-500">{isEn ? 'COA Accounts' : 'حسابات الدليل'}</div>
                      <div className="text-lg font-bold mt-1">{detail.details.accounting.coaCount}</div>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                      <div className="text-xs text-slate-500">{isEn ? 'Active / Invalid Mappings' : 'الروابط النشطة / غير الصالحة'}</div>
                      <div className="text-lg font-bold mt-1">
                        {detail.details.accounting.activeMappingsCount} /{' '}
                        <span className="text-rose-600">{detail.details.accounting.invalidMappings.length}</span>
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                      <div className="text-xs text-slate-500">{isEn ? 'Fiscal Years / Periods' : 'السنوات / الفترات المالية'}</div>
                      <div className="text-lg font-bold mt-1">
                        {detail.details.fiscal.fiscalYearsCount} / {detail.details.fiscal.totalPeriodsCount}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                      <div className="text-xs text-slate-500">{isEn ? 'Branches / Warehouses' : 'الفروع / المستودعات'}</div>
                      <div className="text-lg font-bold mt-1">
                        {detail.details.operational.branchesCount} / {detail.details.operational.warehousesCount}
                      </div>
                    </div>
                  </div>
                )}

                {activeTab === 'accounting' && (
                  <div className="space-y-4">
                    <div className="flex flex-wrap gap-3 items-center justify-between">
                      <div className="text-sm text-slate-700">
                        {isEn
                          ? `COA: ${detail.details.accounting.coaCount} (Active: ${detail.details.accounting.activeCoaCount}, Postable: ${detail.details.accounting.postableCoaCount}) | Journals: ${detail.details.accounting.journalEntriesCount}`
                          : `دليل الحسابات: ${detail.details.accounting.coaCount} (نشط: ${detail.details.accounting.activeCoaCount}، قابل للترحيل: ${detail.details.accounting.postableCoaCount}) | القيود: ${detail.details.accounting.journalEntriesCount}`}
                      </div>
                      {canPreview && detail.details.accounting.coaCount === 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            handlePreviewAction(detail.legalEntityId, { actionType: 'PROVISION_MISSING_COA' })
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0D6E4F] text-white text-xs font-semibold cursor-pointer"
                        >
                          <Wrench className="w-3.5 h-3.5" />
                          {isEn ? 'Preview COA Provisioning' : 'معاينة تهيئة دليل الحسابات'}
                        </button>
                      )}
                    </div>

                    {detail.details.accounting.invalidMappings.length > 0 && (
                      <div className="border border-rose-200 rounded-xl overflow-hidden">
                        <div className="px-4 py-2 bg-rose-50 text-rose-800 text-xs font-bold">
                          {isEn ? 'Invalid Active Account Mappings' : 'روابط حسابات نشطة غير صالحة'}
                        </div>
                        <div className="divide-y divide-rose-100">
                          {detail.details.accounting.invalidMappings.map((im) => (
                            <div key={im.mappingId} className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                              <div>
                                <span className="font-bold text-slate-900">{im.mappingKey}</span>
                                {isEn ? ' → ' : ' ← '}
                                <span className="font-mono text-rose-700">{im.accountCode} ({im.accountName})</span>
                                <div className="text-slate-500 mt-0.5">{im.reason}</div>
                              </div>
                              {canPreview && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    handlePreviewAction(detail.legalEntityId, {
                                      actionType: 'REMAP_INVALID_MAPPING',
                                      mappingId: im.mappingId,
                                    })
                                  }
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-semibold cursor-pointer"
                                >
                                  <Wrench className="w-3.5 h-3.5" />
                                  {isEn ? 'Preview Remap' : 'معاينة إعادة الربط'}
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {activeTab === 'fiscal' && (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-sm text-slate-700">
                        {isEn
                          ? `Fiscal Start: Month ${detail.details.fiscal.fiscalYearStartMonth}, Day ${detail.details.fiscal.fiscalYearStartDay}`
                          : `بداية السنة المالية: شهر ${detail.details.fiscal.fiscalYearStartMonth}، يوم ${detail.details.fiscal.fiscalYearStartDay}`}
                      </span>
                      {canPreview && detail.details.fiscal.fiscalYearsCount === 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            handlePreviewAction(detail.legalEntityId, { actionType: 'CREATE_FISCAL_YEAR' })
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0D6E4F] text-white text-xs font-semibold cursor-pointer"
                        >
                          <Wrench className="w-3.5 h-3.5" />
                          {isEn ? 'Preview Fiscal Year Creation' : 'معاينة إنشاء السنة المالية'}
                        </button>
                      )}
                    </div>
                    {detail.details.fiscal.fiscalYears.map((fy) => (
                      <div key={fy.id} className="p-3 rounded-xl border border-slate-200 text-xs flex justify-between">
                        <div>
                          <span className="font-bold">{fy.yearCode}</span> — {fy.yearName} ({fy.status})
                        </div>
                        <div>
                          {isEn
                            ? `${fy.periodsCount} periods (${fy.closedPeriodsCount} closed)`
                            : `${fy.periodsCount} فترة (${fy.closedPeriodsCount} مغلقة)`}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {activeTab === 'branches' && (
                  <div className="space-y-3">
                    {canPreview && detail.details.operational.branchesCount === 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          handlePreviewAction(detail.legalEntityId, { actionType: 'CREATE_DEFAULT_BRANCH' })
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0D6E4F] text-white text-xs font-semibold cursor-pointer"
                      >
                        <Wrench className="w-3.5 h-3.5" />
                        {isEn ? 'Preview Default Branch' : 'معاينة إنشاء الفرع الافتراضي'}
                      </button>
                    )}
                    {detail.details.operational.branches.map((b) => (
                      <div key={b.id} className="p-3 rounded-xl border border-slate-200 text-xs flex justify-between">
                        <span className="font-bold">{b.code} — {b.name}</span>
                        <span className="text-slate-500">{b.businessType}</span>
                      </div>
                    ))}
                  </div>
                )}

                {activeTab === 'warehouses' && (
                  <div className="space-y-3">
                    {canPreview && detail.details.operational.warehousesCount === 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          handlePreviewAction(detail.legalEntityId, { actionType: 'CREATE_DEFAULT_WAREHOUSE' })
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0D6E4F] text-white text-xs font-semibold cursor-pointer"
                      >
                        <Wrench className="w-3.5 h-3.5" />
                        {isEn ? 'Preview Default Warehouse' : 'معاينة إنشاء المستودع الافتراضي'}
                      </button>
                    )}
                    {detail.details.operational.warehouses.map((w) => (
                      <div key={w.id} className="p-3 rounded-xl border border-slate-200 text-xs flex justify-between">
                        <span className="font-bold">{w.code} — {w.name}</span>
                        <span className="text-slate-500">
                          {w.branchId
                            ? isEn
                              ? `Branch: ${w.branchId.slice(0, 8)}`
                              : `الفرع: ${w.branchId.slice(0, 8)}`
                            : isEn
                              ? 'Entity-level'
                              : 'على مستوى الشركة'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {activeTab === 'sequences' && (
                  <div className="space-y-3 text-xs">
                    <div className="flex items-center justify-between">
                      <span>
                        {isEn
                          ? `Configured sequences: ${detail.details.operational.documentSequencesCount} | Missing: ${detail.details.operational.missingSequenceTypes.length}`
                          : `التسلسلات المعرفة: ${detail.details.operational.documentSequencesCount} | الناقصة: ${detail.details.operational.missingSequenceTypes.length}`}
                      </span>
                      {canPreview && detail.details.operational.missingSequenceTypes.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            handlePreviewAction(detail.legalEntityId, { actionType: 'PROVISION_DOCUMENT_SEQUENCES' })
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0D6E4F] text-white font-semibold cursor-pointer"
                        >
                          <Wrench className="w-3.5 h-3.5" />
                          {isEn ? 'Preview Missing Sequences' : 'معاينة إضافة التسلسلات الناقصة'}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {activeTab === 'security' && (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-xs">
                    {detail.details.security.tablesChecked.map((t) => (
                      <div key={t.tableName} className="p-2.5 rounded-lg border border-slate-200 flex items-center justify-between">
                        <span className="font-mono">{t.tableName}</span>
                        <span className={t.rlsEnabled && t.forceRls ? 'text-emerald-700 font-bold' : 'text-rose-700 font-bold'}>
                          {t.rlsEnabled && t.forceRls ? 'RLS + FORCE' : 'CHECK'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {activeTab === 'findings' && (
                  <div className="space-y-3">
                    {detail.checks.map((chk) => (
                      <div key={chk.id} className="p-3.5 rounded-xl border border-slate-200 space-y-1.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            {severityBadge(chk.severity)}
                            <span className="font-bold text-slate-900">{isEn ? chk.titleEn : chk.titleAr}</span>
                            <span className="text-slate-400">({chk.category})</span>
                          </div>
                          <div className="flex items-center gap-2">
                            {chk.requiresReview && (
                              <span className="px-2 py-0.5 rounded bg-purple-100 text-purple-700 font-semibold">
                                {isEn ? 'Requires Review' : 'يتطلب مراجعة'}
                              </span>
                            )}
                            {chk.potentiallyImpactful && (
                              <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-semibold">
                                {isEn ? 'Accounting Impact' : 'تأثير محاسبي'}
                              </span>
                            )}
                            {canPreview &&
                              chk.status !== 'PASS' &&
                              chk.autoRemediationSupported &&
                              chk.remediationActionType &&
                              chk.remediationActionType !== 'REMAP_INVALID_MAPPING' && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    handlePreviewAction(detail.legalEntityId, {
                                      actionType: chk.remediationActionType,
                                    })
                                  }
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#0D6E4F] text-white font-semibold cursor-pointer"
                                >
                                  <Wrench className="w-3 h-3" />
                                  {isEn ? 'Preview Fix' : 'معاينة المعالجة'}
                                </button>
                              )}
                          </div>
                        </div>
                        <p className="text-slate-600">{isEn ? chk.descriptionEn : chk.descriptionAr}</p>
                        {chk.detectedIssue && <p className="text-rose-700 font-medium">{chk.detectedIssue}</p>}
                        {chk.suggestedAction && <p className="text-emerald-700">{chk.suggestedAction}</p>}
                      </div>
                    ))}
                  </div>
                )}

                {activeTab === 'history' && (
                  <div className="space-y-2 text-xs">
                    {historyLoading ? (
                      <Loader2 className="w-5 h-5 animate-spin mx-auto text-[#0D6E4F]" />
                    ) : history.length === 0 ? (
                      <div className="text-slate-500 text-center py-6">
                        {isEn ? 'No remediation actions executed yet.' : 'لم يتم تنفيذ أي عمليات معالجة بعد.'}
                      </div>
                    ) : (
                      history.map((h) => (
                        <div key={h.id} className="p-3 rounded-xl border border-slate-200 flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <div className="font-bold text-slate-900">{h.remediationType}</div>
                            <div className="text-slate-500">
                              {new Date(h.createdAt).toLocaleString()} • Hash: {h.previewHash.slice(0, 12)}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            {statusBadge(h.readinessBefore)}
                            <span>{isEn ? '→' : '←'}</span>
                            {statusBadge(h.readinessAfter)}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* Controlled Remediation Preview & Explicit Confirmation Modal */}
      {(previewLoading || previewPlan) && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-2xl w-full max-h-[90vh] overflow-y-auto shadow-2xl border border-slate-200">
            <div className="p-5 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900">
                {isEn ? 'Controlled Remediation Preview (Dry Run)' : 'معاينة المعالجة المنضبطة (Dry Run)'}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setPreviewPlan(null);
                  setPreviewParams(null);
                }}
                className="p-1.5 rounded-lg hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {previewLoading || !previewPlan ? (
              <div className="p-10 text-center">
                <Loader2 className="w-6 h-6 animate-spin mx-auto text-[#0D6E4F]" />
              </div>
            ) : (
              <div className="p-5 space-y-4 text-xs">
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                  <div className="font-bold text-slate-900">
                    {previewPlan.legalName} — <span className="font-mono">{previewPlan.actionType}</span>
                  </div>
                  <div className="text-slate-500 mt-1">
                    Preview Hash: <span className="font-mono">{previewPlan.previewHash.slice(0, 20)}...</span>
                  </div>
                </div>

                {previewPlan.requiresReviewReason && (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 font-medium">
                    {previewPlan.requiresReviewReason}
                  </div>
                )}

                {previewPlan.candidates && previewPlan.candidates.length > 0 && (
                  <div className="space-y-1.5">
                    <label className="font-bold text-slate-700 block">
                      {isEn ? 'Select Approved Replacement Account:' : 'اختر الحساب البديل المعتمد:'}
                    </label>
                    <select
                      value={selectedCandidateId}
                      onChange={(e) => {
                        const val = e.target.value;
                        setSelectedCandidateId(val);
                        if (val && previewParams) {
                          handlePreviewAction(previewPlan.legalEntityId, {
                            ...previewParams,
                            targetAccountId: val,
                          });
                        }
                      }}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-white"
                    >
                      <option value="">{isEn ? '-- Select Account --' : '-- اختر حسابًا --'}</option>
                      {previewPlan.candidates.map((c) => (
                        <option key={c.accountId} value={c.accountId}>
                          {c.accountCode} — {c.name} ({c.accountType}/{c.normalBalance}) [{c.confidence}]
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {previewPlan.recordsToCreate.length > 0 && (
                  <div>
                    <div className="font-bold text-emerald-700 mb-1">{isEn ? 'Records to Create:' : 'السجلات التي سيتم إنشاؤها:'}</div>
                    <ul className="list-disc ps-5 space-y-1 text-slate-700">
                      {previewPlan.recordsToCreate.map((r, i) => (
                        <li key={i}>{r.summary} ({r.count})</li>
                      ))}
                    </ul>
                  </div>
                )}

                {previewPlan.recordsToModify.length > 0 && (
                  <div>
                    <div className="font-bold text-amber-700 mb-1">{isEn ? 'Records to Modify:' : 'السجلات التي سيتم تعديلها:'}</div>
                    <ul className="list-disc ps-5 space-y-1 text-slate-700">
                      {previewPlan.recordsToModify.map((r, i) => (
                        <li key={i}>{r.summary}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div>
                  <div className="font-bold text-slate-700 mb-1">{isEn ? 'Untouched Historical Records:' : 'السجلات التاريخية التي لن تُمس:'}</div>
                  <ul className="list-disc ps-5 space-y-1 text-slate-500">
                    {previewPlan.untouchedRecords.map((u, i) => (
                      <li key={i}>{u}</li>
                    ))}
                  </ul>
                </div>

                {stalePreviewError && (
                  <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">{stalePreviewError}</span>
                    {previewParams && (
                      <button
                        type="button"
                        onClick={() => handlePreviewAction(previewPlan.legalEntityId, previewParams)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white font-semibold cursor-pointer"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        {isEn ? 'Refresh Preview' : 'تحديث المعاينة'}
                      </button>
                    )}
                  </div>
                )}

                {canExecutePerm && previewPlan.canExecute && !stalePreviewError && (
                  <div className="space-y-3 pt-3 border-t border-slate-200">
                    <input
                      type="text"
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      placeholder={isEn ? 'Audit reason (optional)...' : 'سبب التنفيذ لسجل التدقيق (اختياري)...'}
                      className="w-full px-3 py-2 rounded-xl border border-slate-200"
                    />
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={confirmed}
                        onChange={(e) => setConfirmed(e.target.checked)}
                        className="mt-0.5 rounded border-slate-300 text-[#0D6E4F]"
                      />
                      <span className="text-slate-700 font-medium">
                        {isEn
                          ? 'I have reviewed the preview plan and explicitly confirm executing this single remediation action transactionally.'
                          : 'أقر بأنني راجعت خطة المعاينة وأوافق صراحة على تنفيذ هذا الإجراء المعالج المنفرد داخل معاملة ذرية.'}
                      </span>
                    </label>
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setPreviewPlan(null);
                          setPreviewParams(null);
                        }}
                        className="px-4 py-2 rounded-xl border border-slate-200 text-slate-700 font-semibold cursor-pointer"
                      >
                        {isEn ? 'Cancel' : 'إلغاء'}
                      </button>
                      <button
                        type="button"
                        disabled={!confirmed || executing}
                        onClick={handleExecuteRemediation}
                        className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#0D6E4F] hover:bg-[#0a5a40] disabled:opacity-50 text-white font-semibold cursor-pointer"
                      >
                        {executing && <Loader2 className="w-4 h-4 animate-spin" />}
                        {isEn ? 'Confirm & Execute' : 'تأكيد وتنفيذ المعالجة'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
