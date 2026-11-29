import {
  Injectable,
  ForbiddenException,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { AuditService } from '../../modules/audit/audit.service';
import { TenantContext } from '@restaurant-cloud/domain-kernel';
import {
  orderLines,
  inventoryMovements,
  categories,
  items,
  unitsOfMeasure,
  uomConversions,
  branches,
  warehouses,
  salesOrders,
} from '@restaurant-cloud/database';
import { eq, and, sql } from 'drizzle-orm';

export interface UserScopeRecord {
  id: string;
  membershipId: string;
  scopeType: 'GLOBAL' | 'TENANT' | 'LEGAL_ENTITY' | 'BRANCH' | 'WAREHOUSE' | string;
  scopeId?: string | null;
  scopeEntityId?: string | null;
  accessMode?: 'ALLOW' | 'DENY' | string | null;
}

export type StandardOperationAction =
  | 'view'
  | 'create'
  | 'update'
  | 'delete'
  | 'archive'
  | 'restore'
  | 'upload'
  | 'replace'
  | 'export'
  | 'change_price'
  | 'change_cost'
  | 'approve'
  | 'cancel';

@Injectable()
export class OperationsFrameworkService {
  constructor(
    private readonly dbService: DatabaseService,
    private readonly auditService: AuditService
  ) {}

  /**
   * Verify User Scoping (Global / Legal Entity / Branch / Warehouse) — Fail-Closed (Phase 5.2)
   * Rules:
   * 1. Explicit DENY records ALWAYS override ALLOW records.
   * 2. Absence of scope NEVER grants accidental access.
   * 3. A BRANCH scope NEVER grants access to company/legal-entity-only operations (no `|| s.scopeType === 'BRANCH'` bypass).
   * 4. When both legalEntityId and branchId are passed, a user with matching LEGAL_ENTITY or matching BRANCH scope
   *    is allowed (callers validating hierarchy should also use `verifyEntityHierarchyScope` / `verifyWarehouseScope`).
   * 5. Empty target fails closed for non-GLOBAL/TENANT users.
   */
  verifyScope(
    context: TenantContext,
    userScopes: UserScopeRecord[] | undefined,
    target: { legalEntityId?: string; branchId?: string; warehouseId?: string }
  ): void {
    // 1. Superadmin wildcard bypass
    if (context.scopes && context.scopes.includes('*')) {
      return;
    }

    // 2. Strict empty check: empty scopes array cannot access scoped resources
    if (!userScopes || userScopes.length === 0) {
      throw new ForbiddenException(
        'المستخدم ليس لديه نطاق صلاحيات محدد في هذا المستأجر. يرجى مراجعة مدير النظام لتعيين فرع أو شركة.'
      );
    }

    const getTargetScopeId = (s: UserScopeRecord) => s.scopeEntityId || s.scopeId;
    const denyScopes = userScopes.filter((s) => (s.accessMode ?? 'ALLOW').toUpperCase() === 'DENY');
    const allowScopes = userScopes.filter((s) => (s.accessMode ?? 'ALLOW').toUpperCase() !== 'DENY');

    // 3. Explicit DENY evaluation (fail-closed: DENY always wins)
    if (denyScopes.length > 0) {
      const deniedGlobal = denyScopes.some(
        (s) => s.scopeType === 'GLOBAL' || s.scopeType === 'TENANT'
      );
      if (deniedGlobal) {
        throw new ForbiddenException('تم حظر الوصول على مستوى المستأجر بموجب سياسة النطاق (DENY).');
      }
      if (
        target.legalEntityId &&
        denyScopes.some((s) => s.scopeType === 'LEGAL_ENTITY' && getTargetScopeId(s) === target.legalEntityId)
      ) {
        throw new ForbiddenException(
          `تم حظر الوصول للشركة القانونية (${target.legalEntityId}) بموجب سياسة النطاق (DENY).`
        );
      }
      if (
        target.branchId &&
        denyScopes.some((s) => s.scopeType === 'BRANCH' && getTargetScopeId(s) === target.branchId)
      ) {
        throw new ForbiddenException(
          `تم حظر الوصول للفرع (${target.branchId}) بموجب سياسة النطاق (DENY).`
        );
      }
      if (
        target.warehouseId &&
        denyScopes.some((s) => s.scopeType === 'WAREHOUSE' && getTargetScopeId(s) === target.warehouseId)
      ) {
        throw new ForbiddenException(
          `تم حظر الوصول للمستودع (${target.warehouseId}) بموجب سياسة النطاق (DENY).`
        );
      }
    }

    // 4. Global / Tenant ALLOW scope grants all branches & entities within this tenant
    const hasGlobal = allowScopes.some(
      (s) => s.scopeType === 'GLOBAL' || s.scopeType === 'TENANT'
    );
    if (hasGlobal) {
      return;
    }

    // 5. Fail closed when target specifies no resource boundary at all
    if (!target.legalEntityId && !target.branchId && !target.warehouseId) {
      throw new ForbiddenException(
        'هذه العملية تتطلب صلاحية على مستوى المستأجر (TENANT) أو تحديد نطاق الشركة/الفرع.'
      );
    }

    const hasEntityAllow =
      !!target.legalEntityId &&
      allowScopes.some(
        (s) => s.scopeType === 'LEGAL_ENTITY' && getTargetScopeId(s) === target.legalEntityId
      );
    const hasBranchAllow =
      !!target.branchId &&
      allowScopes.some(
        (s) => s.scopeType === 'BRANCH' && getTargetScopeId(s) === target.branchId
      );
    const hasWarehouseAllow =
      !!target.warehouseId &&
      allowScopes.some(
        (s) => s.scopeType === 'WAREHOUSE' && getTargetScopeId(s) === target.warehouseId
      );

    // 6. Warehouse-targeted check
    if (target.warehouseId) {
      if (hasWarehouseAllow || hasBranchAllow || hasEntityAllow) {
        return;
      }
      throw new ForbiddenException(
        `العملية خارج نطاق المستودع المصرح لك بالوصول إليه (${target.warehouseId}).`
      );
    }

    // 7. Branch-targeted check (authorized by matching BRANCH scope OR matching LEGAL_ENTITY scope)
    if (target.branchId) {
      if (hasBranchAllow || hasEntityAllow) {
        return;
      }
      throw new ForbiddenException(
        `العملية خارج نطاق الفرع المصرح لك بالوصول إليه (${target.branchId}).`
      );
    }

    // 8. Legal-Entity-only check (strictly requires matching LEGAL_ENTITY scope — BRANCH scope NEVER bypasses)
    if (target.legalEntityId) {
      if (!hasEntityAllow) {
        throw new ForbiddenException(
          `العملية خارج نطاق الشركة القانونية المصرح لك بالوصول إليها (${target.legalEntityId}).`
        );
      }
    }
  }

  /**
   * Verifies DB hierarchy ownership (branch belongs to legalEntity, warehouse belongs to legalEntity/branch)
   * AND enforces fail-closed user scope authorization.
   */
  async verifyWarehouseScope(
    tx: any,
    context: TenantContext,
    warehouseId: string,
    expectedLegalEntityId?: string
  ): Promise<{ id: string; legalEntityId: string | null; branchId: string | null }> {
    const [wh] = await tx
      .select({
        id: warehouses.id,
        legalEntityId: warehouses.legalEntityId,
        branchId: warehouses.branchId,
      })
      .from(warehouses)
      .where(and(eq(warehouses.tenantId, context.tenantId), eq(warehouses.id, warehouseId)))
      .limit(1);

    if (!wh) {
      throw new NotFoundException(`المستودع غير موجود أو خارج نطاق المستأجر (${warehouseId}).`);
    }

    if (expectedLegalEntityId && wh.legalEntityId && wh.legalEntityId !== expectedLegalEntityId) {
      throw new ForbiddenException(
        `المستودع (${warehouseId}) لا يتبع الشركة القانونية المحددة (${expectedLegalEntityId}).`
      );
    }

    this.verifyScope(context, context.userScopes as UserScopeRecord[] | undefined, {
      legalEntityId: wh.legalEntityId ?? expectedLegalEntityId ?? undefined,
      branchId: wh.branchId ?? undefined,
      warehouseId: wh.id,
    });

    return wh;
  }

  /**
   * Verifies that a branch belongs to the specified legalEntityId within the current tenant
   * AND enforces fail-closed user scope authorization.
   */
  async verifyBranchEntityScope(
    tx: any,
    context: TenantContext,
    legalEntityId: string,
    branchId?: string | null
  ): Promise<void> {
    if (branchId) {
      const [br] = await tx
        .select({ id: branches.id, legalEntityId: branches.legalEntityId })
        .from(branches)
        .where(and(eq(branches.tenantId, context.tenantId), eq(branches.id, branchId)))
        .limit(1);

      if (!br) {
        throw new NotFoundException(`الفرع غير موجود أو خارج نطاق المستأجر (${branchId}).`);
      }
      if (br.legalEntityId !== legalEntityId) {
        throw new ForbiddenException(
          `الفرع (${branchId}) لا يتبع الشركة القانونية المحددة (${legalEntityId}).`
        );
      }
    }

    this.verifyScope(context, context.userScopes as UserScopeRecord[] | undefined, {
      legalEntityId,
      branchId: branchId ?? undefined,
    });
  }

  /**
   * Universal Reference Integrity Verifier
   * Blocks physical deletion if the entity is referenced in historical documents across any sector.
   */
  async assertCanDelete(
    context: TenantContext,
    entityType: string,
    entityId: string
  ): Promise<void> {
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID_RE.test(entityId)) {
      throw new BadRequestException('Invalid entityId format: UUID required');
    }

    await this.dbService.withTenantContext(context, async (tx) => {
      let referenceCount = 0;
      let referenceDescription = '';

      switch (entityType.toLowerCase()) {
        case 'item': {
          // Check sales order lines
          const [salesUsage] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(orderLines)
            .where(eq(orderLines.itemId, entityId));

          referenceCount += salesUsage?.count ?? 0;

          // Check inventory movements
          const [invUsage] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(inventoryMovements)
            .where(
              and(
                eq(inventoryMovements.tenantId, context.tenantId),
                eq(inventoryMovements.itemId, entityId)
              )
            );

          referenceCount += invUsage?.count ?? 0;

          // Dynamic check for other sectors if tables exist
          const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
          const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;
          if (!UUID_RE.test(entityId)) {
            throw new BadRequestException('Invalid entityId format');
          }

          const dynamicCheck = async (tableName: string, colName: string) => {
            if (!IDENTIFIER_RE.test(tableName) || !IDENTIFIER_RE.test(colName)) {
              throw new BadRequestException('Invalid table or column identifier');
            }
            try {
              const res = await tx.execute(
                sql`SELECT count(*)::int as count FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ${tableName}`
              );
              if (res[0] && (res[0] as any).count > 0) {
                const countRes = await tx.execute(
                  sql`SELECT count(*)::int as count FROM ${sql.identifier(tableName)} WHERE ${sql.identifier(colName)} = ${entityId}`
                );
                return (countRes[0] as any)?.count ?? 0;
              }
            } catch {
              return 0;
            }
            return 0;
          };

          referenceCount += await dynamicCheck('purchase_order_lines', 'item_id');
          referenceCount += await dynamicCheck('goods_receipt_lines', 'item_id');
          referenceCount += await dynamicCheck('stock_transfer_lines', 'item_id');
          referenceCount += await dynamicCheck('stock_adjustment_lines', 'item_id');
          referenceCount += await dynamicCheck('recipes', 'output_item_id');
          referenceCount += await dynamicCheck('recipe_ingredients', 'ingredient_item_id');

          referenceDescription = 'حركات بيع أو مشتريات أو مخزون أو وصفات تصنيع';
          break;
        }

        case 'category': {
          // Child categories check
          const [childCount] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(categories)
            .where(
              and(
                eq(categories.tenantId, context.tenantId),
                eq(categories.parentId, entityId)
              )
            );

          // Items assigned check
          const [itemCount] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(items)
            .where(
              and(
                eq(items.tenantId, context.tenantId),
                eq(items.categoryId, entityId)
              )
            );

          referenceCount = (childCount?.count ?? 0) + (itemCount?.count ?? 0);
          referenceDescription = 'تصنيفات فرعية أو أصناف تابعة له';
          break;
        }

        case 'uom': {
          // Items using this UoM
          const [itemUsage] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(items)
            .where(
              and(
                eq(items.tenantId, context.tenantId),
                eq(items.baseUomId, entityId)
              )
            );

          // Conversions using this UoM
          const [convUsage] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(uomConversions)
            .where(
              and(
                eq(uomConversions.tenantId, context.tenantId),
                sql`${uomConversions.fromUomId} = ${entityId} OR ${uomConversions.toUomId} = ${entityId}`
              )
            );

          referenceCount = (itemUsage?.count ?? 0) + (convUsage?.count ?? 0);
          referenceDescription = 'أصناف أو معادلات تحويل وحدات قياس';
          break;
        }

        case 'branch': {
          const [whCount] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(warehouses)
            .where(
              and(
                eq(warehouses.tenantId, context.tenantId),
                eq(warehouses.branchId, entityId)
              )
            );

          const [salesCount] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(salesOrders)
            .where(
              and(
                eq(salesOrders.tenantId, context.tenantId),
                eq(salesOrders.branchId, entityId)
              )
            );

          referenceCount = (whCount?.count ?? 0) + (salesCount?.count ?? 0);
          referenceDescription = 'مستودعات أو مبيعات مرتبطة بالفرع';
          break;
        }
      }

      if (referenceCount > 0) {
        const entityLabel =
          entityType.toLowerCase() === 'item'
            ? 'الصنف'
            : entityType.toLowerCase() === 'category'
            ? 'التصنيف'
            : `هذا السجل (${entityType})`;

        throw new BadRequestException(
          `لا يمكن حذف ${entityLabel} لوجود ${referenceCount} معاملة وسجل تاريخي مرتبط به (${referenceDescription}). يُرجى أرشفة الصنف بدلاً من الحذف لحماية سلامة القيود والبيانات المالية والتشغيلية.`
        );
      }
    });
  }

  /**
   * Enforce Document Locking & Historical Immutability
   */
  assertDocumentNotLocked(entityType: string, status: string, action: string = 'update'): void {
    const lockedStatuses = new Set(['POSTED', 'COMPLETED', 'CLOSED', 'ARCHIVED', 'CANCELLED']);
    if (lockedStatuses.has(status.toUpperCase())) {
      throw new BadRequestException(
        `لا يمكن تنفيذ إجراء '${action}' على مستند '${entityType}' في حالة '${status}'. المستندات المرحلة والنهائية محمية وغير قابلة للتعديل أو الحذف لضمان سلامة السجلات المالية التاريخية.`
      );
    }
  }
}
