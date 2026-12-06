// Read-only mod list of an opened profile.
//
// The backend holds the list; this page keeps a sparse cache of fetched rows and asks
// for the chunks the VirtualList shows. Stale requests (fast scrolling, new filter)
// are cancelled or ignored.
import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal, viewChild } from '@angular/core';

import type { ModConflicts, ModRow, OpenResult } from '../../shared/backend-api';
import type { Client } from '../../shared/rpc';
import type { BackendApi } from '../../shared/backend-api';
import { Backend, Themes } from './services';
import { type Range, VirtualList } from './virtual-list';

const CHUNK = 100;

@Component({
  selector: 'st-mod-list-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList],
  template: `
    <div class="st-toolbar">
      <label class="filter">
        <span class="st-icon" style="--icon: var(--st-icon-search)"></span>
        <input class="st-input" placeholder="Filter mods" [value]="filter()" (input)="setFilter($any($event.target).value)" />
      </label>
      <span class="muted">{{ visibleLabel() }}</span>
      <span class="st-spacer"></span>
      <span class="legend muted">
        <span class="st-icon win" style="--icon: var(--st-icon-win)"></span>overwrites
        <span class="st-icon lose" style="--icon: var(--st-icon-lose)"></span>overwritten
      </span>
    </div>
    <div class="header cols" role="row">
      <span class="c-prio">#</span><span class="c-name">Mod</span><span class="c-conf">Conflicts</span><span class="c-cat">Category</span
      ><span class="c-ver">Version</span><span class="c-id">Nexus ID</span>
    </div>
    <st-virtual-list class="list" [count]="count()" [rowHeight]="themes.rowHeight()" (rangeChange)="load($event)">
      <ng-template let-i>
        @let row = rows()[i];
        @if (row) {
          @if (row.separator) {
            <div class="separator" tabindex="0" (click)="select(row)" (keydown.enter)="select(row)">{{ separatorName(row.name) }}</div>
          } @else {
            <div
              class="cols mod"
              [class.disabled]="row.state === 'Disabled'"
              [class.unmanaged]="row.state === 'Unmanaged'"
              [class.selected]="row.index === selected()?.index"
              tabindex="0"
              (click)="select(row)"
              (keydown.enter)="select(row)"
            >
              <span class="c-prio muted">{{ row.priority }}</span>
              <span class="c-name" [title]="row.name">{{ row.name }}</span>
              <span class="c-conf" [title]="conflictTitle(row)">
                @if (row.winning) {
                  <span class="st-icon win" style="--icon: var(--st-icon-win)"></span>
                }
                @if (row.losing) {
                  <span class="st-icon lose" style="--icon: var(--st-icon-lose)"></span>
                }
              </span>
              <span class="c-cat muted">{{ row.category ?? '' }}</span>
              <span
                class="c-ver"
                [class.update]="row.updateAvailable"
                [title]="row.updateAvailable ? 'Newer version: ' + row.newestVersion : ''"
                >{{ row.version }}</span
              >
              <span class="c-id muted">{{ row.nexusId ?? '' }}</span>
            </div>
          }
        } @else {
          <div class="placeholder"></div>
        }
      </ng-template>
    </st-virtual-list>
    @if (selected(); as sel) {
      <aside class="details">
        <div class="details-head">
          <h2>{{ sel.name }}</h2>
          <span class="muted">{{ sel.files }} files · {{ sel.state }}</span>
          <span class="st-spacer"></span>
          <button class="st-button ghost" (click)="selected.set(null)">Close</button>
        </div>
        @if (conflicts(); as c) {
          <div class="conflicts">
            <div>
              <h3>Overwrites ({{ c.overwrites.length }})</h3>
              <ul>
                @for (p of c.overwrites; track p.name) {
                  <li>
                    <span class="st-icon win" style="--icon: var(--st-icon-win)"></span>{{ p.name }}
                    <span class="muted">{{ p.files }}</span>
                  </li>
                } @empty {
                  <li class="muted">nothing</li>
                }
              </ul>
            </div>
            <div>
              <h3>Overwritten by ({{ c.overwrittenBy.length }})</h3>
              <ul>
                @for (p of c.overwrittenBy; track p.name) {
                  <li>
                    <span class="st-icon lose" style="--icon: var(--st-icon-lose)"></span>{{ p.name }}
                    <span class="muted">{{ p.files }}</span>
                  </li>
                } @empty {
                  <li class="muted">nothing</li>
                }
              </ul>
            </div>
          </div>
        }
      </aside>
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
    }
    .filter {
      display: flex;
      align-items: center;
      gap: var(--st-space-1);
      color: var(--st-color-fg-muted);
    }
    .filter .st-input {
      width: 280px;
    }
    .legend {
      display: flex;
      align-items: center;
      gap: var(--st-space-1);
      font-size: var(--st-font-size-small);
    }
    .cols {
      display: grid;
      grid-template-columns: 56px minmax(200px, 1fr) 72px 180px 120px 80px;
      align-items: center;
      gap: var(--st-space-2);
      padding: 0 var(--st-space-3);
      height: 100%;
    }
    .cols > span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .header {
      height: 26px;
      flex: none;
      border-bottom: 1px solid var(--st-color-border);
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
      background: var(--st-color-surface);
    }
    .list {
      flex: 1;
    }
    .mod {
      cursor: default;
    }
    .mod.disabled {
      color: var(--st-color-fg-disabled);
    }
    .mod.unmanaged {
      font-style: italic;
      color: var(--st-color-fg-muted);
    }
    .mod.selected {
      background: var(--st-color-selection);
    }
    .c-prio,
    .c-id {
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .c-conf {
      display: flex;
      gap: 2px;
    }
    .win {
      color: var(--st-color-conflict-win);
    }
    .lose {
      color: var(--st-color-conflict-lose);
    }
    .update {
      color: var(--st-color-update);
    }
    .separator {
      height: 100%;
      display: flex;
      align-items: center;
      padding: 0 var(--st-space-3);
      background: var(--st-color-separator-bg);
      color: var(--st-color-separator-fg);
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    .placeholder {
      height: 100%;
    }
    .details {
      flex: none;
      max-height: 40%;
      overflow: auto;
      border-top: 1px solid var(--st-color-border);
      background: var(--st-color-surface);
      padding: var(--st-space-2) var(--st-space-3);
    }
    .details-head {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .conflicts {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: var(--st-space-3);
    }
    h3 {
      margin: var(--st-space-2) 0 var(--st-space-1);
      font-size: var(--st-font-size-small);
      color: var(--st-color-fg-muted);
      text-transform: uppercase;
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    li {
      display: flex;
      align-items: center;
      gap: var(--st-space-1);
      padding: 1px 0;
    }
  `,
})
export class ModListPage {
  readonly themes = inject(Themes);
  private readonly backend = inject(Backend);

  readonly session = input.required<OpenResult>();
  /** Fires once the first rows are in the DOM (used for measurements). */
  readonly firstRows = output<void>();

  private readonly list = viewChild.required(VirtualList);
  readonly count = signal(0);
  readonly rows = signal<(ModRow | undefined)[]>([]);
  readonly filter = signal('');
  readonly selected = signal<ModRow | null>(null);
  readonly conflicts = signal<ModConflicts | null>(null);
  readonly visibleLabel = computed(() => {
    const total = this.session().modCount;
    return this.count() === total ? `${total} mods` : `${this.count()} of ${total} mods`;
  });

  private generation = 0;
  private readonly inflight = new Map<number, AbortController>();
  private lastRange: Range = { start: 0, end: 0 };
  private firstRowsSent = false;
  private client?: Client<BackendApi>;

  constructor() {
    void this.backend.ready.then((c) => {
      this.client = c;
      this.reset(this.session().modCount);
    });
  }

  private reset(count: number) {
    this.generation++;
    for (const ac of this.inflight.values()) ac.abort();
    this.inflight.clear();
    this.rows.set(new Array<ModRow | undefined>(count));
    this.count.set(count);
    this.list().resetRange();
    void this.load(this.lastRange.end > 0 ? this.lastRange : { start: 0, end: Math.min(count, 60) });
  }

  async setFilter(text: string) {
    this.filter.set(text);
    const client = this.client ?? (await this.backend.ready);
    const gen = ++this.generation;
    const n = await client.setModFilter(this.session().handle, text);
    if (gen !== this.generation) return;
    this.lastRange = { start: 0, end: 0 };
    this.list().scrollToIndex(0);
    this.reset(n);
  }

  async load(range: Range) {
    this.lastRange = range;
    const client = this.client;
    if (!client) return;
    const first = Math.floor(range.start / CHUNK);
    const last = Math.floor(Math.max(range.start, range.end - 1) / CHUNK);
    // Cancel chunks that scrolled far out of view.
    for (const [chunk, ac] of this.inflight) {
      if (chunk < first - 1 || chunk > last + 1) {
        ac.abort();
        this.inflight.delete(chunk);
      }
    }
    const gen = this.generation;
    const handle = this.session().handle;
    await Promise.all(
      Array.from({ length: last - first + 1 }, (_, k) => first + k)
        .filter((chunk) => !this.inflight.has(chunk) && this.rows()[chunk * CHUNK] === undefined && chunk * CHUNK < this.count())
        .map(async (chunk) => {
          const ac = new AbortController();
          this.inflight.set(chunk, ac);
          try {
            const rows = await client.modRows(handle, chunk * CHUNK, CHUNK, { signal: ac.signal });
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
    if (!this.firstRowsSent && this.rows()[range.start] !== undefined) {
      this.firstRowsSent = true;
      requestAnimationFrame(() => requestAnimationFrame(() => this.firstRows.emit()));
    }
  }

  /** Resolves when the rows of the current range are loaded (for measurements). */
  async scrollToEndAndWait(): Promise<void> {
    this.list().scrollToIndex(this.count());
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      if (this.rows()[this.count() - 1] !== undefined) return;
    }
    throw new Error('rows at the end were not loaded');
  }

  separatorName(name: string): string {
    return name.replace(/_separator$/, '');
  }

  conflictTitle(row: ModRow): string {
    const parts: string[] = [];
    if (row.winning) parts.push(`Wins ${row.winning} conflicting file(s)`);
    if (row.losing) parts.push(`Loses ${row.losing} file(s)`);
    return parts.join('\n');
  }

  async select(row: ModRow) {
    this.selected.set(row);
    this.conflicts.set(null);
    const client = this.client ?? (await this.backend.ready);
    const c = await client.modConflicts(this.session().handle, row.index);
    if (this.selected()?.index === row.index) this.conflicts.set(c);
  }
}
