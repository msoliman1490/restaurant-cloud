import {
  LayoutDashboard,
  UtensilsCrossed,
  Boxes,
  ArrowLeftRight,
  Building2,
  Receipt,
  ShoppingCart,
  ChefHat,
  Utensils,
  BookOpen,
  Layers,
  Users,
  ShieldCheck,
  Settings,
  FileText,
  Lock,
  QrCode,
  Truck,
  UserCheck,
  Scale,
  CreditCard,
  Sparkles,
  ShieldAlert,
  type LucideIcon,
} from 'lucide-react';

export type NavTab =
  | 'dashboard'
  | 'onboarding'
  | 'pos'
  | 'customers'
  | 'catalog'
  | 'inventory'
  | 'transfers'
  | 'purchasing'
  | 'suppliers'
  | 'production'
  | 'dining'
  | 'accounting'
  | 'reconciliation'
  | 'period-closing'
  | 'zatca-v2'
  | 'entities'
  | 'company-readiness'
  | 'users'
  | 'hr'
  | 'delivery'
  | 'roles'
  | 'settings'
  | 'audit'
  | 'industries'
  | 'subscription'
  | 'super-admin';

export interface NavItemConfig {
  id: NavTab;
  labelAr: string;
  labelEn: string;
  icon: LucideIcon;
  requiredPermissions?: string[];
  requiredIndustry?: string;
  requiresPlatformAdmin?: boolean;
  cashierAllowed?: boolean;
  badgeCount?: number;
}

export interface NavGroupConfig {
  id: string;
  titleAr: string;
  titleEn: string;
  defaultOpen?: boolean;
  items: NavItemConfig[];
}

export const NAVIGATION_GROUPS: NavGroupConfig[] = [
  {
    id: 'main',
    titleAr: 'الرئيسية',
    titleEn: 'Main',
    defaultOpen: true,
    items: [
      {
        id: 'dashboard',
        labelAr: 'لوحة التحكم',
        labelEn: 'Dashboard',
        icon: LayoutDashboard,
      },
    ],
  },
  {
    id: 'sales_ops',
    titleAr: 'المبيعات والتشغيل',
    titleEn: 'Sales & Operations',
    defaultOpen: true,
    items: [
      {
        id: 'pos',
        labelAr: 'نقاط البيع POS',
        labelEn: 'Point of Sale (POS)',
        icon: Receipt,
        cashierAllowed: true,
      },
      {
        id: 'dining',
        labelAr: 'إدارة الصالة والطاولات',
        labelEn: 'Dining & Tables',
        icon: Utensils,
        requiredIndustry: 'RESTAURANT',
        requiredPermissions: ['dining.table.view', 'dining.read', 'dining.manage'],
      },
      {
        id: 'delivery',
        labelAr: 'التوصيل والسائقون',
        labelEn: 'Delivery & Drivers',
        icon: Truck,
        requiredPermissions: ['delivery.view', 'delivery.manage'],
      },
      {
        id: 'catalog',
        labelAr: 'قائمة المنتجات والتسعير',
        labelEn: 'Catalog & Pricing',
        icon: UtensilsCrossed,
        requiredPermissions: ['item.view', 'item.create', 'category.view', 'uom.view'],
      },
      {
        id: 'production',
        labelAr: 'الوصفات والتصنيع BOM',
        labelEn: 'Recipes & Production (BOM)',
        icon: ChefHat,
        requiredPermissions: ['production.read', 'production.recipe.view', 'production.batch.create'],
      },
      {
        id: 'customers',
        labelAr: 'سجل العملاء',
        labelEn: 'Customers',
        icon: Users,
        requiredPermissions: ['partner.view', 'sales.read'],
      },
    ],
  },
  {
    id: 'inventory_purchasing',
    titleAr: 'المخزون والمشتريات',
    titleEn: 'Inventory & Purchasing',
    defaultOpen: true,
    items: [
      {
        id: 'inventory',
        labelAr: 'أرصدة المخزون والتكلفة',
        labelEn: 'Inventory & Costing',
        icon: Boxes,
        requiredPermissions: ['inventory.read', 'inventory.balance.view', 'inventory.movement.view'],
      },
      {
        id: 'transfers',
        labelAr: 'التحويلات والمناقلات',
        labelEn: 'Inter-Branch Transfers',
        icon: ArrowLeftRight,
        requiredPermissions: ['inventory.transfer.view', 'inventory.transfer.create', 'inventory.read'],
      },
      {
        id: 'purchasing',
        labelAr: 'المشتريات وسلاسل الإمداد',
        labelEn: 'Purchasing & Invoices',
        icon: ShoppingCart,
        requiredPermissions: ['purchasing.read', 'purchasing.po.create', 'purchasing.request.create'],
      },
      {
        id: 'suppliers',
        labelAr: 'سجل الموردين',
        labelEn: 'Suppliers',
        icon: Building2,
        requiredPermissions: ['partner.view', 'purchasing.read'],
      },
    ],
  },
  {
    id: 'admin_hr',
    titleAr: 'الإدارة والموارد',
    titleEn: 'Administration & HR',
    defaultOpen: true,
    items: [
      {
        id: 'entities',
        labelAr: 'الشركات والفروع',
        labelEn: 'Companies & Branches',
        icon: Building2,
        requiredPermissions: ['legal_entity.read', 'branch.read', 'tenant.read'],
      },
      {
        id: 'company-readiness',
        labelAr: 'جاهزية الشركات والمعالجة',
        labelEn: 'Company Readiness',
        icon: ShieldCheck,
        requiredPermissions: ['company.readiness.view'],
      },
      {
        id: 'users',
        labelAr: 'المستخدمون',
        labelEn: 'Users',
        icon: Users,
        requiredPermissions: ['user.read', 'user.create', 'user.update'],
      },
      {
        id: 'hr',
        labelAr: 'الموظفون والموارد البشرية',
        labelEn: 'Employees & HR',
        icon: UserCheck,
        requiredPermissions: [
          'hr.employee.read',
          'hr.employee.manage',
          'hr.attendance.read',
          'hr.leave.manage',
          'hr.document.view',
          'hr.advance.view',
          'hr.custody.view',
        ],
      },
      {
        id: 'roles',
        labelAr: 'الأدوار والصلاحيات',
        labelEn: 'Roles & Permissions',
        icon: ShieldCheck,
        requiredPermissions: ['role.read', 'role.create', 'role.update'],
      },
    ],
  },
  {
    id: 'finance',
    titleAr: 'المالية والمحاسبة',
    titleEn: 'Finance & Accounting',
    defaultOpen: true,
    items: [
      {
        id: 'accounting',
        labelAr: 'المحاسبة ودفتر الأستاذ',
        labelEn: 'Accounting & General Ledger',
        icon: BookOpen,
        requiredPermissions: ['accounting.read', 'accounting.journal.view', 'accounting.coa.view'],
      },
      {
        id: 'reconciliation',
        labelAr: 'المصالحات والتقارير المالية',
        labelEn: 'Reconciliation & Reports',
        icon: Scale,
        requiredPermissions: [
          'accounting.read',
          'accounting.reconciliation.view',
          'reconciliation.ar_ap.view',
          'accounting.reports.view',
          'accounting.ledger.view',
        ],
      },
      {
        id: 'period-closing',
        labelAr: 'إقفال الفترات المالية',
        labelEn: 'Financial Period Closing',
        icon: Lock,
        requiredPermissions: ['accounting.period.view', 'accounting.period.close', 'accounting.read'],
      },
    ],
  },
  {
    id: 'compliance',
    titleAr: 'التكامل والامتثال',
    titleEn: 'Integrations & Compliance',
    defaultOpen: true,
    items: [
      {
        id: 'zatca-v2',
        labelAr: 'الفوترة الإلكترونية ZATCA',
        labelEn: 'ZATCA E-Invoicing',
        icon: QrCode,
        requiredPermissions: ['zatca.view', 'zatca.config.manage', 'zatca.egs.manage', 'zatca.documents.submit'],
      },
      {
        id: 'audit',
        labelAr: 'سجل الرقابة Audit',
        labelEn: 'Audit Log',
        icon: FileText,
        requiredPermissions: ['audit.read'],
      },
      {
        id: 'settings',
        labelAr: 'إعدادات المنشأة',
        labelEn: 'Organization Settings',
        icon: Settings,
        requiredPermissions: ['tenant.read', 'tenant.manage'],
      },
      {
        id: 'industries',
        labelAr: 'قطاعات المنشأة وباقات الاشتراك',
        labelEn: 'Industry Sectors & Plans',
        icon: Layers,
        requiredPermissions: ['tenant.read', 'tenant.manage'],
      },
      {
        id: 'onboarding',
        labelAr: 'معالج تهيئة المنشأة',
        labelEn: 'Setup Wizard',
        icon: Sparkles,
        requiredPermissions: ['tenant.read', 'tenant.manage'],
      },
      {
        id: 'subscription',
        labelAr: 'الاشتراك والفوترة',
        labelEn: 'Subscription & Billing',
        icon: CreditCard,
        requiredPermissions: ['tenant.read', 'tenant.manage'],
      },
      {
        id: 'super-admin',
        labelAr: 'إدارة المنصة (Super Admin)',
        labelEn: 'Platform Super Admin',
        icon: ShieldAlert,
        requiresPlatformAdmin: true,
      },
    ],
  },
];

export interface NavAccessContext {
  isPlatformAdmin?: boolean;
  isCashierOnly?: boolean;
  activeIndustries: string[];
  hasPermission: (code: string) => boolean;
}

/**
 * Single authoritative navigation & route access predicate shared by Sidebar, CommandPalette, and App route guard.
 * Fail-closed: if requiredPermissions is non-empty, user must hold at least one matching permission.
 */
export function canAccessNavItem(item: NavItemConfig, ctx: NavAccessContext): boolean {
  if (item.requiresPlatformAdmin && !ctx.isPlatformAdmin) return false;
  if (ctx.isCashierOnly && !item.cashierAllowed) return false;
  if (item.requiredIndustry && !ctx.activeIndustries.includes(item.requiredIndustry)) {
    return false;
  }
  if (!item.requiredPermissions || item.requiredPermissions.length === 0) {
    return true;
  }
  return item.requiredPermissions.some((perm) => ctx.hasPermission(perm));
}

export function findNavItem(tab: NavTab): NavItemConfig | undefined {
  for (const group of NAVIGATION_GROUPS) {
    const found = group.items.find((item) => item.id === tab);
    if (found) return found;
  }
  return undefined;
}
