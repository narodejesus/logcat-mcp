/**
 * In-memory ring buffer for storing and querying log entries.
 */

import {
  type LogEntry,
  type Priority,
  type Platform,
  PRIORITY_ORDER,
  DEFAULT_BUFFER_SIZE,
} from "./types.js";

export interface LogQuery {
  /** Maximum number of entries to return */
  limit?: number;
  /** Return entries with id > afterId (for pagination) */
  afterId?: number;
  /** Minimum priority level */
  minPriority?: Priority;
  /** Filter by platform */
  platform?: Platform;
  /** Filter by device ID */
  deviceId?: string;
  /** Filter by tag (substring match, case-insensitive) */
  tag?: string;
  /** Search message text (substring match, case-insensitive) */
  search?: string;
  /** Only entries newer than this ISO timestamp */
  since?: string;
}

export class LogStore {
  private buffer: LogEntry[] = [];
  private maxSize: number;
  private subscribers = new Set<(entry: LogEntry) => void>();

  constructor(maxSize: number = DEFAULT_BUFFER_SIZE) {
    this.maxSize = maxSize;
  }

  /** Add an entry and notify subscribers */
  push(entry: LogEntry): void {
    this.buffer.push(entry);

    // Trim from front if over capacity
    if (this.buffer.length > this.maxSize) {
      this.buffer = this.buffer.slice(this.buffer.length - this.maxSize);
    }

    for (const cb of this.subscribers) {
      try {
        cb(entry);
      } catch {
        // subscriber error should not crash the store
      }
    }
  }

  /** Query the buffer with filters */
  query(q: LogQuery = {}): LogEntry[] {
    let results = this.buffer;

    if (q.afterId !== undefined) {
      const idx = results.findIndex((e) => e.id > q.afterId!);
      results = idx === -1 ? [] : results.slice(idx);
    }

    if (q.minPriority) {
      const minOrder = PRIORITY_ORDER[q.minPriority];
      results = results.filter((e) => PRIORITY_ORDER[e.priority] >= minOrder);
    }

    if (q.platform) {
      results = results.filter((e) => e.platform === q.platform);
    }

    if (q.deviceId) {
      results = results.filter((e) => e.deviceId === q.deviceId);
    }

    if (q.tag) {
      const lower = q.tag.toLowerCase();
      results = results.filter((e) => e.tag.toLowerCase().includes(lower));
    }

    if (q.search) {
      const lower = q.search.toLowerCase();
      results = results.filter(
        (e) =>
          e.message.toLowerCase().includes(lower) ||
          e.tag.toLowerCase().includes(lower),
      );
    }

    if (q.since) {
      const sinceTime = new Date(q.since).getTime();
      if (!isNaN(sinceTime)) {
        results = results.filter(
          (e) => new Date(e.timestamp).getTime() >= sinceTime,
        );
      }
    }

    if (q.limit && q.limit > 0) {
      // Return the most recent `limit` entries
      results = results.slice(-q.limit);
    }

    return results;
  }

  /** Get summary stats */
  stats(): {
    total: number;
    byPriority: Record<Priority, number>;
    byPlatform: Record<string, number>;
    byDevice: Record<string, number>;
  } {
    const byPriority: Record<string, number> = {};
    const byPlatform: Record<string, number> = {};
    const byDevice: Record<string, number> = {};

    for (const e of this.buffer) {
      byPriority[e.priority] = (byPriority[e.priority] ?? 0) + 1;
      byPlatform[e.platform] = (byPlatform[e.platform] ?? 0) + 1;
      byDevice[e.deviceId] = (byDevice[e.deviceId] ?? 0) + 1;
    }

    return {
      total: this.buffer.length,
      byPriority: byPriority as Record<Priority, number>,
      byPlatform,
      byDevice,
    };
  }

  /** Clear all stored entries */
  clear(): void {
    this.buffer = [];
  }

  /** Subscribe to new entries (returns unsubscribe function) */
  subscribe(cb: (entry: LogEntry) => void): () => void {
    this.subscribers.add(cb);
    return () => this.subscribers.delete(cb);
  }

  /** Current buffer size */
  get size(): number {
    return this.buffer.length;
  }

  /** Get the latest entry */
  get latest(): LogEntry | undefined {
    return this.buffer[this.buffer.length - 1];
  }
}
