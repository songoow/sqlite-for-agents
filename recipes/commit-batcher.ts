import type { HardenedSqlite } from "./hardened-sqlite.ts";

export interface CommitBatcherOptions<T> {
  readonly maxEvents?: number;
  readonly maxBytes?: number;
  readonly maxDelayMs?: number;
  readonly isolatePerEvent?: boolean;
  readonly estimateBytes?: (event: T) => number;
  readonly applyEvent: (db: HardenedSqlite, event: T) => void;
  readonly onEventError?: (event: T, error: unknown) => void;
}

export interface BatcherMetrics {
  batchesCommitted: number;
  eventsCommitted: number;
  eventsIsolated: number;
  totalBytesCommitted: number;
  pendingEvents: number;
}

/**
 * Coalesces high-frequency agent stream events (e.g., LLM deltas, tool heartbeats,
 * status projections) into bounded `BEGIN IMMEDIATE` transactions with optional
 * per-event `SAVEPOINT` isolation so one poison row never aborts healthy peers.
 */
export class CommitBatcher<T> {
  private readonly db: HardenedSqlite;
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly maxDelayMs: number;
  private readonly isolatePerEvent: boolean;
  private readonly estimateBytes: (event: T) => number;
  private readonly applyEvent: (db: HardenedSqlite, event: T) => void;
  private readonly onEventError?: (event: T, error: unknown) => void;

  private queue: Array<{ event: T; bytes: number }> = [];
  private queuedBytes = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private metrics = {
    batchesCommitted: 0,
    eventsCommitted: 0,
    eventsIsolated: 0,
    totalBytesCommitted: 0,
  };

  constructor(db: HardenedSqlite, options: CommitBatcherOptions<T>) {
    this.db = db;
    this.maxEvents = Math.max(1, options.maxEvents ?? 64);
    this.maxBytes = Math.max(1, options.maxBytes ?? 1024 * 1024);
    this.maxDelayMs = Math.max(0, options.maxDelayMs ?? 50);
    this.isolatePerEvent = options.isolatePerEvent ?? true;
    this.estimateBytes =
      options.estimateBytes ??
      ((event) => Buffer.byteLength(typeof event === "string" ? event : JSON.stringify(event), "utf8"));
    this.applyEvent = options.applyEvent;
    this.onEventError = options.onEventError;
  }

  enqueue(event: T): void {
    const bytes = this.estimateBytes(event);
    this.queue.push({ event, bytes });
    this.queuedBytes += bytes;

    if (this.queue.length >= this.maxEvents || this.queuedBytes >= this.maxBytes) {
      this.flush();
      return;
    }

    if (this.timer === null && this.maxDelayMs > 0) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.maxDelayMs);
      this.timer.unref?.();
    }
  }

  flush(): number {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.queue.length === 0) return 0;

    const batch = this.queue;
    this.queue = [];
    this.queuedBytes = 0;

    let committedInBatch = 0;
    let bytesInBatch = 0;

    this.db.writeTransaction(() => {
      for (const item of batch) {
        if (!this.isolatePerEvent) {
          this.applyEvent(this.db, item.event);
          committedInBatch += 1;
          bytesInBatch += item.bytes;
          continue;
        }
        try {
          this.db.writeTransaction(() => {
            this.applyEvent(this.db, item.event);
          });
          committedInBatch += 1;
          bytesInBatch += item.bytes;
        } catch (err) {
          this.metrics.eventsIsolated += 1;
          this.onEventError?.(item.event, err);
        }
      }
    });

    this.metrics.batchesCommitted += 1;
    this.metrics.eventsCommitted += committedInBatch;
    this.metrics.totalBytesCommitted += bytesInBatch;
    return committedInBatch;
  }

  getMetrics(): BatcherMetrics {
    return {
      ...this.metrics,
      pendingEvents: this.queue.length,
    };
  }

  dispose(): number {
    return this.flush();
  }
}
