import { Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import {
  arInvoices,
  apInvoices,
  accountMappings,
  chartOfAccounts,
  journalLines,
  journalEntries,
} from '@restaurant-cloud/database';
import { TenantContext, DefaultAccountMappingKey, JournalStatus } from '@restaurant-cloud/domain-kernel';
import { eq, and, sql, inArray } from 'drizzle-orm';

@Injectable()
export class SubledgerReconciliationService {
  constructor(private readonly dbService: DatabaseService) {}

  private async resolveControlAccount(
    tx: any,
    tenantId: string,
    legalEntityId: string,
    mappingKey: DefaultAccountMappingKey,
    fallbackCodes: string[]
  ): Promise<{ id: string; code: string; name: string } | null> {
    const [mapped] = await tx
      .select({
        id: chartOfAccounts.id,
        code: chartOfAccounts.accountCode,
        name: chartOfAccounts.name,
      })
      .from(accountMappings)
      .innerJoin(chartOfAccounts, eq(accountMappings.accountId, chartOfAccounts.id))
      .where(
        and(
          eq(accountMappings.tenantId, tenantId),
          eq(accountMappings.legalEntityId, legalEntityId),
          sql`${accountMappings.branchId} IS NULL`,
          eq(accountMappings.mappingKey, mappingKey),
          eq(accountMappings.isActive, true)
        )
      )
      .limit(1);
    if (mapped) return mapped;

    for (const code of fallbackCodes) {
      const [acc] = await tx
        .select({ id: chartOfAccounts.id, code: chartOfAccounts.accountCode, name: chartOfAccounts.name })
        .from(chartOfAccounts)
        .where(
          and(
            eq(chartOfAccounts.tenantId, tenantId),
            eq(chartOfAccounts.legalEntityId, legalEntityId),
            eq(chartOfAccounts.accountCode, code)
          )
        )
        .limit(1);
      if (acc) return acc;
    }
    return null;
  }

  /**
   * Reconcile AR Subledger against General Ledger Control Account (via AccountMappingEngine)
   */
  async reconcileAr(context: TenantContext, legalEntityId: string) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      // 1. Net Open AR Subledger Total (open invoices minus posted credit notes)
      const [subledgerSum] = await tx
        .select({
          totalRemaining: sql<string>`COALESCE(SUM(CASE WHEN ${arInvoices.invoiceType} = 'CREDIT_NOTE' THEN -CAST(${arInvoices.grandTotal} AS NUMERIC) ELSE CAST(${arInvoices.remainingAmount} AS NUMERIC) END), 0)::text`,
          invoiceCount: sql<number>`COUNT(*)`,
        })
        .from(arInvoices)
        .where(
          and(
            eq(arInvoices.tenantId, context.tenantId),
            eq(arInvoices.legalEntityId, legalEntityId),
            inArray(arInvoices.status, ['POSTED', 'PARTIALLY_PAID'])
          )
        );

      const subledgerTotal = parseFloat(subledgerSum?.totalRemaining || '0');

      // 2. Resolve AR Control Account via AccountMappingEngine
      const arAccount = await this.resolveControlAccount(
        tx,
        context.tenantId,
        legalEntityId,
        DefaultAccountMappingKey.ACCOUNTS_RECEIVABLE,
        ['113100', '113000']
      );

      if (!arAccount) {
        throw new NotFoundException('حساب مراقبة العملاء (ACCOUNTS_RECEIVABLE) غير موجود لهذه الشركة');
      }

      // 3. Calculate GL Net Balance for AR Control (Debit - Credit)
      const [glSum] = await tx
        .select({
          totalDebit: sql<string>`COALESCE(SUM(debit), 0)`,
          totalCredit: sql<string>`COALESCE(SUM(credit), 0)`,
        })
        .from(journalLines)
        .innerJoin(journalEntries, eq(journalLines.journalEntryId, journalEntries.id))
        .where(
          and(
            eq(journalEntries.tenantId, context.tenantId),
            eq(journalEntries.legalEntityId, legalEntityId),
            eq(journalLines.accountId, arAccount.id),
            inArray(journalEntries.status, [JournalStatus.POSTED, JournalStatus.REVERSED])
          )
        );

      const glDebit = parseFloat(glSum?.totalDebit || '0');
      const glCredit = parseFloat(glSum?.totalCredit || '0');
      const glNetBalance = glDebit - glCredit;

      // 4. Invariant: Zero Drift Variance
      const variance = Math.abs(subledgerTotal - glNetBalance);
      const isBalanced = variance < 0.0001;

      return {
        legalEntityId,
        subledgerType: 'ACCOUNTS_RECEIVABLE',
        controlAccount: {
          code: arAccount.code,
          name: arAccount.name,
        },
        subledger: {
          openInvoicesTotal: subledgerTotal.toFixed(4),
          openInvoiceCount: Number(subledgerSum?.invoiceCount || 0),
        },
        generalLedger: {
          totalDebit: glDebit.toFixed(4),
          totalCredit: glCredit.toFixed(4),
          netBalance: glNetBalance.toFixed(4),
        },
        variance: variance.toFixed(4),
        isBalanced,
        status: isBalanced ? 'PERFECT_MATCH_ZERO_DRIFT' : 'OUT_OF_BALANCE_VARIANCE_DETECTED',
        reconciledAt: new Date(),
      };
    });
  }

  /**
   * Reconcile AP Subledger against General Ledger Control Account (via AccountMappingEngine)
   */
  async reconcileAp(context: TenantContext, legalEntityId: string) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      // 1. Net Open AP Subledger Total (open invoices minus posted credit notes)
      const [subledgerSum] = await tx
        .select({
          totalRemaining: sql<string>`COALESCE(SUM(CASE WHEN ${apInvoices.invoiceType} = 'CREDIT_NOTE' THEN -CAST(${apInvoices.grandTotal} AS NUMERIC) ELSE CAST(${apInvoices.remainingAmount} AS NUMERIC) END), 0)::text`,
          invoiceCount: sql<number>`COUNT(*)`,
        })
        .from(apInvoices)
        .where(
          and(
            eq(apInvoices.tenantId, context.tenantId),
            eq(apInvoices.legalEntityId, legalEntityId),
            inArray(apInvoices.status, ['POSTED', 'PARTIALLY_PAID'])
          )
        );

      const subledgerTotal = parseFloat(subledgerSum?.totalRemaining || '0');

      // 2. Resolve AP Control Account via AccountMappingEngine
      const apAccount = await this.resolveControlAccount(
        tx,
        context.tenantId,
        legalEntityId,
        DefaultAccountMappingKey.ACCOUNTS_PAYABLE,
        ['211100', '211000']
      );

      if (!apAccount) {
        throw new NotFoundException('حساب مراقبة الموردين (ACCOUNTS_PAYABLE) غير موجود لهذه الشركة');
      }

      // 3. Calculate GL Net Balance for AP Control (Credit - Debit)
      const [glSum] = await tx
        .select({
          totalDebit: sql<string>`COALESCE(SUM(debit), 0)`,
          totalCredit: sql<string>`COALESCE(SUM(credit), 0)`,
        })
        .from(journalLines)
        .innerJoin(journalEntries, eq(journalLines.journalEntryId, journalEntries.id))
        .where(
          and(
            eq(journalEntries.tenantId, context.tenantId),
            eq(journalEntries.legalEntityId, legalEntityId),
            eq(journalLines.accountId, apAccount.id),
            inArray(journalEntries.status, [JournalStatus.POSTED, JournalStatus.REVERSED])
          )
        );

      const glDebit = parseFloat(glSum?.totalDebit || '0');
      const glCredit = parseFloat(glSum?.totalCredit || '0');
      const glNetBalance = glCredit - glDebit;

      // 4. Invariant: Zero Drift Variance
      const variance = Math.abs(subledgerTotal - glNetBalance);
      const isBalanced = variance < 0.0001;

      return {
        legalEntityId,
        subledgerType: 'ACCOUNTS_PAYABLE',
        controlAccount: {
          code: apAccount.code,
          name: apAccount.name,
        },
        subledger: {
          openInvoicesTotal: subledgerTotal.toFixed(4),
          openInvoiceCount: Number(subledgerSum?.invoiceCount || 0),
        },
        generalLedger: {
          totalDebit: glDebit.toFixed(4),
          totalCredit: glCredit.toFixed(4),
          netBalance: glNetBalance.toFixed(4),
        },
        variance: variance.toFixed(4),
        isBalanced,
        status: isBalanced ? 'PERFECT_MATCH_ZERO_DRIFT' : 'OUT_OF_BALANCE_VARIANCE_DETECTED',
        reconciledAt: new Date(),
      };
    });
  }
}
