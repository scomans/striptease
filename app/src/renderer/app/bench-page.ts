// VirtualList benchmark (PLAN 4.7): TanStack-based VirtualList vs. the minimal
// SimpleVirtualList, scrolling synthetic mod-list rows at a fixed speed and recording
// frame times. Both lists get the same row template. Started with `electron . --bench`; results go to the main process log.
import { ChangeDetectionStrategy, Component, afterNextRender, inject, output, signal, viewChild } from '@angular/core';

import { Themes } from './services';
import { SimpleVirtualList, VirtualList } from './virtual-list';

export interface BenchResult {
  impl: string;
  rows: number;
  frames: number;
  avgMs: number;
  p95Ms: number;
  maxMs: number;
  /** Frames slower than 1.5 × 16.7 ms. */
  slowFrames: number;
  /** Rows in the DOM at the end (should stay constant). */
  domRows: number;
}

@Component({
  selector: 'st-bench-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList, SimpleVirtualList],
  template: `
    <div class="st-toolbar">
      <h1>VirtualList benchmark</h1>
      <span class="muted">{{ status() }}</span>
    </div>
    @switch (impl()) {
      @case ('tanstack') {
        <st-virtual-list class="list" [count]="rows()" [rowHeight]="themes.rowHeight()">
          <ng-template let-i>
            <div class="cols">
              <span>{{ i }}</span><span>Synthetic mod number {{ i }} with a longish name</span><span>↑↓</span>
              <span>Category {{ i % 37 }}</span
              ><span>1.{{ i % 10 }}.0</span><span>{{ 10000 + i }}</span>
            </div>
          </ng-template>
        </st-virtual-list>
      }
      @case ('simple') {
        <st-simple-virtual-list class="list" [count]="rows()" [rowHeight]="themes.rowHeight()">
          <ng-template let-i>
            <div class="cols">
              <span>{{ i }}</span><span>Synthetic mod number {{ i }} with a longish name</span><span>↑↓</span>
              <span>Category {{ i % 37 }}</span
              ><span>1.{{ i % 10 }}.0</span><span>{{ 10000 + i }}</span>
            </div>
          </ng-template>
        </st-simple-virtual-list>
      }
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
    }
    .list {
      flex: 1;
    }
    .cols {
      display: grid;
      grid-template-columns: 56px 1fr 72px 180px 120px 80px;
      gap: 8px;
      padding: 0 12px;
      height: 100%;
      align-items: center;
    }
    .cols > span {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
  `,
})
export class BenchPage {
  readonly themes = inject(Themes);
  readonly done = output<BenchResult[]>();
  readonly impl = signal<'tanstack' | 'simple' | null>(null);
  readonly rows = signal(0);
  readonly status = signal('starting…');
  private readonly tanstack = viewChild(VirtualList);
  private readonly simple = viewChild(SimpleVirtualList);

  constructor() {
    afterNextRender(() => void this.run());
  }

  private frame(): Promise<number> {
    return new Promise((r) => requestAnimationFrame(r));
  }

  private async measure(impl: 'tanstack' | 'simple', rows: number): Promise<BenchResult> {
    this.impl.set(null);
    await this.frame();
    this.rows.set(rows);
    this.impl.set(impl);
    for (let i = 0; i < 10; i++) await this.frame();
    const list = impl === 'tanstack' ? this.tanstack() : this.simple();
    if (!list) throw new Error(`${impl} list not rendered`);
    const el = list.scrollElement;
    // ~75 rows per frame: far faster than a user scrolls, so every frame re-renders rows.
    const step = this.themes.rowHeight() * 75;
    const frames: number[] = [];
    let prev = await this.frame();
    for (let f = 0; f < 240; f++) {
      el.scrollTop = (el.scrollTop + step) % Math.max(1, el.scrollHeight - el.clientHeight);
      const now = await this.frame();
      frames.push(now - prev);
      prev = now;
    }
    frames.sort((a, b) => a - b);
    const sum = frames.reduce((a, b) => a + b, 0);
    return {
      impl,
      rows,
      frames: frames.length,
      avgMs: sum / frames.length,
      p95Ms: frames[Math.floor(frames.length * 0.95)] ?? 0,
      maxMs: frames.at(-1) ?? 0,
      slowFrames: frames.filter((f) => f > 25).length,
      domRows: el.querySelectorAll('.row').length,
    };
  }

  private async run() {
    const results: BenchResult[] = [];
    for (const rows of [2000, 300_000]) {
      for (const impl of ['tanstack', 'simple'] as const) {
        this.status.set(`${impl}, ${rows} rows`);
        results.push(await this.measure(impl, rows));
      }
    }
    this.status.set('done');
    this.done.emit(results);
  }
}
