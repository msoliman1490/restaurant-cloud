import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import {
  ALLOW_BILLING_ACCESS_KEY,
  ALLOW_EXPIRED_READ_ONLY_KEY,
} from '../decorators/subscription-access.decorator';
import { DatabaseService } from '../../database/database.service';
import { TenantContextService } from '../context/tenant-context.service';
import { CryptoUtil } from '../../modules/iam/crypto.util';
import {
  users,
  userMemberships,
  tenants,
  tenantSubscriptions,
  membershipScopes,
  roles,
  permissions,
  rolePermissions,
} from '@restaurant-cloud/database';
import { eq, and } from 'drizzle-orm';
import { TenantStatus, TenantContext } from '@restaurant-cloud/domain-kernel';

const TENANT_CACHE_TTL_MS = 30_000;
const TENANT_CACHE_MAX_ENTRIES = 10_000;

export interface SubscriptionSnapshot {
  status: string;
  trialEndsAt: Date | string | null;
  graceEndsAt: Date | string | null;
}

export interface LifecycleAccessOptions {
  method?: string;
  allowBillingAccess?: boolean;
  allowExpiredReadOnly?: boolean;
  now?: Date;
}

/**
 * Authoritative Server-Side Tenant Subscription Lifecycle Enforcement (Phase 12 Amendment).
 * Evaluates effective lifecycle state (TRIAL expiration, GRACE_PERIOD expiration, PAST_DUE,
 * SUSPENDED, CANCELLED, EXPIRED, ARCHIVED) and honors @AllowBillingAccess() and
 * @AllowExpiredReadOnly() (GET/HEAD only) escape hatches without ever deleting tenant data.
 */
export function assertSubscriptionLifecycleAccess(
  tenantStatus: string | undefined,
  subscription: SubscriptionSnapshot | null | undefined,
  options: LifecycleAccessOptions
): void {
  const now = options.now ?? new Date();
  const method = (options.method || 'GET').toUpperCase();
  const isReadOnlyMethod = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  const allowBilling = options.allowBillingAccess === true;
  const allowExpiredRead = options.allowExpiredReadOnly === true && isReadOnlyMethod;

  if (!tenantStatus) {
    throw new ForbiddenException({
      code: 'TENANT_NOT_FOUND',
      message: 'Tenant is not active. Current status: NOT_FOUND',
    });
  }

  const normalizedTenantStatus = tenantStatus.toUpperCase();
  const normalizedSubStatus = subscription?.status ? subscription.status.toUpperCase() : null;

  // Determine effective lifecycle state
  let effectiveState = normalizedSubStatus ?? normalizedTenantStatus;

  if (normalizedTenantStatus === 'ARCHIVED') {
    effectiveState = 'ARCHIVED';
  } else if (normalizedTenantStatus === 'SUSPENDED') {
    effectiveState = 'SUSPENDED';
  } else if (normalizedTenantStatus === 'CANCELLED') {
    effectiveState = 'CANCELLED';
  } else if (
    effectiveState === 'TRIAL' &&
    subscription?.trialEndsAt &&
    new Date(subscription.trialEndsAt).getTime() <= now.getTime()
  ) {
    effectiveState = 'EXPIRED';
  } else if (
    effectiveState === 'GRACE_PERIOD' &&
    subscription?.graceEndsAt &&
    new Date(subscription.graceEndsAt).getTime() <= now.getTime()
  ) {
    effectiveState = 'PAST_DUE';
  }

  if (
    effectiveState === 'ACTIVE' ||
    effectiveState === 'REACTIVATED' ||
    effectiveState === 'TRIAL' ||
    effectiveState === 'GRACE_PERIOD'
  ) {
    return;
  }

  if (effectiveState === 'PAST_DUE') {
    if (allowBilling || isReadOnlyMethod) {
      return;
    }
    throw new ForbiddenException({
      code: 'SUBSCRIPTION_PAST_DUE',
      message:
        'الاشتراك متأخر السداد (PAST_DUE). يُسمح بالقراءة وإدارة الفوترة فقط حتى سداد الفاتورة المستحقة.',
    });
  }

  if (effectiveState === 'EXPIRED' || effectiveState === 'CANCELLED') {
    if (allowBilling || allowExpiredRead) {
      return;
    }
    throw new ForbiddenException({
      code: effectiveState === 'EXPIRED' ? 'SUBSCRIPTION_EXPIRED' : 'SUBSCRIPTION_CANCELLED',
      message:
        effectiveState === 'EXPIRED'
          ? 'انتهت الفترة التجريبية أو الاشتراك. يرجى تجديد الباقة من صفحة الفوترة لاستئناف العمليات.'
          : 'تم إلغاء اشتراك المنشأة. يُسمح بالوصول للفوترة والتصدير النظامي للقراءة فقط.',
    });
  }

  if (effectiveState === 'SUSPENDED') {
    if (allowBilling) {
      return;
    }
    throw new ForbiddenException({
      code: 'TENANT_SUSPENDED',
      message: 'Tenant is not active. Current status: SUSPENDED',
    });
  }

  if (effectiveState === 'ARCHIVED') {
    if (allowExpiredRead) {
      return;
    }
    throw new ForbiddenException({
      code: 'TENANT_ARCHIVED',
      message: 'المنشأة مؤرشفة (ARCHIVED). يُسمح بالتصدير النظامي للقراءة فقط.',
    });
  }

  throw new ForbiddenException({
    code: 'TENANT_INACTIVE',
    message: `Tenant is not active. Current status: ${effectiveState}`,
  });
}

interface CachedTenantAuth {
  tenantContext: TenantContext;
  userScopes: unknown[];
  tenantStatus: string;
  subscription: SubscriptionSnapshot | null;
  expiresAt: number;
}

const tenantAuthCache = new Map<string, CachedTenantAuth>();

function isCacheBypassed(): boolean {
  return process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
}

/**
 * Explicitly invalidates cached tenant/user authorization context.
 * - If both tenantId and userId are provided, invalidates that specific entry.
 * - If only tenantId is provided, invalidates all cached entries for that tenant.
 * - If neither is provided, clears the entire cache.
 */
export function invalidateTenantCache(tenantId?: string, userId?: string): void {
  if (!tenantId) {
    tenantAuthCache.clear();
    return;
  }
  if (userId) {
    tenantAuthCache.delete(`${tenantId}:${userId}`);
    return;
  }
  const prefix = `${tenantId}:`;
  for (const key of tenantAuthCache.keys()) {
    if (key.startsWith(prefix)) {
      tenantAuthCache.delete(key);
    }
  }
}

@Injectable()
export class TenantContextGuard implements CanActivate {
  constructor(
    private readonly dbService: DatabaseService,
    private readonly contextService: TenantContextService,
    private readonly reflector: Reflector
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic === true) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    if (request.tenantContext && request.userScopes) {
      return true;
    }
    const authHeader = request.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Authentication token missing');
    }

    const token = authHeader.substring(7);
    const tokenPayload = CryptoUtil.verifyToken<{
      userId: string;
      tenantId: string;
    }>(token);

    if (!tokenPayload) {
      throw new UnauthorizedException('Invalid or expired authentication token');
    }

    const allowBillingAccess = this.reflector.getAllAndOverride<boolean>(
      ALLOW_BILLING_ACCESS_KEY,
      [context.getHandler(), context.getClass()]
    );
    const allowExpiredReadOnly = this.reflector.getAllAndOverride<boolean>(
      ALLOW_EXPIRED_READ_ONLY_KEY,
      [context.getHandler(), context.getClass()]
    );
    const lifecycleOptions: LifecycleAccessOptions = {
      method: request.method,
      allowBillingAccess: Boolean(allowBillingAccess),
      allowExpiredReadOnly: Boolean(allowExpiredReadOnly),
    };

    const { userId, tenantId } = tokenPayload;
    const cacheKey = `${tenantId}:${userId}`;
    const bypassCache = isCacheBypassed();

    if (!bypassCache) {
      const cached = tenantAuthCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        assertSubscriptionLifecycleAccess(
          cached.tenantStatus,
          cached.subscription,
          lifecycleOptions
        );
        request.tenantContext = cached.tenantContext;
        request.userScopes = cached.userScopes;
        return true;
      }
      if (cached) {
        tenantAuthCache.delete(cacheKey);
      }
    }

    // Live Re-validation inside Tenant RLS Context (mandatory for non-superuser rc_app_user with FORCE RLS on tenants/user_memberships/membership_scopes)
    const { scopes, permissionCodes, tenantStatus, subscription } = await this.dbService.withTenantContext(
      { tenantId, userId, scopes: [] },
      async (tx) => {
        // 1-4. Verify Tenant Status, Subscription Lifecycle, User Status, and Active Membership in parallel
        const [[tenant], [sub], [user], [membership]] = await Promise.all([
          tx.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1),
          tx
            .select({
              status: tenantSubscriptions.status,
              trialEndsAt: tenantSubscriptions.trialEndsAt,
              gracePeriodEndsAt: tenantSubscriptions.gracePeriodEndsAt,
            })
            .from(tenantSubscriptions)
            .where(eq(tenantSubscriptions.tenantId, tenantId))
            .limit(1),
          tx.select().from(users).where(eq(users.id, userId)).limit(1),
          tx
            .select()
            .from(userMemberships)
            .where(
              and(
                eq(userMemberships.tenantId, tenantId),
                eq(userMemberships.userId, userId),
                eq(userMemberships.status, 'ACTIVE')
              )
            )
            .limit(1),
        ]);

        const subSnapshot: SubscriptionSnapshot | null = sub
          ? {
              status: sub.status,
              trialEndsAt: sub.trialEndsAt,
              graceEndsAt: sub.gracePeriodEndsAt,
            }
          : null;

        assertSubscriptionLifecycleAccess(tenant?.status, subSnapshot, lifecycleOptions);

        if (!user || user.status !== 'ACTIVE') {
          throw new ForbiddenException('User account is inactive or suspended');
        }

        if (!membership) {
          throw new ForbiddenException('User is not an active member of this tenant');
        }

        // 5-6. Fetch Active Scopes & Permissions for this Membership
        const [activeScopes, userPermissions] = await Promise.all([
          tx
            .select()
            .from(membershipScopes)
            .where(eq(membershipScopes.membershipId, membership.id)),
          tx
            .select({ code: permissions.code })
            .from(rolePermissions)
            .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
            .where(eq(rolePermissions.roleId, membership.roleId)),
        ]);

        return {
          scopes: activeScopes,
          permissionCodes: userPermissions.map((p) => p.code),
          tenantStatus: tenant!.status,
          subscription: subSnapshot,
        };
      },
    );

    const tenantContext: TenantContext = {
      tenantId,
      userId,
      scopes: permissionCodes,
      userScopes: scopes,
    };

    if (!bypassCache) {
      if (tenantAuthCache.size >= TENANT_CACHE_MAX_ENTRIES) {
        const oldestKey = tenantAuthCache.keys().next().value;
        if (oldestKey) {
          tenantAuthCache.delete(oldestKey);
        }
      }
      tenantAuthCache.set(cacheKey, {
        tenantContext,
        userScopes: scopes,
        tenantStatus,
        subscription,
        expiresAt: Date.now() + TENANT_CACHE_TTL_MS,
      });
    }

    request.tenantContext = tenantContext;
    request.userScopes = scopes;

    return true;
  }
}
