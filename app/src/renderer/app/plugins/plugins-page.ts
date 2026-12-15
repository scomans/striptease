// Plugin list (PLAN 4.6.3/4.6.4): load order with flags, masters, record conflicts and
// LOOT results. Filtering happens in the backend; the list fetches visible slices.
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';

import type {
  LootSortResult,
  PluginDetails,
  PluginFilterMode,
  PluginPins,
  PluginRow,
  PluginSortKey,
  PluginStatus,
} from '../../../shared/backend-api';
import { RowCache } from '../shell/row-cache';
import { Backend, Themes } from '../shell/services';
import { VirtualList } from '../shell/virtual-list';
import { Workspace } from '../shell/workspace';

const MODES: { mode: PluginFilterMode; label: string }[] = [
  { mode: 'all', label: 'All' },
  { mode: 'active', label: 'Active' },
  { mode: 'problems', label: 'Problems' },
  { mode: 'loot', label: 'LOOT warnings' },
  { mode: 'conflicts', label: 'Losing records' },
  { mode: 'eslEligible', label: 'Could be ESL' },
];

/** Header columns; each sorts the list in the backend. */
const PLUGIN_COLUMNS: { key: PluginSortKey | null; label: string; cls: string }[] = [
  { key: null, label: '', cls: 'c-check' },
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
      <select
        class="st-select mode"
        title="Which plugins to show"
        [class.on]="mode() !== 'all'"
        [value]="mode()"
        (change)="setMode($any($event.target).value)"
      >
        @for (m of modes; track m.mode) {
          <option [value]="m.mode" [selected]="mode() === m.mode">{{ m.label }}</option>
        }
      </select>
      <span class="counts muted">
        {{ cache.count() }}
        @if (status(); as st) {
          ·
          <span class="limits" [class.bad]="st.activeRegular > st.maxRegular" title="Active regular plugins (the game loads at most 254)"
            >{{ st.activeRegular }}/{{ st.maxRegular }}</span
          >
          ·
          <span class="limits" [class.bad]="st.activeLight > st.maxLight" title="Active light plugins (ESL, at most 4096)"
            >{{ st.activeLight }}/{{ st.maxLight }} ESL</span
          >
        }
      </span>
      <span class="st-spacer"></span>
      <span class="sort-group">
        <span class="muted">Sort</span>
        <button
          class="st-button"
          [disabled]="readOnly() || sorting() || !ws.analysis()"
          title="Sort the load order with LOOT (preview first)"
          (click)="lootPreview()"
        >
          {{ sorting() ? 'Sorting…' : 'LOOT' }}
        </button>
        <button
          class="st-button st-ai"
          [title]="
            'Opens the terminal: ' +
            ws.agentName() +
            ' looks at the load order and proposes LOOT rules with reasons. You approve them on the Changes page.'
          "
          (click)="ws.runInTerminal({ task: 'sort-plugins' })"
        >
          {{ ws.agentName() }}
        </button>
      </span>
    </div>
    @for (w of status()?.warnings ?? []; track w) {
      <div class="st-banner warnbar">{{ w }}</div>
    }
    @if (status(); as st) {
      @if (st.missingMasterPlugins.length) {
        <div class="st-banner warnbar">
          <span
            [title]="
              st.missingMasterPlugins.join(
                '
'
              )
            "
            >{{ st.missingMasterPlugins.length }} active plugin(s) need a master that is not loaded; the game crashes on start.</span
          >
          <span class="st-spacer"></span>
          <button
            class="st-button"
            [disabled]="readOnly()"
            title="Switches them off (and the plugins that depend on them). They are remembered and can be switched on again once their masters are back."
            (click)="disableMissingMasters()"
          >
            Switch them off
          </button>
        </div>
      }
      @if (st.switchedOff.length) {
        <div class="st-banner">
          <span
            [title]="
              st.switchedOff.join(
                '
'
              )
            "
            >{{ st.switchedOff.length }} plugin(s) were switched off for missing masters{{
              st.restorable.length ? '; ' + st.restorable.length + ' can be switched on again.' : '.'
            }}</span
          >
          <span class="st-spacer"></span>
          <button
            class="st-button"
            [disabled]="readOnly() || !st.restorable.length"
            [title]="
              st.restorable.length
                ? st.restorable.join(
                    '
'
                  )
                : 'Their masters are still missing'
            "
            (click)="restoreMissingMasters()"
          >
            Switch back on
          </button>
        </div>
      }
    }
    @if (preview(); as pv) {
      <div class="st-banner preview">
        @if (pv.moved) {
          LOOT would move {{ pv.moved }} plugin(s).
          <span class="st-spacer"></span>
          <button class="st-button primary" (click)="lootApply()">Apply new order</button>
        } @else {
          The load order already matches LOOT.
          <span class="st-spacer"></span>
        }
        <button class="st-button ghost" (click)="preview.set(null)">Close</button>
      </div>
    }
    @if (error()) {
      <div class="st-banner">
        {{ error() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="error.set('')">Dismiss</button>
      </div>
    }
    <div class="header-clip">
      <div class="header cols" [style.transform]="'translateX(' + -scrollLeft() + 'px)'">
        @for (c of columns; track c.cls) {
          @if (!c.key) {
            <span [class]="c.cls"></span>
          } @else {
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
        }
      </div>
    </div>
    @if (ws.analysis()) {
      <st-virtual-list class="list" [count]="cache.count()" [rowHeight]="themes.rowHeight()" (rangeChange)="cache.load($event)">
        <ng-template let-i>
          @let p = cache.rows()[i];
          @if (p) {
            <div
              class="cols row"
              [class.inactive]="!p.active"
              [class.selected]="p.index === selected()?.info?.index || picked().has(p.name)"
              [class.is-master]="related().masters.has(p.name.toLowerCase())"
              [class.is-dependent]="related().dependents.has(p.name.toLowerCase())"
              [attr.title]="relationTitle(p)"
              tabindex="0"
              (mousedown)="down($event, p, i)"
              (keydown.enter)="select(p)"
            >
              <span class="c-check">
                <input
                  type="checkbox"
                  [checked]="p.active"
                  [disabled]="readOnly() || p.implicit"
                  [title]="p.implicit ? 'Loaded by the game itself' : ''"
                  (mousedown)="$event.stopPropagation()"
                  (click)="$event.preventDefault(); toggleActive(p)"
                />
              </span>
              <span class="c-idx muted">{{ p.index }}</span>
              <span class="c-name" [title]="p.name"
                >{{ p.name }}
                @if (pinOf(p.name); as pin) {
                  <span class="pin" [title]="pin === 'last' ? 'Always loaded last (pinned)' : 'Position locked'">{{
                    pin === 'last' ? '⤓' : '🔒'
                  }}</span>
                }
              </span>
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
      @if (dropLine() !== null) {
        <div class="drop-line" [style.top.px]="dropLine()"></div>
      }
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
        <div class="tool-row">
          <button class="st-button" (click)="xedit(d.info.name, false)">Open in xEdit</button>
          <button
            class="st-button"
            title="Also loads the plugins that change the same records differently"
            (click)="xedit(d.info.name, true)"
          >
            …with conflicting plugins
          </button>
          @if (d.loot?.dirty?.length) {
            <button class="st-button" [disabled]="readOnly()" (click)="clean(d.info.name)">Clean (QuickAutoClean)</button>
          }
          @if (d.info.eslEligible && !d.info.isLight) {
            <button class="st-button" [disabled]="readOnly()" (click)="flagEsl(d.info.name)">Flag as ESL</button>
          }
          <button class="st-button ghost" [disabled]="realBusy()" (click)="showReal(d.info.name)">Real conflicts</button>
          @if (pinOf(d.info.name); as held) {
            <button
              class="st-button"
              [disabled]="readOnly()"
              [title]="held === 'last' ? 'Always loaded last' : 'Locked at its position'"
              (click)="pin(d.info.name, 'none')"
            >
              Release {{ held === 'last' ? 'pin' : 'lock' }}
            </button>
          } @else if (!d.info.implicit) {
            <button
              class="st-button"
              [disabled]="readOnly()"
              title="Keeps it at the end of the load order, also after LOOT and new installs (generated patches: Synthesis, DynDOLOD, PGPatcher)"
              (click)="pin(d.info.name, 'last')"
            >
              Keep last
            </button>
            <button
              class="st-button"
              [disabled]="readOnly()"
              title="Keeps it at this load-order index, also against LOOT; moving it by hand moves the lock"
              (click)="pin(d.info.name, 'lock')"
            >
              Lock position
            </button>
          }
        </div>
        @if (real(); as r) {
          @if (r.plugin === d.info.name) {
            <p class="small">
              @if (r.conflicts.length) {
                Changes the same records differently:
                @for (c of r.conflicts; track c.plugin) {
                  <span class="real" [title]="c.identical + ' identical'"
                    >{{ c.loadsAfter ? '▼' : '▲' }} {{ c.plugin }} <span class="muted">{{ c.differing }}</span></span
                  >
                }
              } @else {
                <span class="muted">No other plugin changes its records differently ({{ r.candidates }} checked).</span>
              }
              <span class="muted"> · {{ r.ms }} ms</span>
            </p>
          }
        }
        <div class="cols3">
          <div>
            <h3>Masters ({{ d.info.masters.length }})</h3>
            @if (d.info.masters.length || d.dependents.length) {
              <p class="muted small">
                In the list: <span class="legend-master"></span>masters · <span class="legend-dependent"></span
                >{{ d.dependents.length }} plugin(s) that need this one
              </p>
            }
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
            @if (d.info.eslOutOfRange) {
              <p class="bad small">
                ESL-flagged, but its own records lie outside the light range (0x800–0xFFF): the game misreads them. Remove the ESL flag or
                compact the plugin in xEdit first.
              </p>
            }
            @for (x of d.info.staleMasterRefs; track x.master) {
              <p class="bad small" [title]="'For example ' + x.examples.join(', ')">
                Overrides {{ x.records }} record(s) that {{ x.master }} does not have. Usually the master was compacted after this patch was
                made; the patch needs an update for the current version of {{ x.master }}.
              </p>
            }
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
    .tool-row {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin: var(--st-space-2) 0;
    }
    .real {
      margin-right: var(--st-space-2);
      white-space: nowrap;
    }
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      position: relative;
    }
    .filter {
      display: flex;
      align-items: center;
      gap: var(--st-space-1);
      color: var(--st-color-fg-muted);
    }
    .filter {
      flex: 1 1 160px;
      max-width: 260px;
    }
    .filter .st-input {
      flex: 1;
      min-width: 0;
    }
    .mode.on {
      border-color: var(--st-color-accent);
    }
    .counts {
      white-space: nowrap;
      font-size: var(--st-font-size-small);
    }
    .sort-group {
      display: flex;
      align-items: center;
      gap: var(--st-space-1);
    }
    .c-check {
      display: flex;
      justify-content: center;
    }
    .c-check input {
      margin: 0;
    }
    .limits {
      color: var(--st-color-fg-muted);
    }
    .limits.bad {
      color: var(--st-color-danger);
    }
    .warnbar,
    .preview {
      margin: var(--st-space-1) var(--st-space-3);
    }
    .warnbar {
      background: color-mix(in srgb, var(--st-color-warning) 20%, transparent);
    }
    .preview {
      background: color-mix(in srgb, var(--st-color-accent) 18%, transparent);
    }
    .drop-line {
      position: absolute;
      left: 0;
      right: 0;
      height: 2px;
      margin-top: -1px;
      background: var(--st-color-accent);
      pointer-events: none;
    }
    .row {
      user-select: none;
    }
    .cols {
      display: grid;
      grid-template-columns: 24px 48px minmax(176px, 2fr) 84px 64px 72px 150px minmax(100px, 1fr);
      align-items: center;
      gap: var(--st-space-2);
      padding: 0 var(--st-space-3);
      height: 100%;
      /* Below 800px the list scrolls sideways; the header follows (scrollLeft). */
      min-width: 800px;
      box-sizing: border-box;
    }
    .header-clip {
      flex: none;
      overflow: hidden;
      border-bottom: 1px solid var(--st-color-border);
      background: var(--st-color-surface);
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
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
      background: var(--st-color-surface);
    }
    .list {
      flex: 1;
      --vl-min-width: 800px;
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
    /* Masters and dependents of the selected plugin (PLAN Phase 9). */
    .pin {
      margin-left: 4px;
      font-size: var(--st-font-size-small);
      color: var(--st-color-fg-muted);
    }
    .row.is-master {
      box-shadow: inset 3px 0 0 var(--st-color-info);
      background: color-mix(in srgb, var(--st-color-info) 12%, transparent);
    }
    .row.is-dependent {
      box-shadow: inset 3px 0 0 var(--st-color-warning);
      background: color-mix(in srgb, var(--st-color-warning) 12%, transparent);
    }
    .legend-master,
    .legend-dependent {
      display: inline-block;
      width: 10px;
      height: 10px;
      margin-right: 3px;
      vertical-align: -1px;
    }
    .legend-master {
      background: var(--st-color-info);
    }
    .legend-dependent {
      background: var(--st-color-warning);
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
  private readonly destroyRef = inject(DestroyRef);
  readonly status = signal<PluginStatus | null>(null);
  readonly pins = signal<PluginPins>({ last: [], locked: [] });
  readonly preview = signal<LootSortResult | null>(null);
  readonly sorting = signal(false);
  readonly error = signal('');
  /** Selected plugin names (for toggling and dragging several). */
  readonly picked = signal<ReadonlySet<string>>(new Set());
  readonly dropLine = signal<number | null>(null);
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  private anchor = 0;
  /** The next analysis came from an edit here: keep the scroll position. */
  private keepScroll = false;
  private dragging: { names: string[]; startY: number; y: number; active: boolean; row: PluginRow; target: number | null } | null = null;
  private autoScroll?: ReturnType<typeof setInterval>;
  private readonly list = viewChild(VirtualList);
  /** Horizontal scroll of the list, mirrored by the header. */
  readonly scrollLeft = signal(0);
  readonly modes = MODES;

  readonly text = signal('');
  readonly mode = signal<PluginFilterMode>('active');
  readonly selected = signal<PluginDetails | null>(null);
  /** Direct masters and dependents of the selected plugin (lowercase), highlighted in the list. */
  readonly related = computed(() => {
    const d = this.selected();
    return {
      masters: new Set((d?.info.masters ?? []).map((m) => m.toLowerCase())),
      dependents: new Set((d?.dependents ?? []).map((m) => m.toLowerCase())),
    };
  });
  /** Real (content) conflicts of the selected plugin, on request. */
  readonly real = signal<{
    plugin: string;
    candidates: number;
    conflicts: { plugin: string; differing: number; identical: number; loadsAfter: boolean }[];
    ms: number;
  } | null>(null);
  readonly realBusy = signal(false);
  readonly sort = signal<{ key: PluginSortKey; desc: boolean }>({ key: 'index', desc: false });
  readonly columns = PLUGIN_COLUMNS;
  readonly cache = new RowCache<PluginRow>(async (start, count, signal) => {
    const s = this.ws.session();
    if (!s) return [];
    return (await this.backend.ready).pluginRows(s.handle, start, count, { signal });
  });

  constructor() {
    // The header follows the list's horizontal scroll (the list exists once analyzed).
    effect((onCleanup) => {
      const el = this.list()?.scrollElement;
      if (!el) return;
      const onScroll = () => {
        if (el.scrollLeft !== this.scrollLeft()) this.scrollLeft.set(el.scrollLeft);
      };
      el.addEventListener('scroll', onScroll, { passive: true });
      onCleanup(() => el.removeEventListener('scroll', onScroll));
    });
    effect(() => {
      if (this.ws.analysis()) {
        untracked(() => {
          const keep = this.keepScroll;
          this.keepScroll = false;
          void this.apply(!keep);
          void this.loadStatus();
        });
      }
    });
    // A jump request (e.g. from the installer's plugin report) while the page is open.
    effect(() => {
      if (this.ws.pluginFocus() && this.ws.analysis()) untracked(() => void this.apply(false));
    });
    this.destroyRef.onDestroy(() => {
      clearInterval(this.autoScroll);
      window.removeEventListener('mousemove', this.onMove);
      window.removeEventListener('mouseup', this.onUp);
    });
  }

  private async loadStatus() {
    const s = this.ws.session();
    if (!s) return;
    try {
      const api = await this.backend.ready;
      this.status.set(await api.pluginStatus(s.handle));
      this.pins.set(await api.pluginPins(s.handle));
    } catch {
      this.status.set(null);
    }
  }

  private async apply(toTop = true) {
    const s = this.ws.session();
    if (!s) return;
    const gen = this.cache.begin();
    const n = await (await this.backend.ready).setPluginFilter(s.handle, this.text(), this.mode());
    if (!this.cache.current(gen)) return;
    const range = this.cache.lastRange;
    this.cache.reset(n);
    if (toTop) this.list()?.scrollToIndex(0);
    this.list()?.resetRange();
    void this.cache.load(toTop || range.end === 0 ? { start: 0, end: Math.min(n, 60) } : range);
    await this.applyFocus();
  }

  /**
   * Scrolls to and selects the plugins of a pending jump request. Shows all plugins when
   * the filter hides them. The request stays until an analysis is no longer running, so
   * the rows of the fresh analysis get the jump too.
   */
  private async applyFocus() {
    const f = this.ws.pluginFocus();
    const s = this.ws.session();
    const first = f?.names[0];
    if (!f || !s || first === undefined) return;
    const api = await this.backend.ready;
    const pos = await api.pluginVisiblePosition(s.handle, first);
    if (pos === null) {
      if (this.mode() !== 'all' || this.text()) {
        this.mode.set('all');
        this.text.set('');
        await this.apply(false);
      }
      return;
    }
    if (!this.ws.analyzing()) this.ws.pluginFocus.set(null);
    this.list()?.scrollToIndex(Math.max(0, pos - 5));
    this.picked.set(new Set(f.names));
    this.anchor = pos;
    const [row] = await api.pluginRows(s.handle, pos, 1);
    if (row) await this.select(row);
  }

  /** After an edit: re-run the analysis right away (the rows come from it). */
  private edited() {
    this.keepScroll = true;
    this.ws.afterEdit(undefined, 0);
  }

  private async run(f: (handle: number) => Promise<unknown>) {
    const s = this.ws.session();
    if (!s) return;
    this.error.set('');
    try {
      await f(s.handle);
      this.edited();
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    }
  }

  toggleActive(p: PluginRow) {
    if (this.readOnly() || p.implicit) return;
    const names = this.picked().has(p.name) && this.picked().size > 1 ? [...this.picked()] : [p.name];
    const active = !p.active;
    // Optimistic: show the new state until the analysis has the real one.
    this.cache.rows.update((rows) => rows.map((r) => (r && names.includes(r.name) && !r.implicit ? { ...r, active } : r)));
    return this.run(async (h) => (await this.backend.ready).setPluginsActive(h, names, active));
  }

  pinOf(name: string): 'last' | 'lock' | null {
    const k = name.toLowerCase();
    const p = this.pins();
    if (p.last.some((n) => n.toLowerCase() === k)) return 'last';
    return p.locked.some((l) => l.name.toLowerCase() === k) ? 'lock' : null;
  }

  /** Pins the picked plugins (or `name` alone when it is not among them). */
  pin(name: string, mode: 'last' | 'lock' | 'none') {
    const names = this.picked().has(name) && this.picked().size > 1 ? [...this.picked()] : [name];
    return this.run(async (h) => (await this.backend.ready).pinPlugins(h, names, mode));
  }

  disableMissingMasters() {
    return this.run(async (h) => (await this.backend.ready).disableMissingMasterPlugins(h));
  }

  restoreMissingMasters() {
    return this.run(async (h) => (await this.backend.ready).restoreMissingMasterPlugins(h));
  }

  async lootPreview() {
    const s = this.ws.session();
    if (!s) return;
    this.sorting.set(true);
    this.error.set('');
    try {
      this.preview.set(await (await this.backend.ready).lootSortPlugins(s.handle, false));
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.sorting.set(false);
    }
  }

  async lootApply() {
    this.preview.set(null);
    this.sorting.set(true);
    await this.run(async (h) => (await this.backend.ready).lootSortPlugins(h, true));
    this.sorting.set(false);
  }

  // ----- selection and drag (load order only) ----------------------------------------

  private canDrag(): boolean {
    return !this.readOnly() && this.sort().key === 'index' && !this.sort().desc;
  }

  down(e: MouseEvent, p: PluginRow, pos: number) {
    if (e.button !== 0) return;
    const sel = this.picked();
    if (e.shiftKey) {
      e.preventDefault();
      const [lo, hi] = this.anchor < pos ? [this.anchor, pos] : [pos, this.anchor];
      const names = this.cache
        .rows()
        .slice(lo, hi + 1)
        .filter((r): r is PluginRow => !!r)
        .map((r) => r.name);
      this.picked.set(new Set(names));
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(sel);
      if (next.has(p.name)) next.delete(p.name);
      else next.add(p.name);
      this.picked.set(next);
      this.anchor = pos;
      return;
    }
    const keep = sel.has(p.name) && sel.size > 1;
    if (!keep) this.picked.set(new Set([p.name]));
    this.anchor = pos;
    this.dragging = { names: keep ? [...sel] : [p.name], startY: e.clientY, y: e.clientY, active: false, row: p, target: null };
    window.addEventListener('mousemove', this.onMove);
    window.addEventListener('mouseup', this.onUp);
  }

  private readonly onMove = (e: MouseEvent) => {
    const d = this.dragging;
    if (!d) return;
    d.y = e.clientY;
    if (!d.active) {
      if (Math.abs(e.clientY - d.startY) < 5 || !this.canDrag()) return;
      d.active = true;
      // Keeps scrolling while the pointer rests near the top or bottom edge.
      clearInterval(this.autoScroll);
      this.autoScroll = setInterval(() => this.edgeScroll(), 30);
    }
    this.place(e.clientY);
  };

  private edgeScroll() {
    const d = this.dragging;
    const el = this.list()?.scrollElement;
    if (!d?.active || !el) return;
    const r = el.getBoundingClientRect();
    const edge = 32;
    let dy = 0;
    if (d.y < r.top + edge) dy = -Math.ceil((r.top + edge - d.y) / 2);
    else if (d.y > r.bottom - edge) dy = Math.ceil((d.y - (r.bottom - edge)) / 2);
    if (dy) {
      el.scrollTop += dy;
      this.place(d.y);
    }
  }

  /** Drop line and target for the pointer at `y`. */
  private place(y: number) {
    const d = this.dragging;
    const list = this.list();
    if (!d || !list) return;
    const el = list.scrollElement;
    const r = el.getBoundingClientRect();
    const h = this.themes.rowHeight();
    const offset = Math.max(0, y - r.top + el.scrollTop);
    const n = this.cache.count();
    let pos = Math.min(n, Math.round(offset / h));
    const row = this.cache.rows()[pos];
    const prev = this.cache.rows()[pos - 1];
    // Load-order index to insert before (`index` of the row below the line).
    d.target = row ? row.index : prev ? prev.index + 1 : null;
    if (d.target === null) pos = n;
    const host = (el.closest('st-plugins-page') as HTMLElement).getBoundingClientRect();
    this.dropLine.set(r.top - host.top + pos * h - el.scrollTop);
  }

  private readonly onUp = () => {
    clearInterval(this.autoScroll);
    window.removeEventListener('mousemove', this.onMove);
    window.removeEventListener('mouseup', this.onUp);
    const d = this.dragging;
    this.dragging = null;
    this.dropLine.set(null);
    if (!d) return;
    if (!d.active) {
      this.picked.set(new Set([d.row.name]));
      void this.select(d.row);
      return;
    }
    if (d.target === null) return;
    const target = d.target;
    void this.run(async (h) => (await this.backend.ready).movePlugins(h, d.names, target));
  };

  /** Header click: sort by the column, a second click reverses it (in the backend). */
  async sortBy(key: PluginSortKey | null) {
    if (!key) return;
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

  relationTitle(p: PluginRow): string | null {
    const name = this.selected()?.info.name;
    const key = p.name.toLowerCase();
    if (this.related().masters.has(key)) return `Master of ${name}`;
    if (this.related().dependents.has(key)) return `Needs ${name} as a master`;
    return null;
  }

  problemLabel(p: PluginRow): string {
    if (p.error) return 'unreadable';
    if (p.missingMasters) return 'missing master';
    if (p.lateMasters) return 'late master';
    if (p.eslOutOfRange) return 'ESL out of range';
    if (p.staleMasterRefs) return 'stale master refs';
    return 'problem';
  }

  problemTitle(p: PluginRow): string {
    if (p.error) return p.error;
    const parts: string[] = [];
    if (p.missingMasters || p.lateMasters) parts.push(`${p.missingMasters} missing, ${p.lateMasters} late master(s)`);
    if (p.eslOutOfRange) parts.push('ESL-flagged, but its own records lie outside the light range (0x800–0xFFF)');
    if (p.staleMasterRefs)
      parts.push(`${p.staleMasterRefs} override(s) of records its masters do not have (made before a master was compacted?)`);
    return parts.join('\n');
  }

  async select(p: PluginRow) {
    const s = this.ws.session();
    if (!s) return;
    this.selected.set(await (await this.backend.ready).pluginDetails(s.handle, p.index));
  }

  // ----- tools (PLAN Phase 7) ----------------------------------------------------------

  xedit(plugin: string, withConflicts: boolean) {
    void this.ws.runTool({ tool: 'xedit', action: 'open', params: { plugins: [plugin], withConflicts } });
  }

  clean(plugin: string) {
    if (!confirm(`Clean ${plugin} with xEdit QuickAutoClean?\n\nThe plugin is backed up first; the run can be reverted on the Tools page.`))
      return;
    void this.ws.runTool({ tool: 'xedit', action: 'quickAutoClean', params: { plugin } });
  }

  flagEsl(plugin: string) {
    void this.ws.runTool({ tool: 'eslflag', action: 'flag', params: { plugin } });
  }

  async showReal(plugin: string) {
    const s = this.ws.session();
    if (!s) return;
    this.realBusy.set(true);
    try {
      this.real.set(await (await this.backend.ready).recordConflicts(s.handle, plugin, 50));
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.realBusy.set(false);
    }
  }
}
