import { createHash } from 'crypto';

export type RateLimitCategory =
  | 'LOGIN'
  | 'OTP'
  | 'PASSWORD_RESET'
  | 'ONBOARDING'
  | 'EXPENSIVE'
  | 'UPLOAD'
  | 'WEBHOOK'
  | 'GENERAL';

export interface RateLimitPolicy {
  category: RateLimitCategory;
  limit: number;
  windowMs: number;
  /** Fail-closed (503) if the backing rate-limit store throws an error. */
  failClosedOnStoreError: boolean;
  /** Also enforce a secondary bucket keyed by hashed account identifier (email/target). */
  enforceAccountBucket: boolean;
}

function parsePositiveIntEnv(name: string, fallback: number, min = 1, max = 100_000): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

/**
 * Resolves the authoritative rate-limit policy for a normalized API path.
 * Single Source of Truth for all endpoint categories; configurable via env vars with safe defaults.
 */
export function resolveRateLimitPolicy(normalizedPath: string): RateLimitPolicy {
  const path = normalizedPath.toLowerCase();

  if (path.includes('/auth/login')) {
    return {
      category: 'LOGIN',
      limit: parsePositiveIntEnv('RATE_LIMIT_LOGIN_MAX', 15, 1, 500),
      windowMs: parsePositiveIntEnv('RATE_LIMIT_LOGIN_WINDOW_MS', 60_000, 1_000, 3_600_000),
      failClosedOnStoreError: true,
      enforceAccountBucket: true,
    };
  }

  if (path.includes('/auth/request-verification') || path.includes('/auth/verify-contact')) {
    return {
      category: 'OTP',
      limit: parsePositiveIntEnv('RATE_LIMIT_OTP_MAX', 10, 1, 200),
      windowMs: parsePositiveIntEnv('RATE_LIMIT_OTP_WINDOW_MS', 60_000, 1_000, 3_600_000),
      failClosedOnStoreError: true,
      enforceAccountBucket: true,
    };
  }

  if (path.includes('/auth/forgot-password') || path.includes('/auth/reset-password')) {
    return {
      category: 'PASSWORD_RESET',
      limit: parsePositiveIntEnv('RATE_LIMIT_PASSWORD_RESET_MAX', 10, 1, 200),
      windowMs: parsePositiveIntEnv('RATE_LIMIT_PASSWORD_RESET_WINDOW_MS', 60_000, 1_000, 3_600_000),
      failClosedOnStoreError: true,
      enforceAccountBucket: true,
    };
  }

  if (path.includes('/tenants/onboard')) {
    return {
      category: 'ONBOARDING',
      limit: parsePositiveIntEnv('RATE_LIMIT_ONBOARDING_MAX', 10, 1, 100),
      windowMs: parsePositiveIntEnv('RATE_LIMIT_ONBOARDING_WINDOW_MS', 60_000, 1_000, 3_600_000),
      failClosedOnStoreError: true,
      enforceAccountBucket: false,
    };
  }

  if (path.includes('/webhooks')) {
    return {
      category: 'WEBHOOK',
      limit: parsePositiveIntEnv('RATE_LIMIT_WEBHOOK_MAX', 60, 1, 1_000),
      windowMs: parsePositiveIntEnv('RATE_LIMIT_WEBHOOK_WINDOW_MS', 60_000, 1_000, 3_600_000),
      failClosedOnStoreError: false,
      enforceAccountBucket: false,
    };
  }

  if (
    path.includes('/media') ||
    path.includes('/upload') ||
    path.includes('/import') ||
    path.includes('/attachments')
  ) {
    return {
      category: 'UPLOAD',
      limit: parsePositiveIntEnv('RATE_LIMIT_UPLOAD_MAX', 20, 1, 500),
      windowMs: parsePositiveIntEnv('RATE_LIMIT_UPLOAD_WINDOW_MS', 60_000, 1_000, 3_600_000),
      failClosedOnStoreError: false,
      enforceAccountBucket: false,
    };
  }

  if (
    path.includes('/reports') ||
    path.includes('/export') ||
    path.includes('/analytics') ||
    path.includes('/trial-balance') ||
    path.includes('/aging') ||
    path.includes('/reconciliation') ||
    path.includes('/audit-logs') ||
    path.includes('/general-ledger') ||
    path.includes('/statement')
  ) {
    return {
      category: 'EXPENSIVE',
      limit: parsePositiveIntEnv('RATE_LIMIT_EXPENSIVE_MAX', 30, 1, 500),
      windowMs: parsePositiveIntEnv('RATE_LIMIT_EXPENSIVE_WINDOW_MS', 60_000, 1_000, 3_600_000),
      failClosedOnStoreError: false,
      enforceAccountBucket: false,
    };
  }

  return {
    category: 'GENERAL',
    limit: parsePositiveIntEnv('RATE_LIMIT_GENERAL_MAX', 120, 1, 5_000),
    windowMs: parsePositiveIntEnv('RATE_LIMIT_GENERAL_WINDOW_MS', 60_000, 1_000, 3_600_000),
    failClosedOnStoreError: process.env.RATE_LIMIT_FAIL_CLOSED_GENERAL === 'true',
    enforceAccountBucket: false,
  };
}

/**
 * Hashes an account identifier (email/phone) with SHA-256 so raw PII is never
 * stored in rate-limit bucket keys or emitted in error diagnostics.
 */
export function hashRateLimitIdentifier(identifier: string): string {
  return createHash('sha256')
    .update(identifier.trim().toLowerCase())
    .digest('hex')
    .slice(0, 32);
}

/**
 * Extracts client IP safely:
 * - Trusts CF-Connecting-IP ONLY when TRUST_CLOUDFLARE_PROXY=true.
 * - Trusts X-Forwarded-For ONLY when TRUST_PROXY=true, selecting the right-most untrusted hop
 *   based on TRUST_PROXY_HOPS (default 1) rather than the client-injectable left-most entry.
 */
export function extractTrustedClientIp(request: any): string {
  if (process.env.TRUST_CLOUDFLARE_PROXY === 'true') {
    const cfIp = request.headers?.['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim().length > 0) {
      return cfIp.trim();
    }
  }

  if (process.env.TRUST_PROXY === 'true') {
    const forwarded = request.headers?.['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim().length > 0) {
      const ips = forwarded
        .split(',')
        .map((ip) => ip.trim())
        .filter(Boolean);
      if (ips.length > 0) {
        const hops = parsePositiveIntEnv('TRUST_PROXY_HOPS', 1, 1, 10);
        const idx = Math.max(0, ips.length - hops);
        return ips[idx] || 'unknown';
      }
    }
  }

  if (typeof request.ip === 'string' && request.ip.length > 0) {
    return request.ip;
  }

  return request.socket?.remoteAddress || 'unknown';
}
