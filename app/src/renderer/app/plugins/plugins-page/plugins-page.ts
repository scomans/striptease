// Plugin list (PLAN 4.6.3/4.6.4): load order with flags, masters, record conflicts and
// LOOT results. Filtering happens in the backend; the list fetches visible slices.
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import type {
  LootSortResult,
  PluginDetails,
  PluginFilterMode,
  PluginPins,
  PluginRow,
  PluginSortKey,
  PluginStatus,
} from '../../../../shared/backend-api';
import { RowCache } from '../../shell/virtual-list/row-cache';
import { Backend, Themes } from '../../shell/services';
import { VirtualList } from '../../shell/virtual-list/virtual-list';
import { Workspace } from '../../shell/workspace';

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
  templateUrl: './plugins-page.html',
  styleUrl: './plugins-page.css',
})
export class PluginsPage {
  readonly ws = inject(Workspace);
  /** Query parameter from `Pages.showPlugins` (a single name comes as a string). */
  readonly showPlugins = input<string | string[]>();
  /** The plugins to jump to, until the jump is done. */
  private readonly focus = linkedSignal(() => {
    const names = this.showPlugins();
    return names === undefined ? null : { names: [names].flat() };
  });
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
      if (this.focus() && this.ws.analysis()) untracked(() => void this.apply(false));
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
    const f = this.focus();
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
    if (!this.ws.analyzing()) this.focus.set(null);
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
