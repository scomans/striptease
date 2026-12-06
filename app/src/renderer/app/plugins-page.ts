// Plugin list (PLAN 4.6.3/4.6.4): load order with flags, masters, record conflicts and
// LOOT results. Filtering happens in the backend; the list fetches visible slices.
import { ChangeDetectionStrategy, Component, effect, inject, signal, untracked, viewChild } from '@angular/core';

import type { PluginDetails, PluginFilterMode, PluginRow, PluginSortKey } from '../../shared/backend-api';
import { RowCache } from './row-cache';
import { Backend, Themes } from './services';
import { VirtualList } from './virtual-list';
import { Workspace } from './workspace';

const MODES: { mode: PluginFilterMode; label: string }[] = [
  { mode: 'all', label: 'All' },
  { mode: 'active', label: 'Active' },
  { mode: 'problems', label: 'Problems' },
  { mode: 'loot', label: 'LOOT warnings' },
  { mode: 'conflicts', label: 'Losing records' },
  { mode: 'eslEligible', label: 'Could be ESL' },
];

/** Header columns; each sorts the list in the backend. */
const PLUGIN_COLUMNS: { key: PluginSortKey; label: string; cls: string }[] = [
  { key: 'index', label: '#', cls: 'c-idx' },
  { key: 'name', label: 'Plugin', cls: 'c-name' },
  { key: 'type', label: 'Type', cls: 'c-flags' },
  { key: 'records', label: 'Records', cls: 'c-rec' },
  { key: 'conflicts', label: 'Conflicts', cls: 'c-conf' },
  { key: 'state', label: 'State', cls: 'c-state' },
  { key: 'mod', label: 'Mod', cls: 'c-mod' },
];

@Component({
  selector: 'st-plugins-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList],
  template: `
    <div class="st-toolbar">
      <label class="filter">
        <span class="st-icon" style="--icon: var(--st-icon-search)"></span>
        <input class="st-input" placeholder="Filter plugins or mods" [value]="text()" (input)="setText($any($event.target).value)" />
      </label>
      <div class="modes">
        @for (m of modes; track m.mode) {
          <button class="st-button" [class.primary]="mode() === m.mode" (click)="setMode(m.mode)">{{ m.label }}</button>
        }
      </div>
      <span class="st-spacer"></span>
      <span class="muted">{{ cache.count() }} plugins</span>
    </div>
    <div class="header cols">
      @for (c of columns; track c.key) {
        <button
          type="button"
          [class]="'sort ' + c.cls"
          [attr.aria-sort]="sort().key === c.key ? (sort().desc ? 'descending' : 'ascending') : null"
          [title]="c.key === 'index' ? 'Load order' : 'Sort by ' + c.label"
          (click)="sortBy(c.key)"
        >
          {{ c.label }}<span class="arrow">{{ sort().key === c.key ? (sort().desc ? '▼' : '▲') : '' }}</span>
        </button>
      }
    </div>
    @if (ws.analysis()) {
      <st-virtual-list class="list" [count]="cache.count()" [rowHeight]="themes.rowHeight()" (rangeChange)="cache.load($event)">
        <ng-template let-i>
          @let p = cache.rows()[i];
          @if (p) {
            <div
              class="cols row"
              [class.inactive]="!p.active"
              [class.selected]="p.index === selected()?.info?.index"
              tabindex="0"
              (click)="select(p)"
              (keydown.enter)="select(p)"
            >
              <span class="c-idx muted">{{ p.index }}</span>
              <span class="c-name" [title]="p.name">{{ p.name }}</span>
              <span class="c-flags muted">{{ p.master ? 'master' : '' }}{{ p.light ? (p.master ? ' · ' : '') + 'light' : '' }}</span>
              <span class="c-rec muted">{{ p.records }}</span>
              <span class="c-conf" [title]="p.conflicts ? 'wins ' + p.wins + ', loses ' + p.loses : ''">
                @if (p.conflicts) {
                  <span class="win">{{ p.wins }}</span>/<span class="lose">{{ p.loses }}</span>
                }
              </span>
              <span class="c-state">
                @if (p.problem) {
                  <span class="badge bad" [title]="problemTitle(p)">{{ problemLabel(p) }}</span>
                }
                @if (p.loot === 'error') {
                  <span class="badge bad">LOOT</span>
                } @else if (p.loot === 'warning') {
                  <span class="badge warn">LOOT</span>
                }
                @if (p.dirty) {
                  <span class="badge warn">dirty</span>
                }
                @if (p.eslEligible) {
                  <span class="badge">ESL-able</span>
                }
              </span>
              <span class="c-mod muted" [title]="p.origin ?? 'Data folder'">{{ p.origin ?? 'Data' }}</span>
            </div>
          } @else {
            <div class="placeholder"></div>
          }
        </ng-template>
      </st-virtual-list>
    } @else {
      <div class="list center muted">{{ ws.analyzing() ? 'Analyzing…' : 'No analysis yet' }}</div>
    }
    @if (selected(); as d) {
      <aside class="details">
        <div class="details-head">
          <h2>{{ d.info.name }}</h2>
          <span class="muted">{{ d.info.origin ?? 'Data folder' }} · header {{ d.info.headerVersion.toFixed(2) }}</span>
          <span class="st-spacer"></span>
          <button class="st-button ghost" (click)="selected.set(null)">Close</button>
        </div>
        @if (d.info.error) {
          <p class="bad">{{ d.info.error }}</p>
        }
        <div class="cols3">
          <div>
            <h3>Masters ({{ d.info.masters.length }})</h3>
            <ul>
              @for (m of d.info.masters; track m) {
                <li [class.bad]="d.info.missingMasters.includes(m) || d.info.lateMasters.includes(m)">
                  {{ m }}
                  @if (d.info.missingMasters.includes(m)) {
                    — missing
                  } @else if (d.info.lateMasters.includes(m)) {
                    — loads later
                  }
                </li>
              }
            </ul>
            <p class="muted small">{{ d.info.records }} records: {{ d.info.newRecords }} new, {{ d.info.overrides }} overrides</p>
          </div>
          <div>
            <h3>Overrides ({{ d.overrides.length }})</h3>
            <ul>
              @for (o of d.overrides; track o.plugin) {
                <li>
                  <span class="win">▲</span> {{ o.plugin }} <span class="muted">{{ o.records }}</span>
                </li>
              } @empty {
                <li class="muted">no shared records with earlier plugins</li>
              }
            </ul>
            <h3>Overridden by ({{ d.overriddenBy.length }})</h3>
            <ul>
              @for (o of d.overriddenBy; track o.plugin) {
                <li>
                  <span class="lose">▼</span> {{ o.plugin }} <span class="muted">{{ o.records }}</span>
                </li>
              } @empty {
                <li class="muted">nothing</li>
              }
            </ul>
          </div>
          <div>
            <h3>LOOT</h3>
            @if (d.loot; as l) {
              <ul>
                @for (m of l.messages; track $index) {
                  <li [class.bad]="m.severity === 'Error'" [class.warn]="m.severity === 'Warn'">{{ m.text }}</li>
                }
                @for (x of l.dirty; track x.crc) {
                  <li class="warn">
                    Dirty ({{ x.itm }} ITM, {{ x.deletedReferences }} deleted refs, {{ x.deletedNavmeshes }} deleted navmeshes) — clean with
                    {{ x.utility }}
                  </li>
                }
                @for (r of l.missingRequirements; track r) {
                  <li class="warn">Requires {{ r }}</li>
                }
                @for (r of l.incompatibilities; track r) {
                  <li class="bad">Incompatible with {{ r }}</li>
                }
                @if (l.verifiedClean) {
                  <li class="ok">Verified clean</li>
                }
              </ul>
              @if (l.group) {
                <p class="muted small">Group: {{ l.group }}</p>
              }
            } @else {
              <p class="muted">No LOOT entries.</p>
            }
          </div>
        </div>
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
      width: 240px;
    }
    .modes {
      display: flex;
      gap: 2px;
    }
    .modes .st-button {
      height: 24px;
      padding: 0 var(--st-space-2);
    }
    .cols {
      display: grid;
      grid-template-columns: 56px minmax(220px, 2fr) 90px 70px 80px 190px minmax(140px, 1fr);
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
    .center {
      display: grid;
      place-items: center;
    }
    .row.inactive {
      color: var(--st-color-fg-disabled);
    }
    .row.selected {
      background: var(--st-color-selection);
    }
    .c-idx,
    .c-rec {
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .c-state {
      display: flex;
      gap: 3px;
    }
    .badge {
      padding: 0 5px;
      border-radius: 8px;
      background: var(--st-color-surface-2);
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .badge.bad {
      background: color-mix(in srgb, var(--st-color-danger) 25%, transparent);
      color: var(--st-color-fg);
    }
    .badge.warn {
      background: color-mix(in srgb, var(--st-color-warning) 25%, transparent);
      color: var(--st-color-fg);
    }
    .win {
      color: var(--st-color-conflict-win);
    }
    .lose {
      color: var(--st-color-conflict-lose);
    }
    .bad {
      color: var(--st-color-danger);
    }
    .warn {
      color: var(--st-color-warning);
    }
    .ok {
      color: var(--st-color-success);
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .placeholder {
      height: 100%;
    }
    .details {
      flex: none;
      max-height: 45%;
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
    .cols3 {
      display: grid;
      grid-template-columns: 1fr 1fr 1.3fr;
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
      padding: 1px 0;
    }
    p {
      margin: 2px 0;
    }
  `,
})
export class PluginsPage {
  readonly ws = inject(Workspace);
  readonly themes = inject(Themes);
  private readonly backend = inject(Backend);
  private readonly list = viewChild(VirtualList);
  readonly modes = MODES;

  readonly text = signal('');
  readonly mode = signal<PluginFilterMode>('active');
  readonly selected = signal<PluginDetails | null>(null);
  readonly sort = signal<{ key: PluginSortKey; desc: boolean }>({ key: 'index', desc: false });
  readonly columns = PLUGIN_COLUMNS;
  readonly cache = new RowCache<PluginRow>(async (start, count, signal) => {
    const s = this.ws.session();
    if (!s) return [];
    return (await this.backend.ready).pluginRows(s.handle, start, count, { signal });
  });

  constructor() {
    effect(() => {
      if (this.ws.analysis()) untracked(() => void this.apply());
    });
  }

  private async apply() {
    const s = this.ws.session();
    if (!s) return;
    const gen = this.cache.begin();
    const n = await (await this.backend.ready).setPluginFilter(s.handle, this.text(), this.mode());
    if (!this.cache.current(gen)) return;
    this.cache.reset(n);
    this.list()?.scrollToIndex(0);
    this.list()?.resetRange();
    void this.cache.load({ start: 0, end: Math.min(n, 60) });
  }

  /** Header click: sort by the column, a second click reverses it (in the backend). */
  async sortBy(key: PluginSortKey) {
    this.sort.update((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: false }));
    const s = this.ws.session();
    if (!s || !this.ws.analysis()) return;
    const gen = this.cache.begin();
    const n = await (await this.backend.ready).setPluginSort(s.handle, key, this.sort().desc);
    if (!this.cache.current(gen)) return;
    this.cache.reset(n);
    this.list()?.scrollToIndex(0);
    this.list()?.resetRange();
    void this.cache.load({ start: 0, end: Math.min(n, 60) });
  }

  setText(v: string) {
    this.text.set(v);
    void this.apply();
  }

  setMode(m: PluginFilterMode) {
    this.mode.set(m);
    void this.apply();
  }

  problemLabel(p: PluginRow): string {
    if (p.error) return 'unreadable';
    if (p.missingMasters) return 'missing master';
    if (p.lateMasters) return 'late master';
    return 'problem';
  }

  problemTitle(p: PluginRow): string {
    return p.error ?? `${p.missingMasters} missing, ${p.lateMasters} late master(s)`;
  }

  async select(p: PluginRow) {
    const s = this.ws.session();
    if (!s) return;
    this.selected.set(await (await this.backend.ready).pluginDetails(s.handle, p.index));
  }
}
