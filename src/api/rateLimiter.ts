/**
 * Sliding-window + minimum-interval rate limiter.
 * Guarantees that total outgoing API requests never exceed maxRequestsPerSecond
 * (configured conservatively below the API limit of 5 req/s).
 */
export class RateLimiter {
  private readonly maxPerSecond: number;
  private readonly minIntervalMs: number;
  private readonly timestamps: number[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(maxRequestsPerSecond = 4) {
    if (maxRequestsPerSecond <= 0 || maxRequestsPerSecond > 5) {
      throw new Error(`maxRequestsPerSecond must be > 0 and <= 5 (received ${maxRequestsPerSecond})`);
    }
    this.maxPerSecond = maxRequestsPerSecond;
    this.minIntervalMs = Math.ceil(1000 / maxRequestsPerSecond);
  }

  async schedule<T>(fn: () => Promise<T>): Promise<T> {
    const release = this.acquireSlot();
    await release;
    return fn();
  }

  private acquireSlot(): Promise<void> {
    const next = this.queue.then(async () => {
      while (true) {
        const now = Date.now();
        // Drop timestamps older than 1000ms
        while (this.timestamps.length > 0 && now - this.timestamps[0] >= 1000) {
          this.timestamps.shift();
        }

        const lastTs = this.timestamps[this.timestamps.length - 1] ?? 0;
        const sinceLast = now - lastTs;
        const windowFull = this.timestamps.length >= Math.floor(this.maxPerSecond);

        let waitMs = 0;
        if (windowFull && this.timestamps.length > 0) {
          waitMs = Math.max(waitMs, 1000 - (now - this.timestamps[0]) + 10);
        }
        if (lastTs > 0 && sinceLast < this.minIntervalMs) {
          waitMs = Math.max(waitMs, this.minIntervalMs - sinceLast);
        }

        if (waitMs <= 0) {
          this.timestamps.push(Date.now());
          return;
        }

        await delay(waitMs);
      }
    });

    // Keep queue chain healthy even if caller rejects later
    this.queue = next.catch(() => undefined);
    return next;
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
