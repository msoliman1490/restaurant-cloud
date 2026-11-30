export interface RateLimitConsumeResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
}

/**
 * Storage abstraction for atomic rate limit enforcement.
 * Single-instance deployments use InMemoryRateLimitStore; multi-instance
 * deployments must supply a distributed atomic store (e.g. Redis Lua script).
 */
export interface RateLimitStore {
  readonly isDistributed: boolean;
  consume(
    key: string,
    limit: number,
    windowMs: number,
    nowMs?: number
  ): Promise<RateLimitConsumeResult> | RateLimitConsumeResult;
  reset?(key?: string): void;
}

const DEFAULT_MAX_BUCKETS = 25_000;

interface BucketEntry {
  timestamps: number[];
  windowMs: number;
}

/**
 * Atomic single-instance sliding-window rate limit store.
 * Because check + mutation executes synchronously within a single JS event-loop
 * turn with no awaits between read and write, concurrent requests within one
 * Node.js process cannot interleave or race past `limit`.
 */
export class InMemoryRateLimitStore implements RateLimitStore {
  readonly isDistributed = false;
  private readonly buckets = new Map<string, BucketEntry>();

  constructor(private readonly maxBuckets = DEFAULT_MAX_BUCKETS) {}

  consume(
    key: string,
    limit: number,
    windowMs: number,
    nowMs = Date.now()
  ): RateLimitConsumeResult {
    const safeLimit = Math.max(1, Math.floor(limit));
    const safeWindow = Math.max(1_000, Math.floor(windowMs));
    const windowStart = nowMs - safeWindow;

    if (this.buckets.size >= this.maxBuckets && !this.buckets.has(key)) {
      this.pruneStaleBuckets(nowMs);
      if (this.buckets.size >= this.maxBuckets) {
        // Evict oldest bucket key to bound memory deterministically
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) {
          this.buckets.delete(oldestKey);
        }
      }
    }

    const existing = this.buckets.get(key)?.timestamps ?? [];
    const recent = existing.filter((ts) => ts > windowStart);

    if (recent.length >= safeLimit) {
      const oldest = recent[0] ?? nowMs;
      const resetAtMs = oldest + safeWindow;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
      this.buckets.set(key, { timestamps: recent, windowMs: safeWindow });
      return {
        allowed: false,
        limit: safeLimit,
        remaining: 0,
        resetAtMs,
        retryAfterSeconds,
      };
    }

    recent.push(nowMs);
    this.buckets.set(key, { timestamps: recent, windowMs: safeWindow });
    const oldest = recent[0] ?? nowMs;
    const resetAtMs = oldest + safeWindow;

    return {
      allowed: true,
      limit: safeLimit,
      remaining: Math.max(0, safeLimit - recent.length),
      resetAtMs,
      retryAfterSeconds: 0,
    };
  }

  reset(key?: string): void {
    if (key) {
      this.buckets.delete(key);
    } else {
      this.buckets.clear();
    }
  }

  private pruneStaleBuckets(nowMs: number): void {
    for (const [k, entry] of this.buckets.entries()) {
      const bucketWindowStart = nowMs - entry.windowMs;
      const recent = entry.timestamps.filter((ts) => ts > bucketWindowStart);
      if (recent.length === 0) {
        this.buckets.delete(k);
      } else {
        this.buckets.set(k, { timestamps: recent, windowMs: entry.windowMs });
      }
    }
  }
}
