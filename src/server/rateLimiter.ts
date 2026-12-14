import type { RateLimitStatus } from '../shared/types.js';

export class RateLimitError extends Error {
  public readonly retryAfterSec: number;

  constructor(retryAfterSec: number) {
    super(`已達 TDX API 每分鐘 5 次請求上限，請於 ${retryAfterSec} 秒後再試`);
    this.name = 'RateLimitError';
    this.retryAfterSec = retryAfterSec;
  }
}

/**
 * Sliding-window rate limiter enforcing TDX's 5 requests/minute limit.
 */
export class SlidingWindowRateLimiter {
  private timestamps: number[] = [];
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests = 5, windowMs = 61_000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0] <= cutoff) {
      this.timestamps.shift();
    }
  }

  public getStatus(now = Date.now()): RateLimitStatus {
    this.prune(now);
    const used = this.timestamps.length;
    const remaining = Math.max(0, this.maxRequests - used);
    let nextSlotInSec = 0;
    if (remaining === 0 && this.timestamps.length > 0) {
      const oldest = this.timestamps[0];
      nextSlotInSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
    }
    return {
      limitPerMinute: this.maxRequests,
      usedInWindow: used,
      remaining,
      nextSlotInSec,
    };
  }

  public canConsume(count = 1, now = Date.now()): boolean {
    this.prune(now);
    return this.timestamps.length + count <= this.maxRequests;
  }

  public consume(now = Date.now()): void {
    this.prune(now);
    if (this.timestamps.length >= this.maxRequests) {
      const status = this.getStatus(now);
      throw new RateLimitError(status.nextSlotInSec);
    }
    this.timestamps.push(now);
  }

  public reset(): void {
    this.timestamps = [];
  }
}
