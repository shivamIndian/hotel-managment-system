import { delay } from '../api/rateLimiter.js';

export interface SchedulerOptions {
  intervalMs: number;
  onError: (err: Error, consecutiveErrors: number) => void;
}

/**
 * Sequential non-overlapping polling scheduler.
 * Guarantees that a new tick never starts while the previous tick is still running.
 */
export class SequentialScheduler {
  private running = false;
  private tickInProgress = false;
  private consecutiveErrors = 0;

  constructor(private readonly options: SchedulerOptions) {}

  async start(tick: () => Promise<{ stop: boolean }>): Promise<void> {
    if (this.running) {
      throw new Error('Scheduler is already running.');
    }
    this.running = true;

    while (this.running) {
      const startedAt = Date.now();
      let shouldStop = false;

      if (!this.tickInProgress) {
        this.tickInProgress = true;
        try {
          const result = await tick();
          this.consecutiveErrors = 0;
          shouldStop = result.stop;
        } catch (err) {
          this.consecutiveErrors++;
          this.options.onError(err as Error, this.consecutiveErrors);
        } finally {
          this.tickInProgress = false;
        }
      }

      if (shouldStop || !this.running) {
        break;
      }

      const elapsed = Date.now() - startedAt;
      const backoffExtra =
        this.consecutiveErrors > 0 ? Math.min(10000, this.consecutiveErrors * 1500) : 0;
      const waitMs = Math.max(250, this.options.intervalMs + backoffExtra - elapsed);
      await delay(waitMs);
    }

    this.running = false;
  }

  stop(): void {
    this.running = false;
  }

  isRunning(): boolean {
    return this.running;
  }
}
