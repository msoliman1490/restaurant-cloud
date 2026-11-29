import { pgTable, uuid, varchar, timestamp, text, boolean, integer, jsonb, uniqueIndex, index, primaryKey } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import {
  TenantStatus,
  DeploymentMode,
  BusinessType,
  ScopeType,
  IndustryPackStatus,
  SubscriptionPlanCode,
  SubscriptionStatus,
  CompanyInitializationStatus,
} from '@restaurant-cloud/domain-kernel';

export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: varchar('code', { length: 50 }).notNull().unique(),
  displayName: varchar('display_name', { length: 255 }).notNull(),
  status: varchar('status', { length: 30 }).notNull().default(TenantStatus.ACTIVE),
  deploymentMode: varchar('deployment_mode', { length: 30 }).notNull().default(DeploymentMode.SHARED),
  primaryLocale: varchar('primary_locale', { length: 10 }).notNull().default('ar-SA'),
  timezone: varchar('timezone', { length: 50 }).notNull().default('Asia/Riyadh'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const groups = pgTable(
  'groups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
    name: varchar('name', { length: 255 }).notNull(),
    reportingCurrency: varchar('reporting_currency', { length: 3 }).notNull().default('SAR'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_groups_tenant_id').on(table.tenantId),
  ]
);

export const legalEntities = pgTable(
  'legal_entities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
    groupId: uuid('group_id').references(() => groups.id),
    legalName: varchar('legal_name', { length: 255 }).notNull(),
    commercialName: varchar('commercial_name', { length: 255 }),
    crNumber: varchar('cr_number', { length: 50 }),
    vatNumber: varchar('vat_number', { length: 50 }).notNull(),
    functionalCurrency: varchar('functional_currency', { length: 3 }).notNull().default('SAR'),
    timezone: varchar('timezone', { length: 50 }).notNull().default('Asia/Riyadh'),
    // Saudi National Address (العنوان الوطني السعودي)
    buildingNumber: varchar('building_number', { length: 10 }),
    postalCode: varchar('postal_code', { length: 10 }),
    additionalNumber: varchar('additional_number', { length: 10 }),
    streetName: varchar('street_name', { length: 255 }),
    district: varchar('district', { length: 255 }),
    city: varchar('city', { length: 120 }),
    shortAddress: varchar('short_address', { length: 16 }),
    country: varchar('country', { length: 100 }).default('المملكة العربية السعودية'),
    // Phase 4B — Configurable Fiscal Year Start & Initialization Status Metadata
    fiscalYearStartMonth: integer('fiscal_year_start_month').notNull().default(1),
    fiscalYearStartDay: integer('fiscal_year_start_day').notNull().default(1),
    initializationStatus: varchar('initialization_status', { length: 30 })
      .notNull()
      .default(CompanyInitializationStatus.NOT_INITIALIZED),
    initializedAt: timestamp('initialized_at', { withTimezone: true }),
    initializationLastAttemptAt: timestamp('initialization_last_attempt_at', { withTimezone: true }),
    initializationError: text('initialization_error'),
    initializationVersion: integer('initialization_version').notNull().default(1),
    initializedBy: uuid('initialized_by'),
    initializationIdempotencyKey: varchar('initialization_idempotency_key', { length: 255 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_legal_entities_tenant_id').on(table.tenantId),
    uniqueIndex('idx_legal_entities_tenant_vat').on(table.tenantId, table.vatNumber),
    uniqueIndex('uq_legal_entities_init_idemp')
      .on(table.tenantId, table.initializationIdempotencyKey)
      .where(sql`${table.initializationIdempotencyKey} IS NOT NULL`),
  ]
);

export const branches = pgTable(
  'branches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
    legalEntityId: uuid('legal_entity_id').notNull().references(() => legalEntities.id),
    code: varchar('code', { length: 50 }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    businessType: varchar('business_type', { length: 30 }).notNull().default(BusinessType.RESTAURANT),
    timezone: varchar('timezone', { length: 50 }).notNull().default('Asia/Riyadh'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_branches_tenant_id').on(table.tenantId),
    index('idx_branches_legal_entity_id').on(table.legalEntityId),
    uniqueIndex('idx_branches_entity_code').on(table.tenantId, table.legalEntityId, table.code),
  ]
);

export const warehouses = pgTable(
  'warehouses',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
    legalEntityId: uuid('legal_entity_id').references(() => legalEntities.id),
    branchId: uuid('branch_id').references(() => branches.id),
    code: varchar('code', { length: 50 }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    nameAr: varchar('name_ar', { length: 255 }),
    nameEn: varchar('name_en', { length: 255 }),
    warehouseType: varchar('warehouse_type', { length: 50 }).notNull().default('BRANCH'),
    managerId: uuid('manager_id'),
    address: text('address'),
    status: varchar('status', { length: 30 }).notNull().default('ACTIVE'),
    allowReceiving: boolean('allow_receiving').notNull().default(true),
    allowIssuing: boolean('allow_issuing').notNull().default(true),
    allowTransfer: boolean('allow_transfer').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_warehouses_tenant_id').on(table.tenantId),
    index('idx_warehouses_legal_entity_id').on(table.legalEntityId),
    index('idx_warehouses_branch_id').on(table.branchId),
    uniqueIndex('idx_warehouses_tenant_code').on(table.tenantId, table.code),
  ]
);

export const devices = pgTable(
  'devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
    legalEntityId: uuid('legal_entity_id').references(() => legalEntities.id),
    branchId: uuid('branch_id').notNull().references(() => branches.id),
    deviceCode: varchar('device_code', { length: 50 }).notNull(),
    name: varchar('name', { length: 255 }),
    deviceType: varchar('device_type', { length: 30 }).notNull().default('POS'),
    cashVaultId: uuid('cash_vault_id'),
    deviceEpoch: uuid('device_epoch').defaultRandom().notNull(),
    publicKeyFingerprint: text('public_key_fingerprint'),
    ipAddress: varchar('ip_address', { length: 50 }),
    status: varchar('status', { length: 30 }).notNull().default('ACTIVE'),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_devices_tenant_id').on(table.tenantId),
    index('idx_devices_legal_entity_id').on(table.legalEntityId),
    index('idx_devices_branch_id').on(table.branchId),
    uniqueIndex('idx_devices_branch_code').on(table.tenantId, table.branchId, table.deviceCode),
  ]
);

// Identity & Access Management (IAM)
export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  phone: varchar('phone', { length: 30 }),
  displayName: varchar('display_name', { length: 255 }).notNull(),
  passwordHash: varchar('password_hash', { length: 255 }).notNull(),
  status: varchar('status', { length: 30 }).notNull().default('ACTIVE'),
  mfaRequired: boolean('mfa_required').notNull().default(false),
  isPlatformAdmin: boolean('is_platform_admin').notNull().default(false),
  emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
  phoneVerifiedAt: timestamp('phone_verified_at', { withTimezone: true }),
  failedLoginAttempts: integer('failed_login_attempts').notNull().default(0),
  lockedUntil: timestamp('locked_until', { withTimezone: true }),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const roles = pgTable(
  'roles',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').references(() => tenants.id), // null for global default roles
    code: varchar('code', { length: 50 }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    isSystemRole: boolean('is_system_role').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_roles_tenant_id').on(table.tenantId),
  ]
);

export const permissions = pgTable('permissions', {
  id: uuid('id').primaryKey().defaultRandom(),
  code: varchar('code', { length: 100 }).notNull().unique(), // e.g. "sales.order.create", "inventory.movement.post"
  resource: varchar('resource', { length: 50 }).notNull(),
  action: varchar('action', { length: 50 }).notNull(),
  description: text('description'),
});

export const rolePermissions = pgTable(
  'role_permissions',
  {
    roleId: uuid('role_id').notNull().references(() => roles.id),
    permissionId: uuid('permission_id').notNull().references(() => permissions.id),
  },
  (table) => [
    primaryKey({ columns: [table.roleId, table.permissionId] }),
  ]
);

export const userMemberships = pgTable(
  'user_memberships',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
    userId: uuid('user_id').notNull().references(() => users.id),
    roleId: uuid('role_id').notNull().references(() => roles.id),
    status: varchar('status', { length: 30 }).notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_user_membership_tenant_user_role').on(table.tenantId, table.userId, table.roleId),
    index('idx_user_memberships_tenant_id').on(table.tenantId),
    index('idx_user_memberships_user_id').on(table.userId),
  ]
);

export const membershipScopes = pgTable(
  'membership_scopes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    membershipId: uuid('membership_id').notNull().references(() => userMemberships.id),
    scopeType: varchar('scope_type', { length: 30 }).notNull().default(ScopeType.BRANCH),
    scopeId: uuid('scope_id').notNull(),
    accessMode: varchar('access_mode', { length: 10 }).notNull().default('ALLOW'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_membership_scopes_membership_id').on(table.membershipId),
  ]
);

// Multi-Industry SaaS & Subscription Entitlements
export const tenantSubscriptions = pgTable(
  'tenant_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
    planCode: varchar('plan_code', { length: 50 }).notNull().default(SubscriptionPlanCode.FREE_TRIAL),
    status: varchar('status', { length: 30 }).notNull().default(SubscriptionStatus.TRIAL),
    maxBranches: integer('max_branches').notNull().default(3),
    maxDevices: integer('max_devices').notNull().default(5),
    maxUsers: integer('max_users').notNull().default(10),
    billingCycle: varchar('billing_cycle', { length: 20 }).notNull().default('MONTHLY'),
    autoRenew: boolean('auto_renew').notNull().default(true),
    trialEndsAt: timestamp('trial_ends_at', { withTimezone: true }),
    gracePeriodEndsAt: timestamp('grace_period_ends_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelReason: text('cancel_reason'),
    lastPaymentStatus: varchar('last_payment_status', { length: 30 }),
    currentPeriodStart: timestamp('current_period_start', { withTimezone: true }).notNull().defaultNow(),
    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_tenant_subscriptions_tenant_id').on(table.tenantId),
    index('idx_tenant_subscriptions_status').on(table.status),
  ]
);

export const tenantIndustryPacks = pgTable(
  'tenant_industry_packs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
    industry: varchar('industry', { length: 50 }).notNull(), // RESTAURANT, CAFE, GROCERY, etc.
    status: varchar('status', { length: 30 }).notNull().default(IndustryPackStatus.ACTIVE),
    isPrimary: boolean('is_primary').notNull().default(false),
    settings: text('settings'), // JSON configuration
    activatedAt: timestamp('activated_at', { withTimezone: true }).notNull().defaultNow(),
    deactivatedAt: timestamp('deactivated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_tenant_industry_packs_tenant_ind').on(table.tenantId, table.industry),
    index('idx_tenant_industry_packs_tenant_status').on(table.tenantId, table.status),
  ]
);

// Integrations & Notifications (WhatsApp, Webhooks, SMS, Email)
export const tenantIntegrations = pgTable(
  'tenant_integrations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
    channel: varchar('channel', { length: 40 }).notNull(), // WHATSAPP | WEBHOOK | SMS | EMAIL
    provider: varchar('provider', { length: 60 }).notNull().default('CUSTOM'),
    isEnabled: boolean('is_enabled').notNull().default(false),
    configJson: jsonb('config_json').$type<Record<string, any>>().notNull().default({}),
    updatedBy: uuid('updated_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_tenant_integrations_tenant_channel').on(table.tenantId, table.channel),
  ]
);

export const notificationLogs = pgTable(
  'notification_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
    branchId: uuid('branch_id').references(() => branches.id),
    channel: varchar('channel', { length: 40 }).notNull(),
    recipient: varchar('recipient', { length: 150 }).notNull(),
    eventType: varchar('event_type', { length: 80 }).notNull(),
    payload: jsonb('payload').$type<Record<string, any>>().notNull().default({}),
    status: varchar('status', { length: 30 }).notNull().default('SENT'), // SENT | QUEUED | RETRY_PENDING | FAILED | SKIPPED_DISABLED
    attemptCount: integer('attempt_count').notNull().default(1),
    maxAttempts: integer('max_attempts').notNull().default(3),
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
    signatureHeader: text('signature_header'),
    idempotencyKey: varchar('idempotency_key', { length: 150 }),
    errorMessage: text('error_message'),
    sentBy: uuid('sent_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_notification_logs_tenant_created').on(table.tenantId, table.createdAt),
    uniqueIndex('idx_notification_logs_idempotency').on(table.tenantId, table.idempotencyKey),
  ]
);

export const webhookReplayNonces = pgTable(
  'webhook_replay_nonces',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
    channel: varchar('channel', { length: 40 }).notNull().default('WEBHOOK'),
    nonce: varchar('nonce', { length: 180 }).notNull(),
    timestampSec: integer('timestamp_sec').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_webhook_replay_nonces_tenant_nonce').on(table.tenantId, table.nonce),
    index('idx_webhook_replay_nonces_expires').on(table.expiresAt),
  ]
);

export const whatsappTemplates = pgTable(
  'whatsapp_templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
    templateKey: varchar('template_key', { length: 80 }).notNull(),
    nameAr: varchar('name_ar', { length: 160 }).notNull(),
    nameEn: varchar('name_en', { length: 160 }).notNull(),
    metaTemplateName: varchar('meta_template_name', { length: 120 }).notNull(),
    languageCode: varchar('language_code', { length: 10 }).notNull().default('ar'),
    category: varchar('category', { length: 30 }).notNull().default('UTILITY'),
    headerText: text('header_text'),
    bodyText: text('body_text').notNull(),
    footerText: text('footer_text'),
    variablesJson: jsonb('variables_json').$type<string[]>().notNull().default([]),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('idx_whatsapp_templates_tenant_key_lang').on(
      table.tenantId,
      table.templateKey,
      table.languageCode
    ),
    index('idx_whatsapp_templates_tenant_id').on(table.tenantId),
  ]
);

// Immutable Controlled Legacy Remediation Audit History (Phase 4C)
export const companyRemediationLogs = pgTable(
  'company_remediation_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull().references(() => tenants.id),
    legalEntityId: uuid('legal_entity_id').notNull().references(() => legalEntities.id),
    actorId: uuid('actor_id').notNull(),
    action: varchar('action', { length: 80 }).notNull(),
    remediationType: varchar('remediation_type', { length: 60 }).notNull(),
    previewHash: varchar('preview_hash', { length: 128 }).notNull(),
    beforeState: jsonb('before_state').$type<Record<string, any>>().notNull().default({}),
    proposedState: jsonb('proposed_state').$type<Record<string, any>>().notNull().default({}),
    appliedState: jsonb('applied_state').$type<Record<string, any>>().notNull().default({}),
    idempotencyKey: varchar('idempotency_key', { length: 255 }),
    status: varchar('status', { length: 30 }).notNull().default('EXECUTED'),
    failureReason: text('failure_reason'),
    readinessBefore: varchar('readiness_before', { length: 30 }).notNull(),
    readinessAfter: varchar('readiness_after', { length: 30 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_company_remediation_logs_entity').on(table.tenantId, table.legalEntityId, table.createdAt),
    uniqueIndex('uq_company_remediation_logs_idemp')
      .on(table.tenantId, table.legalEntityId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
  ]
);
