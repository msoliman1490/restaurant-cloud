import {
  Injectable,
  ConflictException,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { InventoryService } from '../inventory/inventory.service';
import { PostingEngineService } from '../accounting/posting-engine.service';
import { DocumentNumberingService } from '../../common/operations/document-numbering.service';
import { OperationsFrameworkService } from '../../common/operations/operations-framework.service';
import {
  purchaseRequests,
  purchaseRequestLines,
  purchaseOrders,
  purchaseOrderLines,
  goodsReceipts,
  goodsReceiptLines,
  supplierInvoices,
  supplierInvoiceLines,
  purchaseReturns,
  purchaseReturnLines,
  supplierBalances,
  supplierPayments,
  suppliers,
  businessPartners,
  partnerRoles,
  partnerBalances,
  apInvoices,
  items,
  accountMappings,
  chartOfAccounts,
} from '@restaurant-cloud/database';
import {
  CreatePurchaseRequest,
  CreatePurchaseOrder,
  CreateGoodsReceipt,
  CreateSupplierInvoice,
  CreatePurchaseReturn,
  CreateSupplierPaymentRequest,
} from '@restaurant-cloud/shared-contracts';
import {
  TenantContext,
  PurchaseRequestStatus,
  PurchaseOrderStatus,
  GoodsReceiptStatus,
  SupplierInvoiceStatus,
  PurchaseReturnStatus,
  MovementType,
  JournalType,
  DefaultAccountMappingKey,
} from '@restaurant-cloud/domain-kernel';
import { eq, and, desc, inArray, sql } from 'drizzle-orm';

@Injectable()
export class PurchasingService {
  private readonly documentNumbering: DocumentNumberingService;
  private readonly opsFramework: OperationsFrameworkService;

  constructor(
    private readonly dbService: DatabaseService,
    private readonly auditService: AuditService,
    private readonly inventoryService: InventoryService,
    private readonly postingEngineService: PostingEngineService,
    @Optional() documentNumbering?: DocumentNumberingService,
    @Optional() opsFramework?: OperationsFrameworkService
  ) {
    this.documentNumbering = documentNumbering ?? new DocumentNumberingService(dbService, auditService);
    this.opsFramework = opsFramework ?? new OperationsFrameworkService(dbService, auditService);
  }

  private enforcePurchasingScope(
    context: TenantContext,
    target: { legalEntityId?: string | null; branchId?: string | null; warehouseId?: string | null }
  ): void {
    if (context.userScopes) {
      this.opsFramework.verifyScope(context, context.userScopes, {
        legalEntityId: target.legalEntityId ?? undefined,
        branchId: target.branchId ?? undefined,
        warehouseId: target.warehouseId ?? undefined,
      });
    }
  }

  // ==================================================================
  // 1. Purchase Requests
  // ==================================================================

  async createPurchaseRequest(
    context: TenantContext,
    dto: CreatePurchaseRequest & { saveAsDraft?: boolean; idempotencyKey?: string }
  ) {
    this.enforcePurchasingScope(context, {
      legalEntityId: dto.legalEntityId,
      warehouseId: dto.warehouseId,
    });
    let effectiveNumber = dto.requestNumber;
    if (dto.requestNumber === 'AUTO') {
      const alloc = await this.documentNumbering.allocateNextNumber(context, {
        legalEntityId: dto.legalEntityId,
        documentType: 'PURCHASE_REQUEST',
        sourceType: 'purchase_requests',
      });
      effectiveNumber = alloc.formattedNumber;
    }

    return await this.dbService.withTenantContext(context, async (tx) => {
      if (dto.warehouseId && context.userScopes) {
        await this.opsFramework.verifyWarehouseScope(tx, context, dto.warehouseId, dto.legalEntityId);
      }
      if (dto.idempotencyKey) {
        const [existingIdemp] = await tx
          .select()
          .from(purchaseRequests)
          .where(
            and(
              eq(purchaseRequests.tenantId, context.tenantId),
              eq(purchaseRequests.idempotencyKey, dto.idempotencyKey)
            )
          )
          .limit(1);
        if (existingIdemp) {
          return existingIdemp;
        }
      }

      const [existing] = await tx
        .select({ id: purchaseRequests.id })
        .from(purchaseRequests)
        .where(
          and(
            eq(purchaseRequests.tenantId, context.tenantId),
            eq(purchaseRequests.legalEntityId, dto.legalEntityId),
            eq(purchaseRequests.requestNumber, effectiveNumber)
          )
        )
        .limit(1);

      if (existing) {
        throw new ConflictException(`Purchase request '${effectiveNumber}' already exists`);
      }

      const [pr] = await tx
        .insert(purchaseRequests)
        .values({
          tenantId: context.tenantId,
          legalEntityId: dto.legalEntityId,
          warehouseId: dto.warehouseId,
          requestNumber: effectiveNumber,
          status: dto.saveAsDraft ? PurchaseRequestStatus.DRAFT : PurchaseRequestStatus.SUBMITTED,
          requestedBy: context.userId,
          neededByDate: dto.neededByDate ? new Date(dto.neededByDate) : null,
          notes: dto.notes || null,
          idempotencyKey: dto.idempotencyKey || null,
        })
        .returning();

      if (!pr) throw new Error('Failed to create purchase request');

      const lines = await tx
        .insert(purchaseRequestLines)
        .values(
          dto.lines.map((l) => ({
            tenantId: context.tenantId,
            requestId: pr.id,
            itemId: l.itemId,
            uomId: l.uomId,
            requestedQty: l.requestedQty,
            estimatedUnitCost: l.estimatedUnitCost || '0.0000',
            notes: l.notes || null,
          }))
        )
        .returning();

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'PURCHASE_REQUEST_CREATED',
          entityType: 'purchase_request',
          entityId: pr.id,
          afterState: { pr, lines },
        },
        tx
      );

      return { ...pr, lines };
    });
  }

  /**
   * Server-side Draft Persistence with Optimistic Locking (expectedVersion -> 409 Conflict).
   * Enables cross-device draft recovery without overwriting concurrent edits.
   */
  async updatePurchaseRequestDraft(
    context: TenantContext,
    requestId: string,
    dto: {
      expectedVersion: number;
      notes?: string;
      neededByDate?: string | null;
      submit?: boolean;
      lines?: Array<{
        itemId: string;
        uomId: string;
        requestedQty: string;
        estimatedUnitCost?: string;
        notes?: string;
      }>;
    }
  ) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const [pr] = await tx
        .select()
        .from(purchaseRequests)
        .where(
          and(
            eq(purchaseRequests.tenantId, context.tenantId),
            eq(purchaseRequests.id, requestId)
          )
        )
        .for('update')
        .limit(1);

      if (!pr) {
        throw new NotFoundException(`Purchase request '${requestId}' not found`);
      }
      this.enforcePurchasingScope(context, {
        legalEntityId: pr.legalEntityId,
        warehouseId: pr.warehouseId,
      });

      if (pr.status !== PurchaseRequestStatus.DRAFT) {
        throw new ConflictException(
          `Purchase request '${pr.requestNumber}' is in status '${pr.status}' and can no longer be edited as a draft`
        );
      }

      if ((pr.version ?? 1) !== dto.expectedVersion) {
        throw new ConflictException(
          `Draft conflict: expected version ${dto.expectedVersion}, but current server version is ${pr.version}`
        );
      }

      const nextStatus = dto.submit ? PurchaseRequestStatus.SUBMITTED : PurchaseRequestStatus.DRAFT;
      const nextVersion = (pr.version ?? 1) + 1;

      const [updated] = await tx
        .update(purchaseRequests)
        .set({
          notes: dto.notes !== undefined ? dto.notes : pr.notes,
          neededByDate:
            dto.neededByDate !== undefined
              ? dto.neededByDate
                ? new Date(dto.neededByDate)
                : null
              : pr.neededByDate,
          status: nextStatus,
          version: nextVersion,
        })
        .where(eq(purchaseRequests.id, pr.id))
        .returning();

      let updatedLines;
      if (dto.lines && dto.lines.length > 0) {
        await tx
          .delete(purchaseRequestLines)
          .where(eq(purchaseRequestLines.requestId, pr.id));
        updatedLines = await tx
          .insert(purchaseRequestLines)
          .values(
            dto.lines.map((l) => ({
              tenantId: context.tenantId,
              requestId: pr.id,
              itemId: l.itemId,
              uomId: l.uomId,
              requestedQty: l.requestedQty,
              estimatedUnitCost: l.estimatedUnitCost || '0.0000',
              notes: l.notes || null,
            }))
          )
          .returning();
      } else {
        updatedLines = await tx
          .select()
          .from(purchaseRequestLines)
          .where(eq(purchaseRequestLines.requestId, pr.id));
      }

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'PURCHASE_REQUEST_DRAFT_UPDATED',
          entityType: 'purchase_request',
          entityId: pr.id,
          beforeState: { version: pr.version, status: pr.status, notes: pr.notes },
          afterState: { version: nextVersion, status: nextStatus, notes: updated?.notes },
        },
        tx
      );

      return { ...updated, lines: updatedLines };
    });
  }

  async getPurchaseRequests(
    context: TenantContext,
    params: {
      legalEntityId?: string;
      warehouseId?: string;
      status?: string;
      page?: number;
      limit?: number;
    } = {}
  ) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const page = Math.max(1, Number.isFinite(params.page) ? Number(params.page) : 1);
      const limit = Math.min(100, Math.max(1, Number.isFinite(params.limit) ? Number(params.limit) : 20));
      const offset = (page - 1) * limit;

      const conditions = [eq(purchaseRequests.tenantId, context.tenantId)];
      if (params.legalEntityId) {
        conditions.push(eq(purchaseRequests.legalEntityId, params.legalEntityId));
      }
      if (params.warehouseId) {
        conditions.push(eq(purchaseRequests.warehouseId, params.warehouseId));
      }
      if (params.status) {
        conditions.push(eq(purchaseRequests.status, params.status));
      }

      const [countRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(purchaseRequests)
        .where(and(...conditions));

      const rows = await tx
        .select()
        .from(purchaseRequests)
        .where(and(...conditions))
        .orderBy(desc(purchaseRequests.createdAt))
        .limit(limit)
        .offset(offset);

      const total = countRow?.count ?? 0;
      return {
        items: rows,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      };
    });
  }

  async getPurchaseRequestById(context: TenantContext, requestId: string) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const [pr] = await tx
        .select()
        .from(purchaseRequests)
        .where(
          and(
            eq(purchaseRequests.tenantId, context.tenantId),
            eq(purchaseRequests.id, requestId)
          )
        )
        .limit(1);

      if (!pr) {
        throw new NotFoundException(`Purchase request '${requestId}' not found`);
      }
      this.enforcePurchasingScope(context, {
        legalEntityId: pr.legalEntityId,
        warehouseId: pr.warehouseId,
      });

      const lines = await tx
        .select()
        .from(purchaseRequestLines)
        .where(
          and(
            eq(purchaseRequestLines.tenantId, context.tenantId),
            eq(purchaseRequestLines.requestId, pr.id)
          )
        );

      return {
        ...pr,
        lines,
        approvalMetadata: {
          status: pr.status,
          requestedBy: pr.requestedBy,
          approvedBy: pr.approvedBy,
          createdAt: pr.createdAt,
        },
      };
    });
  }

  async approvePurchaseRequest(context: TenantContext, requestId: string) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const [pr] = await tx
        .select()
        .from(purchaseRequests)
        .where(
          and(
            eq(purchaseRequests.tenantId, context.tenantId),
            eq(purchaseRequests.id, requestId)
          )
        )
        .for('update')
        .limit(1);

      if (!pr) {
        throw new NotFoundException(`Purchase request '${requestId}' not found`);
      }
      this.enforcePurchasingScope(context, {
        legalEntityId: pr.legalEntityId,
        warehouseId: pr.warehouseId,
      });

      if (
        pr.status !== PurchaseRequestStatus.DRAFT &&
        pr.status !== PurchaseRequestStatus.SUBMITTED
      ) {
        throw new ConflictException(
          `Purchase request '${pr.requestNumber}' cannot be approved from status '${pr.status}'`
        );
      }

      const [updated] = await tx
        .update(purchaseRequests)
        .set({
          status: PurchaseRequestStatus.APPROVED,
          approvedBy: context.userId,
          version: (pr.version ?? 1) + 1,
        })
        .where(eq(purchaseRequests.id, pr.id))
        .returning();

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'PURCHASE_REQUEST_APPROVED',
          entityType: 'purchase_request',
          entityId: pr.id,
          beforeState: { status: pr.status, approvedBy: pr.approvedBy },
          afterState: { status: PurchaseRequestStatus.APPROVED, approvedBy: context.userId },
        },
        tx
      );

      return updated;
    });
  }

  async rejectPurchaseRequest(context: TenantContext, requestId: string, reason: string) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const [pr] = await tx
        .select()
        .from(purchaseRequests)
        .where(
          and(
            eq(purchaseRequests.tenantId, context.tenantId),
            eq(purchaseRequests.id, requestId)
          )
        )
        .for('update')
        .limit(1);

      if (!pr) {
        throw new NotFoundException(`Purchase request '${requestId}' not found`);
      }
      this.enforcePurchasingScope(context, {
        legalEntityId: pr.legalEntityId,
        warehouseId: pr.warehouseId,
      });

      if (
        pr.status !== PurchaseRequestStatus.DRAFT &&
        pr.status !== PurchaseRequestStatus.SUBMITTED
      ) {
        throw new ConflictException(
          `Purchase request '${pr.requestNumber}' cannot be rejected from status '${pr.status}'`
        );
      }

      const cleanReason = reason?.trim() || 'Rejected';
      const [updated] = await tx
        .update(purchaseRequests)
        .set({
          status: PurchaseRequestStatus.REJECTED,
          approvedBy: context.userId,
          notes: `[REJECTED: ${cleanReason}] ${pr.notes || ''}`.trim(),
        })
        .where(eq(purchaseRequests.id, pr.id))
        .returning();

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'PURCHASE_REQUEST_REJECTED',
          entityType: 'purchase_request',
          entityId: pr.id,
          beforeState: { status: pr.status },
          afterState: { status: PurchaseRequestStatus.REJECTED, reason: cleanReason, rejectedBy: context.userId },
        },
        tx
      );

      return updated;
    });
  }

  async convertPurchaseRequestToOrder(
    context: TenantContext,
    requestId: string,
    dto: {
      supplierId: string;
      orderNumber?: string;
      expectedDeliveryDate?: string;
      currency?: string;
      notes?: string;
      submitAsDraft?: boolean;
    }
  ) {
    if (!dto?.supplierId) {
      throw new BadRequestException('supplierId is required to convert a purchase request to PO');
    }

    const [prMeta] = await this.dbService.withTenantContext(context, async (tx) => {
      const rows = await tx
        .select({
          legalEntityId: purchaseRequests.legalEntityId,
          warehouseId: purchaseRequests.warehouseId,
        })
        .from(purchaseRequests)
        .where(
          and(
            eq(purchaseRequests.tenantId, context.tenantId),
            eq(purchaseRequests.id, requestId)
          )
        )
        .limit(1);
      const pr = rows[0];
      if (pr && context.userScopes) {
        if (pr.warehouseId) {
          await this.opsFramework.verifyWarehouseScope(tx, context, pr.warehouseId, pr.legalEntityId);
        } else {
          this.enforcePurchasingScope(context, { legalEntityId: pr.legalEntityId });
        }
      }
      return rows;
    });

    if (!prMeta) {
      throw new NotFoundException(`Purchase request '${requestId}' not found`);
    }

    return await this.documentNumbering.withAllocatedNumber(
      context,
      {
        legalEntityId: prMeta.legalEntityId,
        documentType: 'PURCHASE_ORDER',
        sourceType: 'purchase_orders',
      },
      async (allocatedOrderNumber) => {
        return await this.dbService.withTenantContext(context, async (tx) => {
          const [pr] = await tx
            .select()
            .from(purchaseRequests)
            .where(
              and(
                eq(purchaseRequests.tenantId, context.tenantId),
                eq(purchaseRequests.id, requestId)
              )
            )
            .for('update')
            .limit(1);

          if (!pr) {
            throw new NotFoundException(`Purchase request '${requestId}' not found`);
          }

          if (pr.status === 'CONVERTED_TO_PO') {
            throw new ConflictException(
              `Purchase request '${pr.requestNumber}' has already been converted to a purchase order`
            );
          }

          if (pr.status !== PurchaseRequestStatus.APPROVED) {
            throw new ConflictException(
              `Purchase request '${pr.requestNumber}' must be APPROVED before converting to PO (current status: '${pr.status}')`
            );
          }

          const prLines = await tx
            .select()
            .from(purchaseRequestLines)
            .where(
              and(
                eq(purchaseRequestLines.tenantId, context.tenantId),
                eq(purchaseRequestLines.requestId, pr.id)
              )
            );

          if (prLines.length === 0) {
            throw new BadRequestException(`Purchase request '${pr.requestNumber}' has no lines to convert`);
          }

          const orderNumber = allocatedOrderNumber;

      const [existingPo] = await tx
        .select({ id: purchaseOrders.id })
        .from(purchaseOrders)
        .where(
          and(
            eq(purchaseOrders.tenantId, context.tenantId),
            eq(purchaseOrders.legalEntityId, pr.legalEntityId),
            eq(purchaseOrders.orderNumber, orderNumber)
          )
        )
        .limit(1);

      if (existingPo) {
        throw new ConflictException(`Purchase order '${orderNumber}' already exists`);
      }

      let subtotal = 0;
      let taxTotal = 0;
      const defaultTaxRate = 0.15;

      const preparedLines = prLines.map((line) => {
        const qty = parseFloat(line.requestedQty);
        const price = parseFloat(line.estimatedUnitCost || '0');
        const lineSub = qty * price;
        const lineTax = lineSub * defaultTaxRate;
        const lineTotal = lineSub + lineTax;
        subtotal += lineSub;
        taxTotal += lineTax;

        return {
          itemId: line.itemId,
          uomId: line.uomId,
          orderedQty: line.requestedQty,
          unitPrice: price.toFixed(4),
          taxRate: defaultTaxRate.toFixed(4),
          lineTotal: lineTotal.toFixed(4),
        };
      });

      const grandTotal = subtotal + taxTotal;
      const poStatus = dto.submitAsDraft
        ? PurchaseOrderStatus.DRAFT
        : PurchaseOrderStatus.ISSUED;

      const [po] = await tx
        .insert(purchaseOrders)
        .values({
          tenantId: context.tenantId,
          legalEntityId: pr.legalEntityId,
          supplierId: dto.supplierId,
          warehouseId: pr.warehouseId,
          orderNumber,
          status: poStatus,
          expectedDeliveryDate: dto.expectedDeliveryDate
            ? new Date(dto.expectedDeliveryDate)
            : pr.neededByDate,
          subtotal: subtotal.toFixed(4),
          taxAmount: taxTotal.toFixed(4),
          grandTotal: grandTotal.toFixed(4),
          currency: dto.currency || 'SAR',
          notes: dto.notes || `Converted from PR ${pr.requestNumber}`,
          issuedBy: dto.submitAsDraft ? null : context.userId,
        })
        .returning();

      if (!po) throw new Error('Failed to create purchase order from purchase request');

      const createdPoLines = await tx
        .insert(purchaseOrderLines)
        .values(
          preparedLines.map((l) => ({
            ...l,
            tenantId: context.tenantId,
            orderId: po.id,
          }))
        )
        .returning();

      const [updatedPr] = await tx
        .update(purchaseRequests)
        .set({
          status: 'CONVERTED_TO_PO',
          notes: `[CONVERTED_TO_PO: ${po.orderNumber}] ${pr.notes || ''}`.trim(),
        })
        .where(eq(purchaseRequests.id, pr.id))
        .returning();

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'PURCHASE_REQUEST_CONVERTED_TO_PO',
          entityType: 'purchase_request',
          entityId: pr.id,
          beforeState: { status: pr.status },
          afterState: {
            status: 'CONVERTED_TO_PO',
            purchaseOrderId: po.id,
            orderNumber: po.orderNumber,
          },
        },
        tx
      );

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: dto.submitAsDraft ? 'PURCHASE_ORDER_CREATED_DRAFT' : 'PURCHASE_ORDER_ISSUED',
          entityType: 'purchase_order',
          entityId: po.id,
          afterState: { po, lines: createdPoLines, sourceRequestId: pr.id },
        },
        tx
      );

      return {
        purchaseRequest: updatedPr,
        purchaseOrder: { ...po, lines: createdPoLines },
      };
        });
      },
      (r) => r.purchaseOrder.id
    );
  }

  // ==================================================================
  // 2. Purchase Orders
  // ==================================================================

  async createPurchaseOrder(context: TenantContext, dto: CreatePurchaseOrder) {
    this.enforcePurchasingScope(context, {
      legalEntityId: dto.legalEntityId,
      warehouseId: dto.warehouseId,
    });
    return await this.documentNumbering.withAllocatedNumber(
      context,
      {
        legalEntityId: dto.legalEntityId,
        documentType: 'PURCHASE_ORDER',
        sourceType: 'purchase_orders',
      },
      async (allocatedOrderNumber) => {
        return await this.dbService.withTenantContext(context, async (tx) => {
          if (dto.warehouseId && context.userScopes) {
            await this.opsFramework.verifyWarehouseScope(tx, context, dto.warehouseId, dto.legalEntityId);
          }
          // Calculate totals
      let subtotal = 0;
      let taxTotal = 0;

      const preparedLines = dto.lines.map((line) => {
        const qty = parseFloat(line.orderedQty);
        const price = parseFloat(line.unitPrice);
        const rate = parseFloat(line.taxRate || '0.1500');
        const lineSubtotal = qty * price;
        const lineTax = lineSubtotal * rate;
        const lineTotal = lineSubtotal + lineTax;

        subtotal += lineSubtotal;
        taxTotal += lineTax;

        return {
          itemId: line.itemId,
          uomId: line.uomId,
          orderedQty: line.orderedQty,
          receivedQty: '0.0000',
          invoicedQty: '0.0000',
          unitPrice: line.unitPrice,
          taxRate: line.taxRate || '0.1500',
          lineTotal: lineTotal.toFixed(4),
        };
      });

      const grandTotal = subtotal + taxTotal;

      const initialStatus = dto.submitAsDraft
        ? PurchaseOrderStatus.DRAFT
        : PurchaseOrderStatus.ISSUED;

      const [po] = await tx
        .insert(purchaseOrders)
        .values({
          tenantId: context.tenantId,
          legalEntityId: dto.legalEntityId,
          supplierId: dto.supplierId,
          warehouseId: dto.warehouseId,
          orderNumber: allocatedOrderNumber,
          status: initialStatus,
          expectedDeliveryDate: dto.expectedDeliveryDate ? new Date(dto.expectedDeliveryDate) : null,
          subtotal: subtotal.toFixed(4),
          taxAmount: taxTotal.toFixed(4),
          grandTotal: grandTotal.toFixed(4),
          currency: dto.currency || 'SAR',
          notes: dto.notes || null,
          issuedBy: context.userId,
        })
        .returning();

      if (!po) throw new Error('Failed to create purchase order');

      const createdLines = await tx
        .insert(purchaseOrderLines)
        .values(preparedLines.map((l) => ({ ...l, tenantId: context.tenantId, orderId: po.id })))
        .returning();

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: dto.submitAsDraft ? 'PURCHASE_ORDER_CREATED_DRAFT' : 'PURCHASE_ORDER_ISSUED',
          entityType: 'purchase_order',
          entityId: po.id,
          afterState: { po, lines: createdLines },
        },
        tx
      );

      return { ...po, lines: createdLines };
        });
      }
    );
  }

  async approvePurchaseOrder(context: TenantContext, orderId: string) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const [po] = await tx
        .select()
        .from(purchaseOrders)
        .where(
          and(
            eq(purchaseOrders.tenantId, context.tenantId),
            eq(purchaseOrders.id, orderId)
          )
        )
        .for('update')
        .limit(1);

      if (!po) {
        throw new NotFoundException(`Purchase order '${orderId}' not found`);
      }
      this.enforcePurchasingScope(context, {
        legalEntityId: po.legalEntityId,
        warehouseId: po.warehouseId,
      });
      if (po.status !== PurchaseOrderStatus.DRAFT) {
        throw new ConflictException(
          `Purchase order '${po.orderNumber}' cannot be approved from status '${po.status}'`
        );
      }

      const [updated] = await tx
        .update(purchaseOrders)
        .set({
          status: PurchaseOrderStatus.ISSUED,
          issuedBy: context.userId,
          version: (po.version ?? 1) + 1,
        })
        .where(eq(purchaseOrders.id, po.id))
        .returning();

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'PURCHASE_ORDER_APPROVED',
          entityType: 'purchase_order',
          entityId: po.id,
          beforeState: { status: po.status },
          afterState: { status: PurchaseOrderStatus.ISSUED },
        },
        tx
      );

      return updated;
    });
  }

  async cancelPurchaseOrder(context: TenantContext, orderId: string, reason: string) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const [po] = await tx
        .select()
        .from(purchaseOrders)
        .where(
          and(
            eq(purchaseOrders.tenantId, context.tenantId),
            eq(purchaseOrders.id, orderId)
          )
        )
        .for('update')
        .limit(1);

      if (!po) {
        throw new NotFoundException(`Purchase order '${orderId}' not found`);
      }
      this.enforcePurchasingScope(context, {
        legalEntityId: po.legalEntityId,
        warehouseId: po.warehouseId,
      });
      if (
        po.status === PurchaseOrderStatus.COMPLETED ||
        po.status === PurchaseOrderStatus.PARTIALLY_RECEIVED ||
        po.status === PurchaseOrderStatus.CANCELLED
      ) {
        throw new ConflictException(
          `Purchase order '${po.orderNumber}' cannot be cancelled from status '${po.status}'`
        );
      }

      const [updated] = await tx
        .update(purchaseOrders)
        .set({
          status: PurchaseOrderStatus.CANCELLED,
          notes: `[CANCELLED: ${reason}] ${po.notes || ''}`.trim(),
        })
        .where(eq(purchaseOrders.id, po.id))
        .returning();

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'PURCHASE_ORDER_CANCELLED',
          entityType: 'purchase_order',
          entityId: po.id,
          beforeState: { status: po.status },
          afterState: { status: PurchaseOrderStatus.CANCELLED, reason },
        },
        tx
      );

      return updated;
    });
  }

  private async paginateTable<T extends Record<string, any>>(
    tx: any,
    table: any,
    conditions: any[],
    orderByCol: any,
    pagination?: { page?: number; limit?: number },
    defaultUnpaginatedLimit?: number
  ) {
    if (!pagination) {
      const q = tx
        .select()
        .from(table)
        .where(and(...conditions))
        .orderBy(desc(orderByCol));
      return defaultUnpaginatedLimit ? await q.limit(defaultUnpaginatedLimit) : await q;
    }

    const page = Math.max(1, Number.isFinite(pagination.page) ? Number(pagination.page) : 1);
    const limit = Math.min(100, Math.max(1, Number.isFinite(pagination.limit) ? Number(pagination.limit) : 20));
    const offset = (page - 1) * limit;

    const [countRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(table)
      .where(and(...conditions));

    const items = await tx
      .select()
      .from(table)
      .where(and(...conditions))
      .orderBy(desc(orderByCol))
      .limit(limit)
      .offset(offset);

    const total = countRow?.count ?? 0;
    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async getPurchaseOrders(
    context: TenantContext,
    legalEntityId?: string,
    pagination?: { page?: number; limit?: number }
  ) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const conditions = [eq(purchaseOrders.tenantId, context.tenantId)];
      if (legalEntityId) {
        conditions.push(eq(purchaseOrders.legalEntityId, legalEntityId));
      }
      return await this.paginateTable(tx, purchaseOrders, conditions, purchaseOrders.createdAt, pagination);
    });
  }

  async getGoodsReceipts(
    context: TenantContext,
    legalEntityId?: string,
    pagination?: { page?: number; limit?: number }
  ) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const conditions = [eq(goodsReceipts.tenantId, context.tenantId)];
      if (legalEntityId) {
        conditions.push(eq(goodsReceipts.legalEntityId, legalEntityId));
      }
      return await this.paginateTable(tx, goodsReceipts, conditions, goodsReceipts.receivedAt, pagination, 100);
    });
  }

  async getSupplierInvoices(
    context: TenantContext,
    legalEntityId?: string,
    pagination?: { page?: number; limit?: number }
  ) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const conditions = [eq(supplierInvoices.tenantId, context.tenantId)];
      if (legalEntityId) {
        conditions.push(eq(supplierInvoices.legalEntityId, legalEntityId));
      }
      return await this.paginateTable(tx, supplierInvoices, conditions, supplierInvoices.createdAt, pagination, 100);
    });
  }

  async getPurchaseReturns(
    context: TenantContext,
    legalEntityId?: string,
    pagination?: { page?: number; limit?: number }
  ) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const conditions = [eq(purchaseReturns.tenantId, context.tenantId)];
      if (legalEntityId) {
        conditions.push(eq(purchaseReturns.legalEntityId, legalEntityId));
      }
      return await this.paginateTable(tx, purchaseReturns, conditions, purchaseReturns.id, pagination, 100);
    });
  }

  async getSupplierPayments(context: TenantContext, legalEntityId?: string) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const conditions = [eq(supplierPayments.tenantId, context.tenantId)];
      if (legalEntityId) {
        conditions.push(eq(supplierPayments.legalEntityId, legalEntityId));
      }
      return await tx
        .select()
        .from(supplierPayments)
        .where(and(...conditions))
        .orderBy(desc(supplierPayments.createdAt))
        .limit(100);
    });
  }

  // ==================================================================
  // 3. Goods Receipts (GRN) — Integrates with Inventory & FIFO Layers
  // ==================================================================

  async receiveGoods(context: TenantContext, dto: CreateGoodsReceipt) {
    this.enforcePurchasingScope(context, {
      legalEntityId: dto.legalEntityId,
      warehouseId: dto.warehouseId,
    });
    return await this.documentNumbering.withAllocatedNumber(
      context,
      {
        legalEntityId: dto.legalEntityId,
        documentType: 'GOODS_RECEIPT',
        sourceType: 'goods_receipts',
      },
      async (allocatedReceiptNumber) => {
        return await this.dbService.withTenantContext(context, async (tx) => {
          if (dto.warehouseId && context.userScopes) {
            await this.opsFramework.verifyWarehouseScope(tx, context, dto.warehouseId, dto.legalEntityId);
          }
          if (dto.purchaseOrderId) {
        const [po] = await tx
          .select()
          .from(purchaseOrders)
          .where(
            and(
              eq(purchaseOrders.tenantId, context.tenantId),
              eq(purchaseOrders.id, dto.purchaseOrderId)
            )
          )
          .for('update')
          .limit(1);

        if (!po) {
          throw new NotFoundException(`Purchase order '${dto.purchaseOrderId}' not found`);
        }
        if (po.legalEntityId !== dto.legalEntityId) {
          throw new BadRequestException('Purchase order belongs to a different legal entity');
        }
        if (
          po.status !== PurchaseOrderStatus.ISSUED &&
          po.status !== PurchaseOrderStatus.PARTIALLY_RECEIVED
        ) {
          throw new BadRequestException(
            `Cannot receive goods for purchase order in status '${po.status}'`
          );
        }
      }

      const [grn] = await tx
        .insert(goodsReceipts)
        .values({
          tenantId: context.tenantId,
          legalEntityId: dto.legalEntityId,
          purchaseOrderId: dto.purchaseOrderId || null,
          supplierId: dto.supplierId,
          warehouseId: dto.warehouseId,
          receiptNumber: allocatedReceiptNumber,
          deliveryNoteNumber: dto.deliveryNoteNumber || null,
          status: GoodsReceiptStatus.RECEIVED,
          receivedBy: context.userId,
          notes: dto.notes || null,
        })
        .returning();

      if (!grn) throw new Error('Failed to create goods receipt');

      const createdLines = [];

      for (const line of dto.lines) {
        const recQty = parseFloat(line.receivedQty);
        if (isNaN(recQty) || recQty <= 0) {
          throw new BadRequestException('Received quantity must be greater than zero');
        }

        // 1. Validate & Update PO Line received quantity if linked (with row lock & over-receipt guard)
        if (line.purchaseOrderLineId) {
          const [poLine] = await tx
            .select()
            .from(purchaseOrderLines)
            .where(eq(purchaseOrderLines.id, line.purchaseOrderLineId))
            .for('update')
            .limit(1);

          if (!poLine) {
            throw new NotFoundException(`Purchase order line '${line.purchaseOrderLineId}' not found`);
          }
          if (dto.purchaseOrderId && poLine.orderId !== dto.purchaseOrderId) {
            throw new BadRequestException('PO line does not belong to the specified purchase order');
          }

          const currentRec = parseFloat(poLine.receivedQty || '0');
          const ordered = parseFloat(poLine.orderedQty);
          if (currentRec + recQty > ordered + 0.0001) {
            throw new BadRequestException(
              `Over-receipt not allowed: ordered ${ordered.toFixed(4)}, already received ${currentRec.toFixed(4)}, attempted ${recQty.toFixed(4)}`
            );
          }

          const totalRec = (currentRec + recQty).toFixed(4);

          await tx
            .update(purchaseOrderLines)
            .set({ receivedQty: totalRec })
            .where(eq(purchaseOrderLines.id, poLine.id));
        }

        const [grnLine] = await tx
          .insert(goodsReceiptLines)
          .values({
            tenantId: context.tenantId,
            receiptId: grn.id,
            purchaseOrderLineId: line.purchaseOrderLineId || null,
            itemId: line.itemId,
            uomId: line.uomId,
            receivedQty: line.receivedQty,
            unitCost: line.unitCost,
            lotNumber: line.lotNumber || null,
            expiryDate: line.expiryDate ? new Date(line.expiryDate) : null,
          })
          .returning();

        createdLines.push(grnLine);

        // 2. Delegate stock receipt, FIFO cost layer, weighted avg cost & ledger movement to InventoryService
        await this.inventoryService.receiveStock(
          context,
          {
            legalEntityId: dto.legalEntityId,
            warehouseId: dto.warehouseId,
            itemId: line.itemId,
            uomId: line.uomId,
            quantity: line.receivedQty,
            unitCost: line.unitCost,
            movementType: MovementType.PURCHASE_RECEIPT,
            sourceType: 'GOODS_RECEIPT',
            sourceId: grn.id,
            sourceDocumentNumber: dto.receiptNumber,
            batchNumber: line.lotNumber,
            notes: dto.notes,
          },
          tx
        );
      }

      // 3. Perpetual Inventory GRNI Accrual (Dr INVENTORY / Cr GRNI) when GRNI mapping or 214000 exists
      const totalGrnValue = dto.lines.reduce(
        (sum, l) => sum + parseFloat(l.receivedQty || '0') * parseFloat(l.unitCost || '0'),
        0
      );
      if (totalGrnValue > 0.0001) {
        const [grniMapping] = await tx
          .select({ id: accountMappings.id })
          .from(accountMappings)
          .where(
            and(
              eq(accountMappings.tenantId, context.tenantId),
              eq(accountMappings.legalEntityId, dto.legalEntityId),
              eq(accountMappings.mappingKey, DefaultAccountMappingKey.GRNI),
              eq(accountMappings.isActive, true)
            )
          )
          .limit(1);
        const [grniAccount] = grniMapping
          ? [grniMapping]
          : await tx
              .select({ id: chartOfAccounts.id })
              .from(chartOfAccounts)
              .where(
                and(
                  eq(chartOfAccounts.tenantId, context.tenantId),
                  eq(chartOfAccounts.legalEntityId, dto.legalEntityId),
                  eq(chartOfAccounts.accountCode, '214000'),
                  eq(chartOfAccounts.status, 'ACTIVE'),
                  eq(chartOfAccounts.isPostable, true)
                )
              )
              .limit(1);

        if (grniAccount) {
          await this.postingEngineService.postEntry(
            context,
            {
              legalEntityId: dto.legalEntityId,
              journalNumber: `JV-GRN-${dto.receiptNumber}`,
              journalType: JournalType.GENERAL,
              sourceType: 'goods_receipt',
              sourceId: grn.id,
              description: `استلام بضاعة (GRNI) - سند استلام ${dto.receiptNumber}`,
              lines: [
                {
                  mappingKey: DefaultAccountMappingKey.INVENTORY,
                  debit: totalGrnValue.toFixed(4),
                  credit: '0.0000',
                  description: `مخزون وارد - سند استلام ${dto.receiptNumber}`,
                },
                {
                  mappingKey: DefaultAccountMappingKey.GRNI,
                  debit: '0.0000',
                  credit: totalGrnValue.toFixed(4),
                  description: `بضاعة مستلمة غير مفوترة (GRNI) - ${dto.receiptNumber}`,
                },
              ],
            },
            tx
          );
        }
      }

      // Update PO Status if linked
      if (dto.purchaseOrderId) {
        const poLines = await tx
          .select()
          .from(purchaseOrderLines)
          .where(eq(purchaseOrderLines.orderId, dto.purchaseOrderId));

        const allCompleted = poLines.every(
          (l) => parseFloat(l.receivedQty) >= parseFloat(l.orderedQty)
        );

        await tx
          .update(purchaseOrders)
          .set({
            status: allCompleted
              ? PurchaseOrderStatus.COMPLETED
              : PurchaseOrderStatus.PARTIALLY_RECEIVED,
          })
          .where(eq(purchaseOrders.id, dto.purchaseOrderId));
      }

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'GOODS_RECEIPT_POSTED',
          entityType: 'goods_receipt',
          entityId: grn.id,
          afterState: { grn, lines: createdLines },
        },
        tx
      );

      return { ...grn, lines: createdLines };
        });
      }
    );
  }

  // ==================================================================
  // 4. Supplier Invoices (3-Way Matching & AP Balance)
  // ==================================================================

  async createSupplierInvoice(context: TenantContext, dto: CreateSupplierInvoice) {
    this.enforcePurchasingScope(context, {
      legalEntityId: dto.legalEntityId,
    });
    if (dto.allowVarianceOverride) {
      const perms = context.scopes ?? [];
      const canOverride =
        perms.includes('*') ||
        perms.includes('purchasing.manage') ||
        perms.includes('purchasing.invoice.override_variance');
      if (!canOverride) {
        throw new ForbiddenException(
          'لا تملك صلاحية تجاوز فرق السعر في المطابقة الثلاثية (purchasing.invoice.override_variance).'
        );
      }
    }
    return await this.documentNumbering.withAllocatedNumber(
      context,
      {
        legalEntityId: dto.legalEntityId,
        documentType: 'PURCHASE_INVOICE',
        sourceType: 'supplier_invoices',
      },
      async (allocatedInvoiceNumber) => {
        return await this.dbService.withTenantContext(context, async (tx) => {
          // 3-Way Matching Validation (PO + GRN + Invoice)
      let lockedPoLines: any[] = [];
      if (dto.purchaseOrderId) {
        const [po] = await tx
          .select()
          .from(purchaseOrders)
          .where(
            and(
              eq(purchaseOrders.tenantId, context.tenantId),
              eq(purchaseOrders.id, dto.purchaseOrderId)
            )
          )
          .for('update')
          .limit(1);

        if (!po) {
          throw new NotFoundException(`Purchase order '${dto.purchaseOrderId}' not found`);
        }
        if (po.legalEntityId !== dto.legalEntityId || po.supplierId !== dto.supplierId) {
          throw new BadRequestException('Purchase order does not match supplier or legal entity');
        }
        if (po.status === PurchaseOrderStatus.DRAFT || po.status === PurchaseOrderStatus.CANCELLED) {
          throw new BadRequestException(`Cannot invoice purchase order in status '${po.status}'`);
        }

        lockedPoLines = await tx
          .select()
          .from(purchaseOrderLines)
          .where(eq(purchaseOrderLines.orderId, po.id))
          .for('update');
      }

      if (dto.goodsReceiptId) {
        const [grn] = await tx
          .select()
          .from(goodsReceipts)
          .where(
            and(
              eq(goodsReceipts.tenantId, context.tenantId),
              eq(goodsReceipts.id, dto.goodsReceiptId)
            )
          )
          .for('update')
          .limit(1);

        if (!grn) {
          throw new NotFoundException(`Goods receipt '${dto.goodsReceiptId}' not found`);
        }
        if (grn.legalEntityId !== dto.legalEntityId || grn.supplierId !== dto.supplierId) {
          throw new BadRequestException('Goods receipt does not match supplier or legal entity');
        }
        if (dto.purchaseOrderId && grn.purchaseOrderId && grn.purchaseOrderId !== dto.purchaseOrderId) {
          throw new BadRequestException('Goods receipt does not belong to the specified purchase order');
        }

        const grnLines = await tx
          .select()
          .from(goodsReceiptLines)
          .where(eq(goodsReceiptLines.receiptId, grn.id));

        const priorInvoices = await tx
          .select({ id: supplierInvoices.id })
          .from(supplierInvoices)
          .where(
            and(
              eq(supplierInvoices.tenantId, context.tenantId),
              eq(supplierInvoices.goodsReceiptId, grn.id)
            )
          );

        const priorInvoicedByItem = new Map<string, number>();
        if (priorInvoices.length > 0) {
          const priorLines = await tx
            .select()
            .from(supplierInvoiceLines)
            .where(inArray(supplierInvoiceLines.invoiceId, priorInvoices.map((i) => i.id)));
          for (const pl of priorLines) {
            priorInvoicedByItem.set(
              pl.itemId,
              (priorInvoicedByItem.get(pl.itemId) || 0) + parseFloat(pl.quantity)
            );
          }
        }

        for (const invLine of dto.lines) {
          const matchingGrnLines = grnLines.filter((gl) => gl.itemId === invLine.itemId);
          if (matchingGrnLines.length === 0) {
            throw new BadRequestException(
              `3-Way Match failed: item '${invLine.itemId}' was not received on GRN '${grn.receiptNumber}'`
            );
          }
          const totalReceivedForItem = matchingGrnLines.reduce(
            (sum, gl) => sum + parseFloat(gl.receivedQty),
            0
          );
          const alreadyInvoiced = priorInvoicedByItem.get(invLine.itemId) || 0;
          const newInvQty = parseFloat(invLine.quantity);
          if (alreadyInvoiced + newInvQty > totalReceivedForItem + 0.0001) {
            throw new BadRequestException(
              `3-Way Match failed: invoiced qty (${(alreadyInvoiced + newInvQty).toFixed(4)}) exceeds received qty (${totalReceivedForItem.toFixed(4)}) for item '${invLine.itemId}'`
            );
          }

          if (!dto.allowVarianceOverride) {
            const firstGrnLine = matchingGrnLines[0]!;
            const grnUnitCost = parseFloat(firstGrnLine.unitCost);
            const invPrice = parseFloat(invLine.unitPrice);
            const tolerance = Math.max(0.01, grnUnitCost * 0.02);
            if (Math.abs(invPrice - grnUnitCost) > tolerance) {
              throw new BadRequestException(
                `3-Way Match price variance: invoice price (${invPrice.toFixed(4)}) differs from GRN cost (${grnUnitCost.toFixed(4)}) beyond tolerance`
              );
            }
          }
        }
      }

      if (lockedPoLines.length > 0) {
        for (const invLine of dto.lines) {
          const poLine = lockedPoLines.find((pl) => pl.itemId === invLine.itemId);
          if (!poLine) {
            throw new BadRequestException(
              `3-Way Match failed: item '${invLine.itemId}' is not on the purchase order`
            );
          }
          const newInvoiced = parseFloat(poLine.invoicedQty || '0') + parseFloat(invLine.quantity);
          const ordered = parseFloat(poLine.orderedQty);
          if (newInvoiced > ordered + 0.0001) {
            throw new BadRequestException(
              `3-Way Match failed: invoiced qty (${newInvoiced.toFixed(4)}) exceeds PO ordered qty (${ordered.toFixed(4)})`
            );
          }
          await tx
            .update(purchaseOrderLines)
            .set({ invoicedQty: newInvoiced.toFixed(4) })
            .where(eq(purchaseOrderLines.id, poLine.id));
        }
      }

      let subtotal = 0;
      let taxTotal = 0;

      const preparedLines = dto.lines.map((l) => {
        const qty = parseFloat(l.quantity);
        const price = parseFloat(l.unitPrice);
        const rate = parseFloat(l.taxRate || '0.1500');
        const lineSub = qty * price;
        const lineTax = lineSub * rate;
        const lineTot = lineSub + lineTax;

        subtotal += lineSub;
        taxTotal += lineTax;

        return {
          itemId: l.itemId,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          taxRate: l.taxRate || '0.1500',
          lineTotal: lineTot.toFixed(4),
        };
      });

      const grandTotal = subtotal + taxTotal;

      const [invoice] = await tx
        .insert(supplierInvoices)
        .values({
          tenantId: context.tenantId,
          legalEntityId: dto.legalEntityId,
          supplierId: dto.supplierId,
          purchaseOrderId: dto.purchaseOrderId || null,
          goodsReceiptId: dto.goodsReceiptId || null,
          invoiceNumber: allocatedInvoiceNumber,
          status: SupplierInvoiceStatus.APPROVED,
          invoiceDate: new Date(dto.invoiceDate),
          dueDate: new Date(dto.dueDate),
          subtotal: subtotal.toFixed(4),
          taxAmount: taxTotal.toFixed(4),
          grandTotal: grandTotal.toFixed(4),
          paidAmount: '0.0000',
          currency: dto.currency || 'SAR',
          notes:
            dto.invoiceNumber && dto.invoiceNumber !== 'AUTO'
              ? `[VendorRef: ${dto.invoiceNumber}]${dto.notes ? ' ' + dto.notes : ''}`
              : dto.notes || null,
        })
        .returning();

      if (!invoice) throw new Error('Failed to create supplier invoice');

      const createdLines = await tx
        .insert(supplierInvoiceLines)
        .values(preparedLines.map((l) => ({ ...l, tenantId: context.tenantId, invoiceId: invoice.id })))
        .returning();

      // Ensure supplier balance row exists atomically before locking (prevents concurrent first-invoice unique violation)
      await tx
        .insert(supplierBalances)
        .values({
          tenantId: context.tenantId,
          legalEntityId: dto.legalEntityId,
          supplierId: dto.supplierId,
          currentBalance: '0.0000',
          totalInvoiced: '0.0000',
          totalPaid: '0.0000',
        })
        .onConflictDoNothing();

      // Update Supplier Balance (AP subledger) with row lock
      const [existingBal] = await tx
        .select()
        .from(supplierBalances)
        .where(
          and(
            eq(supplierBalances.tenantId, context.tenantId),
            eq(supplierBalances.legalEntityId, dto.legalEntityId),
            eq(supplierBalances.supplierId, dto.supplierId)
          )
        )
        .for('update')
        .limit(1);

      if (existingBal) {
        const newBal = (parseFloat(existingBal.currentBalance) + grandTotal).toFixed(4);
        const newInvoiced = (parseFloat(existingBal.totalInvoiced) + grandTotal).toFixed(4);

        await tx
          .update(supplierBalances)
          .set({
            currentBalance: newBal,
            totalInvoiced: newInvoiced,
            updatedAt: new Date(),
          })
          .where(eq(supplierBalances.id, existingBal.id));
      } else {
        await tx.insert(supplierBalances).values({
          tenantId: context.tenantId,
          legalEntityId: dto.legalEntityId,
          supplierId: dto.supplierId,
          currentBalance: grandTotal.toFixed(4),
          totalInvoiced: grandTotal.toFixed(4),
          totalPaid: '0.0000',
        });
      }

      // Post Supplier Invoice Journal Entry via PostingEngine
      // When linked to a GRN and GRNI account is configured, clear GRNI instead of double-debiting INVENTORY
      let debitInventoryOrGrniKey: DefaultAccountMappingKey = DefaultAccountMappingKey.INVENTORY;
      if (dto.goodsReceiptId) {
        const [grniCheck] = await tx
          .select({ id: accountMappings.id })
          .from(accountMappings)
          .where(
            and(
              eq(accountMappings.tenantId, context.tenantId),
              eq(accountMappings.legalEntityId, dto.legalEntityId),
              eq(accountMappings.mappingKey, DefaultAccountMappingKey.GRNI),
              eq(accountMappings.isActive, true)
            )
          )
          .limit(1);
        const [grniCoa] = grniCheck
          ? [grniCheck]
          : await tx
              .select({ id: chartOfAccounts.id })
              .from(chartOfAccounts)
              .where(
                and(
                  eq(chartOfAccounts.tenantId, context.tenantId),
                  eq(chartOfAccounts.legalEntityId, dto.legalEntityId),
                  eq(chartOfAccounts.accountCode, '214000'),
                  eq(chartOfAccounts.status, 'ACTIVE'),
                  eq(chartOfAccounts.isPostable, true)
                )
              )
              .limit(1);
        if (grniCoa) {
          debitInventoryOrGrniKey = DefaultAccountMappingKey.GRNI;
        }
      }

      const invoiceJournalLines: any[] = [
        {
          mappingKey: debitInventoryOrGrniKey,
          debit: subtotal.toFixed(4),
          credit: '0.0000',
          currency: dto.currency || 'SAR',
          description:
            debitInventoryOrGrniKey === DefaultAccountMappingKey.GRNI
              ? `Supplier Invoice ${dto.invoiceNumber} GRNI Clearing`
              : `Supplier Invoice ${dto.invoiceNumber} Inventory`,
        },
      ];
      if (taxTotal > 0.0001) {
        invoiceJournalLines.push({
          mappingKey: DefaultAccountMappingKey.VAT_INPUT,
          debit: taxTotal.toFixed(4),
          credit: '0.0000',
          currency: dto.currency || 'SAR',
          description: `Supplier Invoice ${dto.invoiceNumber} VAT Input`,
        });
      }
      // Unify with Authoritative AP Subledger (business_partners + ap_invoices + partner_balances)
      let vendorPartnerId: string | null = null;
      const [existingBp] = await tx
        .select({ id: businessPartners.id })
        .from(businessPartners)
        .where(
          and(
            eq(businessPartners.tenantId, context.tenantId),
            eq(businessPartners.legacySupplierId, dto.supplierId)
          )
        )
        .limit(1);

      if (existingBp) {
        vendorPartnerId = existingBp.id;
      } else {
        const [supRow] = await tx
          .select()
          .from(suppliers)
          .where(and(eq(suppliers.tenantId, context.tenantId), eq(suppliers.id, dto.supplierId)))
          .limit(1);
        if (supRow) {
          const cleanVat =
            supRow.vatNumber && supRow.vatNumber.trim().length > 0 && supRow.vatNumber.trim().length <= 15
              ? supRow.vatNumber.trim()
              : null;
          let matchedByVat: { id: string } | undefined;
          if (cleanVat) {
            const [vatRow] = await tx
              .select({ id: businessPartners.id })
              .from(businessPartners)
              .where(
                and(
                  eq(businessPartners.tenantId, context.tenantId),
                  eq(businessPartners.taxIdentificationNumber, cleanVat)
                )
              )
              .limit(1);
            matchedByVat = vatRow;
          }
          if (matchedByVat) {
            vendorPartnerId = matchedByVat.id;
            await tx
              .update(businessPartners)
              .set({ legacySupplierId: supRow.id, updatedAt: new Date() })
              .where(eq(businessPartners.id, matchedByVat.id));
          } else {
            const [createdBp] = await tx
              .insert(businessPartners)
              .values({
                tenantId: context.tenantId,
                partnerNumber: `BP-SUP-${(supRow.code || supRow.id.slice(0, 8)).slice(0, 30)}-${supRow.id.slice(0, 6)}`,
                partnerType: 'CORPORATE',
                legalNameAr: supRow.name,
                legalNameEn: supRow.name,
                taxIdentificationNumber: cleanVat,
                primaryPhone: supRow.phone,
                primaryEmail: supRow.email,
                legacySupplierId: supRow.id,
                isActive: true,
              })
              .returning({ id: businessPartners.id });
            if (createdBp) {
              vendorPartnerId = createdBp.id;
              await tx
                .insert(partnerRoles)
                .values({
                  tenantId: context.tenantId,
                  partnerId: createdBp.id,
                  roleType: 'VENDOR',
                })
                .onConflictDoNothing();
            }
          }
        }
      }

      invoiceJournalLines.push({
        mappingKey: DefaultAccountMappingKey.ACCOUNTS_PAYABLE,
        partnerId: vendorPartnerId,
        partnerRole: 'VENDOR',
        subledgerDocumentType: 'SUPPLIER_INVOICE',
        subledgerDocumentId: invoice.id,
        debit: '0.0000',
        credit: grandTotal.toFixed(4),
        currency: dto.currency || 'SAR',
        description: `AP Liability for Invoice ${dto.invoiceNumber}`,
      });

      const glEntry = await this.postingEngineService.postEntry(
        context,
        {
          legalEntityId: dto.legalEntityId,
          journalNumber: `JV-PINV-${dto.invoiceNumber}`,
          journalType: JournalType.GENERAL,
          sourceType: 'supplier_invoice',
          sourceId: invoice.id,
          description: `Supplier Invoice ${dto.invoiceNumber}`,
          entryDate: new Date(dto.invoiceDate),
          lines: invoiceJournalLines,
        },
        tx
      );

      // Write authoritative ap_invoices + partner_balances row (single AP source of truth)
      if (vendorPartnerId) {
        const invDateStr = new Date(dto.invoiceDate).toISOString().slice(0, 10);
        const dueDateStr = dto.dueDate ? new Date(dto.dueDate).toISOString().slice(0, 10) : invDateStr;
        const curr = dto.currency || 'SAR';
        const resolvedSupplierDocNum =
          dto.invoiceNumber && dto.invoiceNumber !== 'AUTO' ? dto.invoiceNumber : allocatedInvoiceNumber;
        await tx
          .insert(apInvoices)
          .values({
            tenantId: context.tenantId,
            legalEntityId: dto.legalEntityId,
            partnerId: vendorPartnerId,
            supplierInvoiceNumber: resolvedSupplierDocNum,
            internalNumber: allocatedInvoiceNumber,
            invoiceType: 'STANDARD',
            status: 'POSTED',
            purchaseOrderId: dto.purchaseOrderId || null,
            goodsReceiptId: dto.goodsReceiptId || null,
            invoiceDate: invDateStr,
            dueDate: dueDateStr,
            currency: curr,
            subtotal: subtotal.toFixed(4),
            taxAmount: taxTotal.toFixed(4),
            grandTotal: grandTotal.toFixed(4),
            paidAmount: '0.0000',
            remainingAmount: grandTotal.toFixed(4),
            journalEntryId: glEntry.id,
            legacySupplierInvoiceId: invoice.id,
            notes: dto.notes || null,
            createdBy: context.userId,
          })
          .onConflictDoNothing();

        // Atomic upsert-then-lock prevents concurrent first-invoice unique constraint races
        await tx
          .insert(partnerBalances)
          .values({
            tenantId: context.tenantId,
            legalEntityId: dto.legalEntityId,
            partnerId: vendorPartnerId,
            currency: curr,
            vendorBalance: '0.0000',
          })
          .onConflictDoNothing();

        const [existingPb] = await tx
          .select()
          .from(partnerBalances)
          .where(
            and(
              eq(partnerBalances.tenantId, context.tenantId),
              eq(partnerBalances.legalEntityId, dto.legalEntityId),
              eq(partnerBalances.partnerId, vendorPartnerId),
              eq(partnerBalances.currency, curr)
            )
          )
          .for('update')
          .limit(1);

        if (existingPb) {
          await tx
            .update(partnerBalances)
            .set({
              vendorBalance: (parseFloat(existingPb.vendorBalance) + grandTotal).toFixed(4),
              lastTransactionAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(partnerBalances.id, existingPb.id));
        }
      }

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'SUPPLIER_INVOICE_RECORDED',
          entityType: 'supplier_invoice',
          entityId: invoice.id,
          afterState: { invoice, lines: createdLines },
        },
        tx
      );

      return { ...invoice, lines: createdLines };
        });
      }
    );
  }

  // ==================================================================
  // 5. Purchase Returns
  // ==================================================================

  async createPurchaseReturn(context: TenantContext, dto: CreatePurchaseReturn) {
    this.enforcePurchasingScope(context, {
      legalEntityId: dto.legalEntityId,
      warehouseId: dto.warehouseId,
    });
    return await this.documentNumbering.withAllocatedNumber(
      context,
      {
        legalEntityId: dto.legalEntityId,
        documentType: 'DEBIT_NOTE',
        sourceType: 'purchase_returns',
      },
      async (allocatedReturnNumber) => {
        return await this.dbService.withTenantContext(context, async (tx) => {
          if (dto.warehouseId && context.userScopes) {
            await this.opsFramework.verifyWarehouseScope(tx, context, dto.warehouseId, dto.legalEntityId);
          }
          let resolvedWarehouseId = dto.warehouseId || null;

      if (dto.goodsReceiptId) {
        const [grn] = await tx
          .select()
          .from(goodsReceipts)
          .where(
            and(
              eq(goodsReceipts.tenantId, context.tenantId),
              eq(goodsReceipts.id, dto.goodsReceiptId)
            )
          )
          .for('update')
          .limit(1);

        if (!grn) {
          throw new NotFoundException(`Goods receipt '${dto.goodsReceiptId}' not found`);
        }
        if (grn.legalEntityId !== dto.legalEntityId || grn.supplierId !== dto.supplierId) {
          throw new BadRequestException('Goods receipt does not match supplier or legal entity');
        }

        if (!resolvedWarehouseId) {
          resolvedWarehouseId = grn.warehouseId;
        }

        const grnLines = await tx
          .select()
          .from(goodsReceiptLines)
          .where(eq(goodsReceiptLines.receiptId, grn.id));

        const priorReturns = await tx
          .select({ id: purchaseReturns.id })
          .from(purchaseReturns)
          .where(
            and(
              eq(purchaseReturns.tenantId, context.tenantId),
              eq(purchaseReturns.goodsReceiptId, grn.id)
            )
          );

        const priorReturnedByItem = new Map<string, number>();
        if (priorReturns.length > 0) {
          const priorRetLines = await tx
            .select()
            .from(purchaseReturnLines)
            .where(inArray(purchaseReturnLines.returnId, priorReturns.map((r) => r.id)));
          for (const prl of priorRetLines) {
            priorReturnedByItem.set(
              prl.itemId,
              (priorReturnedByItem.get(prl.itemId) || 0) + parseFloat(prl.quantity)
            );
          }
        }

        for (const retLine of dto.lines) {
          const totalReceivedForItem = grnLines
            .filter((gl) => gl.itemId === retLine.itemId)
            .reduce((sum, gl) => sum + parseFloat(gl.receivedQty), 0);
          if (totalReceivedForItem <= 0) {
            throw new BadRequestException(
              `Item '${retLine.itemId}' was not received on GRN '${grn.receiptNumber}'`
            );
          }
          const alreadyReturned = priorReturnedByItem.get(retLine.itemId) || 0;
          const attemptQty = parseFloat(retLine.quantity);
          if (alreadyReturned + attemptQty > totalReceivedForItem + 0.0001) {
            throw new BadRequestException(
              `Return qty (${(alreadyReturned + attemptQty).toFixed(4)}) exceeds received qty (${totalReceivedForItem.toFixed(4)}) for item '${retLine.itemId}'`
            );
          }
        }
      }

      if (!resolvedWarehouseId) {
        throw new BadRequestException('warehouseId or goodsReceiptId is required to process purchase return');
      }

      let totalReturnAmount = 0;

      const preparedLines = dto.lines.map((l) => {
        const qty = parseFloat(l.quantity);
        const cost = parseFloat(l.unitCost);
        const total = qty * cost;
        totalReturnAmount += total;
        return {
          itemId: l.itemId,
          uomId: l.uomId,
          quantity: l.quantity,
          unitCost: l.unitCost,
          lineTotal: total.toFixed(4),
        };
      });

      const [ret] = await tx
        .insert(purchaseReturns)
        .values({
          tenantId: context.tenantId,
          legalEntityId: dto.legalEntityId,
          supplierId: dto.supplierId,
          goodsReceiptId: dto.goodsReceiptId || null,
          returnNumber: allocatedReturnNumber,
          status: PurchaseReturnStatus.COMPLETED,
          reason: dto.reason,
          totalAmount: totalReturnAmount.toFixed(4),
          returnedBy: context.userId,
        })
        .returning();

      if (!ret) throw new Error('Failed to create purchase return');

      const createdLines = await tx
        .insert(purchaseReturnLines)
        .values(
          preparedLines.map((l) => ({
            tenantId: context.tenantId,
            returnId: ret.id,
            itemId: l.itemId,
            quantity: l.quantity,
            unitCost: l.unitCost,
            lineTotal: l.lineTotal,
          }))
        )
        .returning();

      // Deduct returned stock via InventoryService
      for (const l of preparedLines) {
        let uomId = l.uomId;
        if (!uomId) {
          const [item] = await tx
            .select({ baseUomId: items.baseUomId })
            .from(items)
            .where(and(eq(items.tenantId, context.tenantId), eq(items.id, l.itemId)))
            .limit(1);
          if (!item) {
            throw new NotFoundException(`Item '${l.itemId}' not found`);
          }
          uomId = item.baseUomId;
        }

        await this.inventoryService.issueStock(
          context,
          {
            legalEntityId: dto.legalEntityId,
            warehouseId: resolvedWarehouseId,
            itemId: l.itemId,
            uomId,
            quantity: l.quantity,
            movementType: MovementType.SUPPLIER_RETURN,
            sourceType: 'PURCHASE_RETURN',
            sourceId: ret.id,
            sourceDocumentNumber: dto.returnNumber,
            notes: dto.reason,
          },
          tx
        );
      }

      // Ensure supplier balance row exists atomically before locking (prevents concurrent first-return unique violation)
      await tx
        .insert(supplierBalances)
        .values({
          tenantId: context.tenantId,
          legalEntityId: dto.legalEntityId,
          supplierId: dto.supplierId,
          currentBalance: '0.0000',
          totalInvoiced: '0.0000',
          totalPaid: '0.0000',
        })
        .onConflictDoNothing();

      // Adjust supplier balance (debit balance / reduce debt) with row lock
      const [bal] = await tx
        .select()
        .from(supplierBalances)
        .where(
          and(
            eq(supplierBalances.tenantId, context.tenantId),
            eq(supplierBalances.legalEntityId, dto.legalEntityId),
            eq(supplierBalances.supplierId, dto.supplierId)
          )
        )
        .for('update')
        .limit(1);

      if (bal) {
        const newBal = (parseFloat(bal.currentBalance) - totalReturnAmount).toFixed(4);

        await tx
          .update(supplierBalances)
          .set({ currentBalance: newBal, updatedAt: new Date() })
          .where(eq(supplierBalances.id, bal.id));
      } else if (totalReturnAmount > 0.0001) {
        await tx.insert(supplierBalances).values({
          tenantId: context.tenantId,
          legalEntityId: dto.legalEntityId,
          supplierId: dto.supplierId,
          currentBalance: (-totalReturnAmount).toFixed(4),
          totalInvoiced: '0.0000',
          totalPaid: '0.0000',
        });
      }

      // Resolve authoritative VENDOR business_partner and decrement partner_balances atomically
      const [retBp] = await tx
        .select({ id: businessPartners.id })
        .from(businessPartners)
        .where(
          and(
            eq(businessPartners.tenantId, context.tenantId),
            eq(businessPartners.legacySupplierId, dto.supplierId)
          )
        )
        .limit(1);

      if (retBp && totalReturnAmount > 0.0001) {
        await tx
          .insert(partnerBalances)
          .values({
            tenantId: context.tenantId,
            legalEntityId: dto.legalEntityId,
            partnerId: retBp.id,
            currency: 'SAR',
            vendorBalance: '0.0000',
          })
          .onConflictDoNothing();

        const [retPb] = await tx
          .select()
          .from(partnerBalances)
          .where(
            and(
              eq(partnerBalances.tenantId, context.tenantId),
              eq(partnerBalances.legalEntityId, dto.legalEntityId),
              eq(partnerBalances.partnerId, retBp.id),
              eq(partnerBalances.currency, 'SAR')
            )
          )
          .for('update')
          .limit(1);

        if (retPb) {
          await tx
            .update(partnerBalances)
            .set({
              vendorBalance: (parseFloat(retPb.vendorBalance) - totalReturnAmount).toFixed(4),
              lastTransactionAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(partnerBalances.id, retPb.id));
        }
      }

      // Post Purchase Return Journal Entry via PostingEngine (Dr Accounts Payable, Cr Inventory)
      if (totalReturnAmount > 0.0001) {
        await this.postingEngineService.postEntry(
          context,
          {
            legalEntityId: dto.legalEntityId,
            journalNumber: `JV-PRET-${dto.returnNumber}`,
            journalType: JournalType.GENERAL,
            sourceType: 'purchase_return',
            sourceId: ret.id,
            description: `Purchase Return ${dto.returnNumber}: ${dto.reason}`,
            lines: [
              {
                mappingKey: DefaultAccountMappingKey.ACCOUNTS_PAYABLE,
                partnerId: retBp?.id ?? null,
                partnerRole: 'VENDOR',
                subledgerDocumentType: 'PURCHASE_RETURN',
                subledgerDocumentId: ret.id,
                debit: totalReturnAmount.toFixed(4),
                credit: '0.0000',
                currency: 'SAR',
                description: `AP Debit for Purchase Return ${dto.returnNumber}`,
              },
              {
                mappingKey: DefaultAccountMappingKey.INVENTORY,
                debit: '0.0000',
                credit: totalReturnAmount.toFixed(4),
                currency: 'SAR',
                description: `Inventory Return Credit ${dto.returnNumber}`,
              },
            ],
          },
          tx
        );
      }

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'PURCHASE_RETURN_POSTED',
          entityType: 'purchase_return',
          entityId: ret.id,
          afterState: { ret, lines: createdLines },
        },
        tx
      );

      return { ...ret, lines: createdLines };
        });
      }
    );
  }

  async getSupplierBalance(
    context: TenantContext,
    legalEntityId: string,
    supplierId: string
  ) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const [bal] = await tx
        .select()
        .from(supplierBalances)
        .where(
          and(
            eq(supplierBalances.tenantId, context.tenantId),
            eq(supplierBalances.legalEntityId, legalEntityId),
            eq(supplierBalances.supplierId, supplierId)
          )
        )
        .limit(1);

      return (
        bal ?? {
          legalEntityId,
          supplierId,
          currentBalance: '0.0000',
          totalInvoiced: '0.0000',
          totalPaid: '0.0000',
        }
      );
    });
  }

  // ==================================================================
  // 6. Supplier Payments (AP Settlement & Cash/Bank Outflow)
  // ==================================================================

  async createSupplierPayment(context: TenantContext, dto: CreateSupplierPaymentRequest) {
    this.enforcePurchasingScope(context, {
      legalEntityId: dto.legalEntityId,
    });
    return await this.documentNumbering.withAllocatedNumber(
      context,
      {
        legalEntityId: dto.legalEntityId,
        documentType: 'PAYMENT',
        sourceType: 'supplier_payments',
      },
      async (allocatedPaymentNumber) => {
        return await this.dbService.withTenantContext(context, async (tx) => {
          const paymentAmt = parseFloat(dto.amount);
      if (paymentAmt <= 0) {
        throw new BadRequestException('Payment amount must be greater than zero');
      }

      // 2. Validate AP Balance and guard against overpayment (with row lock)
      const [bal] = await tx
        .select()
        .from(supplierBalances)
        .where(
          and(
            eq(supplierBalances.tenantId, context.tenantId),
            eq(supplierBalances.legalEntityId, dto.legalEntityId),
            eq(supplierBalances.supplierId, dto.supplierId)
          )
        )
        .for('update')
        .limit(1);

      if (bal) {
        const curBal = parseFloat(bal.currentBalance);
        if (paymentAmt > curBal + 0.0001) {
          throw new BadRequestException(
            `Payment amount (${paymentAmt.toFixed(2)}) exceeds outstanding supplier balance (${curBal.toFixed(2)})`
          );
        }
      }

      // 3. If linked to an invoice, lock and validate remaining invoice amount
      let targetInvoice: any = null;
      if (dto.invoiceId) {
        const [inv] = await tx
          .select()
          .from(supplierInvoices)
          .where(
            and(
              eq(supplierInvoices.tenantId, context.tenantId),
              eq(supplierInvoices.id, dto.invoiceId)
            )
          )
          .for('update')
          .limit(1);

        if (!inv) {
          throw new NotFoundException(`Supplier invoice '${dto.invoiceId}' not found`);
        }

        if (inv) {
          targetInvoice = inv;
          const prevPaid = parseFloat(inv.paidAmount || '0');
          const invGrandTotal = parseFloat(inv.grandTotal);
          const remainingDue = invGrandTotal - prevPaid;
          if (paymentAmt > remainingDue + 0.0001) {
            throw new BadRequestException(
              `Payment amount (${paymentAmt.toFixed(2)}) exceeds remaining unpaid invoice amount (${remainingDue.toFixed(2)})`
            );
          }
        }
      }

      // 4. Insert payment record
      const [payment] = await tx
        .insert(supplierPayments)
        .values({
          tenantId: context.tenantId,
          legalEntityId: dto.legalEntityId,
          supplierId: dto.supplierId,
          invoiceId: dto.invoiceId || null,
          paymentNumber: allocatedPaymentNumber,
          amount: dto.amount,
          paymentMethod: dto.paymentMethod,
          referenceNumber: dto.referenceNumber || null,
          notes: dto.notes || null,
          paidBy: context.userId,
        })
        .returning();

      if (!payment) throw new Error('Failed to record supplier payment');

      // 5. Atomically update Supplier AP Balance
      if (bal) {
        const curBal = parseFloat(bal.currentBalance);
        const curPaid = parseFloat(bal.totalPaid);

        const newBal = Math.max(0, curBal - paymentAmt).toFixed(4);
        const newPaid = (curPaid + paymentAmt).toFixed(4);

        await tx
          .update(supplierBalances)
          .set({
            currentBalance: newBal,
            totalPaid: newPaid,
            updatedAt: new Date(),
          })
          .where(eq(supplierBalances.id, bal.id));
      }

      // 6. If linked to an invoice, update paidAmount and status
      if (targetInvoice) {
        const prevPaid = parseFloat(targetInvoice.paidAmount || '0');
        const totalPaidForInv = prevPaid + paymentAmt;
        const invGrandTotal = parseFloat(targetInvoice.grandTotal);
        const newStatus =
          totalPaidForInv >= invGrandTotal - 0.0001
            ? SupplierInvoiceStatus.PAID
            : SupplierInvoiceStatus.PARTIALLY_PAID;

        await tx
          .update(supplierInvoices)
          .set({
            paidAmount: totalPaidForInv.toFixed(4),
            status: newStatus,
          })
          .where(eq(supplierInvoices.id, targetInvoice.id));
      }

      // 6b. Sync authoritative AP subledger (ap_invoices + partner_balances)
      const [payBp] = await tx
        .select({ id: businessPartners.id })
        .from(businessPartners)
        .where(
          and(
            eq(businessPartners.tenantId, context.tenantId),
            eq(businessPartners.legacySupplierId, dto.supplierId)
          )
        )
        .limit(1);

      if (payBp) {
        const payCurr = targetInvoice?.currency || 'SAR';
        const [pb] = await tx
          .select()
          .from(partnerBalances)
          .where(
            and(
              eq(partnerBalances.tenantId, context.tenantId),
              eq(partnerBalances.legalEntityId, dto.legalEntityId),
              eq(partnerBalances.partnerId, payBp.id),
              eq(partnerBalances.currency, payCurr)
            )
          )
          .for('update')
          .limit(1);
        if (pb) {
          await tx
            .update(partnerBalances)
            .set({
              vendorBalance: Math.max(0, parseFloat(pb.vendorBalance) - paymentAmt).toFixed(4),
              lastTransactionAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(partnerBalances.id, pb.id));
        }

        if (targetInvoice) {
          const [linkedApInv] = await tx
            .select()
            .from(apInvoices)
            .where(
              and(
                eq(apInvoices.tenantId, context.tenantId),
                eq(apInvoices.legacySupplierInvoiceId, targetInvoice.id)
              )
            )
            .for('update')
            .limit(1);
          if (linkedApInv) {
            const newApPaid = parseFloat(linkedApInv.paidAmount || '0') + paymentAmt;
            const newApRem = Math.max(0, parseFloat(linkedApInv.grandTotal) - newApPaid);
            await tx
              .update(apInvoices)
              .set({
                paidAmount: newApPaid.toFixed(4),
                remainingAmount: newApRem.toFixed(4),
                status: newApRem <= 0.0001 ? 'PAID' : 'PARTIALLY_PAID',
              })
              .where(eq(apInvoices.id, linkedApInv.id));
          }
        }
      }

      // 7. Post Supplier Payment Journal Entry via PostingEngine (Dr Accounts Payable, Cr Cash/Bank)
      const cashOrBankKey =
        dto.paymentMethod === 'CASH'
          ? DefaultAccountMappingKey.CASH_VAULT
          : DefaultAccountMappingKey.BANK;

      await this.postingEngineService.postEntry(
        context,
        {
          legalEntityId: dto.legalEntityId,
          journalNumber: `JV-PMT-${allocatedPaymentNumber}`,
          journalType: JournalType.GENERAL,
          sourceType: 'supplier_payment',
          sourceId: payment.id,
          description: `Supplier Payment ${allocatedPaymentNumber}`,
          lines: [
            {
              mappingKey: DefaultAccountMappingKey.ACCOUNTS_PAYABLE,
              partnerId: payBp?.id ?? null,
              partnerRole: 'VENDOR',
              subledgerDocumentType: 'SUPPLIER_PAYMENT',
              subledgerDocumentId: payment.id,
              debit: paymentAmt.toFixed(4),
              credit: '0.0000',
              currency: 'SAR',
              description: `AP Settlement to Supplier ${dto.supplierId}`,
            },
            {
              mappingKey: cashOrBankKey,
              debit: '0.0000',
              credit: paymentAmt.toFixed(4),
              currency: 'SAR',
              description: `Cash/Bank Disbursement for Payment ${allocatedPaymentNumber}`,
            },
          ],
        },
        tx
      );

      // 8. Audit Log
      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'SUPPLIER_PAYMENT_RECORDED',
          entityType: 'supplier_payment',
          entityId: payment.id,
          afterState: payment,
        },
        tx
      );

      return payment;
        });
      }
    );
  }

  async cancelSupplierPayment(
    context: TenantContext,
    paymentId: string,
    reason: string
  ) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const [payment] = await tx
        .select()
        .from(supplierPayments)
        .where(
          and(
            eq(supplierPayments.tenantId, context.tenantId),
            eq(supplierPayments.id, paymentId)
          )
        )
        .for('update')
        .limit(1);

      if (!payment) {
        throw new NotFoundException(`Supplier payment '${paymentId}' not found`);
      }

      // Financial Integrity Checks: Prevent double cancellation & reject already reconciled payments
      if (payment.notes && payment.notes.includes('[CANCELLED')) {
        throw new BadRequestException(`Supplier payment '${payment.paymentNumber}' has already been cancelled`);
      }

      if (
        payment.notes &&
        (payment.notes.includes('[BANK_RECONCILED]') || payment.notes.includes('[CLEARED]'))
      ) {
        throw new BadRequestException(
          `Cannot cancel supplier payment '${payment.paymentNumber}': payment has already been cleared or reconciled in bank statements. Please reverse bank reconciliation before voiding payment.`
        );
      }

      const paymentAmt = parseFloat(payment.amount);

      // Revert Supplier AP Balance
      const [bal] = await tx
        .select()
        .from(supplierBalances)
        .where(
          and(
            eq(supplierBalances.tenantId, context.tenantId),
            eq(supplierBalances.legalEntityId, payment.legalEntityId),
            eq(supplierBalances.supplierId, payment.supplierId)
          )
        )
        .limit(1);

      if (bal) {
        const curBal = parseFloat(bal.currentBalance);
        const curPaid = parseFloat(bal.totalPaid);

        await tx
          .update(supplierBalances)
          .set({
            currentBalance: (curBal + paymentAmt).toFixed(4),
            totalPaid: Math.max(0, curPaid - paymentAmt).toFixed(4),
            updatedAt: new Date(),
          })
          .where(eq(supplierBalances.id, bal.id));
      }

      // Revert Invoice paidAmount and status
      if (payment.invoiceId) {
        const [inv] = await tx
          .select()
          .from(supplierInvoices)
          .where(eq(supplierInvoices.id, payment.invoiceId))
          .limit(1);

        if (inv) {
          const curInvPaid = parseFloat(inv.paidAmount || '0');
          const newInvPaid = Math.max(0, curInvPaid - paymentAmt);
          const newStatus =
            newInvPaid <= 0
              ? SupplierInvoiceStatus.APPROVED
              : SupplierInvoiceStatus.PARTIALLY_PAID;

          await tx
            .update(supplierInvoices)
            .set({
              paidAmount: newInvPaid.toFixed(4),
              status: newStatus,
            })
            .where(eq(supplierInvoices.id, inv.id));
        }
      }

      // Revert authoritative partner_balances + ap_invoices atomically
      const [cancelBp] = await tx
        .select({ id: businessPartners.id })
        .from(businessPartners)
        .where(
          and(
            eq(businessPartners.tenantId, context.tenantId),
            eq(businessPartners.legacySupplierId, payment.supplierId)
          )
        )
        .limit(1);

      let cancelCurr = 'SAR';
      if (payment.invoiceId) {
        const [linkedApInv] = await tx
          .select()
          .from(apInvoices)
          .where(
            and(
              eq(apInvoices.tenantId, context.tenantId),
              eq(apInvoices.legacySupplierInvoiceId, payment.invoiceId)
            )
          )
          .for('update')
          .limit(1);

        if (linkedApInv) {
          cancelCurr = linkedApInv.currency || 'SAR';
          const newApPaid = Math.max(0, parseFloat(linkedApInv.paidAmount || '0') - paymentAmt);
          const newApRem = Math.max(0, parseFloat(linkedApInv.grandTotal) - newApPaid);
          await tx
            .update(apInvoices)
            .set({
              paidAmount: newApPaid.toFixed(4),
              remainingAmount: newApRem.toFixed(4),
              status: newApPaid <= 0.0001 ? 'POSTED' : 'PARTIALLY_PAID',
            })
            .where(eq(apInvoices.id, linkedApInv.id));
        }
      }

      if (cancelBp) {
        const [cancelPb] = await tx
          .select()
          .from(partnerBalances)
          .where(
            and(
              eq(partnerBalances.tenantId, context.tenantId),
              eq(partnerBalances.legalEntityId, payment.legalEntityId),
              eq(partnerBalances.partnerId, cancelBp.id),
              eq(partnerBalances.currency, cancelCurr)
            )
          )
          .for('update')
          .limit(1);

        if (cancelPb) {
          await tx
            .update(partnerBalances)
            .set({
              vendorBalance: (parseFloat(cancelPb.vendorBalance) + paymentAmt).toFixed(4),
              lastTransactionAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(partnerBalances.id, cancelPb.id));
        }
      }

      // Reversal Journal Entry via PostingEngine
      const cashOrBankKey =
        payment.paymentMethod === 'CASH'
          ? DefaultAccountMappingKey.CASH_VAULT
          : DefaultAccountMappingKey.BANK;

      await this.postingEngineService.postEntry(
        context,
        {
          legalEntityId: payment.legalEntityId,
          journalNumber: `JV-REV-PMT-${payment.paymentNumber}`,
          journalType: JournalType.GENERAL,
          sourceType: 'supplier_payment_cancellation',
          sourceId: payment.id,
          description: `Payment Cancellation Reversal ${payment.paymentNumber}`,
          lines: [
            {
              mappingKey: cashOrBankKey,
              debit: paymentAmt.toFixed(4),
              credit: '0.0000',
              currency: cancelCurr,
              description: `Payment Cancellation Reversal ${payment.paymentNumber}`,
            },
            {
              mappingKey: DefaultAccountMappingKey.ACCOUNTS_PAYABLE,
              partnerId: cancelBp?.id ?? null,
              partnerRole: 'VENDOR',
              subledgerDocumentType: 'SUPPLIER_PAYMENT_CANCELLATION',
              subledgerDocumentId: payment.id,
              debit: '0.0000',
              credit: paymentAmt.toFixed(4),
              currency: cancelCurr,
              description: `AP Liability Restitution for ${payment.paymentNumber}`,
            },
          ],
        },
        tx
      );

      // Mark payment notes with cancellation reason
      const [updatedPayment] = await tx
        .update(supplierPayments)
        .set({
          notes: `[CANCELLED: ${reason}] ${payment.notes || ''}`.trim(),
        })
        .where(eq(supplierPayments.id, payment.id))
        .returning();

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'SUPPLIER_PAYMENT_CANCELLED',
          entityType: 'supplier_payment',
          entityId: payment.id,
          afterState: { updatedPayment, reason },
        },
        tx
      );

      return updatedPayment;
    });
  }
}
