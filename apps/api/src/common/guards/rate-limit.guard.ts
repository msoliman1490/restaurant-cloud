import {
  Injectable,
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
  Logger,
  Optional,
} from '@nestjs/common';
import { CryptoUtil } from '../../modules/iam/crypto.util';
import {
  InMemoryRateLimitStore,
  RateLimitConsumeResult,
  RateLimitStore,
} from '../rate-limit/rate-limit.store';
import { RedisRateLimitStore } from '../rate-limit/redis-rate-limit.store';
import {
  extractTrustedClientIp,
  hashRateLimitIdentifier,
  resolveRateLimitPolicy,
} from '../rate-limit/rate-limit.policy';

/**
 * Centralized Server-Side API Rate Limiting Guard.
 * Enforces risk-based policies (LOGIN, OTP, PASSWORD_RESET, ONBOARDING, EXPENSIVE, UPLOAD, WEBHOOK, GENERAL)
 * using atomic store operations, dual IP + Account keys on auth endpoints, and tenant/user keys on
 * authenticated endpoints to prevent IP-rotation and key-manipulation bypasses.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name);
  private readonly store: RateLimitStore;

  constructor(@Optional() store?: RateLimitStore) {
    if (store) {
      this.store = store;
    } else if (process.env.REDIS_URL?.trim()) {
      const timeoutMs = Number.parseInt(process.env.REDIS_RATE_LIMIT_TIMEOUT_MS || '1500', 10);
      this.store = new RedisRateLimitStore({
        url: process.env.REDIS_URL.trim(),
        timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 1500,
      });
      this.logger.log('RateLimitGuard initialized with distributed RedisRateLimitStore.');
    } else {
      this.store = new InMemoryRateLimitStore();
    }

    if (process.env.RATE_LIMIT_MULTI_INSTANCE === 'true' && !this.store.isDistributed) {
      this.logger.warn(
        'RATE_LIMIT_MULTI_INSTANCE=true is set, but RateLimitGuard is using single-instance InMemoryRateLimitStore. Configure REDIS_URL before running multiple API instances.'
      );
    }
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (
      (process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST)) &&
      process.env.ENABLE_RATE_LIMIT_IN_TEST !== 'true'
    ) {
      return true;
    }

    const http = context.switchToHttp();
    const request = http.getRequest();
    const reply = http.getResponse();

    if (!request) {
      return true;
    }

    const rawUrl: string =
      request.routeOptions?.url ||
      request.routerPath ||
      (typeof request.url === 'string' ? request.url.split('?')[0] : '') ||
      'unknown';

    // Health probes must remain reachable for orchestrator liveness/readiness checks
    if (
      rawUrl === '/health' ||
      rawUrl.startsWith('/health/') ||
      rawUrl === '/api/v1/health' ||
      rawUrl.startsWith('/api/v1/health/')
    ) {
      return true;
    }

    const policy = resolveRateLimitPolicy(rawUrl);

    // Block multi-instance mode on sensitive routes if no distributed store is configured
    if (
      process.env.RATE_LIMIT_MULTI_INSTANCE === 'true' &&
      !this.store.isDistributed &&
      policy.failClosedOnStoreError
    ) {
      throw new ServiceUnavailableException({
        error: 'RATE_LIMIT_STORE_UNAVAILABLE',
        code: 'RATE_LIMIT_STORE_UNAVAILABLE',
        message: 'Distributed rate-limit store is required for multi-instance deployment.',
      });
    }

    const clientIp = extractTrustedClientIp(request);
    const keys = this.buildRateLimitKeys(request, clientIp, policy.category, policy.enforceAccountBucket);

    let strictestResult: RateLimitConsumeResult | null = null;
    try {
      for (const key of keys) {
        const result = await this.store.consume(key, policy.limit, policy.windowMs);
        if (!strictestResult || result.remaining < strictestResult.remaining) {
          strictestResult = result;
        }
        if (!result.allowed) {
          this.setRateLimitHeaders(reply, result);
          throw new HttpException(
            {
              statusCode: HttpStatus.TOO_MANY_REQUESTS,
              error: 'RATE_LIMIT_EXCEEDED',
              errorCode: 'RATE_LIMIT_EXCEEDED',
              message: 'Too many requests. Please try again later.',
              retryAfter: result.retryAfterSeconds,
            },
            HttpStatus.TOO_MANY_REQUESTS
          );
        }
      }
    } catch (err) {
      if (err instanceof HttpException) {
        throw err;
      }
      this.logger.error(
        `Rate limit store failure for category=${policy.category}: ${(err as Error)?.message || 'unknown'}`
      );
      if (policy.failClosedOnStoreError) {
        throw new ServiceUnavailableException({
          error: 'RATE_LIMIT_STORE_UNAVAILABLE',
          code: 'RATE_LIMIT_STORE_UNAVAILABLE',
          message: 'Service temporarily unavailable. Please try again later.',
        });
      }
      return true;
    }

    if (strictestResult) {
      this.setRateLimitHeaders(reply, strictestResult);
    }

    return true;
  }

  private buildRateLimitKeys(
    request: any,
    clientIp: string,
    category: string,
    enforceAccountBucket: boolean
  ): string[] {
    const keys: string[] = [];

    // Prefer verified authenticated identity (Tenant + User) over raw IP to prevent header-spoofing bypasses
    const authIdentity = this.resolveAuthenticatedIdentity(request);
    if (authIdentity && !enforceAccountBucket) {
      keys.push(`auth:${authIdentity.tenantId}:${authIdentity.userId}:${category}`);
      return keys;
    }

    keys.push(`ip:${clientIp}:${category}`);

    // Dual-key protection on sensitive auth routes: also bound by hashed account identifier
    if (enforceAccountBucket) {
      const rawIdentifier =
        typeof request.body?.email === 'string' && request.body.email.trim().length > 0
          ? request.body.email
          : typeof request.body?.target === 'string' && request.body.target.trim().length > 0
            ? request.body.target
            : null;
      if (rawIdentifier) {
        keys.push(`acct:${hashRateLimitIdentifier(rawIdentifier)}:${category}`);
      }
    }

    return keys;
  }

  private resolveAuthenticatedIdentity(
    request: any
  ): { tenantId: string; userId: string } | null {
    if (request.tenantContext?.tenantId && request.tenantContext?.userId) {
      return {
        tenantId: request.tenantContext.tenantId,
        userId: request.tenantContext.userId,
      };
    }

    const authHeader = request.headers?.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const claims = CryptoUtil.verifyToken<{ userId: string; tenantId: string }>(
        authHeader.substring(7)
      );
      if (claims?.tenantId && claims?.userId) {
        return { tenantId: claims.tenantId, userId: claims.userId };
      }
    }

    return null;
  }

  private setRateLimitHeaders(reply: any, result: RateLimitConsumeResult): void {
    if (typeof reply?.header !== 'function') return;
    const resetSec = Math.max(1, Math.ceil((result.resetAtMs - Date.now()) / 1000));
    reply.header('RateLimit-Limit', String(result.limit));
    reply.header('RateLimit-Remaining', String(result.remaining));
    reply.header('RateLimit-Reset', String(resetSec));
    reply.header('X-RateLimit-Limit', String(result.limit));
    reply.header('X-RateLimit-Remaining', String(result.remaining));
    if (!result.allowed && result.retryAfterSeconds > 0) {
      reply.header('Retry-After', String(result.retryAfterSeconds));
    }
  }
}
