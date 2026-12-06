// Mod list of an opened profile with state filters, tags and notes (PLAN 4.6.10).
//
// The backend holds the list; this page keeps a sparse cache of fetched rows and asks
// for the chunks the VirtualList shows. Stale requests (fast scrolling, new filter)
// are cancelled or ignored.
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';

import {
  type BackendApi,
  type ModDetails,
  ModFlag,
  type ModRow,
  type ModSortKey,
  type OpenResult,
  flagCount,
} from '../../shared/backend-api';
import type { Client } from '../../shared/rpc';
import { Backend, Themes } from './services';
import { type Range, VirtualList } from './virtual-list';
import { Workspace } from './workspace';

/** Quick filters above the list (a mod matches if it has any selected flag). */
/** Header columns; each sorts the list in the backend. */
const MOD_COLUMNS: { key: ModSortKey; label: string; cls: string }[] = [
  { key: 'priority', label: '#', cls: 'c-prio' },
  { key: 'name', label: 'Mod', cls: 'c-name' },
  { key: 'conflicts', label: 'Conflicts', cls: 'c-conf' },
  { key: 'state', label: 'State', cls: 'c-state' },
  { key: 'category', label: 'Category / tags', cls: 'c-cat' },
  { key: 'version', label: 'Version', cls: 'c-ver' },
  { key: 'nexus', label: 'Nexus ID', cls: 'c-id' },
];

const CHIPS: { flag: number; label: string }[] = [
  { flag: ModFlag.SkseBroken, label: 'SKSE broken' },
  { flag: ModFlag.PluginProblem, label: 'Plugin problems' },
  { flag: ModFlag.Dirty, label: 'Dirty' },
  { flag: ModFlag.LootWarning, label: 'LOOT' },
  { flag: ModFlag.UpdateAvailable, label: 'Updates' },
  { flag: ModFlag.Disabled, label: 'Disabled' },
  { flag: ModFlag.Unused, label: 'Unused' },
  { flag: ModFlag.HasNotes, label: 'Notes' },
  { flag: ModFlag.HasTags, label: 'Tagged' },
];

const CHUNK = 100;

@Component({
  selector: 'st-mod-list-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList],
  template: `
    <div class="st-toolbar">
      <label class="filter">
        <span class="st-icon" style="--icon: var(--st-icon-search)"></span>
        <input
          class="st-input"
          placeholder="Filter: name, tag, note, plugin"
          [value]="filter()"
          (input)="setFilter($any($event.target).value)"
        />
      </label>
      <div class="chips">
        @for (c of chips; track c.flag) {
          @let n = chipCount(c.flag);
          <button class="chip" [class.on]="has(flags(), c.flag)" [disabled]="!n && !has(flags(), c.flag)" (click)="toggleFlag(c.flag)">
            {{ c.label }} <span class="muted">{{ n }}</span>
          </button>
        }
      </div>
      <span class="muted">{{ visibleLabel() }}</span>
      <span class="st-spacer"></span>
      <span class="legend muted">
        <span class="st-icon win" style="--icon: var(--st-icon-win)"></span>overwrites
        <span class="st-icon lose" style="--icon: var(--st-icon-lose)"></span>overwritten
      </span>
    </div>
    <div class="header cols" role="row">
      @for (c of columns; track c.key) {
        <button
          type="button"
          [class]="'sort ' + c.cls"
          [attr.aria-sort]="sort().key === c.key ? (sort().desc ? 'descending' : 'ascending') : null"
          [title]="c.key === 'priority' ? 'MO2 order (with separators)' : 'Sort by ' + c.label + ' (hides separators)'"
          (click)="sortBy(c.key)"
        >
          {{ c.label }}<span class="arrow">{{ sort().key === c.key ? (sort().desc ? '▼' : '▲') : '' }}</span>
        </button>
      }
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
              <span class="c-state">
                @if (has(row.flags, F.SkseBroken)) {
                  <span
                    class="badge bad"
                    title="An SKSE plugin of this mod does not load on the installed game. Select the mod for the reason."
                    >SKSE</span
                  >
                }
                @if (has(row.flags, F.PluginProblem)) {
                  <span class="badge bad" title="Plugin with missing or late masters">plugin</span>
                }
                @if (has(row.flags, F.Dirty)) {
                  <span class="badge warn" title="LOOT: dirty plugin">dirty</span>
                } @else if (has(row.flags, F.LootWarning)) {
                  <span class="badge warn" title="LOOT warning or error">LOOT</span>
                }
                @if (row.hasNotes) {
                  <span class="badge" title="Has notes">note</span>
                }
              </span>
              <span class="c-cat muted">
                @for (t of row.tags; track t) {
                  <span class="tag">{{ t }}</span>
                }
                {{ row.category ?? '' }}</span
              >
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
        @if (details(); as d) {
          <div class="grid3">
            <div>
              <h3>Notes</h3>
              <textarea class="st-input notes" rows="4" [value]="d.notes" (change)="saveNotes(d, $any($event.target).value)"></textarea>
              <h3>Tags</h3>
              <input
                class="st-input tags"
                placeholder="comma separated"
                [value]="d.tags.join(', ')"
                (change)="saveTags(d, $any($event.target).value)"
              />
              @if (d.meta.hasMo2Notes) {
                <p class="muted small">MO2 has notes for this mod as well (meta.ini).</p>
              }
              @if (d.meta.installationFile) {
                <p class="muted small">Installed from {{ d.meta.installationFile }}</p>
              }
            </div>
            <div>
              @if (d.findings; as f) {
                <h3>Findings</h3>
                <ul>
                  @for (dll of f.dlls; track dll.file) {
                    <li [class.bad]="isBroken(dll.state)">
                      SKSE {{ dll.name }}: {{ dll.state }}
                      @if (dll.reason; as why) {
                        <div class="why">{{ why }}</div>
                      }
                    </li>
                  }
                  @for (p of f.plugins; track p.index) {
                    @for (m of p.missingMasters; track m) {
                      <li class="bad">{{ p.name }}: master {{ m }} missing</li>
                    }
                    @for (m of p.lateMasters; track m) {
                      <li class="bad">{{ p.name }}: master {{ m }} loads later</li>
                    }
                    @if (p.error) {
                      <li class="bad">{{ p.name }}: {{ p.error }}</li>
                    }
                    @if (p.loot; as l) {
                      @for (msg of l.messages; track $index) {
                        <li [class.bad]="msg.severity === 'Error'" [class.warn]="msg.severity === 'Warn'">{{ p.name }}: {{ msg.text }}</li>
                      }
                      @if (l.dirty.length) {
                        <li class="warn">{{ p.name }}: dirty, clean with {{ l.dirty[0]?.utility }}</li>
                      }
                    }
                  } @empty {
                    @if (!f.dlls.length) {
                      <li class="muted">No plugins or SKSE plugins.</li>
                    }
                  }
                </ul>
                <h3>Requires ({{ f.requires.length }})</h3>
                <p class="small">{{ f.requires.join(', ') || '—' }}</p>
                <h3>Required by ({{ f.requiredBy.length }})</h3>
                <p class="small">{{ f.requiredBy.join(', ') || '—' }}</p>
              } @else {
                <p class="muted">Findings appear after the analysis.</p>
              }
            </div>
            <div>
              <h3>Overwrites ({{ d.overwrites.length }})</h3>
              <ul>
                @for (p of d.overwrites; track p.name) {
                  <li>
                    <span class="st-icon win" style="--icon: var(--st-icon-win)"></span>{{ p.name }}
                    <span class="muted">{{ p.files }}</span>
                  </li>
                } @empty {
                  <li class="muted">nothing</li>
                }
              </ul>
              <h3>Overwritten by ({{ d.overwrittenBy.length }})</h3>
              <ul>
                @for (p of d.overwrittenBy; track p.name) {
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
      grid-template-columns: 56px minmax(200px, 1fr) 72px 150px 200px 120px 80px;
      align-items: center;
      gap: var(--st-space-2);
      padding: 0 var(--st-space-3);
      height: 100%;
    }
    .header .sort {
      all: unset;
      cursor: pointer;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      user-select: none;
    }
    .header .sort:hover,
    .header .sort:focus-visible {
      color: var(--st-color-fg);
    }
    .arrow {
      display: inline-block;
      width: 1.2em;
      font-size: 0.8em;
      padding-left: 2px;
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
    .grid3 {
      display: grid;
      grid-template-columns: 1fr 1.4fr 1fr;
      gap: var(--st-space-3);
    }
    .notes,
    .tags {
      width: 100%;
    }
    .notes {
      height: auto;
      padding: var(--st-space-1) var(--st-space-2);
      resize: vertical;
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 3px;
    }
    .chip {
      height: 22px;
      padding: 0 var(--st-space-2);
      border: 1px solid var(--st-color-border);
      border-radius: 11px;
      background: transparent;
      color: var(--st-color-fg);
      font: inherit;
      font-size: var(--st-font-size-small);
      cursor: pointer;
    }
    .chip.on {
      border-color: var(--st-color-accent);
      background: color-mix(in srgb, var(--st-color-accent) 25%, transparent);
    }
    .chip:disabled {
      color: var(--st-color-fg-disabled);
      cursor: default;
    }
    .c-state {
      display: flex;
      gap: 3px;
    }
    .badge,
    .tag {
      padding: 0 5px;
      border-radius: 8px;
      background: var(--st-color-surface-2);
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .tag {
      margin-right: 3px;
      color: var(--st-color-fg);
    }
    .badge.bad {
      background: color-mix(in srgb, var(--st-color-danger) 25%, transparent);
      color: var(--st-color-fg);
    }
    .badge.warn {
      background: color-mix(in srgb, var(--st-color-warning) 25%, transparent);
      color: var(--st-color-fg);
    }
    .why {
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .bad {
      color: var(--st-color-danger);
    }
    .warn {
      color: var(--st-color-warning);
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    p {
      margin: 2px 0;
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
  private readonly ws = inject(Workspace);
  readonly F = ModFlag;
  readonly chips = CHIPS;

  readonly session = input.required<OpenResult>();
  /** Fires once the first rows are in the DOM (used for measurements). */
  readonly firstRows = output<void>();

  private readonly list = viewChild.required(VirtualList);
  readonly count = signal(0);
  readonly rows = signal<(ModRow | undefined)[]>([]);
  readonly filter = signal('');
  readonly flags = signal(0);
  readonly sort = signal<{ key: ModSortKey; desc: boolean }>({ key: 'priority', desc: false });
  readonly columns = MOD_COLUMNS;
  readonly selected = signal<ModRow | null>(null);
  readonly details = signal<ModDetails | null>(null);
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
    // Filter requests from the dashboard, and fresh flags after an analysis.
    effect(() => {
      const req = this.ws.modFlagRequest();
      if (!req) return;
      untracked(() => {
        this.ws.modFlagRequest.set(null);
        this.flags.set(req.flags);
        void this.applyFilter();
      });
    });
    effect(() => {
      if (this.ws.analysis()) untracked(() => void this.applyFilter(false));
    });
  }

  has(flags: number, flag: number): boolean {
    return (flags & flag) !== 0;
  }

  chipCount(flag: number): number {
    return flagCount(this.ws.analysis()?.flagCounts ?? [], flag);
  }

  toggleFlag(flag: number) {
    this.flags.update((f) => f ^ flag);
    void this.applyFilter();
  }

  isBroken(state: string): boolean {
    return state === 'Incompatible' || state === 'MissingAddressLibrary' || state === 'Error';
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

  /** Header click: sort by the column, a second click reverses it (in the backend). */
  async sortBy(key: ModSortKey) {
    this.sort.update((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: false }));
    const client = this.client ?? (await this.backend.ready);
    const gen = ++this.generation;
    const { desc } = this.sort();
    const n = await client.setModSort(this.session().handle, key, desc);
    if (gen !== this.generation) return;
    this.lastRange = { start: 0, end: 0 };
    this.list().scrollToIndex(0);
    this.reset(n);
  }

  setFilter(text: string) {
    this.filter.set(text);
    void this.applyFilter();
  }

  /** Applies text and flags in the backend; `toTop` scrolls back to the first row. */
  private async applyFilter(toTop = true) {
    const client = this.client ?? (await this.backend.ready);
    const gen = ++this.generation;
    const n = await client.setModFilter(this.session().handle, this.filter(), this.flags());
    if (gen !== this.generation) return;
    if (toTop) {
      this.lastRange = { start: 0, end: 0 };
      this.list().scrollToIndex(0);
    }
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
    this.details.set(null);
    const client = this.client ?? (await this.backend.ready);
    const d = await client.modDetails(this.session().handle, row.index);
    if (this.selected()?.index === row.index) this.details.set(d);
  }

  async saveNotes(d: ModDetails, notes: string) {
    const client = this.client ?? (await this.backend.ready);
    await client.setModNotes(this.session().handle, d.index, notes);
    await this.afterAnnotationChange(d.index);
  }

  async saveTags(d: ModDetails, text: string) {
    const client = this.client ?? (await this.backend.ready);
    const tags = text
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    await client.setModTags(this.session().handle, d.index, tags);
    await this.afterAnnotationChange(d.index);
  }

  /** The backend re-applied the filter; reload rows, details and counts. */
  private async afterAnnotationChange(index: number) {
    const client = this.client ?? (await this.backend.ready);
    const n = await client.setModFilter(this.session().handle, this.filter(), this.flags());
    this.reset(n);
    void this.ws.refreshCounts();
    if (this.selected()?.index === index) this.details.set(await client.modDetails(this.session().handle, index));
  }
}
