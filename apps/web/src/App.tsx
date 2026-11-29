import React, { useState, useEffect, useMemo, Suspense, lazy } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ToastProvider } from './context/ToastContext';
import { LocaleProvider, useLocale } from './context/LocaleContext';
import { Sidebar, NavTab } from './components/Sidebar';
import { Navbar } from './components/Navbar';
import { LoginView } from './components/LoginView';
import { CommandPalette, CommandItem } from './components/ui/CommandPalette';
import { KeyboardShortcutsModal } from './components/ui/KeyboardShortcutsModal';
import { NAVIGATION_GROUPS, canAccessNavItem, findNavItem } from './config/navigation';
import { Loader2, ShieldAlert } from 'lucide-react';

// Route-level code splitting to keep initial SPA bundle fast and lightweight
const DashboardView = lazy(() => import('./components/DashboardView').then((m) => ({ default: m.DashboardView })));
const CatalogView = lazy(() => import('./components/CatalogView').then((m) => ({ default: m.CatalogView })));
const InventoryView = lazy(() => import('./components/InventoryView').then((m) => ({ default: m.InventoryView })));
const TransfersView = lazy(() => import('./components/TransfersView').then((m) => ({ default: m.TransfersView })));
const PurchasingView = lazy(() => import('./components/PurchasingView').then((m) => ({ default: m.PurchasingView })));
const ProductionView = lazy(() => import('./components/ProductionView').then((m) => ({ default: m.ProductionView })));
const DiningView = lazy(() => import('./components/DiningView').then((m) => ({ default: m.DiningView })));
const AccountingView = lazy(() => import('./components/AccountingView').then((m) => ({ default: m.AccountingView })));
const ReconciliationReportingView = lazy(() =>
  import('./components/ReconciliationReportingView').then((m) => ({ default: m.ReconciliationReportingView }))
);
const PeriodClosingView = lazy(() => import('./components/PeriodClosingView').then((m) => ({ default: m.PeriodClosingView })));
const ZatcaV2View = lazy(() => import('./components/ZatcaV2View').then((m) => ({ default: m.ZatcaV2View })));
const PosView = lazy(() => import('./components/PosView').then((m) => ({ default: m.PosView })));
const IndustryPacksView = lazy(() => import('./components/IndustryPacksView').then((m) => ({ default: m.IndustryPacksView })));
const CompaniesView = lazy(() => import('./components/CompaniesView').then((m) => ({ default: m.CompaniesView })));
const CompanyReadinessView = lazy(() => import('./components/CompanyReadinessView').then((m) => ({ default: m.CompanyReadinessView })));
const UsersView = lazy(() => import('./components/UsersView').then((m) => ({ default: m.UsersView })));
const HrEmployeesView = lazy(() => import('./components/HrEmployeesView').then((m) => ({ default: m.HrEmployeesView })));
const DeliveryView = lazy(() => import('./components/DeliveryView').then((m) => ({ default: m.DeliveryView })));
const RolesView = lazy(() => import('./components/RolesView').then((m) => ({ default: m.RolesView })));
const SettingsView = lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })));
const AuditLogsView = lazy(() => import('./components/AuditLogsView').then((m) => ({ default: m.AuditLogsView })));
const OnboardingWizardView = lazy(() => import('./components/OnboardingWizardView').then((m) => ({ default: m.OnboardingWizardView })));
const SubscriptionBillingView = lazy(() =>
  import('./components/SubscriptionBillingView').then((m) => ({ default: m.SubscriptionBillingView }))
);
const SuperAdminView = lazy(() => import('./components/SuperAdminView').then((m) => ({ default: m.SuperAdminView })));
const BusinessPartnersDirectoryView = lazy(() =>
  import('./components/BusinessPartnersDirectoryView').then((m) => ({ default: m.BusinessPartnersDirectoryView }))
);

export { useLocale };
export type { AppLocale as Locale } from './context/LocaleContext';

const ViewFallback: React.FC<{ locale: 'ar' | 'en' }> = ({ locale }) => (
  <div className="min-h-[320px] flex flex-col items-center justify-center text-slate-500 gap-3">
    <Loader2 className="w-7 h-7 text-emerald-600 animate-spin" />
    <span className="text-sm">{locale === 'en' ? 'Loading module...' : 'جارٍ تحميل الوحدة...'}</span>
  </div>
);

const AppContent: React.FC = () => {
  const {
    user,
    role,
    permissions,
    activeTenant,
    activeLegalEntity,
    activeBranch,
    contextVersion,
    hasPermission,
    isAuthenticated,
    isLoading,
  } = useAuth();
  const { locale, dir, toggleLocale } = useLocale();
  const [currentTab, setCurrentTab] = useState<NavTab>('dashboard');
  const [isPosFullscreen, setIsPosFullscreen] = useState(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [activeIndustries, setActiveIndustries] = useState<string[]>(['RESTAURANT', 'CAFE']);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);

  const isCashierOnly = role?.name === 'CASHIER';

  const navAccessCtx = useMemo(
    () => ({
      isPlatformAdmin: user?.isPlatformAdmin,
      isCashierOnly,
      activeIndustries,
      hasPermission,
    }),
    [activeIndustries, hasPermission, isCashierOnly, user?.isPlatformAdmin]
  );

  // Derive CommandPalette items strictly from authorized NAVIGATION_GROUPS (zero RBAC bypass, zero duplication)
  const authorizedCommandItems: CommandItem[] = useMemo(() => {
    const items: CommandItem[] = [];
    for (const group of NAVIGATION_GROUPS) {
      for (const item of group.items) {
        if (canAccessNavItem(item, navAccessCtx)) {
          items.push({
            id: item.id,
            labelAr: item.labelAr,
            labelEn: item.labelEn,
            groupAr: group.titleAr,
            groupEn: group.titleEn,
            shortcut: item.id === 'pos' ? 'POS' : undefined,
          });
        }
      }
    }
    return items;
  }, [navAccessCtx, permissions, role?.name]);

  const activeNavItem = findNavItem(currentTab);
  const canAccessCurrentTab = activeNavItem ? canAccessNavItem(activeNavItem, navAccessCtx) : false;

  // Context key ensures switching company/branch immediately unmounts stale forms & modals
  const contextKey = `${activeTenant?.id ?? 'none'}:${activeLegalEntity?.id ?? 'none'}:${activeBranch?.id ?? 'none'}:${contextVersion}`;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setShowCommandPalette((prev) => !prev);
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (!isTyping && e.key === '?') {
        e.preventDefault();
        setShowShortcutsModal((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleToggleIndustry = (industryId: string) => {
    setActiveIndustries((prev) =>
      prev.includes(industryId)
        ? prev.filter((id) => id !== industryId)
        : [...prev, industryId]
    );
  };

  return (
    <>
      {isLoading ? (
        <div
          className="min-h-screen bg-[#0B1614] flex flex-col items-center justify-center text-white"
          dir={dir}
        >
          <Loader2 className="w-8 h-8 text-emerald-400 animate-spin mb-4" />
          <p className="text-sm text-slate-300">
            {locale === 'en'
              ? 'Initializing secure session and verifying credentials...'
              : 'جارٍ تهيئة الجلسة الآمنة وفحص بيانات الاعتماد...'}
          </p>
        </div>
      ) : !isAuthenticated ? (
        <LoginView
          locale={locale}
          onToggleLocale={toggleLocale}
          onRegisteredToOnboarding={() => setCurrentTab('onboarding')}
        />
      ) : currentTab === 'pos' && isPosFullscreen ? (
        <div
          className="min-h-screen bg-slate-950 text-slate-100 font-sans antialiased p-4 md:p-6 lg:p-8"
          dir={dir}
        >
          <Suspense fallback={<ViewFallback locale={locale} />}>
            <PosView
              key={contextKey}
              isFullscreen={true}
              onToggleFullscreen={() => setIsPosFullscreen(false)}
            />
          </Suspense>
        </div>
      ) : (
        <div
          className="min-h-screen bg-[#F6F7F9] flex text-slate-900 font-sans antialiased"
          dir={dir}
        >
          <Sidebar
            currentTab={currentTab}
            onSelectTab={setCurrentTab}
            activeIndustries={activeIndustries}
            isOpen={isSidebarOpen}
            onClose={() => setIsSidebarOpen(false)}
            locale={locale}
          />

          <div className="flex-1 flex flex-col min-w-0">
            <Navbar
              onToggleSidebar={() => setIsSidebarOpen((prev) => !prev)}
              locale={locale}
              onToggleLocale={toggleLocale}
              onOpenCommandPalette={() => setShowCommandPalette(true)}
              onOpenShortcuts={() => setShowShortcutsModal(true)}
            />

            <main className="flex-1 p-4 md:p-6 lg:p-8 overflow-y-auto">
              <div className="max-w-7xl mx-auto w-full" key={contextKey}>
                {!canAccessCurrentTab ? (
                  <div className="bg-white border border-rose-200 rounded-2xl p-8 max-w-lg mx-auto my-12 text-center shadow-sm">
                    <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center mx-auto mb-4">
                      <ShieldAlert className="w-6 h-6" />
                    </div>
                    <h2 className="text-lg font-bold text-slate-900 mb-2">
                      {locale === 'en' ? 'Access Denied' : 'غير مصرح بالوصول'}
                    </h2>
                    <p className="text-sm text-slate-600 mb-6">
                      {locale === 'en'
                        ? 'Your current role does not have permission to access this module.'
                        : 'لا يملك دورك الحالي الصلاحيات المطلوبة للوصول إلى هذه الوحدة.'}
                    </p>
                    <button
                      type="button"
                      onClick={() => setCurrentTab(isCashierOnly ? 'pos' : 'dashboard')}
                      className="px-4 py-2 rounded-lg bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700 transition-colors cursor-pointer"
                    >
                      {locale === 'en'
                        ? isCashierOnly
                          ? 'Go to POS'
                          : 'Back to Dashboard'
                        : isCashierOnly
                        ? 'العودة إلى نقطة البيع'
                        : 'العودة إلى لوحة التحكم'}
                    </button>
                  </div>
                ) : (
                  <Suspense fallback={<ViewFallback locale={locale} />}>
                    {currentTab === 'dashboard' && (
                      <DashboardView
                        onNavigateToCatalog={() => setCurrentTab('catalog')}
                        onNavigateToInventory={() => setCurrentTab('inventory')}
                        onNavigateTab={setCurrentTab}
                        locale={locale}
                      />
                    )}
                    {currentTab === 'pos' && (
                      <PosView
                        isFullscreen={false}
                        onToggleFullscreen={() => setIsPosFullscreen(true)}
                      />
                    )}
                    {currentTab === 'catalog' && <CatalogView />}
                    {currentTab === 'customers' && <BusinessPartnersDirectoryView mode="CUSTOMER" />}
                    {currentTab === 'inventory' && <InventoryView />}
                    {currentTab === 'transfers' && <TransfersView legalEntityId={activeLegalEntity?.id} />}
                    {currentTab === 'purchasing' && <PurchasingView />}
                    {currentTab === 'suppliers' && <BusinessPartnersDirectoryView mode="VENDOR" />}
                    {currentTab === 'production' && <ProductionView />}
                    {currentTab === 'dining' && <DiningView />}
                    {currentTab === 'accounting' && <AccountingView />}
                    {currentTab === 'reconciliation' && <ReconciliationReportingView />}
                    {currentTab === 'period-closing' && <PeriodClosingView />}
                    {currentTab === 'zatca-v2' && <ZatcaV2View />}
                    {currentTab === 'industries' && (
                      <IndustryPacksView
                        activeIndustries={activeIndustries}
                        onToggleIndustry={handleToggleIndustry}
                      />
                    )}
                    {currentTab === 'entities' && <CompaniesView />}
                    {currentTab === 'company-readiness' && <CompanyReadinessView />}
                    {currentTab === 'users' && <UsersView />}
                    {currentTab === 'hr' && <HrEmployeesView />}
                    {currentTab === 'delivery' && <DeliveryView />}
                    {currentTab === 'roles' && <RolesView />}
                    {currentTab === 'settings' && <SettingsView />}
                    {currentTab === 'audit' && <AuditLogsView />}
                    {currentTab === 'onboarding' && (
                      <OnboardingWizardView
                        locale={locale}
                        onNavigate={(tab) => setCurrentTab(tab)}
                      />
                    )}
                    {currentTab === 'subscription' && (
                      <SubscriptionBillingView locale={locale} />
                    )}
                    {currentTab === 'super-admin' && user?.isPlatformAdmin && (
                      <SuperAdminView locale={locale} />
                    )}
                  </Suspense>
                )}
              </div>
            </main>
          </div>
        </div>
      )}

      <CommandPalette
        isOpen={showCommandPalette}
        onClose={() => setShowCommandPalette(false)}
        items={authorizedCommandItems}
        onSelect={(id) => setCurrentTab(id as NavTab)}
      />
      <KeyboardShortcutsModal
        isOpen={showShortcutsModal}
        onClose={() => setShowShortcutsModal(false)}
      />
    </>
  );
};

export default function App() {
  return (
    <LocaleProvider>
      <ToastProvider>
        <AuthProvider>
          <AppContent />
        </AuthProvider>
      </ToastProvider>
    </LocaleProvider>
  );
}
