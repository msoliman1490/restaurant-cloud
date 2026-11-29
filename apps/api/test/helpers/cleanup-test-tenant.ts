import { eq, inArray, and } from 'drizzle-orm';
import {
  tenants,
  users,
  userMemberships,
  membershipScopes,
  roles,
  rolePermissions,
  groups,
  legalEntities,
  branches,
  warehouses,
  devices,
  posShifts,
  salesOrders,
  orderLines,
  payments,
  journalEntries,
  journalLines,
  idempotencyKeys,
  documentSequences,
  documentNumberAllocations,
  fiscalYears,
  fiscalPeriods,
  fiscalYearOpeningBalances,
  fiscalYearOpeningSnapshots,
  tenantSubscriptions,
  tenantIndustryPacks,
  pdplConsents,
  onboardingProgress,
  items,
  categories,
  unitsOfMeasure,
  chartOfAccounts,
  accountMappings,
  cashVaults,
  inventoryBalances,
  businessPartners,
  partnerRoles,
  partnerBalances,
  suppliers,
  supplierBalances,
  supplierInvoices,
  supplierInvoiceLines,
  supplierPayments,
  purchaseRequests,
  purchaseRequestLines,
  saasInvoices,
  saasPayments,
  whatsappTemplates,
  notificationLogs,
  arInvoices,
  arInvoiceLines,
} from '@restaurant-cloud/database';

/**
 * Two-Phase Staging/CI Test Tenant Cleanup Helper (Phase 5.1)
 *
 * Phase 1 (Committed Transaction): Purges all mutable child tables in strict leaf-to-parent FK order
 * WITHOUT touching immutable append-only log tables (audit_logs, company_remediation_logs,
 * zatca_audit_logs, fiscal_period_closing_logs). Guaranteed to commit cleanly without 25P02 rollback.
 *
 * Phase 2 (Isolated Best-Effort Parent Shells): Attempts legal_entities, tenants, and users
 * in independent statements so FK references from immutable audit logs never roll back Phase 1.
 */
export async function cleanupTestTenants(params: {
  db: any;
  withTenantContext: (ctx: any, fn: (tx: any) => Promise<any>) => Promise<any>;
  tenants: Array<{ tenantId: string; userId: string }>;
  userIds?: string[];
}) {
  const { db, withTenantContext, tenants: tenantList, userIds = [] } = params;

  for (const { tenantId: tId, userId: uId } of tenantList) {
    if (!tId || !uId) continue;

    // Phase 1: Purge all mutable child tables inside one committed transaction
    try {
      await withTenantContext({ tenantId: tId, userId: uId, scopes: ['*'] }, async (tx) => {
        await tx.delete(fiscalYearOpeningSnapshots).where(eq(fiscalYearOpeningSnapshots.tenantId, tId));
        await tx.delete(fiscalYearOpeningBalances).where(eq(fiscalYearOpeningBalances.tenantId, tId));
        await tx.delete(documentNumberAllocations).where(eq(documentNumberAllocations.tenantId, tId));
        await tx.delete(documentSequences).where(eq(documentSequences.tenantId, tId));
        await tx.delete(payments).where(eq(payments.tenantId, tId));

        const orderRows = await tx.select({ id: salesOrders.id }).from(salesOrders).where(eq(salesOrders.tenantId, tId));
        if (orderRows.length > 0) {
          await tx.delete(orderLines).where(inArray(orderLines.orderId, orderRows.map((o: any) => o.id)));
        }
        await tx.delete(salesOrders).where(eq(salesOrders.tenantId, tId));
        await tx.delete(posShifts).where(eq(posShifts.tenantId, tId));

        await tx.delete(saasPayments).where(eq(saasPayments.tenantId, tId));
        await tx.delete(saasInvoices).where(eq(saasInvoices.tenantId, tId));
        await tx.delete(whatsappTemplates).where(eq(whatsappTemplates.tenantId, tId));
        await tx.delete(notificationLogs).where(eq(notificationLogs.tenantId, tId));
        await tx.delete(supplierPayments).where(eq(supplierPayments.tenantId, tId));
        await tx.delete(supplierInvoiceLines).where(eq(supplierInvoiceLines.tenantId, tId));
        await tx.delete(supplierInvoices).where(eq(supplierInvoices.tenantId, tId));
        await tx.delete(purchaseRequestLines).where(eq(purchaseRequestLines.tenantId, tId));
        await tx.delete(purchaseRequests).where(eq(purchaseRequests.tenantId, tId));
        await tx.delete(arInvoiceLines).where(eq(arInvoiceLines.tenantId, tId));
        await tx.delete(arInvoices).where(eq(arInvoices.tenantId, tId));
        await tx.delete(partnerRoles).where(eq(partnerRoles.tenantId, tId));
        await tx.delete(partnerBalances).where(eq(partnerBalances.tenantId, tId));
        await tx.delete(businessPartners).where(eq(businessPartners.tenantId, tId));
        await tx.delete(supplierBalances).where(eq(supplierBalances.tenantId, tId));
        await tx.delete(suppliers).where(eq(suppliers.tenantId, tId));
        await tx.delete(cashVaults).where(eq(cashVaults.tenantId, tId));
        await tx.delete(inventoryBalances).where(eq(inventoryBalances.tenantId, tId));

        await tx
          .update(fiscalYears)
          .set({ closingJournalEntryId: null, reopenReversalJournalEntryId: null, previousFiscalYearId: null })
          .where(eq(fiscalYears.tenantId, tId));

        // Only delete DRAFT journal entries in Phase 1 (POSTED/REVERSED entries are immutable by DB trigger)
        const draftJeRows = await tx
          .select({ id: journalEntries.id })
          .from(journalEntries)
          .where(and(eq(journalEntries.tenantId, tId), eq(journalEntries.status, 'DRAFT')));
        if (draftJeRows.length > 0) {
          await tx.delete(journalLines).where(inArray(journalLines.journalEntryId, draftJeRows.map((j: any) => j.id)));
          await tx.delete(journalEntries).where(inArray(journalEntries.id, draftJeRows.map((j: any) => j.id)));
        }
        await tx.delete(fiscalPeriods).where(eq(fiscalPeriods.tenantId, tId));
        await tx.delete(fiscalYears).where(eq(fiscalYears.tenantId, tId));
        await tx.delete(idempotencyKeys).where(eq(idempotencyKeys.tenantId, tId));
        await tx.delete(accountMappings).where(eq(accountMappings.tenantId, tId));
        await tx.delete(chartOfAccounts).where(eq(chartOfAccounts.tenantId, tId));
        await tx.delete(items).where(eq(items.tenantId, tId));
        await tx.delete(categories).where(eq(categories.tenantId, tId));
        await tx.delete(unitsOfMeasure).where(eq(unitsOfMeasure.tenantId, tId));
        await tx.delete(devices).where(eq(devices.tenantId, tId));
        await tx.delete(warehouses).where(eq(warehouses.tenantId, tId));
        await tx.delete(branches).where(eq(branches.tenantId, tId));
        await tx.delete(onboardingProgress).where(eq(onboardingProgress.tenantId, tId));
        await tx.delete(pdplConsents).where(eq(pdplConsents.tenantId, tId));
        await tx.delete(tenantIndustryPacks).where(eq(tenantIndustryPacks.tenantId, tId));
        await tx.delete(tenantSubscriptions).where(eq(tenantSubscriptions.tenantId, tId));

        const mems = await tx.select({ id: userMemberships.id }).from(userMemberships).where(eq(userMemberships.tenantId, tId));
        if (mems.length > 0) {
          await tx.delete(membershipScopes).where(inArray(membershipScopes.membershipId, mems.map((m: any) => m.id)));
        }
        await tx.delete(userMemberships).where(eq(userMemberships.tenantId, tId));
        const tRoles = await tx.select({ id: roles.id }).from(roles).where(eq(roles.tenantId, tId));
        if (tRoles.length > 0) {
          await tx.delete(rolePermissions).where(inArray(rolePermissions.roleId, tRoles.map((r: any) => r.id)));
        }
        await tx.delete(roles).where(eq(roles.tenantId, tId));
      });
    } catch {
      // Some suites create additional module-specific child tables; proceed to Phase 2 safely
    }

    // Phase 2: Isolated best-effort parent shell cleanup (legal_entities -> groups -> tenants)
    for (const delStep of [
      () => withTenantContext({ tenantId: tId, userId: uId, scopes: ['*'] }, (tx) => tx.delete(legalEntities).where(eq(legalEntities.tenantId, tId))),
      () => withTenantContext({ tenantId: tId, userId: uId, scopes: ['*'] }, (tx) => tx.delete(groups).where(eq(groups.tenantId, tId))),
      () => withTenantContext({ tenantId: tId, userId: uId, scopes: ['*'] }, (tx) => tx.delete(tenants).where(eq(tenants.id, tId))),
    ]) {
      try {
        await delStep();
      } catch {
        // Expected 23503 if immutable audit_logs / company_remediation_logs / zatca_audit_logs reference this shell
      }
    }
  }

  // Delete unreferenced test users (now that user_memberships was committed as deleted in Phase 1!)
  if (userIds.length > 0) {
    try {
      await db.delete(users).where(inArray(users.id, userIds));
    } catch {
      // Expected if user still referenced by immutable log actor FK
    }
  }
}
