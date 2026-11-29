import { z } from 'zod';
import {
  OrderType,
  OrderChannel,
  PaymentMethod,
  PaymentStatus,
  ShiftStatus,
  BusinessType,
  DeploymentMode,
  ScopeType,
  ProductType,
  TrackingPolicy,
  CostingMethod,
  UomCategory,
  TransferStatus,
  AdjustmentReason,
  MovementType,
  MovementDirection,
  PurchaseRequestStatus,
  PurchaseOrderStatus,
  GoodsReceiptStatus,
  SupplierInvoiceStatus,
  PurchaseReturnStatus,
  RecipeStatus,
  ProductionBatchStatus,
  TableStatus,
  AccountType,
  NormalBalance,
  JournalType,
  JournalStatus,
  ShiftCashTransactionType,
  FiscalPeriodStatus,
  SupplierPaymentMethod,
  IndustryType,
  IndustryPackStatus,
  SubscriptionPlanCode,
  SubscriptionStatus,
  VoucherStatus,
  PaymentVoucherType,
  ReceiptVoucherType,
  DefaultAccountMappingKey,
  WarehouseType,
  StocktakeType,
  StocktakeFrequency,
  StocktakeStatus,
  SettlementProviderCategory,
  SettlementMatchingStrategy,
  SettlementBatchStatus,
  SettlementDiscrepancyType,
  SettlementDiscrepancyStatus,
  CompanyInitializationStatus,
  CompanyReadinessStatus,
  ReadinessSeverity,
  ReadinessCategory,
  RemediationActionType,
} from '@restaurant-cloud/domain-kernel';

// ====================================================================
// 1. Identity, Tenancy & Organization Contracts
// ====================================================================

export const CreateTenantRequestSchema = z.object({
  code: z.string().min(3).max(50).regex(/^[a-z0-9-]+$/, 'Code must be lowercase alphanumeric and hyphens').optional(),
  displayName: z.string().min(2).max(255),
  deploymentMode: z.nativeEnum(DeploymentMode).default(DeploymentMode.SHARED),
  primaryLocale: z.string().default('ar-SA'),
  timezone: z.string().default('Asia/Riyadh'),
  primaryIndustry: z.nativeEnum(IndustryType).optional().default(IndustryType.RESTAURANT),
  planCode: z.string().min(2).max(50).optional().default('STARTER'),
  billingCycle: z.enum(['MONTHLY', 'ANNUAL']).optional().default('MONTHLY'),
  pdplConsentAccepted: z.boolean().optional().default(true),
  termsAccepted: z.boolean().optional().default(true),
  initialLegalEntity: z.object({
    legalName: z.string().min(2).max(255),
    vatNumber: z.string().regex(/^3\d{9}00003$/, 'Saudi VAT number must be 15 digits, start with 3, and end with 00003'),
    crNumber: z.string().optional(),
    functionalCurrency: z.string().length(3).default('SAR'),
    buildingNumber: z.string().max(20).optional(),
    streetName: z.string().max(255).optional(),
    district: z.string().max(120).optional(),
    city: z.string().max(120).optional(),
    postalCode: z.string().max(20).optional(),
    additionalNumber: z.string().max(20).optional(),
    countryCode: z.string().length(2).optional().default('SA'),
    fiscalYearStartMonth: z.number().int().min(1).max(12).optional().default(1),
    fiscalYearStartDay: z.number().int().min(1).max(28).optional().default(1),
    initializeFiscalYear: z.boolean().optional().default(true),
  }),
  initialAdminUser: z.object({
    email: z.string().email(),
    displayName: z.string().min(2),
    phone: z.string().optional(),
    password: z.string().min(8, 'Password must be at least 8 characters'),
  }),
});

export type CreateTenantRequest = z.infer<typeof CreateTenantRequestSchema>;

export const ActivateIndustryPackRequestSchema = z.object({
  industry: z.nativeEnum(IndustryType),
  settings: z.record(z.any()).optional(),
});

export type ActivateIndustryPackRequest = z.infer<typeof ActivateIndustryPackRequestSchema>;

export const DeactivateIndustryPackRequestSchema = z.object({
  industry: z.nativeEnum(IndustryType),
  reason: z.string().optional(),
});

export type DeactivateIndustryPackRequest = z.infer<typeof DeactivateIndustryPackRequestSchema>;

export const UpdateSubscriptionPlanRequestSchema = z.object({
  planCode: z.nativeEnum(SubscriptionPlanCode),
  maxBranches: z.number().int().positive().optional(),
  maxDevices: z.number().int().positive().optional(),
  maxUsers: z.number().int().positive().optional(),
});

export type UpdateSubscriptionPlanRequest = z.infer<typeof UpdateSubscriptionPlanRequestSchema>;

const SaudiNationalAddressFields = {
  buildingNumber: z
    .string()
    .trim()
    .refine((v) => v === '' || /^\d{4}$/.test(v), 'Building number must be 4 digits (رقم المبنى 4 أرقام)')
    .optional()
    .nullable(),
  postalCode: z
    .string()
    .trim()
    .refine((v) => v === '' || /^\d{5}$/.test(v), 'Postal code must be 5 digits (الرمز البريدي 5 أرقام)')
    .optional()
    .nullable(),
  additionalNumber: z
    .string()
    .trim()
    .refine((v) => v === '' || /^\d{4}$/.test(v), 'Additional number must be 4 digits (الرقم الإضافي 4 أرقام)')
    .optional()
    .nullable(),
  streetName: z.string().trim().max(255).optional().nullable(),
  district: z.string().trim().max(255).optional().nullable(),
  city: z.string().trim().max(120).optional().nullable(),
  shortAddress: z
    .string()
    .trim()
    .refine(
      (v) => v === '' || /^[A-Za-z]{4}\d{4}$/.test(v),
      'Short national address must be 4 letters + 4 digits e.g. RRRD2929 (الرمز المختصر 4 أحرف + 4 أرقام)'
    )
    .optional()
    .nullable(),
  country: z.string().trim().max(100).optional().nullable(),
};

export const CreateLegalEntityRequestSchema = z.object({
  groupId: z.string().uuid().optional(),
  legalName: z.string().min(2).max(255),
  commercialName: z.string().max(255).optional(),
  crNumber: z.string().optional(),
  vatNumber: z.string().regex(/^3\d{9}00003$/, 'Saudi VAT number must be 15 digits, start with 3, and end with 00003'),
  functionalCurrency: z.string().length(3).default('SAR'),
  timezone: z.string().default('Asia/Riyadh'),
  fiscalYearStartMonth: z.number().int().min(1).max(12).optional().default(1),
  fiscalYearStartDay: z.number().int().min(1).max(28).optional().default(1),
  initializeFiscalYear: z.boolean().optional().default(true),
  createDefaultBranch: z.boolean().optional().default(true),
  createDefaultWarehouse: z.boolean().optional().default(true),
  defaultBranchBusinessType: z.nativeEnum(BusinessType).optional().default(BusinessType.RESTAURANT),
  idempotencyKey: z.string().min(3).max(255).optional(),
  ...SaudiNationalAddressFields,
});

export type CreateLegalEntityRequest = z.infer<typeof CreateLegalEntityRequestSchema>;

export const UpdateLegalEntityRequestSchema = z.object({
  legalName: z.string().min(2).max(255).optional(),
  commercialName: z.string().max(255).optional(),
  crNumber: z.string().optional(),
  vatNumber: z.string().regex(/^3\d{9}00003$/, 'Saudi VAT number must be 15 digits, start with 3, and end with 00003').optional(),
  timezone: z.string().optional(),
  ...SaudiNationalAddressFields,
});

export type UpdateLegalEntityRequest = z.infer<typeof UpdateLegalEntityRequestSchema>;

export const CreateBranchRequestSchema = z.object({
  legalEntityId: z.string().uuid(),
  code: z.string().min(2).max(50),
  name: z.string().min(2).max(255),
  businessType: z.nativeEnum(BusinessType).default(BusinessType.RESTAURANT),
  timezone: z.string().default('Asia/Riyadh'),
});

export type CreateBranchRequest = z.infer<typeof CreateBranchRequestSchema>;

export const UpdateBranchRequestSchema = z.object({
  name: z.string().min(2).max(255).optional(),
  code: z.string().min(2).max(50).optional(),
  businessType: z.nativeEnum(BusinessType).optional(),
  timezone: z.string().optional(),
});

export type UpdateBranchRequest = z.infer<typeof UpdateBranchRequestSchema>;

export const CreateWarehouseRequestSchema = z.object({
  legalEntityId: z.string().uuid().optional(),
  branchId: z.string().uuid().optional().nullable(),
  code: z.string().min(2).max(50),
  name: z.string().min(2).max(255),
  nameAr: z.string().min(2).max(255).optional(),
  nameEn: z.string().max(255).optional(),
  warehouseType: z.nativeEnum(WarehouseType).default(WarehouseType.BRANCH),
  managerId: z.string().uuid().optional().nullable(),
  address: z.string().max(500).optional(),
  allowReceiving: z.boolean().default(true),
  allowIssuing: z.boolean().default(true),
  allowTransfer: z.boolean().default(true),
});

export type CreateWarehouseRequest = z.infer<typeof CreateWarehouseRequestSchema>;

export const UpdateWarehouseRequestSchema = z.object({
  name: z.string().min(2).max(255).optional(),
  nameAr: z.string().min(2).max(255).optional(),
  nameEn: z.string().max(255).optional(),
  managerId: z.string().uuid().optional().nullable(),
  address: z.string().max(500).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  allowReceiving: z.boolean().optional(),
  allowIssuing: z.boolean().optional(),
  allowTransfer: z.boolean().optional(),
});

export type UpdateWarehouseRequest = z.infer<typeof UpdateWarehouseRequestSchema>;

export const RegisterDeviceRequestSchema = z.object({
  branchId: z.string().uuid(),
  deviceCode: z.string().min(2).max(50),
  deviceType: z.enum(['POS', 'KDS', 'KIOSK', 'WAITER_TABLET', 'BRANCH_SERVER']).default('POS'),
  publicKeyFingerprint: z.string().optional(),
});

export type RegisterDeviceRequest = z.infer<typeof RegisterDeviceRequestSchema>;

export const LoginRequestSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  tenantCode: z.string().optional(),
});

export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const ForgotPasswordRequestSchema = z.object({
  email: z.string().email(),
});

export type ForgotPasswordRequest = z.infer<typeof ForgotPasswordRequestSchema>;

export const ResetPasswordRequestSchema = z.object({
  email: z.string().email(),
  code: z.string().min(4).max(16),
  newPassword: z.string().min(8, 'Password must be at least 8 characters'),
});

export type ResetPasswordRequest = z.infer<typeof ResetPasswordRequestSchema>;

export const RequestVerificationSchema = z.object({
  target: z.string().min(3).max(255),
  purpose: z.enum(['EMAIL_VERIFY', 'PHONE_VERIFY']),
});

export type RequestVerificationRequest = z.infer<typeof RequestVerificationSchema>;

export const VerifyContactSchema = z.object({
  target: z.string().min(3).max(255),
  purpose: z.enum(['EMAIL_VERIFY', 'PHONE_VERIFY']),
  code: z.string().min(4).max(16),
});

export type VerifyContactRequest = z.infer<typeof VerifyContactSchema>;

export const CreateUserRequestSchema = z.object({
  email: z.string().email(),
  displayName: z.string().min(2).max(255),
  phone: z.string().optional(),
  password: z.string().min(8),
  roleId: z.string().uuid(),
  scopes: z.array(
    z.object({
      scopeType: z.nativeEnum(ScopeType),
      scopeId: z.string().uuid(),
    })
  ).default([]),
});

export type CreateUserRequest = z.infer<typeof CreateUserRequestSchema>;

export const UpdateUserStatusRequestSchema = z.object({
  status: z.enum(['ACTIVE', 'SUSPENDED']),
});

export type UpdateUserStatusRequest = z.infer<typeof UpdateUserStatusRequestSchema>;

export const UpdateUserScopesRequestSchema = z.object({
  roleId: z.string().uuid().optional(),
  scopes: z.array(
    z.object({
      scopeType: z.nativeEnum(ScopeType),
      scopeId: z.string().uuid(),
    })
  ),
});

export type UpdateUserScopesRequest = z.infer<typeof UpdateUserScopesRequestSchema>;

export const CreateRoleRequestSchema = z.object({
  code: z.string().min(2).max(50),
  name: z.string().min(2).max(255),
  permissionIds: z.array(z.string().uuid()).min(1),
});

export type CreateRoleRequest = z.infer<typeof CreateRoleRequestSchema>;

export const UpdateTenantSettingsRequestSchema = z.object({
  displayName: z.string().min(2).max(255).optional(),
  primaryLocale: z.string().max(10).optional(),
  timezone: z.string().max(50).optional(),
});

export type UpdateTenantSettingsRequest = z.infer<typeof UpdateTenantSettingsRequestSchema>;

export const AuditLogQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  entityType: z.string().optional(),
  action: z.string().optional(),
  actorId: z.string().uuid().optional(),
});

export type AuditLogQuery = z.infer<typeof AuditLogQuerySchema>;

// ====================================================================
// 2. Order Contracts
// ====================================================================
export const OrderLineCreateSchema = z.object({
  itemId: z.string().uuid(),
  quantity: z.string().regex(/^\d+(\.\d{1,4})?$/, 'Must be a valid positive decimal quantity'),
  uomId: z.string().uuid(),
  unitPrice: z.string().regex(/^\d+(\.\d{1,4})?$/).optional(),
  discountAmount: z.string().regex(/^\d+(\.\d{1,4})?$/).optional(),
  notes: z.string().max(255).optional(),
  modifiers: z.array(z.string().uuid()).optional(),
});

export const CreateOrderRequestSchema = z.object({
  branchId: z.string().uuid(),
  deviceId: z.string().uuid(),
  orderType: z.nativeEnum(OrderType),
  channel: z.nativeEnum(OrderChannel),
  tableId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional(),
  currency: z.string().length(3).default('SAR'),
  lines: z.array(OrderLineCreateSchema).min(1),
  notes: z.string().max(500).optional(),
});

export type CreateOrderRequest = z.infer<typeof CreateOrderRequestSchema>;

// ====================================================================
// 3. Payment Contracts
// ====================================================================
export const CreatePaymentRequestSchema = z.object({
  orderId: z.string().uuid(),
  paymentMethod: z.nativeEnum(PaymentMethod),
  amount: z.string().regex(/^\d+(\.\d{1,4})?$/),
  currency: z.string().length(3).default('SAR'),
  providerCode: z.string().optional(),
  terminalId: z.string().optional(),
});

export type CreatePaymentRequest = z.infer<typeof CreatePaymentRequestSchema>;

// ====================================================================
// 4. Shift Contracts
// ====================================================================
export const TenderCountSchema = z.object({
  method: z.nativeEnum(PaymentMethod),
  amount: z.string().regex(/^\d+(\.\d{1,4})?$/),
  currency: z.string().length(3).default('SAR'),
});

export const CloseShiftRequestSchema = z.object({
  countedCash: z.string().regex(/^\d+(\.\d{1,4})?$/),
  tenderTotals: z.array(TenderCountSchema),
  varianceReason: z.string().max(500).optional(),
  expectedVersion: z.number().int().positive(),
  closingNotes: z.string().max(1000).optional(),
});

export type CloseShiftRequest = z.infer<typeof CloseShiftRequestSchema>;

// ====================================================================
// 5. Offline Quota Lease Contracts
// ====================================================================
export const OfflineQuotaLeaseSchema = z.object({
  leaseId: z.string().uuid(),
  tenantId: z.string().uuid(),
  legalEntityId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  itemId: z.string().uuid(),
  deviceId: z.string().uuid(),
  deviceEpoch: z.number().int().positive(),
  allocatedQty: z.string(),
  issuedAt: z.string().datetime(),
  validUntil: z.string().datetime(),
  signature: z.string(),
});

export type OfflineQuotaLease = z.infer<typeof OfflineQuotaLeaseSchema>;

// ====================================================================
// 6. Standard API Response Schemas
// ====================================================================
export const ApiSuccessResponseSchema = <T extends z.ZodTypeAny>(dataSchema: T) =>
  z.object({
    success: z.literal(true),
    data: dataSchema,
    requestId: z.string().optional(),
  });

export const ApiErrorResponseSchema = z.object({
  success: z.literal(false),
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.unknown()).optional(),
  }),
  requestId: z.string().optional(),
});

// ====================================================================
// 7. Catalog Contracts
// ====================================================================

// Category Contracts
export const CreateCategoryRequestSchema = z.object({
  code: z.string().min(2).max(50),
  nameAr: z.string().min(2).max(255),
  nameEn: z.string().min(2).max(255),
  parentId: z.string().uuid().optional().nullable(),
  displayOrder: z.number().int().default(0),
  isActive: z.boolean().default(true),
});
export type CreateCategoryRequest = z.infer<typeof CreateCategoryRequestSchema>;

export const UpdateCategoryRequestSchema = CreateCategoryRequestSchema.partial();
export type UpdateCategoryRequest = z.infer<typeof UpdateCategoryRequestSchema>;

export const CategoryListQuerySchema = z.object({
  parentId: z.string().uuid().optional(),
  isActive: z.boolean().optional(),
  search: z.string().optional(),
});
export type CategoryListQuery = z.infer<typeof CategoryListQuerySchema>;

// UoM Contracts
export const CreateUomRequestSchema = z.object({
  code: z.string().min(1).max(20),
  nameAr: z.string().min(1).max(100),
  nameEn: z.string().min(1).max(100),
  category: z.nativeEnum(UomCategory).default(UomCategory.UNIT),
  isBase: z.boolean().default(false),
  isActive: z.boolean().default(true),
});
export type CreateUomRequest = z.infer<typeof CreateUomRequestSchema>;

export const CreateUomConversionRequestSchema = z.object({
  fromUomId: z.string().uuid(),
  toUomId: z.string().uuid(),
  multiplier: z.string().regex(/^\d+(\.\d{1,6})?$/, 'Must be a valid positive decimal multiplier'),
});
export type CreateUomConversionRequest = z.infer<typeof CreateUomConversionRequestSchema>;

// Product / Item Contracts
export const ItemBarcodeSchema = z.object({
  barcode: z.string().min(1).max(100),
  barcodeType: z.string().max(50).default('CODE128'),
  isPrimary: z.boolean().default(false),
});
export type ItemBarcode = z.infer<typeof ItemBarcodeSchema>;

export const CreateItemRequestSchema = z.object({
  legalEntityOwnerId: z.string().uuid(),
  categoryId: z.string().uuid().optional().nullable(),
  baseUomId: z.string().uuid(),
  sku: z.string().min(2).max(50),
  barcode: z.string().max(100).optional().nullable(),
  barcodes: z.array(ItemBarcodeSchema).optional(),
  nameAr: z.string().min(2).max(255),
  nameEn: z.string().min(2).max(255),
  description: z.string().max(2000).optional().nullable(),
  productType: z.nativeEnum(ProductType).default(ProductType.STOCKED),
  trackingPolicy: z.nativeEnum(TrackingPolicy).default(TrackingPolicy.NONE),
  costingMethod: z.nativeEnum(CostingMethod).default(CostingMethod.WEIGHTED_AVERAGE),
  defaultCost: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
  defaultPrice: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
  taxRate: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.1500'),
  minStockLevel: z.string().regex(/^\d+(\.\d{1,4})?$/).optional().nullable(),
  maxStockLevel: z.string().regex(/^\d+(\.\d{1,4})?$/).optional().nullable(),
  isSold: z.boolean().default(true),
  isPurchased: z.boolean().default(true),
  isRecipeIngredient: z.boolean().default(false),
  isActive: z.boolean().default(true),
  primaryImageUrl: z.string().optional().nullable(),
  mediaFileIds: z.array(z.string().uuid()).optional(),
  branchPrices: z.array(z.object({
    branchId: z.string().uuid(),
    price: z.string().regex(/^\d+(\.\d{1,4})?$/),
    costOverride: z.string().regex(/^\d+(\.\d{1,4})?$/).optional().nullable(),
  })).optional(),
});
export type CreateItemRequest = z.infer<typeof CreateItemRequestSchema>;

export const UpdateItemRequestSchema = CreateItemRequestSchema.partial().omit({ legalEntityOwnerId: true });
export type UpdateItemRequest = z.infer<typeof UpdateItemRequestSchema>;

export const ChangeItemPriceRequestSchema = z.object({
  defaultPrice: z.string().regex(/^\d+(\.\d{1,4})?$/, 'Must be valid price decimal'),
  branchPrices: z.array(z.object({
    branchId: z.string().uuid(),
    price: z.string().regex(/^\d+(\.\d{1,4})?$/),
  })).optional(),
  reason: z.string().max(255).optional(),
});
export type ChangeItemPriceRequest = z.infer<typeof ChangeItemPriceRequestSchema>;

export const ChangeItemCostRequestSchema = z.object({
  defaultCost: z.string().regex(/^\d+(\.\d{1,4})?$/, 'Must be valid cost decimal'),
  reason: z.string().max(255).optional(),
});
export type ChangeItemCostRequest = z.infer<typeof ChangeItemCostRequestSchema>;

export const ArchiveItemRequestSchema = z.object({
  reason: z.string().max(255).optional(),
});
export type ArchiveItemRequest = z.infer<typeof ArchiveItemRequestSchema>;

export const ItemListQuerySchema = z.object({
  categoryId: z.string().uuid().optional(),
  legalEntityOwnerId: z.string().uuid().optional(),
  productType: z.nativeEnum(ProductType).optional(),
  isSold: z.boolean().optional(),
  isActive: z.boolean().optional(),
  isArchived: z.preprocess((val) => val === 'true' ? true : val === 'false' ? false : val, z.boolean().optional()),
  search: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ItemListQuery = z.infer<typeof ItemListQuerySchema>;

// Media Contracts
export const MediaFileResponseSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  entityType: z.string().nullable(),
  entityId: z.string().uuid().nullable(),
  fileName: z.string(),
  originalName: z.string(),
  mimeType: z.string(),
  fileSize: z.number().int(),
  publicUrl: z.string(),
  isPrimary: z.boolean(),
  createdAt: z.string(),
});
export type MediaFileResponse = z.infer<typeof MediaFileResponseSchema>;

export const AttachMediaRequestSchema = z.object({
  entityType: z.string().min(1).max(50),
  entityId: z.string().uuid(),
  mediaFileIds: z.array(z.string().uuid()),
  primaryMediaId: z.string().uuid().optional(),
});
export type AttachMediaRequest = z.infer<typeof AttachMediaRequestSchema>;

// Item Variant Contracts
export const CreateItemVariantRequestSchema = z.object({
  itemId: z.string().uuid(),
  variantCode: z.string().min(1).max(50),
  nameAr: z.string().min(1).max(255),
  nameEn: z.string().min(1).max(255),
  sku: z.string().max(50).optional().nullable(),
  barcode: z.string().max(100).optional().nullable(),
  priceDelta: z.string().regex(/^-?\d+(\.\d{1,4})?$/).default('0.0000'),
  costDelta: z.string().regex(/^-?\d+(\.\d{1,4})?$/).default('0.0000'),
  isActive: z.boolean().default(true),
});
export type CreateItemVariantRequest = z.infer<typeof CreateItemVariantRequestSchema>;

export const UpdateItemVariantRequestSchema = CreateItemVariantRequestSchema.partial().omit({ itemId: true });
export type UpdateItemVariantRequest = z.infer<typeof UpdateItemVariantRequestSchema>;

// Branch Specific Price Contracts
export const SetBranchPriceRequestSchema = z.object({
  branchId: z.string().uuid(),
  itemId: z.string().uuid(),
  price: z.string().regex(/^\d+(\.\d{1,4})?$/),
  costOverride: z.string().regex(/^\d+(\.\d{1,4})?$/).optional().nullable(),
  isAvailable: z.boolean().default(true),
});
export type SetBranchPriceRequest = z.infer<typeof SetBranchPriceRequestSchema>;

// Supplier Contracts
export const CreateSupplierRequestSchema = z.object({
  code: z.string().min(2).max(50),
  name: z.string().min(2).max(255),
  vatNumber: z.string().max(50).optional().nullable(),
  contactPerson: z.string().max(255).optional().nullable(),
  phone: z.string().max(50).optional().nullable(),
  email: z.string().email().optional().nullable(),
  address: z.string().max(500).optional().nullable(),
  isActive: z.boolean().default(true),
});
export type CreateSupplierRequest = z.infer<typeof CreateSupplierRequestSchema>;

export const UpdateSupplierRequestSchema = CreateSupplierRequestSchema.partial();
export type UpdateSupplierRequest = z.infer<typeof UpdateSupplierRequestSchema>;

// ====================================================================
// 8. Inventory Contracts
// ====================================================================

// Stock Transfer Contracts
export const StockTransferLineSchema = z.object({
  itemId: z.string().uuid(),
  uomId: z.string().uuid(),
  quantity: z.string().regex(/^\d+(\.\d{1,4})?$/, 'Must be a valid positive quantity'),
  unitCost: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
  transferPrice: z.string().regex(/^\d+(\.\d{1,4})?$/).optional(),
});
export type StockTransferLine = z.infer<typeof StockTransferLineSchema>;

export const CreateStockTransferRequestSchema = z.object({
  legalEntityId: z.string().uuid(),
  transferNumber: z.string().min(2).max(50),
  sourceWarehouseId: z.string().uuid(),
  destinationWarehouseId: z.string().uuid(),
  lines: z.array(StockTransferLineSchema).min(1),
  notes: z.string().max(500).optional(),
  idempotencyKey: z.string().min(4).max(128).optional(),
});
export type CreateStockTransferRequest = z.infer<typeof CreateStockTransferRequestSchema>;

export const SubmitStockTransferRequestSchema = z.object({
  submissionNotes: z.string().max(500).optional(),
});
export type SubmitStockTransferRequest = z.infer<typeof SubmitStockTransferRequestSchema>;

export const ApproveStockTransferRequestSchema = z.object({
  approvalNotes: z.string().max(500).optional(),
});
export type ApproveStockTransferRequest = z.infer<typeof ApproveStockTransferRequestSchema>;

export const RejectStockTransferRequestSchema = z.object({
  rejectionReason: z.string().min(3).max(500),
});
export type RejectStockTransferRequest = z.infer<typeof RejectStockTransferRequestSchema>;

export const CancelStockTransferRequestSchema = z.object({
  cancellationReason: z.string().min(3).max(500),
});
export type CancelStockTransferRequest = z.infer<typeof CancelStockTransferRequestSchema>;

export const CloseStockTransferRequestSchema = z.object({
  closingNotes: z.string().max(500).optional(),
});
export type CloseStockTransferRequest = z.infer<typeof CloseStockTransferRequestSchema>;

export const DispatchTransferLineSchema = z.object({
  itemId: z.string().uuid(),
  dispatchedQuantity: z.string().regex(/^\d+(\.\d{1,4})?$/),
});

export const DispatchTransferRequestSchema = z.object({
  dispatchedLines: z.array(DispatchTransferLineSchema).optional(),
  dispatchedNotes: z.string().max(500).optional(),
  idempotencyKey: z.string().min(4).max(128).optional(),
});
export type DispatchTransferRequest = z.infer<typeof DispatchTransferRequestSchema>;

export const ReceiveTransferLineSchema = z.object({
  itemId: z.string().uuid(),
  receivedQuantity: z.string().regex(/^\d+(\.\d{1,4})?$/),
  damagedQuantity: z.string().regex(/^\d+(\.\d{1,4})?$/).optional(),
  lostQuantity: z.string().regex(/^\d+(\.\d{1,4})?$/).optional(),
  overageQuantity: z.string().regex(/^\d+(\.\d{1,4})?$/).optional(),
  varianceNotes: z.string().max(255).optional(),
});

export const ReceiveTransferRequestSchema = z.object({
  receivedLines: z.array(ReceiveTransferLineSchema).min(1),
  receivedNotes: z.string().max(500).optional(),
  rejectAll: z.boolean().optional(),
  idempotencyKey: z.string().min(4).max(128).optional(),
});
export type ReceiveTransferRequest = z.infer<typeof ReceiveTransferRequestSchema>;

export const ResolveTransferDiscrepancyRequestSchema = z.object({
  resolution: z.enum(['RESOLVED_LOSS', 'RESOLVED_GAIN', 'RESOLVED_RETURNED', 'DISMISSED']),
  resolutionNotes: z.string().min(3).max(500),
  idempotencyKey: z.string().min(4).max(128).optional(),
});
export type ResolveTransferDiscrepancyRequest = z.infer<typeof ResolveTransferDiscrepancyRequestSchema>;

export const ReverseTransferAfterDispatchSchema = z.object({
  reversalReason: z.string().min(3).max(500),
  idempotencyKey: z.string().min(4).max(128).optional(),
});
export type ReverseTransferAfterDispatchRequest = z.infer<typeof ReverseTransferAfterDispatchSchema>;

// Stocktake Engine Contracts (Phase B)
export const CreateStocktakeOrderRequestSchema = z.object({
  legalEntityId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  orderNumber: z.string().min(2).max(50),
  stocktakeType: z.nativeEnum(StocktakeType).default(StocktakeType.FULL),
  countFrequency: z.nativeEnum(StocktakeFrequency).default(StocktakeFrequency.PERIODIC),
  freezeMovements: z.boolean().default(false),
  itemIds: z.array(z.string().uuid()).optional(),
  notes: z.string().max(500).optional(),
});
export type CreateStocktakeOrderRequest = z.infer<typeof CreateStocktakeOrderRequestSchema>;

export const RecordStocktakeCountLineSchema = z.object({
  itemId: z.string().uuid(),
  countedQuantity: z.string().regex(/^\d+(\.\d{1,4})?$/),
  notes: z.string().max(255).optional(),
});
export type RecordStocktakeCountLine = z.infer<typeof RecordStocktakeCountLineSchema>;

export const RecordStocktakeCountRequestSchema = z.object({
  counts: z.array(RecordStocktakeCountLineSchema).min(1),
  notes: z.string().max(500).optional(),
});
export type RecordStocktakeCountRequest = z.infer<typeof RecordStocktakeCountRequestSchema>;

export const ApproveStocktakeOrderRequestSchema = z.object({
  approvalNotes: z.string().max(500).optional(),
});
export type ApproveStocktakeOrderRequest = z.infer<typeof ApproveStocktakeOrderRequestSchema>;

export const RejectStocktakeOrderRequestSchema = z.object({
  rejectionReason: z.string().min(3).max(500),
});
export type RejectStocktakeOrderRequest = z.infer<typeof RejectStocktakeOrderRequestSchema>;

export const StocktakeOrderQuerySchema = z.object({
  warehouseId: z.string().uuid().optional(),
  status: z.nativeEnum(StocktakeStatus).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
export type StocktakeOrderQuery = z.infer<typeof StocktakeOrderQuerySchema>;

// Stock Adjustment Contracts
export const StockAdjustmentLineSchema = z.object({
  itemId: z.string().uuid(),
  lotId: z.string().uuid().optional().nullable(),
  uomId: z.string().uuid(),
  countedQuantity: z.string().regex(/^\d+(\.\d{1,4})?$/),
});
export type StockAdjustmentLine = z.infer<typeof StockAdjustmentLineSchema>;

export const CreateStockAdjustmentRequestSchema = z.object({
  legalEntityId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  adjustmentNumber: z.string().min(2).max(50),
  reason: z.nativeEnum(AdjustmentReason).default(AdjustmentReason.PHYSICAL_COUNT),
  notes: z.string().max(500).optional(),
  lines: z.array(StockAdjustmentLineSchema).min(1),
});
export type CreateStockAdjustmentRequest = z.infer<typeof CreateStockAdjustmentRequestSchema>;

// Stock Balance & Movements Queries
export const StockBalanceQuerySchema = z.object({
  warehouseId: z.string().uuid().optional(),
  itemId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
export type StockBalanceQuery = z.infer<typeof StockBalanceQuerySchema>;

export const InventoryMovementQuerySchema = z.object({
  legalEntityId: z.string().uuid().optional(),
  warehouseId: z.string().uuid().optional(),
  itemId: z.string().uuid().optional(),
  movementType: z.nativeEnum(MovementType).optional(),
  direction: z.nativeEnum(MovementDirection).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
export type InventoryMovementQuery = z.infer<typeof InventoryMovementQuerySchema>;

// Stock Receiving & Issuing Contracts (Phase A WMS)
export const ReceiveStockRequestSchema = z.object({
  legalEntityId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  itemId: z.string().uuid(),
  uomId: z.string().uuid(),
  quantity: z.string().regex(/^\d+(\.\d{1,4})?$/, 'Quantity must be positive'),
  unitCost: z.string().regex(/^\d+(\.\d{1,4})?$/, 'Unit cost must be positive'),
  movementType: z.nativeEnum(MovementType).default(MovementType.PURCHASE_RECEIPT),
  sourceType: z.string().default('PURCHASE_INVOICE'),
  sourceId: z.string().uuid().optional(),
  sourceDocumentNumber: z.string().max(100).optional(),
  batchNumber: z.string().max(100).optional(),
  notes: z.string().max(500).optional(),
});
export type ReceiveStockRequest = z.infer<typeof ReceiveStockRequestSchema>;

export const IssueStockRequestSchema = z.object({
  legalEntityId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  itemId: z.string().uuid(),
  uomId: z.string().uuid(),
  quantity: z.string().regex(/^\d+(\.\d{1,4})?$/, 'Quantity must be positive'),
  movementType: z.nativeEnum(MovementType).default(MovementType.INTERNAL_CONSUMPTION),
  sourceType: z.string().default('MANUAL_ISSUE'),
  sourceId: z.string().uuid().optional(),
  sourceDocumentNumber: z.string().max(100).optional(),
  batchNumber: z.string().max(100).optional(),
  notes: z.string().max(500).optional(),
});
export type IssueStockRequest = z.infer<typeof IssueStockRequestSchema>;

export const ReverseInventoryMovementSchema = z.object({
  movementId: z.string().uuid(),
  reversalReason: z.string().min(3).max(255),
  newMovementNumber: z.string().min(2).max(50).optional(),
});
export type ReverseInventoryMovementRequest = z.infer<typeof ReverseInventoryMovementSchema>;

// ====================================================================
// 9. Purchasing Engine Contracts
// ====================================================================

// Purchase Requests
export const PurchaseRequestLineSchema = z.object({
  itemId: z.string().uuid(),
  uomId: z.string().uuid(),
  requestedQty: z.string().regex(/^\d+(\.\d{1,4})?$/),
  estimatedUnitCost: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
  notes: z.string().max(255).optional(),
});

export const CreatePurchaseRequestSchema = z.object({
  legalEntityId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  requestNumber: z.string().min(2).max(50),
  neededByDate: z.string().datetime().optional(),
  notes: z.string().max(500).optional(),
  lines: z.array(PurchaseRequestLineSchema).min(1),
});
export type CreatePurchaseRequest = z.infer<typeof CreatePurchaseRequestSchema>;

// Purchase Orders
export const PurchaseOrderLineSchema = z.object({
  itemId: z.string().uuid(),
  uomId: z.string().uuid(),
  orderedQty: z.string().regex(/^\d+(\.\d{1,4})?$/),
  unitPrice: z.string().regex(/^\d+(\.\d{1,4})?$/),
  taxRate: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.1500'),
});

export const CreatePurchaseOrderSchema = z.object({
  legalEntityId: z.string().uuid(),
  supplierId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  orderNumber: z.string().min(2).max(50),
  expectedDeliveryDate: z.string().datetime().optional(),
  currency: z.string().length(3).default('SAR'),
  notes: z.string().max(500).optional(),
  submitAsDraft: z.boolean().optional(),
  lines: z.array(PurchaseOrderLineSchema).min(1),
});
export type CreatePurchaseOrder = z.infer<typeof CreatePurchaseOrderSchema>;

// Goods Receipts (GRN)
export const GoodsReceiptLineSchema = z.object({
  purchaseOrderLineId: z.string().uuid().optional(),
  itemId: z.string().uuid(),
  uomId: z.string().uuid(),
  receivedQty: z.string().regex(/^\d+(\.\d{1,4})?$/),
  unitCost: z.string().regex(/^\d+(\.\d{1,4})?$/),
  lotNumber: z.string().max(100).optional(),
  expiryDate: z.string().datetime().optional(),
});

export const CreateGoodsReceiptSchema = z.object({
  legalEntityId: z.string().uuid(),
  purchaseOrderId: z.string().uuid().optional(),
  supplierId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  receiptNumber: z.string().min(2).max(50),
  deliveryNoteNumber: z.string().max(100).optional(),
  notes: z.string().max(500).optional(),
  lines: z.array(GoodsReceiptLineSchema).min(1),
});
export type CreateGoodsReceipt = z.infer<typeof CreateGoodsReceiptSchema>;

// Supplier Invoices (3-Way Matching)
export const SupplierInvoiceLineSchema = z.object({
  itemId: z.string().uuid(),
  quantity: z.string().regex(/^\d+(\.\d{1,4})?$/),
  unitPrice: z.string().regex(/^\d+(\.\d{1,4})?$/),
  taxRate: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.1500'),
});

export const CreateSupplierInvoiceSchema = z.object({
  legalEntityId: z.string().uuid(),
  supplierId: z.string().uuid(),
  purchaseOrderId: z.string().uuid().optional(),
  goodsReceiptId: z.string().uuid().optional(),
  invoiceNumber: z.string().min(2).max(100),
  invoiceDate: z.string().datetime(),
  dueDate: z.string().datetime(),
  currency: z.string().length(3).default('SAR'),
  notes: z.string().max(500).optional(),
  allowVarianceOverride: z.boolean().optional(),
  lines: z.array(SupplierInvoiceLineSchema).min(1),
});
export type CreateSupplierInvoice = z.infer<typeof CreateSupplierInvoiceSchema>;

// Purchase Returns
export const PurchaseReturnLineSchema = z.object({
  itemId: z.string().uuid(),
  uomId: z.string().uuid().optional(),
  quantity: z.string().regex(/^\d+(\.\d{1,4})?$/),
  unitCost: z.string().regex(/^\d+(\.\d{1,4})?$/),
});

export const CreatePurchaseReturnSchema = z.object({
  legalEntityId: z.string().uuid(),
  supplierId: z.string().uuid(),
  warehouseId: z.string().uuid().optional(),
  goodsReceiptId: z.string().uuid().optional(),
  returnNumber: z.string().min(2).max(50),
  reason: z.string().min(2).max(255),
  lines: z.array(PurchaseReturnLineSchema).min(1),
});
export type CreatePurchaseReturn = z.infer<typeof CreatePurchaseReturnSchema>;

// ====================================================================
// 10. Recipe & Production Engine Contracts
// ====================================================================

export const RecipeIngredientSchema = z.object({
  ingredientItemId: z.string().uuid(),
  quantity: z.string().regex(/^\d+(\.\d{1,4})?$/),
  uomId: z.string().uuid(),
  wastePercentage: z.string().regex(/^\d+(\.\d{1,2})?$/).default('0.00'),
  notes: z.string().max(255).optional(),
});

export const CreateRecipeSchema = z.object({
  legalEntityId: z.string().uuid(),
  outputItemId: z.string().uuid(),
  recipeCode: z.string().min(2).max(50),
  version: z.string().min(1).max(20).default('1.0'),
  yieldQuantity: z.string().regex(/^\d+(\.\d{1,4})?$/).default('1.0000'),
  yieldUomId: z.string().uuid(),
  preparationTimeMinutes: z.number().positive().optional(),
  instructions: z.string().max(2000).optional(),
  ingredients: z.array(RecipeIngredientSchema).min(1),
});
export type CreateRecipe = z.infer<typeof CreateRecipeSchema>;

export const CreateProductionBatchSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid().optional(),
  warehouseId: z.string().uuid(),
  recipeId: z.string().uuid(),
  batchNumber: z.string().min(2).max(50),
  plannedYield: z.string().regex(/^\d+(\.\d{1,4})?$/),
  notes: z.string().max(500).optional(),
});
export type CreateProductionBatch = z.infer<typeof CreateProductionBatchSchema>;

export const CompleteProductionBatchSchema = z.object({
  actualYield: z.string().regex(/^\d+(\.\d{1,4})?$/),
  consumedLines: z.array(
    z.object({
      ingredientItemId: z.string().uuid(),
      uomId: z.string().uuid(),
      actualQuantity: z.string().regex(/^\d+(\.\d{1,4})?$/),
    })
  ).min(1),
  notes: z.string().max(500).optional(),
});
export type CompleteProductionBatch = z.infer<typeof CompleteProductionBatchSchema>;

export const CreateWasteRecordSchema = z.object({
  legalEntityId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  itemId: z.string().uuid(),
  uomId: z.string().uuid(),
  quantity: z.string().regex(/^\d+(\.\d{1,4})?$/),
  unitCost: z.string().regex(/^\d+(\.\d{1,4})?$/),
  reason: z.string().min(2).max(50),
  notes: z.string().max(500).optional(),
});
export type CreateWasteRecord = z.infer<typeof CreateWasteRecordSchema>;

// ====================================================================
// 11. POS Dining Operations Contracts
// ====================================================================

export const CreateDiningTableSchema = z.object({
  branchId: z.string().uuid(),
  tableNumber: z.string().min(1).max(20),
  section: z.string().max(50).default('MAIN'),
  capacity: z.number().int().min(1).default(4),
});
export type CreateDiningTable = z.infer<typeof CreateDiningTableSchema>;

export const OpenTableSessionSchema = z.object({
  branchId: z.string().uuid(),
  tableId: z.string().uuid(),
  guestCount: z.number().int().min(1).default(1),
  serverUserId: z.string().uuid().optional(),
});
export type OpenTableSession = z.infer<typeof OpenTableSessionSchema>;

export const AddOrderLineModifierSchema = z.object({
  orderLineId: z.string().uuid(),
  modifierNameAr: z.string().min(1).max(100),
  modifierNameEn: z.string().min(1).max(100),
  priceDelta: z.string().regex(/^-?\d+(\.\d{1,4})?$/).default('0.0000'),
  quantity: z.number().int().min(1).default(1),
});
export type AddOrderLineModifier = z.infer<typeof AddOrderLineModifierSchema>;

export const VoidOrderLineSchema = z.object({
  legalEntityId: z.string().uuid(),
  orderId: z.string().uuid(),
  orderLineId: z.string().uuid().optional(),
  reason: z.string().min(2).max(100),
  voidAmount: z.string().regex(/^\d+(\.\d{1,4})?$/),
  approvedBy: z.string().uuid(),
  notes: z.string().max(500).optional(),
});
export type VoidOrderLine = z.infer<typeof VoidOrderLineSchema>;

// ====================================================================
// 12. Accounting Foundation Contracts
// ====================================================================

export const CreateChartOfAccountSchema = z.object({
  legalEntityId: z.string().uuid(),
  accountCode: z.string().min(1).max(50).optional(),
  name: z.string().min(2).max(255),
  nameAr: z.string().min(2).max(255).optional().nullable().transform((v) => (v === '' ? null : v)),
  nameEn: z.string().max(255).optional().nullable().transform((v) => (v === '' ? null : v)),
  description: z.string().optional().nullable().transform((v) => (v === '' ? null : v)),
  accountType: z.nativeEnum(AccountType).default(AccountType.ASSET),
  normalBalance: z.nativeEnum(NormalBalance).default(NormalBalance.DEBIT),
  parentId: z.string().uuid().optional().nullable().or(z.literal('')).transform((v) => (v === '' ? null : v)),
  level: z.number().int().min(1).default(1),
  isPostable: z.boolean().default(true),
  currency: z.string().length(3).default('SAR'),
});
export type CreateChartOfAccount = z.infer<typeof CreateChartOfAccountSchema>;

export const UpdateChartOfAccountSchema = z.object({
  name: z.string().min(2).max(255).optional(),
  nameAr: z.string().min(2).max(255).optional().nullable().transform((v) => (v === '' ? null : v)),
  nameEn: z.string().max(255).optional().nullable().transform((v) => (v === '' ? null : v)),
  description: z.string().optional().nullable().transform((v) => (v === '' ? null : v)),
  parentId: z.string().uuid().optional().nullable().or(z.literal('')).transform((v) => (v === '' ? null : v)),
  isPostable: z.boolean().optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
});
export type UpdateChartOfAccountRequest = z.infer<typeof UpdateChartOfAccountSchema>;

export const JournalLineCreateSchema = z.object({
  accountId: z.string().uuid(),
  accountCode: z.string().optional(),
  accountName: z.string().optional(),
  branchId: z.string().uuid().optional().nullable(),
  costCenterId: z.string().uuid().optional().nullable(),
  partnerId: z.string().uuid().optional().nullable(),
  partnerRole: z.string().optional().nullable(),
  debit: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
  credit: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
  currency: z.string().length(3).default('SAR'),
  description: z.string().max(255).optional(),
});
export type JournalLineCreate = z.infer<typeof JournalLineCreateSchema>;

export const CreateJournalEntrySchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid().optional().nullable(),
  journalNumber: z.string().min(2).max(50),
  journalType: z.nativeEnum(JournalType).default(JournalType.GENERAL),
  sourceType: z.string().default('MANUAL').optional(),
  sourceId: z.string().uuid().optional().nullable(),
  status: z.nativeEnum(JournalStatus).default(JournalStatus.POSTED).optional(),
  description: z.string().max(500).optional(),
  notes: z.string().max(1000).optional(),
  entryDate: z.string().optional(),
  dueDate: z.string().optional(),
  currency: z.string().default('SAR').optional(),
  lines: z.array(JournalLineCreateSchema).min(2),
}).refine(
  (data) => {
    // If saving as DRAFT, allow in-progress unbalance
    if (data.status === JournalStatus.DRAFT) {
      return true;
    }
    // Validate balanced entry: Sum(debit) == Sum(credit)
    const totalDebit = data.lines.reduce((acc, l) => acc + parseFloat(l.debit || '0'), 0);
    const totalCredit = data.lines.reduce((acc, l) => acc + parseFloat(l.credit || '0'), 0);
    return Math.abs(totalDebit - totalCredit) < 0.0001;
  },
  {
    message: 'Double-entry accounting violation: Total Debits must strictly equal Total Credits',
    path: ['lines'],
  }
);
export type CreateJournalEntry = z.infer<typeof CreateJournalEntrySchema>;

export const UpdateDraftJournalEntrySchema = z.object({
  branchId: z.string().uuid().optional().nullable(),
  journalType: z.nativeEnum(JournalType).optional(),
  description: z.string().max(500).optional(),
  notes: z.string().max(1000).optional(),
  entryDate: z.string().optional(),
  dueDate: z.string().optional(),
  lines: z.array(JournalLineCreateSchema).min(2).optional(),
});
export type UpdateDraftJournalEntryRequest = z.infer<typeof UpdateDraftJournalEntrySchema>;

export const QueryJournalEntriesSchema = z.object({
  legalEntityId: z.string().uuid(),
  status: z.string().optional(),
  journalType: z.string().optional(),
  search: z.string().optional(),
  fromDate: z.string().optional(),
  toDate: z.string().optional(),
  limit: z.coerce.number().optional().default(50),
  offset: z.coerce.number().optional().default(0),
});
export type QueryJournalEntries = z.infer<typeof QueryJournalEntriesSchema>;

export const BankTransferSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid().optional().nullable(),
  sourceType: z.enum(['BANK', 'VAULT']),
  sourceId: z.string().uuid(),
  destinationType: z.enum(['BANK', 'VAULT']),
  destinationId: z.string().uuid(),
  amount: z.string().regex(/^\d+(\.\d{1,4})?$/),
  currency: z.string().default('SAR'),
  referenceNumber: z.string().optional(),
  notes: z.string().optional(),
  transferDate: z.string().optional(),
});
export type BankTransferRequest = z.infer<typeof BankTransferSchema>;

// ====================================================================
// 13. POS Operations & Shift Management Contracts
// ====================================================================

export const OpenShiftSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid(),
  deviceId: z.string().uuid(),
  openingCash: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
});
export type OpenShiftRequest = z.infer<typeof OpenShiftSchema>;

export const ClosePosShiftSchema = z.object({
  shiftId: z.string().uuid(),
  countedCash: z.string().regex(/^\d+(\.\d{1,4})?$/),
  notes: z.string().max(500).optional(),
  idempotencyKey: z.string().max(255).optional(),
});
export type ClosePosShiftRequest = z.infer<typeof ClosePosShiftSchema>;

export const ShiftCashTransactionSchema = z.object({
  shiftId: z.string().uuid(),
  transactionType: z.nativeEnum(ShiftCashTransactionType),
  amount: z.string().regex(/^\d+(\.\d{1,4})?$/),
  reason: z.string().min(2).max(255),
  contraAccountId: z.string().uuid().optional(),
  mappingKey: z.string().max(50).optional(),
});
export type ShiftCashTransactionRequest = z.infer<typeof ShiftCashTransactionSchema>;

// ====================================================================
// 14. POS Sales Orders & Payments Contracts
// ====================================================================

export const OrderLineModifierInputSchema = z.object({
  modifierNameAr: z.string().min(1).max(100),
  modifierNameEn: z.string().min(1).max(100).default(''),
  priceDelta: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
  quantity: z.number().int().positive().default(1),
});
export type OrderLineModifierInput = z.infer<typeof OrderLineModifierInputSchema>;

export const OrderLineInputSchema = z.object({
  itemId: z.string().uuid(),
  uomId: z.string().uuid(),
  quantity: z.string().regex(/^\d+(\.\d{1,4})?$/),
  unitPrice: z.string().regex(/^\d+(\.\d{1,4})?$/),
  discountAmount: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
  notes: z.string().max(255).optional(),
  modifiers: z.array(OrderLineModifierInputSchema).optional(),
});
export type OrderLineInput = z.infer<typeof OrderLineInputSchema>;

export const PaymentInputSchema = z.object({
  paymentMethod: z.nativeEnum(PaymentMethod),
  amount: z.string().regex(/^\d+(\.\d{1,4})?$/),
  providerCode: z.string().max(50).optional(),
  providerTransactionRef: z.string().max(100).optional(),
  idempotencyKey: z.string().max(255).optional(),
});
export type PaymentInput = z.infer<typeof PaymentInputSchema>;

export const CreateSalesOrderSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid(),
  deviceId: z.string().uuid(),
  warehouseId: z.string().uuid(),
  customerId: z.string().uuid().optional(),
  shiftId: z.string().uuid().optional(),
  tableId: z.string().uuid().optional(),
  orderNumber: z.string().min(2).max(50),
  orderType: z.nativeEnum(OrderType).default(OrderType.TAKEAWAY),
  channel: z.nativeEnum(OrderChannel).default(OrderChannel.POS),
  idempotencyKey: z.string().max(255).optional(),
  notes: z.string().max(500).optional(),
  lines: z.array(OrderLineInputSchema).min(1),
  payments: z.array(PaymentInputSchema).optional(),
});
export type CreateSalesOrderRequest = z.infer<typeof CreateSalesOrderSchema>;

export const TransferTableOrderSchema = z.object({
  orderId: z.string().uuid(),
  fromTableId: z.string().uuid(),
  toTableId: z.string().uuid(),
});
export type TransferTableOrderRequest = z.infer<typeof TransferTableOrderSchema>;

// ====================================================================
// 15. Supplier Payments Contracts
// ====================================================================

export const CreateSupplierPaymentSchema = z.object({
  legalEntityId: z.string().uuid(),
  supplierId: z.string().uuid(),
  invoiceId: z.string().uuid().optional().nullable(),
  paymentNumber: z.string().min(2).max(50),
  amount: z.string().regex(/^\d+(\.\d{1,4})?$/),
  paymentMethod: z.nativeEnum(SupplierPaymentMethod).default(SupplierPaymentMethod.BANK_TRANSFER),
  referenceNumber: z.string().max(100).optional(),
  bankAccountId: z.string().uuid().optional(),
  notes: z.string().max(500).optional(),
});
export type CreateSupplierPaymentRequest = z.infer<typeof CreateSupplierPaymentSchema>;

// ====================================================================
// 16. Fiscal Periods & Period Closing Contracts
// ====================================================================

export const CreateFiscalPeriodSchema = z.object({
  legalEntityId: z.string().uuid(),
  periodName: z.string().min(2).max(50),
  startDate: z.string().datetime(),
  endDate: z.string().datetime(),
});
export type CreateFiscalPeriodRequest = z.infer<typeof CreateFiscalPeriodSchema>;

export const CloseFiscalPeriodSchema = z.object({
  periodId: z.string().uuid(),
});
export type CloseFiscalPeriodRequest = z.infer<typeof CloseFiscalPeriodSchema>;

export const ReverseJournalEntrySchema = z.object({
  journalEntryId: z.string().uuid(),
  reversalReason: z.string().min(3).max(255),
  newJournalNumber: z.string().min(2).max(50),
});
export type ReverseJournalEntryRequest = z.infer<typeof ReverseJournalEntrySchema>;

// ====================================================================
// 17. Cost Centers & Financial Dimensions
// ====================================================================

export const CreateCostCenterSchema = z.object({
  legalEntityId: z.string().uuid(),
  code: z.string().min(1).max(50),
  nameAr: z.string().min(2).max(255),
  nameEn: z.string().max(255).optional(),
  parentId: z.string().uuid().optional().nullable(),
});
export type CreateCostCenterRequest = z.infer<typeof CreateCostCenterSchema>;

export const UpdateCostCenterSchema = z.object({
  nameAr: z.string().min(2).max(255).optional(),
  nameEn: z.string().max(255).optional(),
  parentId: z.string().uuid().optional().nullable(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
});
export type UpdateCostCenterRequest = z.infer<typeof UpdateCostCenterSchema>;

// ====================================================================
// 18. Default Account Mappings
// ====================================================================

export const SetAccountMappingSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid().optional().nullable().or(z.literal('')).transform((v) => (v === '' ? null : v)),
  mappingKey: z.string().min(1).max(50),
  accountId: z.string().uuid(),
  description: z.string().max(255).optional().nullable().transform((v) => (v === '' ? null : v)),
  isActive: z.boolean().optional().default(true),
});
export type SetAccountMappingRequest = z.infer<typeof SetAccountMappingSchema>;

export const QueryAccountMappingsSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid().optional().nullable().or(z.literal('')).transform((v) => (v === '' ? null : v)),
  includeEffective: z.boolean().or(z.string().transform((v) => v === 'true')).optional().default(false),
});
export type QueryAccountMappingsRequest = z.infer<typeof QueryAccountMappingsSchema>;

// ====================================================================
// 19. Cash Vaults & Safes
// ====================================================================

export const CreateCashVaultSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid().optional().nullable().or(z.literal('')).transform((v) => (v === '' ? null : v)),
  code: z.string().min(1).max(50),
  nameAr: z.string().min(2).max(255),
  nameEn: z.string().max(255).optional().nullable().transform((v) => (v === '' ? null : v)),
  accountId: z.string().uuid(),
  custodianId: z.string().uuid().optional().nullable().or(z.literal('')).transform((v) => (v === '' ? null : v)),
});
export type CreateCashVaultRequest = z.infer<typeof CreateCashVaultSchema>;

export const UpdateCashVaultSchema = z.object({
  nameAr: z.string().min(2).max(255).optional(),
  nameEn: z.string().max(255).optional().nullable().transform((v) => (v === '' ? null : v)),
  custodianId: z.string().uuid().optional().nullable().or(z.literal('')).transform((v) => (v === '' ? null : v)),
  status: z.enum(['ACTIVE', 'INACTIVE', 'FROZEN']).optional(),
});
export type UpdateCashVaultRequest = z.infer<typeof UpdateCashVaultSchema>;

export const VaultTransferSchema = z.object({
  legalEntityId: z.string().uuid(),
  fromVaultId: z.string().uuid(),
  toVaultId: z.string().uuid(),
  amount: z.string().regex(/^\d+(\.\d{1,4})?$/),
  notes: z.string().max(500).optional(),
});
export type VaultTransferRequest = z.infer<typeof VaultTransferSchema>;

export const VaultPhysicalCountSchema = z.object({
  legalEntityId: z.string().uuid(),
  vaultId: z.string().uuid(),
  actualAmount: z.string().regex(/^\d+(\.\d{1,4})?$/),
  varianceAction: z.enum(['POST_VARIANCE', 'RECORD_ONLY']).default('RECORD_ONLY').optional(),
  notes: z.string().max(500).optional(),
});
export type VaultPhysicalCountRequest = z.infer<typeof VaultPhysicalCountSchema>;

// ====================================================================
// 20. Bank Accounts & Reconciliations
// ====================================================================

export const CreateBankAccountSchema = z.object({
  legalEntityId: z.string().uuid(),
  bankName: z.string().min(2).max(255),
  accountNumber: z.string().min(2).max(100),
  iban: z.string().max(50).optional().nullable().transform((v) => (v === '' ? null : v)),
  swiftCode: z.string().max(50).optional().nullable().transform((v) => (v === '' ? null : v)),
  currency: z.string().length(3).default('SAR'),
  accountId: z.string().uuid(),
  openingBalance: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000').optional(),
  authorizedBranchIds: z.array(z.string().uuid()).optional(),
});
export type CreateBankAccountRequest = z.infer<typeof CreateBankAccountSchema>;

export const UpdateBankAccountSchema = z.object({
  bankName: z.string().min(2).max(255).optional(),
  iban: z.string().max(50).optional().nullable().transform((v) => (v === '' ? null : v)),
  swiftCode: z.string().max(50).optional().nullable().transform((v) => (v === '' ? null : v)),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
});
export type UpdateBankAccountRequest = z.infer<typeof UpdateBankAccountSchema>;

export const SetBankAccountBranchAccessSchema = z.object({
  legalEntityId: z.string().uuid(),
  bankAccountId: z.string().uuid(),
  branchIds: z.array(z.string().uuid()),
});
export type SetBankAccountBranchAccessRequest = z.infer<typeof SetBankAccountBranchAccessSchema>;

// ====================================================================
// 21. Payment Methods & POS / Terminals Management
// ====================================================================

export const CreatePaymentMethodSchema = z.object({
  code: z.string().min(2).max(50),
  nameAr: z.string().min(2).max(255),
  nameEn: z.string().max(255).optional().nullable().transform((v) => (v === '' ? null : v)),
  type: z.enum(['CASH', 'CARD', 'WALLET', 'BANK_TRANSFER', 'AGGREGATOR']).default('CARD'),
  displayOrder: z.number().int().min(0).default(0),
  isActive: z.boolean().default(true),
  requiresTerminal: z.boolean().default(false),
  requiresReference: z.boolean().default(false),
});
export type CreatePaymentMethodRequest = z.infer<typeof CreatePaymentMethodSchema>;

export const UpdatePaymentMethodSchema = z.object({
  nameAr: z.string().min(2).max(255).optional(),
  nameEn: z.string().max(255).optional().nullable().transform((v) => (v === '' ? null : v)),
  type: z.enum(['CASH', 'CARD', 'WALLET', 'BANK_TRANSFER', 'AGGREGATOR']).optional(),
  displayOrder: z.number().int().min(0).optional(),
  isActive: z.boolean().optional(),
  requiresTerminal: z.boolean().optional(),
  requiresReference: z.boolean().optional(),
});
export type UpdatePaymentMethodRequest = z.infer<typeof UpdatePaymentMethodSchema>;

export const CreatePosDeviceSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid(),
  deviceCode: z.string().min(1).max(50),
  name: z.string().min(1).max(255).optional().nullable().transform((v) => (v === '' ? null : v)),
  cashVaultId: z.string().uuid().optional().nullable().or(z.literal('')).transform((v) => (v === '' ? null : v)),
  ipAddress: z.string().max(50).optional().nullable().transform((v) => (v === '' ? null : v)),
  deviceType: z.enum(['POS', 'KDS', 'WAITER_PAD', 'KIOSK']).default('POS'),
});
export type CreatePosDeviceRequest = z.infer<typeof CreatePosDeviceSchema>;

export const UpdatePosDeviceSchema = z.object({
  name: z.string().min(1).max(255).optional().nullable().transform((v) => (v === '' ? null : v)),
  cashVaultId: z.string().uuid().optional().nullable().or(z.literal('')).transform((v) => (v === '' ? null : v)),
  ipAddress: z.string().max(50).optional().nullable().transform((v) => (v === '' ? null : v)),
  status: z.enum(['ACTIVE', 'INACTIVE', 'SUSPENDED']).optional(),
});
export type UpdatePosDeviceRequest = z.infer<typeof UpdatePosDeviceSchema>;

export const CreatePaymentTerminalSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid(),
  terminalCode: z.string().min(1).max(50),
  name: z.string().min(2).max(255),
  provider: z.enum(['GEIDEA', 'NEARPAY', 'HYPERPAY', 'ALRAJHI', 'SNB', 'MANUAL']).default('GEIDEA'),
  model: z.string().max(100).optional().nullable().transform((v) => (v === '' ? null : v)),
  serialNumber: z.string().max(100).optional().nullable().transform((v) => (v === '' ? null : v)),
  ipAddress: z.string().max(50).optional().nullable().transform((v) => (v === '' ? null : v)),
  linkedPosDeviceId: z.string().uuid().optional().nullable().or(z.literal('')).transform((v) => (v === '' ? null : v)),
  clearingAccountId: z.string().uuid().optional().nullable().or(z.literal('')).transform((v) => (v === '' ? null : v)),
});
export type CreatePaymentTerminalRequest = z.infer<typeof CreatePaymentTerminalSchema>;

export const UpdatePaymentTerminalSchema = z.object({
  name: z.string().min(2).max(255).optional(),
  provider: z.enum(['GEIDEA', 'NEARPAY', 'HYPERPAY', 'ALRAJHI', 'SNB', 'MANUAL']).optional(),
  model: z.string().max(100).optional().nullable().transform((v) => (v === '' ? null : v)),
  serialNumber: z.string().max(100).optional().nullable().transform((v) => (v === '' ? null : v)),
  ipAddress: z.string().max(50).optional().nullable().transform((v) => (v === '' ? null : v)),
  linkedPosDeviceId: z.string().uuid().optional().nullable().or(z.literal('')).transform((v) => (v === '' ? null : v)),
  clearingAccountId: z.string().uuid().optional().nullable().or(z.literal('')).transform((v) => (v === '' ? null : v)),
  status: z.enum(['ACTIVE', 'INACTIVE', 'MAINTENANCE']).optional(),
});
export type UpdatePaymentTerminalRequest = z.infer<typeof UpdatePaymentTerminalSchema>;

export const BankReconciliationSchema = z.object({
  legalEntityId: z.string().uuid(),
  bankAccountId: z.string().uuid(),
  statementDate: z.string().datetime(),
  statementEndingBalance: z.string().regex(/^-?\d+(\.\d{1,4})?$/),
  notes: z.string().max(500).optional(),
});
export type BankReconciliationRequest = z.infer<typeof BankReconciliationSchema>;

// ====================================================================
// 21. Payment Vouchers (سندات الصرف)
// ====================================================================

export const CreatePaymentVoucherSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid().optional().nullable(),
  voucherNumber: z.string().min(1).max(50),
  voucherDate: z.string().datetime().optional(),
  voucherType: z.nativeEnum(PaymentVoucherType).default(PaymentVoucherType.VENDOR_PAYMENT),
  beneficiaryType: z.string().default('VENDOR'),
  beneficiaryId: z.string().uuid().optional().nullable(),
  beneficiaryName: z.string().min(2).max(255),
  sourceType: z.enum(['VAULT', 'BANK']).default('VAULT'),
  sourceId: z.string().uuid(),
  accountId: z.string().uuid(),
  costCenterId: z.string().uuid().optional().nullable(),
  paymentMethod: z.string().default('CASH'),
  amount: z.string().regex(/^\d+(\.\d{1,4})?$/),
  currency: z.string().length(3).default('SAR'),
  exchangeRate: z.string().regex(/^\d+(\.\d{1,6})?$/).default('1.000000'),
  notes: z.string().max(500).optional(),
});
export type CreatePaymentVoucherRequest = z.infer<typeof CreatePaymentVoucherSchema>;

// ====================================================================
// 22. Receipt Vouchers (سندات القبض)
// ====================================================================

export const CreateReceiptVoucherSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid().optional().nullable(),
  voucherNumber: z.string().min(1).max(50),
  voucherDate: z.string().datetime().optional(),
  voucherType: z.nativeEnum(ReceiptVoucherType).default(ReceiptVoucherType.CUSTOMER_PAYMENT),
  payerType: z.string().default('CUSTOMER'),
  payerId: z.string().uuid().optional().nullable(),
  payerName: z.string().min(2).max(255),
  destinationType: z.enum(['VAULT', 'BANK']).default('VAULT'),
  destinationId: z.string().uuid(),
  accountId: z.string().uuid(),
  paymentMethod: z.string().default('CASH'),
  amount: z.string().regex(/^\d+(\.\d{1,4})?$/),
  currency: z.string().length(3).default('SAR'),
  exchangeRate: z.string().regex(/^\d+(\.\d{1,6})?$/).default('1.000000'),
  notes: z.string().max(500).optional(),
});
export type CreateReceiptVoucherRequest = z.infer<typeof CreateReceiptVoucherSchema>;

// ====================================================================
// 23. Expenses (المصروفات التشغيلية)
// ====================================================================

export const CreateExpenseSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid().optional().nullable(),
  costCenterId: z.string().uuid().optional().nullable(),
  expenseNumber: z.string().min(1).max(50),
  expenseDate: z.string().datetime().optional(),
  category: z.string().min(2).max(100),
  accountId: z.string().uuid(),
  vendorName: z.string().max(255).optional(),
  subtotal: z.string().regex(/^\d+(\.\d{1,4})?$/),
  taxRate: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.1500'),
  notes: z.string().max(500).optional(),
  paymentVoucherId: z.string().uuid().optional().nullable(),
});
export type CreateExpenseRequest = z.infer<typeof CreateExpenseSchema>;

// ====================================================================
// 24. Year-End Closing & Fiscal Operations
// ====================================================================

export const YearEndClosingSchema = z.object({
  legalEntityId: z.string().uuid(),
  fiscalYearId: z.string().uuid().optional(),
  closingFiscalYear: z.string().min(4).max(30).optional(),
  retainedEarningsAccountId: z.string().uuid().optional(),
  closingJournalNumber: z.string().min(1).max(50).optional(),
  autoOpenNextYear: z.boolean().optional().default(false),
  nextYearCode: z.string().min(2).max(30).optional(),
  nextYearName: z.string().min(2).max(100).optional(),
  idempotencyKey: z.string().min(3).max(255).optional(),
  notes: z.string().max(1000).optional(),
});
export type YearEndClosingRequest = z.infer<typeof YearEndClosingSchema>;

export const CloseFiscalYearSchema = z.object({
  retainedEarningsAccountId: z.string().uuid().optional(),
  autoOpenNextYear: z.boolean().optional().default(false),
  nextYearCode: z.string().min(2).max(30).optional(),
  nextYearName: z.string().min(2).max(100).optional(),
  idempotencyKey: z.string().min(3).max(255).optional(),
  notes: z.string().max(1000).optional(),
});
export type CloseFiscalYearRequest = z.infer<typeof CloseFiscalYearSchema>;

export const OpenNextFiscalYearSchema = z.object({
  nextYearCode: z.string().min(2).max(30).optional(),
  nextYearName: z.string().min(2).max(100).optional(),
  generateMonthlyPeriods: z.boolean().optional().default(true),
  idempotencyKey: z.string().min(3).max(255).optional(),
});
export type OpenNextFiscalYearRequest = z.infer<typeof OpenNextFiscalYearSchema>;

export const ReopenFiscalYearSchema = z.object({
  reason: z.string().min(10, 'سبب إعادة فتح السنة المالية يجب أن لا يقل عن 10 أحرف').max(1000),
  idempotencyKey: z.string().min(3).max(255).optional(),
});
export type ReopenFiscalYearRequest = z.infer<typeof ReopenFiscalYearSchema>;

// ====================================================================
// 25. Financial Reports & Tax Queries
// ====================================================================

export const FinancialReportQuerySchema = z.object({
  legalEntityId: z.string().uuid(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  asOfDate: z.string().optional(),
  branchId: z.string().uuid().optional(),
  costCenterId: z.string().uuid().optional(),
});
export type FinancialReportQuery = z.infer<typeof FinancialReportQuerySchema>;

export const VatReturnReportQuerySchema = z.object({
  legalEntityId: z.string().uuid(),
  startDate: z.string(),
  endDate: z.string(),
  branchId: z.string().uuid().optional(),
});
export type VatReturnReportQuery = z.infer<typeof VatReturnReportQuerySchema>;

export const AgingReportQuerySchema = z.object({
  legalEntityId: z.string().uuid(),
  asOfDate: z.string().optional(),
  entityType: z.enum(['CUSTOMER', 'SUPPLIER']).default('CUSTOMER'),
  branchId: z.string().uuid().optional(),
  partnerId: z.string().uuid().optional(),
  currency: z.string().length(3).optional(),
  status: z.enum(['ALL_OPEN', 'POSTED', 'PARTIALLY_PAID', 'OVERDUE']).optional().default('ALL_OPEN'),
});
export type AgingReportQuery = z.infer<typeof AgingReportQuerySchema>;

// ====================================================================
// 26. Business Partners Master (سجل الأطراف الموحد)
// ====================================================================

export const NationalAddressSchema = z.object({
  shortAddress: z
    .string()
    .trim()
    .refine((v) => v === '' || /^[A-Za-z]{4}\d{4}$/.test(v), {
      message: 'العنوان المختصر يجب أن يتكون من 4 أحرف إنجليزية متبوعة بـ 4 أرقام (مثال: RNAD2323)',
    })
    .optional()
    .nullable(),
  buildingNumber: z.string().trim().max(10).optional().nullable(),
  streetName: z.string().trim().max(255).optional().nullable(),
  district: z.string().trim().max(100).optional().nullable(),
  city: z.string().trim().max(100).optional().nullable(),
  postalCode: z
    .string()
    .trim()
    .refine((v) => v === '' || /^\d{5}$/.test(v), {
      message: 'الرمز البريدي يجب أن يتكون من 5 أرقام',
    })
    .optional()
    .nullable(),
  additionalNumber: z.string().trim().max(10).optional().nullable(),
  unitNumber: z.string().trim().max(20).optional().nullable(),
  country: z.string().trim().max(100).default('المملكة العربية السعودية').optional().nullable(),
});
export type NationalAddressInput = z.infer<typeof NationalAddressSchema>;

export const CreateBusinessPartnerSchema = z.object({
  partnerNumber: z.string().min(1).max(50),
  partnerType: z.enum(['CORPORATE', 'INDIVIDUAL']).default('CORPORATE'),
  legalNameAr: z.string().min(2).max(255),
  legalNameEn: z.string().max(255).optional().nullable(),
  tradeNameAr: z.string().max(255).optional().nullable(),
  tradeNameEn: z.string().max(255).optional().nullable(),
  taxIdentificationNumber: z.string().regex(/^3\d{13}3$/).optional().nullable(), // ZATCA 15-digits starting and ending with 3
  commercialRegistrationNumber: z.string().regex(/^\d{10}$/).optional().nullable(),
  nationalIdOrIqama: z.string().max(20).optional().nullable(),
  primaryEmail: z.string().email().optional().nullable(),
  primaryPhone: z.string().max(50).optional().nullable(),
  website: z.string().max(255).optional().nullable(),
  roles: z.array(z.enum(['CUSTOMER', 'VENDOR', 'EMPLOYEE', 'BROKER'])).min(1),
  notes: z.string().max(1000).optional().nullable(),
  nationalAddress: NationalAddressSchema.optional().nullable(),
});
export type CreateBusinessPartnerRequest = z.infer<typeof CreateBusinessPartnerSchema>;

export const UpdateBusinessPartnerSchema = CreateBusinessPartnerSchema.partial();
export type UpdateBusinessPartnerRequest = z.infer<typeof UpdateBusinessPartnerSchema>;

export const CreatePartnerAddressSchema = z.object({
  addressType: z.enum(['NATIONAL_ADDRESS', 'BILLING', 'SHIPPING', 'BRANCH_SITE']).default('NATIONAL_ADDRESS'),
  buildingNumber: z.string().max(10).optional().nullable(),
  streetName: z.string().max(255).optional().nullable(),
  districtName: z.string().max(100).optional().nullable(),
  city: z.string().max(100).optional().nullable(),
  postalCode: z.string().max(20).optional().nullable(),
  additionalNumber: z.string().max(10).optional().nullable(),
  unitNumber: z.string().max(20).optional().nullable(),
  countryCode: z.string().max(3).default('SA'),
  country: z.string().max(100).default('المملكة العربية السعودية'),
  shortAddress: z.string().max(20).optional().nullable(),
  isPrimary: z.boolean().default(false),
});
export type CreatePartnerAddressRequest = z.infer<typeof CreatePartnerAddressSchema>;

export const CreatePartnerContactSchema = z.object({
  name: z.string().min(2).max(255),
  jobTitle: z.string().max(100).optional().nullable(),
  email: z.string().email().optional().nullable(),
  phone: z.string().max(50).optional().nullable(),
  isAuthorizedSignatory: z.boolean().default(false),
  isPrimary: z.boolean().default(false),
});
export type CreatePartnerContactRequest = z.infer<typeof CreatePartnerContactSchema>;

export const SetPartnerCompanySettingsSchema = z.object({
  legalEntityId: z.string().uuid(),
  defaultCurrency: z.string().length(3).default('SAR'),
  paymentTermsDays: z.number().int().min(0).default(30),
  creditLimit: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
  isCreditBlocked: z.boolean().default(false),
  priceTolerancePct: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0200'),
  arControlAccountId: z.string().uuid().optional().nullable(),
  apControlAccountId: z.string().uuid().optional().nullable(),
  customDiscountPct: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
  priceTierId: z.string().uuid().optional().nullable(),
  taxExempt: z.boolean().default(false),
  taxExemptionReason: z.string().max(500).optional().nullable(),
});
export type SetPartnerCompanySettingsRequest = z.infer<typeof SetPartnerCompanySettingsSchema>;

// ====================================================================
// 27. AR Invoices & Allocations (الذمم المدينة)
// ====================================================================

export const ArInvoiceLineInputSchema = z.object({
  itemId: z.string().uuid(),
  uomId: z.string().uuid(),
  quantity: z.string().regex(/^\d+(\.\d{1,4})?$/),
  unitPrice: z.string().regex(/^\d+(\.\d{1,4})?$/),
  discountAmount: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
  taxRate: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.1500'),
  notes: z.string().max(255).optional().nullable(),
});

export const CreateArInvoiceSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid().optional().nullable(),
  partnerId: z.string().uuid(),
  invoiceNumber: z.string().min(1).max(50),
  invoiceType: z.enum(['TAX_INVOICE', 'CREDIT_NOTE', 'DEBIT_NOTE']).default('TAX_INVOICE'),
  originalInvoiceId: z.string().uuid().optional().nullable(),
  originalInvoiceUuid: z.string().max(100).optional().nullable(),
  originalInvoiceNumber: z.string().max(50).optional().nullable(),
  originalInvoiceDate: z.string().optional().nullable(),
  zatcaReasonCode: z.string().max(10).optional().nullable(),
  issueDate: z.string().optional(),
  dueDate: z.string(),
  currency: z.string().length(3).default('SAR'),
  exchangeRate: z.string().regex(/^\d+(\.\d{1,6})?$/).default('1.000000'),
  notes: z.string().max(500).optional().nullable(),
  lines: z.array(ArInvoiceLineInputSchema).min(1),
});
export type CreateArInvoiceRequest = z.infer<typeof CreateArInvoiceSchema>;

export const AllocateArReceiptSchema = z.object({
  legalEntityId: z.string().uuid(),
  receiptVoucherId: z.string().uuid(),
  allocations: z.array(
    z.object({
      invoiceId: z.string().uuid(),
      allocatedAmount: z.string().regex(/^\d+(\.\d{1,4})?$/),
      discountAmount: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
    })
  ).min(1),
  notes: z.string().max(255).optional().nullable(),
});
export type AllocateArReceiptRequest = z.infer<typeof AllocateArReceiptSchema>;

// ====================================================================
// 28. AP Invoices & Allocations (الذمم الدائنة والمشتريات)
// ====================================================================

export const ApInvoiceLineInputSchema = z.object({
  itemId: z.string().uuid(),
  uomId: z.string().uuid(),
  quantity: z.string().regex(/^\d+(\.\d{1,4})?$/),
  unitPrice: z.string().regex(/^\d+(\.\d{1,4})?$/),
  taxRate: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.1500'),
  notes: z.string().max(255).optional().nullable(),
});

export const CreateApInvoiceSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid().optional().nullable(),
  warehouseId: z.string().uuid().optional().nullable(),
  partnerId: z.string().uuid(),
  supplierInvoiceNumber: z.string().min(1).max(100),
  internalNumber: z.string().min(1).max(50),
  invoiceType: z.enum(['STANDARD', 'DEBIT_NOTE', 'CREDIT_NOTE']).default('STANDARD'),
  originalInvoiceId: z.string().uuid().optional().nullable(),
  purchaseOrderId: z.string().uuid().optional().nullable(),
  goodsReceiptId: z.string().uuid().optional().nullable(),
  invoiceDate: z.string(),
  dueDate: z.string(),
  currency: z.string().length(3).default('SAR'),
  exchangeRate: z.string().regex(/^\d+(\.\d{1,6})?$/).default('1.000000'),
  notes: z.string().max(500).optional().nullable(),
  lines: z.array(ApInvoiceLineInputSchema).min(1),
});
export type CreateApInvoiceRequest = z.infer<typeof CreateApInvoiceSchema>;

export const AllocateApPaymentSchema = z.object({
  legalEntityId: z.string().uuid(),
  paymentVoucherId: z.string().uuid(),
  allocations: z.array(
    z.object({
      invoiceId: z.string().uuid(),
      allocatedAmount: z.string().regex(/^\d+(\.\d{1,4})?$/),
      discountAmount: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
    })
  ).min(1),
  notes: z.string().max(255).optional().nullable(),
});
export type AllocateApPaymentRequest = z.infer<typeof AllocateApPaymentSchema>;

// ====================================================================
// 29. Subledger to GL Reconciliation
// ====================================================================

export const SubledgerReconciliationQuerySchema = z.object({
  legalEntityId: z.string().uuid(),
  subledgerType: z.enum(['AR', 'AP']).default('AR'),
});
export type SubledgerReconciliationQuery = z.infer<typeof SubledgerReconciliationQuerySchema>;

// ====================================================================
// 30. Payment Gateway & Delivery Aggregator Settlements (Phase 3.4C)
// ====================================================================

export const CreateSettlementProviderSchema = z.object({
  legalEntityId: z.string().uuid(),
  code: z.string().min(2).max(50),
  nameAr: z.string().min(2).max(150),
  nameEn: z.string().min(2).max(150),
  category: z.nativeEnum(SettlementProviderCategory),
  matchingStrategy: z.nativeEnum(SettlementMatchingStrategy).default(SettlementMatchingStrategy.REFERENCE_AND_AMOUNT),
  clearingMappingKey: z.string().min(2).max(60),
  feeMappingKey: z.string().min(2).max(60),
  defaultFeeRate: z.string().regex(/^\d+(\.\d{1,4})?$/).default('0.0000'),
  vatOnFeeApplicable: z.boolean().default(true),
  defaultBankAccountId: z.string().uuid().optional().nullable(),
  configJson: z.record(z.unknown()).optional(),
});
export type CreateSettlementProviderRequest = z.infer<typeof CreateSettlementProviderSchema>;

export const UpdateSettlementProviderSchema = CreateSettlementProviderSchema.partial().omit({
  legalEntityId: true,
  code: true,
}).extend({
  isActive: z.boolean().optional(),
});
export type UpdateSettlementProviderRequest = z.infer<typeof UpdateSettlementProviderSchema>;

export const ImportSettlementRowSchema = z.object({
  externalRef: z.string().max(150).optional(),
  orderNumber: z.string().max(100).optional(),
  paymentMethod: z.string().max(50).optional(),
  transactionDate: z.string().optional(),
  grossAmount: z.string().regex(/^-?\d+(\.\d{1,4})?$/),
  discountRestaurant: z.string().regex(/^-?\d+(\.\d{1,4})?$/).default('0.0000'),
  discountPlatform: z.string().regex(/^-?\d+(\.\d{1,4})?$/).default('0.0000'),
  deliveryFee: z.string().regex(/^-?\d+(\.\d{1,4})?$/).default('0.0000'),
  feeAmount: z.string().regex(/^-?\d+(\.\d{1,4})?$/).default('0.0000'),
  feeTaxAmount: z.string().regex(/^-?\d+(\.\d{1,4})?$/).default('0.0000'),
  withheldAmount: z.string().regex(/^-?\d+(\.\d{1,4})?$/).default('0.0000'),
  netAmount: z.string().regex(/^-?\d+(\.\d{1,4})?$/).optional(),
  status: z.string().max(50).optional(),
});
export type ImportSettlementRow = z.infer<typeof ImportSettlementRowSchema>;

export const ImportSettlementStatementSchema = z.object({
  legalEntityId: z.string().uuid(),
  branchId: z.string().uuid().optional().nullable(),
  providerId: z.string().uuid(),
  batchNumber: z.string().min(2).max(80).optional(),
  settlementDate: z.string(),
  periodStart: z.string().optional(),
  periodEnd: z.string().optional(),
  bankAccountId: z.string().uuid().optional().nullable(),
  bankReceivedAmount: z.string().regex(/^-?\d+(\.\d{1,4})?$/).optional(),
  bankReference: z.string().max(120).optional().nullable(),
  hasValidTaxInvoice: z.boolean().default(false),
  taxInvoiceNumber: z.string().max(100).optional().nullable(),
  isVatRecoverable: z.boolean().default(false),
  format: z.enum(['CSV', 'EXCEL', 'JSON_API']).default('JSON_API'),
  fileName: z.string().max(255).default('api-import.json'),
  fileContentBase64: z.string().optional(),
  csvContent: z.string().optional(),
  rows: z.array(ImportSettlementRowSchema).optional(),
  idempotencyKey: z.string().max(255).optional(),
  notes: z.string().max(500).optional(),
});
export type ImportSettlementStatementRequest = z.infer<typeof ImportSettlementStatementSchema>;

export const ResolveSettlementDiscrepancySchema = z.object({
  status: z.nativeEnum(SettlementDiscrepancyStatus),
  resolutionNotes: z.string().min(2).max(500),
});
export type ResolveSettlementDiscrepancyRequest = z.infer<typeof ResolveSettlementDiscrepancySchema>;

export const PostSettlementBatchSchema = z.object({
  bankAccountId: z.string().uuid(),
  bankReceivedAmount: z.string().regex(/^\d+(\.\d{1,4})?$/),
  bankReference: z.string().min(1).max(120),
  hasValidTaxInvoice: z.boolean().default(false),
  taxInvoiceNumber: z.string().max(100).optional().nullable(),
  isVatRecoverable: z.boolean().default(false),
  allowSuspensePosting: z.boolean().default(false),
  idempotencyKey: z.string().max(255).optional(),
  notes: z.string().max(500).optional(),
});
export type PostSettlementBatchRequest = z.infer<typeof PostSettlementBatchSchema>;

// ====================================================================
// 26. Company Readiness & Controlled Legacy Remediation (Phase 4C)
// ====================================================================

export const CompanyReadinessQuerySchema = z.object({
  readinessStatus: z.nativeEnum(CompanyReadinessStatus).optional(),
  category: z.nativeEnum(ReadinessCategory).optional(),
  severity: z.nativeEnum(ReadinessSeverity).optional(),
  legalEntityId: z.string().uuid().optional(),
  groupId: z.string().uuid().optional(),
  initializationStatus: z.nativeEnum(CompanyInitializationStatus).optional(),
  search: z.string().max(150).optional(),
  sortBy: z.enum(['legalName', 'createdAt', 'readinessStatus', 'criticalCount']).optional().default('createdAt'),
  sortDir: z.enum(['asc', 'desc']).optional().default('desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
export type CompanyReadinessQuery = z.infer<typeof CompanyReadinessQuerySchema>;

export const RemediationPreviewRequestSchema = z.object({
  actionType: z.nativeEnum(RemediationActionType),
  mappingId: z.string().uuid().optional(),
  targetAccountId: z.string().uuid().optional(),
  fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
  fiscalYearStartDay: z.number().int().min(1).max(28).optional(),
  branchCode: z.string().min(2).max(50).optional(),
  branchName: z.string().min(2).max(255).optional(),
  warehouseCode: z.string().min(2).max(50).optional(),
  warehouseName: z.string().min(2).max(255).optional(),
});
export type RemediationPreviewRequest = z.infer<typeof RemediationPreviewRequestSchema>;

export const RemediationExecuteRequestSchema = RemediationPreviewRequestSchema.extend({
  previewHash: z.string().min(16).max(128),
  confirmed: z.literal(true, {
    errorMap: () => ({ message: 'Explicit confirmation (confirmed: true) is required to execute remediation' }),
  }),
  idempotencyKey: z.string().min(3).max(255).optional(),
  reason: z.string().max(500).optional(),
});
export type RemediationExecuteRequest = z.infer<typeof RemediationExecuteRequestSchema>;







