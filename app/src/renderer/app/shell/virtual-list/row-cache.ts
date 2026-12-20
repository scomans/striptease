// Sparse cache of list rows fetched from the backend in chunks, for VirtualList pages.
// Chunks that scrolled far out of view are cancelled; results of an older generation
// (after a filter change) are dropped.
import { signal } from '@angular/core';

import type { Range } from './virtual-list-base';

const CHUNK = 100;

export class RowCache<T> {
  readonly rows = signal<(T | undefined)[]>([]);
  readonly count = signal(0);
  private generation = 0;
  private readonly inflight = new Map<number, AbortController>();
  lastRange: Range = { start: 0, end: 0 };

  constructor(private readonly fetch: (start: number, count: number, signal: AbortSignal) => Promise<T[]>) {}

  /** Starts a new generation with `count` rows; call `load` afterwards. */
  reset(count: number): void {
    this.generation++;
    for (const ac of this.inflight.values()) ac.abort();
    this.inflight.clear();
    this.rows.set(new Array<T | undefined>(count));
    this.count.set(count);
  }

  /** Increments the generation, so a running filter request can detect staleness. */
  begin(): number {
    return ++this.generation;
  }

  current(gen: number): boolean {
    return gen === this.generation;
  }

  async load(range: Range): Promise<void> {
    this.lastRange = range;
    const first = Math.floor(range.start / CHUNK);
    const last = Math.floor(Math.max(range.start, range.end - 1) / CHUNK);
    for (const [chunk, ac] of this.inflight) {
      if (chunk < first - 1 || chunk > last + 1) {
        ac.abort();
        this.inflight.delete(chunk);
      }
    }
    const gen = this.generation;
    await Promise.all(
      Array.from({ length: last - first + 1 }, (_, k) => first + k)
        .filter((chunk) => !this.inflight.has(chunk) && this.rows()[chunk * CHUNK] === undefined && chunk * CHUNK < this.count())
        .map(async (chunk) => {
          const ac = new AbortController();
          this.inflight.set(chunk, ac);
          try {
            const rows = await this.fetch(chunk * CHUNK, CHUNK, ac.signal);
            if (gen !== this.generation) return;
            this.rows.update((all) => {
              const next = all.slice();
              rows.forEach((r, k) => (next[chunk * CHUNK + k] = r));
              return next;
            });
          } catch (e) {
            if ((e as Error).name !== 'AbortError') throw e;
          } finally {
            if (this.inflight.get(chunk) === ac) this.inflight.delete(chunk);
          }
        }),
    );
  }
}
