// Mod list of an opened profile (PLAN Phase 4, 4.6.10, 4.10, Phase 5): editing, nested
// separators, groups, pins, focus mode, jump to mod, hover card, filters, and installing
// from the downloads panel or files dropped from the desktop.
//
// The backend holds the list; this page keeps a sparse cache of fetched rows and asks
// for the chunks the VirtualList shows. Stale requests (fast scrolling, new filter)
// are cancelled or ignored. Every edit returns the new row count; the page then drops
// its cache and reloads the visible chunks.
import { NgComponentOutlet } from '@angular/common';
import {
  type Type,
  type AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  HostListener,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import type { ColumnPref } from '../../../../shared/app-api';
import {
  type BackendApi,
  type CategoryRow,
  type EditResult,
  type ReviewEntry,
  ModFlag,
  type ModHover,
  type ModRow,
  type ModSortKey,
  type OpenResult,
  flagCount,
} from '../../../../shared/backend-api';
import type { Client } from '../../../../shared/rpc';
import type { CategoriesData } from '../categories-dialog/categories-dialog';
import { ContextMenu, type MenuEntry } from '../../shell/context-menu/context-menu';
import { Dialogs, validateModName } from '../../shell/dialogs';
import { IgnoredConflictsDialog } from '../ignored-conflicts-dialog/ignored-conflicts-dialog';
import type { DownloadsActions } from '../../downloads/downloads-panel/downloads-panel';
import { FomodReviewDialog } from '../../downloads/fomod-review-dialog/fomod-review-dialog';
import { Installer, type Placement } from '../../downloads/installer';
import { ReconstructResultDialog } from '../../downloads/reconstruct-result-dialog/reconstruct-result-dialog';
import type { DetailsTab } from '../mod-details/mod-details';
import { type DropTarget, INDENT, ModListDrag } from '../mod-list-drag';
import { ModListView } from '../mod-list-view';
import type { ModInfoData, ModInfoResult } from '../mod-info-dialog/mod-info-dialog';
import { ModUpdates } from '../mod-updates';
import { JumpDialog } from '../jump-dialog/jump-dialog';
import { LayoutImportDialog } from '../layout-import-dialog/layout-import-dialog';
import { ModHoverCard } from '../mod-hover-card/mod-hover-card';
import { MoveDialog, type MoveTarget } from '../move-dialog/move-dialog';
import { separatorTitle } from '../../shell/format';
import { MOD_MENU } from '../../shell/context-menu/menu-catalogs';
import { Nexus } from '../../downloads/nexus-service';
import { Prefs } from '../../shell/prefs';
import { Backend, Themes, Trpc } from '../../shell/services';
import { Shortcuts } from '../../shell/shortcuts/shortcuts';
import { VirtualList } from '../../shell/virtual-list/virtual-list';
import type { Range } from '../../shell/virtual-list/virtual-list-base';
import { Pages } from '../../shell/pages';
import { type MeasuredList, SelftestProbe } from '../../shell/selftest-probe';
import { Workspace } from '../../shell/workspace';

interface ModColumn {
  id: string;
  key: ModSortKey | null;
  label: string;
  /** Name in the column menu (the header of some columns is short or empty). */
  menuLabel: string;
  cls: string;
  /** CSS display of the cell. */
  display: string;
  /** Cannot be hidden or moved. */
  fixed?: boolean;
}

/**
 * Columns of the mod list (PLAN Phase 8 "Spaltenkonfiguration"): the user can hide,
 * reorder and resize them (header context menu, drag the right edge of a header). The
 * sortable ones sort in the backend.
 */
const MOD_COLUMNS: ModColumn[] = [
  { id: 'check', key: null, label: '', menuLabel: 'Enabled', cls: 'c-check', display: 'flex', fixed: true },
  { id: 'prio', key: 'priority', label: '#', menuLabel: 'Priority', cls: 'c-prio', display: 'block' },
  { id: 'name', key: 'name', label: 'Mod', menuLabel: 'Mod', cls: 'c-name', display: 'block', fixed: true },
  { id: 'conf', key: 'conflicts', label: 'Conflicts', menuLabel: 'Conflicts', cls: 'c-conf', display: 'flex' },
  { id: 'state', key: 'state', label: 'State', menuLabel: 'State', cls: 'c-state', display: 'block' },
  { id: 'cat', key: 'category', label: 'Category / tags', menuLabel: 'Category / tags', cls: 'c-cat', display: 'block' },
  { id: 'files', key: null, label: 'Files', menuLabel: 'Files', cls: 'c-files', display: 'block' },
  { id: 'ver', key: 'version', label: 'Version', menuLabel: 'Version', cls: 'c-ver', display: 'block' },
  { id: 'id', key: 'nexus', label: 'Nexus ID', menuLabel: 'Nexus ID', cls: 'c-id', display: 'block' },
];

/** The mod list scrolls sideways below this width instead of squeezing its columns. */
const MOD_LIST_MIN_WIDTH = 980;

/** Default layout: widths in px (the Mod column's is its minimum; it takes the rest). */
export const MOD_COLUMN_DEFAULTS: ColumnPref[] = [
  { id: 'check', visible: true, width: 24 },
  { id: 'prio', visible: true, width: 48 },
  { id: 'name', visible: true, width: 240 },
  { id: 'conf', visible: true, width: 64 },
  { id: 'state', visible: true, width: 140 },
  { id: 'cat', visible: true, width: 180 },
  { id: 'files', visible: false, width: 72 },
  { id: 'ver', visible: true, width: 110 },
  { id: 'id', visible: true, width: 72 },
];

/** Quick filters above the list (a mod matches if it has any selected flag). */
const CHIPS: { flag: number; label: string }[] = [
  { flag: ModFlag.SkseBroken, label: 'SKSE broken' },
  { flag: ModFlag.PluginProblem, label: 'Plugin problems' },
  { flag: ModFlag.Dirty, label: 'Dirty' },
  { flag: ModFlag.LootWarning, label: 'LOOT' },
  { flag: ModFlag.UpdateAvailable, label: 'Updates' },
  { flag: ModFlag.Disabled, label: 'Disabled' },
  { flag: ModFlag.Unused, label: 'Unused' },
  { flag: ModFlag.HasHidden, label: 'Hidden files' },
  { flag: ModFlag.HasNotes, label: 'Notes' },
  { flag: ModFlag.HasTags, label: 'Tagged' },
  { flag: ModFlag.Fomod, label: 'FOMOD' },
  { flag: ModFlag.ConfigMod, label: 'Config mods' },
  { flag: ModFlag.NoSummary, label: 'No summary' },
  { flag: ModFlag.SummaryStale, label: 'Old summary' },
  { flag: ModFlag.NoCategory, label: 'No category' },
  { flag: ModFlag.NoTags, label: 'No tags' },
];

const DOWNLOADS_KEY = 'striptease.downloads.open';

const CHUNK = 100;
/** Drop computations for things that are not list entries (downloads, files). */
const CONFLICT_CLASS = ['', 'win', 'lose', 'both'];
const CONFLICT_TITLE = ['', 'Mostly overwrites others', 'Mostly overwritten', 'Overwrites and is overwritten'];

interface MenuState {
  x: number;
  y: number;
  row: ModRow;
  indices: number[];
}

@Component({
  selector: 'st-mod-list-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList, ModHoverCard, NgComponentOutlet, ContextMenu],
  host: { '[style]': 'columnVars()' },
  templateUrl: './mod-list-page.html',
  styleUrl: './mod-list-page.css',
})
export class ModListPage implements AfterViewInit, MeasuredList {
  readonly themes = inject(Themes);
  private readonly backend = inject(Backend);
  private readonly dialogs = inject(Dialogs);
  private readonly trpcClient = inject(Trpc).client;
  private readonly destroyRef = inject(DestroyRef);
  readonly ws = inject(Workspace);
  private readonly pages = inject(Pages);
  /** Survives the page: filters, sorting and focus mode of the session. */
  private readonly view = inject(ModListView);
  private readonly probe = inject(SelftestProbe);
  readonly installer = inject(Installer);
  readonly updater = inject(ModUpdates);
  private readonly nexus = inject(Nexus);
  readonly F = ModFlag;
  readonly chips = CHIPS;
  readonly prefs = inject(Prefs);
  readonly shortcuts = inject(Shortcuts);
  /** Column layout in effect (saved order, visibility, widths). */
  readonly columnPrefs = computed(() => this.prefs.columns(MOD_COLUMN_DEFAULTS));
  /** Visible columns in their order (the header). */
  readonly columnsShown = computed(() => {
    const byId = new Map(MOD_COLUMNS.map((c) => [c.id, c]));
    return this.columnPrefs()
      .filter((p) => p.visible || byId.get(p.id)?.fixed)
      .map((p) => byId.get(p.id)!)
      .filter(Boolean);
  });
  private resized = false;
  /** Live width while a column edge is dragged. */
  private readonly resizing = signal<{ id: string; width: number } | null>(null);
  /** CSS variables of the layout: grid template, order and display of every cell. */
  readonly columnVars = computed(() => {
    const byId = new Map(MOD_COLUMNS.map((c) => [c.id, c]));
    const live = this.resizing();
    const vars: string[] = [];
    const tracks: string[] = [];
    let min = 0;
    let order = 0;
    for (const p of this.columnPrefs()) {
      const c = byId.get(p.id);
      if (!c) continue;
      const shown = p.visible || c.fixed;
      const width = live?.id === p.id ? live.width : (p.width ?? 80);
      vars.push(`--o-${p.id}: ${order++}`, `--d-${p.id}: ${shown ? c.display : 'none'}`);
      if (!shown) continue;
      tracks.push(p.id === 'name' ? `minmax(${width}px, 1fr)` : `${width}px`);
      min += width + 8;
    }
    // Never narrower than 980px: below that the list scrolls sideways (the Mod column
    // takes the extra room when columns are hidden).
    vars.push(`--mod-cols: ${tracks.join(' ')}`, `--mod-min-width: ${Math.max(min + 32, MOD_LIST_MIN_WIDTH)}px`);
    return vars.join('; ');
  });
  readonly columnMenu = signal<{ x: number; y: number } | null>(null);
  readonly categories = signal<CategoryRow[]>([]);
  readonly categoryFilter = this.view.category;
  /** Categories as an indented list for the filter dropdown. */
  readonly categoryOptions = computed(() => {
    const rows = this.categories();
    const ids = new Set(rows.map((r) => r.id));
    const out: { row: CategoryRow; prefix: string }[] = [];
    const walk = (parent: number, prefix: string, seen: Set<number>) => {
      for (const r of rows.filter((x) => (ids.has(x.parent) ? x.parent : 0) === parent).sort((a, b) => a.name.localeCompare(b.name))) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        out.push({ row: r, prefix });
        walk(r.id, prefix + '  ', seen);
      }
    };
    walk(0, '', new Set());
    return out;
  });
  get columns() {
    return this.columnsShown();
  }
  readonly indent = INDENT;
  readonly conflictClass = CONFLICT_CLASS;
  readonly conflictTitles = CONFLICT_TITLE;
  readonly title = separatorTitle;

  /** The opened profile: the pages are only routed while one is open (see `App`). */
  readonly session = computed(() => this.ws.session() as OpenResult);
  /** Query parameters from `Pages.showMods` and `Pages.showMod`. */
  readonly showFlags = input<string>();
  readonly showMod = input<string>();

  private readonly list = viewChild.required(VirtualList);
  readonly count = signal(0);
  readonly rows = signal<(ModRow | undefined)[]>([]);
  readonly filter = this.view.filter;
  readonly flags = this.view.flags;
  /** Quick filter popup, opened above its button (the filter bar is at the bottom). */
  readonly filterMenu = signal<{ x: number; bottom: number } | null>(null);
  readonly activeChips = computed(() => CHIPS.filter((c) => (this.flags() & c.flag) !== 0));
  readonly sort = this.view.sort;
  /** Selected full-list indices. */
  readonly selection = signal<ReadonlySet<number>>(new Set());
  private anchor = 0;
  readonly pins = signal<ModRow[]>([]);
  /** MO2 Improved's pins for this profile, offered once. */
  readonly pinOffer = signal<string[]>([]);
  readonly focusCount = this.view.focusCount;
  /** Row drags, download drags and desktop drops. */
  readonly dnd = new ModListDrag({
    scrollElement: () => this.list().scrollElement,
    rowHeight: () => this.themes.rowHeight(),
    rows: () => this.rows(),
    count: () => this.count(),
    modCount: () => this.session().modCount,
    unfiltered: () => !this.filter() && !this.flags() && !this.focusCount(),
    canReorder: () => this.canDrag(),
    readOnly: () => this.readOnly(),
    rowByIndex: (i) => this.rowByIndex(i),
    // A click only selects the row; a double click opens the mod information.
    clicked: (row) => this.selection.set(new Set([row.index])),
    reorder: (indices, names, drop) =>
      void this.edited((c, h) => c.moveMods(h, indices, drop.target, drop.into, drop.depth), true).then(() => this.reselect(names)),
    install: (files, drop) => void this.installFiles(files, drop),
    reject: (message) => this.ws.editError.set(message),
  });
  readonly downloadsOpen = signal(localStorage.getItem(DOWNLOADS_KEY) === '1');
  /** The downloads panel is loaded when first opened (keeps the start bundle small). */
  readonly downloadsPanel = signal<Type<unknown> | null>(null);
  private readonly downloadsActions: DownloadsActions = {
    closed: () => this.toggleDownloads(),
    install: (files) => void this.installFiles(files, null),
    pickOptions: (files) => void this.installer.pickOptions(files),
    dragStart: (d) => this.dnd.startFileDrag(d),
  };
  readonly downloadsInputs = computed(() => ({
    handle: this.session().handle,
    version: this.installer.downloadsSeq(),
    readOnly: this.readOnly(),
    actions: this.downloadsActions,
  }));
  /** A Nexus link queued a download: show it in the downloads panel. */
  private readonly revealDownloads = effect(() => {
    if (!this.nexus.revealDownloads()) return;
    untracked(() => {
      if (!this.downloadsOpen()) this.toggleDownloads();
      this.nexus.downloadsRevealed();
    });
  });
  private readonly loadDownloadsPanel = effect(() => {
    if (this.downloadsOpen() && !untracked(this.downloadsPanel))
      void import('../../downloads/downloads-panel/downloads-panel').then((m) => this.downloadsPanel.set(m.DownloadsPanel));
  });
  readonly menu = signal<MenuState | null>(null);
  readonly hover = signal<{ data: ModHover; x: number; y: number } | null>(null);
  readonly scrollLeft = signal(0);
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly otherProfiles = computed(() => this.session().profiles.filter((p) => p !== this.session().profile));
  readonly visibleLabel = computed(() => {
    const total = this.session().modCount;
    return this.count() === total ? `${total} entries` : `${this.count()} of ${total} entries`;
  });
  /** Drag and drop needs the MO2 order. */
  private readonly canDrag = computed(() => !this.readOnly() && this.sort().key === 'priority' && !this.sort().desc);

  private generation = 0;
  private readonly inflight = new Map<number, AbortController>();
  private lastRange: Range = { start: 0, end: 0 };
  private firstRowsSent = false;
  private client?: Client<BackendApi>;
  private hoverTimer?: ReturnType<typeof setTimeout>;
  private hoverSeq = 0;

  constructor() {
    void this.backend.ready.then((c) => {
      this.client = c;
      // Collapsed separators hide rows: ask the backend for the visible count.
      void this.applyFilter(false);
      void this.loadPins();
      void this.installer.loadImportOffer();
      void this.installer.refreshReview();
    });
    // Filter requests from the dashboard, and fresh flags after an analysis.
    effect(() => {
      const flags = this.showFlags();
      if (flags === undefined) return;
      untracked(() => {
        void this.showOnly(Number(flags));
      });
    });
    // Jump requests from other pages (e.g. the SKSE report).
    effect(() => {
      const name = this.showMod();
      if (name !== undefined) untracked(() => void this.jumpToName(name));
    });
    effect(() => {
      if (this.ws.analysis()) untracked(() => void this.applyFilter(false));
    });
    effect(() => {
      this.ws.editSeq();
      untracked(() => void this.loadCategories());
    });
    this.destroyRef.onDestroy(() => {
      clearTimeout(this.hoverTimer);
      this.dnd.dispose();
    });
  }

  ngAfterViewInit() {
    const el = this.list().scrollElement;
    const onScroll = () => {
      if (el.scrollLeft !== this.scrollLeft()) this.scrollLeft.set(el.scrollLeft);
      this.hoverEnd();
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    this.destroyRef.onDestroy(() => el.removeEventListener('scroll', onScroll));
  }

  // ----- loading ---------------------------------------------------------------------

  has(flags: number, flag: number): boolean {
    return (flags & flag) !== 0;
  }

  chipCount(flag: number): number {
    return flagCount(this.ws.analysis()?.flagCounts ?? [], flag);
  }

  openFilterMenu(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    this.filterMenu.set(this.filterMenu() ? null : { x: r.left, bottom: window.innerHeight - r.top + 4 });
  }

  clearFlags() {
    this.filterMenu.set(null);
    this.flags.set(0);
    void this.applyFilter();
  }

  toggleFlag(flag: number) {
    this.flags.update((f) => f ^ flag);
    void this.applyFilter();
  }

  private async api(): Promise<Client<BackendApi>> {
    return this.client ?? (await this.backend.ready);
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
    if (this.resized) return;
    this.sort.update((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: false }));
    const client = await this.api();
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

  /** Shows all mods with any of the flags, whatever was filtered before. */
  private async showOnly(flags: number) {
    await this.replaceFilters(flags);
    await this.applyFilter();
  }

  /** Leaves only the flags as filter; text and flags still have to be sent to the backend. */
  private async replaceFilters(flags: number) {
    const focused = this.focusCount() > 0;
    const categorized = this.categoryFilter() !== null;
    this.filter.set('');
    this.flags.set(flags);
    this.focusCount.set(0);
    this.categoryFilter.set(null);
    const client = await this.api();
    const h = this.session().handle;
    if (focused) await client.setFocus(h, []);
    if (categorized) await client.setCategoryFilter(h, null);
  }

  /** Applies text and flags in the backend; `toTop` scrolls back to the first row. */
  private async applyFilter(toTop = true) {
    const client = await this.api();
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
      requestAnimationFrame(() => requestAnimationFrame(() => this.probe.firstRowsPainted(this)));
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

  private async loadPins() {
    const api = await this.api();
    const handle = this.session().handle;
    this.pins.set(await api.pinnedRows(handle));
    this.pinOffer.set(await api.mo2ImprovedPins(handle));
  }

  async answerPinOffer(accept: boolean) {
    this.pinOffer.set([]);
    this.pins.set(await (await this.api()).importMo2ImprovedPins(this.session().handle, accept));
  }

  async editIgnoredConflicts() {
    const api = await this.api();
    const patterns = await api.ignoredConflicts(this.session().handle);
    const next = await this.dialogs.open<string[]>(IgnoredConflictsDialog, { patterns });
    if (next) await this.edited((c, h) => c.setIgnoredConflicts(h, next), false);
  }

  conflictTitle(row: ModRow): string {
    const parts: string[] = [];
    if (row.winning) parts.push(`Wins ${row.winning} conflicting file(s)`);
    if (row.losing) parts.push(`Loses ${row.losing} file(s)`);
    if (this.has(row.flags, ModFlag.HasHidden)) parts.push('Has files hidden from the game (.mohidden)');
    return parts.join('\n');
  }

  /** After notes or tags changed: the backend re-applies the filter. */
  async afterAnnotationChange() {
    const n = await (await this.api()).setModFilter(this.session().handle, this.filter(), this.flags());
    this.reset(n);
    void this.ws.refreshCounts();
  }

  // ----- editing ---------------------------------------------------------------------

  /**
   * Runs an edit, then reloads rows, pins and counts. Edits that change the order
   * (`reorders`) invalidate the selection, because it holds full-list indices; `select`
   * gives the new indices if they are known.
   */
  private async edited(
    f: (c: Client<BackendApi>, h: number) => Promise<EditResult | number | undefined | void>,
    reorders = false,
    select?: number[],
  ) {
    const client = await this.api();
    const h = this.session().handle;
    const r = await this.ws.edit(() => f(client, h));
    if (r === undefined && this.ws.editError()) return;
    if (reorders) this.selection.set(new Set(select ?? []));
    if (typeof r === 'object' && r) {
      this.ws.afterEdit(r);
      this.reset(r.count);
    } else if (typeof r === 'number') {
      this.reset(r);
    }
    void this.loadPins();
  }

  // ----- tools (PLAN Phase 7) ----------------------------------------------------------

  /** Opens the mod's plugins in xEdit (optionally with the plugins conflicting with them). */
  async openInXedit(row: ModRow, withConflicts: boolean) {
    const plugins = (await (await this.api()).modHover(this.session().handle, row.index)).plugins.map((p) => p.name);
    if (!plugins.length) {
      this.ws.editError.set(`${row.name} has no plugins`);
      return;
    }
    await this.ws.runTool({ tool: 'xedit', action: 'open', params: { plugins, withConflicts } });
  }

  async packBsa(row: ModRow) {
    if (
      !confirm(
        `Pack the loose files of ${row.name} into BSA archives?\n\nThe loose files are kept in the run's backup; the Tools page can revert it.`,
      )
    )
      return;
    await this.ws.runTool({ tool: 'autobsa', action: 'pack', params: { mod: row.name } });
  }

  /** Moving needs the MO2 order (like drag and drop). */
  canMove(): boolean {
    return this.canDrag();
  }

  /** Context menu "Move to…": into a separator or group, before a priority, or to the end. */
  async moveTo(indices: number[]) {
    const rows = indices.map((i) => this.rowByIndex(i));
    const first = rows[0];
    const label = indices.length === 1 && first ? (first.separator ? separatorTitle(first.name) : first.name) : `${indices.length} entries`;
    const dest = await this.dialogs.open<MoveTarget>(MoveDialog, {
      handle: this.session().handle,
      label,
      modCount: this.session().modCount,
      exclude: indices,
    });
    if (!dest) return;
    const names = rows.map((r) => r?.name).filter((n): n is string => !!n);
    await this.edited((c, h) => c.moveMods(h, indices, dest.target, dest.into), true);
    await this.reselect(names);
    // Show where they went (jumpTo selects one row: keep the whole selection).
    const moved = [...this.selection()].sort((a, b) => a - b);
    if (moved.length) {
      await this.jumpTo(moved[0]!);
      this.selection.set(new Set(moved));
    }
  }

  /** Selects mods by name again after their indices changed (names are unique). */
  private async reselect(names: string[]) {
    if (!names.length || names.length > 200) return;
    const client = await this.api();
    const h = this.session().handle;
    const found = await Promise.all(names.map(async (n) => (await client.jumpCandidates(h, n, 300)).find((r) => r.name === n)?.index));
    this.selection.set(new Set(found.filter((i): i is number => i !== undefined)));
  }

  setEnabled(indices: number[], enabled: boolean) {
    return this.edited((c, h) => c.setModsEnabled(h, indices, enabled));
  }

  toggleEnabled(row: ModRow) {
    if (this.readOnly()) return;
    const indices = this.selection().has(row.index) && this.selection().size > 1 ? [...this.selection()] : [row.index];
    const enable = row.separator ? row.blockEnabled < row.blockMods : row.state !== 'Enabled';
    return this.setEnabled(indices, enable);
  }

  toggleCollapse(row: ModRow) {
    return this.edited(async (c, h) => c.setCollapsed(h, [row.index], !row.collapsed));
  }

  collapseAll(collapsed: boolean) {
    return this.edited(async (c, h) => c.setAllCollapsed(h, collapsed));
  }

  async togglePin(row: ModRow) {
    const client = await this.api();
    this.pins.set(await client.setPinned(this.session().handle, [row.index], !row.pinned));
    const n = await client.setModFilter(this.session().handle, this.filter(), this.flags());
    this.reset(n);
  }

  async focusOn(indices: number[]) {
    const n = await (await this.api()).setFocus(this.session().handle, indices);
    this.focusCount.set(indices.length);
    this.lastRange = { start: 0, end: 0 };
    this.list().scrollToIndex(0);
    this.reset(n);
  }

  endFocus() {
    return this.focusOn([]);
  }

  async newSeparator(m: MenuState, withMembers: boolean, group: boolean) {
    const name = await this.dialogs.prompt({
      title: group ? 'New mod group' : 'New separator',
      label: group ? 'A group behaves like one mod: its members move and toggle together.' : 'Title of the separator',
      ok: 'Create',
      validate: validateModName,
    });
    if (!name) return;
    const members = withMembers ? [...m.indices].sort((a, b) => a - b) : [];
    const before = members[0] ?? m.row.index;
    await this.edited((c, h) => c.createSeparator(h, name, before, members, group), true);
  }

  setGroup(row: ModRow, group: boolean) {
    return this.edited((c, h) => c.setGroup(h, row.index, group));
  }

  setDepth(row: ModRow, depth: number) {
    return this.edited((c, h) => c.setSeparatorDepth(h, row.index, Math.max(0, depth)));
  }

  async rename(row: ModRow) {
    const name = await this.dialogs.prompt({
      title: row.separator ? 'Rename separator' : 'Rename mod',
      label: row.separator ? undefined : 'Renames the mod folder and updates every profile.',
      value: row.separator ? separatorTitle(row.name) : row.name,
      ok: 'Rename',
      validate: validateModName,
    });
    if (!name || name === (row.separator ? separatorTitle(row.name) : row.name)) return;
    await this.edited((c, h) => c.renameMod(h, row.index, name), true);
  }

  /** Names of the managed mods among the rows (no separators, no unmanaged entries). */
  private placeable(indices: number[]): string[] {
    return indices
      .map((i) => this.rowByIndex(i))
      .filter((r): r is ModRow => !!r && !r.separator && r.state !== 'Unmanaged')
      .map((r) => r.name);
  }

  /** Lets the AI CLI sort the selected mods into the list (one change set). */
  aiPlace(indices: number[]) {
    void this.ws.placeMods(this.placeable(indices));
  }

  /** Lets the AI CLI suggest categories and tags for the selected mods (one change set). */
  aiLabel(indices: number[]) {
    const names = this.placeable(indices);
    if (names.length) void this.ws.runInTerminal({ task: 'label-mods', args: names });
  }

  async remove(indices: number[]) {
    await this.removeMods(indices);
    void this.installer.refreshReview();
  }

  private async removeMods(indices: number[]) {
    const rows = indices.map((i) => this.rowByIndex(i)).filter((r): r is ModRow => !!r);
    const what =
      rows.length === 1 && rows[0] ? `"${rows[0].separator ? separatorTitle(rows[0].name) : rows[0].name}"` : `${indices.length} entries`;
    if (
      !confirm(`Remove ${what}?\n\nThe folders move to the instance's trash (.striptease/trash/mods) and the entries leave every profile.`)
    )
      return;
    this.selection.set(new Set());
    await this.edited((c, h) => c.removeMods(h, indices), true);
  }

  async orderFrom(profile: string) {
    this.menu.set(null);
    if (!confirm(`Take the mod order of "${profile}"?\n\nWhich mods are enabled stays as it is. A backup of modlist.txt is kept.`)) return;
    await this.edited((c, h) => c.orderFromProfile(h, profile), true);
  }

  async importLayout() {
    const items = await (await this.api()).layoutImportPreview(this.session().handle);
    const ok = await this.dialogs.open<boolean>(LayoutImportDialog, { items });
    if (ok) await this.edited((c, h) => c.layoutImportApply(h), true);
  }

  reloadFromDisk() {
    return this.edited((c, h) => c.refreshSession(h), true);
  }

  // ----- jump to mod -----------------------------------------------------------------

  async openJump() {
    const index = await this.dialogs.open<number>(JumpDialog, { handle: this.session().handle });
    if (index !== undefined) await this.jumpTo(index);
  }

  private async jumpToName(name: string) {
    const client = await this.api();
    const rows = await client.jumpCandidates(this.session().handle, name, 50);
    const row = rows.find((r) => r.name === name);
    if (row) await this.jumpTo(row.index);
  }

  /** Scrolls to a mod (expanding its separators; a filter that hides it is cleared). */
  async jumpTo(index: number) {
    const client = await this.api();
    const h = this.session().handle;
    let pos = await client.revealMod(h, index);
    if (pos === null) {
      await this.replaceFilters(0);
      await client.setModFilter(h, '', 0);
      pos = await client.revealMod(h, index);
    }
    const n = await client.setModFilter(h, this.filter(), this.flags());
    const target = pos ?? 0;
    const visible = Math.max(10, Math.floor(this.list().scrollElement.clientHeight / this.themes.rowHeight()));
    this.lastRange = { start: Math.max(0, target - 5), end: Math.min(n, target + visible) };
    this.reset(n);
    this.list().scrollToIndex(Math.max(0, target - Math.floor(visible / 3)));
    this.selection.set(new Set([index]));
    this.anchor = target;
  }

  // ----- selection, drag and drop ----------------------------------------------------

  isSelected(index: number): boolean {
    return this.selection().has(index);
  }

  private rowByIndex(index: number): ModRow | undefined {
    return this.rows().find((r) => r?.index === index) ?? this.pins().find((r) => r.index === index);
  }

  /** Full-list indices of the visible rows `a..=b` (fetched if not cached). */
  private async indicesBetween(a: number, b: number): Promise<number[]> {
    const [lo, hi] = a < b ? [a, b] : [b, a];
    const cached = this.rows().slice(lo, hi + 1);
    if (cached.every((r) => r)) return cached.map((r) => r!.index);
    const rows = await (await this.api()).modRows(this.session().handle, lo, hi - lo + 1);
    return rows.map((r) => r.index);
  }

  down(e: MouseEvent, row: ModRow, pos: number) {
    if (e.button === 1) {
      e.preventDefault(); // no autoscroll; auxclick pins
      return;
    }
    if (e.button !== 0) return;
    this.hoverEnd();
    const sel = this.selection();
    if (e.shiftKey) {
      e.preventDefault();
      void this.indicesBetween(this.anchor, pos).then((ix) => this.selection.set(new Set(e.ctrlKey ? [...sel, ...ix] : ix)));
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(sel);
      if (next.has(row.index)) next.delete(row.index);
      else next.add(row.index);
      this.selection.set(next);
      this.anchor = pos;
      return;
    }
    // Plain click: a row of a multi-selection keeps the selection for dragging.
    const keep = sel.has(row.index) && sel.size > 1;
    if (!keep) this.selection.set(new Set([row.index]));
    this.anchor = pos;
    const indices = keep ? [...sel].sort((a, b) => a - b) : [row.index];
    this.dnd.begin(e, row, pos, indices);
  }

  // ----- installing ------------------------------------------------------------------

  toggleDownloads() {
    this.downloadsOpen.update((o) => !o);
    localStorage.setItem(DOWNLOADS_KEY, this.downloadsOpen() ? '1' : '0');
  }

  importSources(by: Partial<Record<string, number>>): string {
    const names: Record<string, string> = {
      fomodPlus: 'FOMOD Plus',
      mo2Improved: 'MO2 Improved',
      rememberChoices: 'Remember Installation Choices',
    };
    return Object.entries(by)
      .map(([k, n]) => `${names[k] ?? k}: ${n}`)
      .join(', ');
  }

  async answerImport(accept: boolean) {
    await this.installer.answerImport(accept);
    if (accept) await this.afterAnnotationChange();
  }

  async openReview() {
    const handle = this.session().handle;
    const entry = await this.dialogs.open<ReviewEntry>(FomodReviewDialog, {
      entries: this.installer.review(),
      dismiss: async (e: ReviewEntry) => {
        (await this.api()).fomodReviewDismiss(
          handle,
          e.mod,
          e.items.map((i) => i.key),
        );
        this.installer.review.update((l) => l.filter((x) => x.mod !== e.mod));
      },
    });
    if (entry) await this.reinstall({ index: entry.index, name: entry.mod });
  }

  /** Installs archives (downloads or dropped files) at a drop position or the end. */
  async installFiles(files: string[], drop: DropTarget | null) {
    if (this.readOnly() || !files.length) return;
    const place: Placement = drop ? { target: drop.target, into: drop.into } : {};
    const r = await this.installer.install(files, place);
    if (!r) return;
    this.reset(r.edit.count);
    void this.loadPins();
    if (r.index !== null && r.index !== undefined) await this.jumpTo(r.index);
  }

  /** Queues the mods' installed Nexus files again (Premium; free: waits for the website). */
  async redownload(indices: number[]) {
    const api = await this.api();
    const r = await this.ws.edit(() => api.redownload(this.session().handle, indices));
    if (!r) return;
    const notes: string[] = [];
    if (r.queued.length) notes.push(`${r.queued.length} file(s) queued in the downloads panel.`);
    if (!r.premium && r.queued.length) notes.push('Free account: click "Mod Manager Download" on each file page (Queue tab).');
    for (const k of r.skipped) notes.push(`${k.mod}: ${k.reason}`);
    if (notes.length) this.ws.editError.set(notes.join(' '));
    if (r.queued.length && !this.downloadsOpen()) this.toggleDownloads();
  }

  /** How many of the mods have an update (0: none). */
  updatable(indices: number[]): number {
    return indices.filter((i) => this.rowByIndex(i)?.updateAvailable).length;
  }

  /**
   * Updates the mods from the context menu to their best candidate file. Progress shows
   * here; when something needs attention (installer choices, no matching file, failure),
   * the Updates page lists the results.
   */
  async updateMods(indices: number[]) {
    const want = indices.filter((i) => this.rowByIndex(i)?.updateAvailable);
    if (!want.length) return;
    const r = await this.ws.edit(() => this.updater.updateIndices(this.session().handle, want));
    if (!r) return;
    if (r.notUpdatable.length)
      this.ws.editError.set(`No file on Nexus matches the installed one, update by hand on the Updates page: ${r.notUpdatable.join(', ')}`);
    // With more in the queue, the last one shows what needs attention.
    if (this.updater.busy()) return;
    if (this.updater.error() || this.updater.results().some((u) => u.skipped || u.needsChoices)) void this.pages.go('updates');
  }

  async openNexus(modId: number) {
    await this.trpcClient.openExternal.mutate(`https://www.nexusmods.com/skyrimspecialedition/mods/${modId}`);
  }

  async openFolder(row: ModRow) {
    try {
      const dir = await (await this.api()).modFolderPath(this.session().handle, row.index);
      await this.trpcClient.openFolder.mutate(dir);
    } catch (e) {
      this.ws.editError.set((e as Error).message);
    }
  }

  async reinstall(row: Pick<ModRow, 'index' | 'name'>) {
    const r = await this.installer.reinstall(row);
    if (!r) return;
    this.reset(r.edit.count);
    if (r.index !== null && r.index !== undefined) await this.jumpTo(r.index);
  }

  async reconstruct(indices: number[]) {
    const api = await this.api();
    this.installer.busy.set(`Reconstructing FOMOD choices of ${indices.length} mod(s) from the downloads…`);
    try {
      const res = await this.ws.edit(() => api.fomodReconstruct(this.session().handle, indices, true));
      if (!res) return;
      await this.dialogs.open(ReconstructResultDialog, res);
      await this.afterAnnotationChange();
      void this.installer.refreshReview();
    } finally {
      this.installer.busy.set('');
    }
  }

  setFomodMarker(indices: number[], on: boolean) {
    return this.mark((api, handle) => api.setFomodMarker(handle, indices, on));
  }

  setConfigMods(indices: number[], on: boolean) {
    return this.mark((api, handle) => api.setConfigMods(handle, indices, on));
  }

  /** Changes a mark of mods; `set` returns the number of rows the filter shows then. */
  private async mark(set: (api: Client<BackendApi>, handle: number) => Promise<number>) {
    const n = await this.ws.edit(async () => set(await this.api(), this.session().handle));
    if (typeof n === 'number') {
      this.reset(n);
      void this.ws.refreshCounts();
    }
  }

  aux(e: MouseEvent, row: ModRow) {
    if (e.button === 1) {
      e.preventDefault();
      void this.togglePin(row);
    }
  }

  // ----- context menu ----------------------------------------------------------------

  /** The entries of the context menu for the clicked row (layout from the settings). */
  menuEntries(m: MenuState): MenuEntry[] {
    const n = m.indices.length;
    const many = n > 1 ? ` (${n})` : '';
    const ai = this.ws.agentName();
    const ro = this.readOnly();
    const row = m.row;
    const mod = !row.separator && row.state !== 'Unmanaged';
    const u = this.updatable(m.indices);
    const k = (id: string) => this.shortcuts.key(id);
    const e = (id: string, label: string, run: () => unknown, opts: Partial<MenuEntry> = {}): MenuEntry => ({
      id,
      label,
      group: MOD_MENU.entries.find((x) => x.id === id)?.group,
      run: () => void run(),
      ...opts,
    });
    return [
      e('enable', `Enable${many}`, () => this.setEnabled(m.indices, true), { disabled: ro }),
      e('disable', `Disable${many}`, () => this.setEnabled(m.indices, false), { disabled: ro }),
      e('info', 'Information…', () => this.openInfo(row), { kbd: k('info'), hidden: row.separator || n !== 1 }),
      e('folder', 'Open folder', () => this.openFolder(row), {
        hidden: !mod || n !== 1,
        title: "Show the mod's unpacked files in the file manager",
      }),
      e('categories', `Categories…${many}`, () => this.openCategories(m.indices), { disabled: ro, hidden: !mod && n === 1 }),
      e(
        'configMod',
        `${this.has(row.flags, ModFlag.ConfigMod) ? 'Remove config mod mark' : 'Mark as config mod'}${many}`,
        () => this.setConfigMods(m.indices, !this.has(row.flags, ModFlag.ConfigMod)),
        { hidden: !mod, title: 'You keep your own configuration files in this mod: the AI puts changed settings there' },
      ),
      e('move', 'Move to…', () => this.moveTo(m.indices), { disabled: ro || !this.canMove(), kbd: 'separator, group, priority' }),
      e('claudePlace', `Sort in with ${ai}${many}`, () => this.aiPlace(m.indices), {
        ai: true,
        disabled: ro || this.ws.agent()?.found === false,
        hidden: !this.placeable(m.indices).length,
        title: `Opens the terminal: ${ai} proposes the separator and priority for these mods (by their file conflicts) and checks whether they replace or clash with installed mods (Nexus page, conflicts), as one change set. You approve it on the Changes page.`,
      }),
      e('claudeLabel', `Label with ${ai}${many}`, () => this.aiLabel(m.indices), {
        ai: true,
        disabled: ro || this.ws.agent()?.found === false,
        hidden: !this.placeable(m.indices).length,
        title: `Opens the terminal: ${ai} suggests categories and tags for these mods as a change set. It only adds; you approve it on the Changes page.`,
      }),
      e('pin', row.pinned ? 'Unpin' : 'Pin', () => this.togglePin(row), { kbd: k('pin') }),
      e('focus', 'Focus on selection', () => this.focusOn(m.indices), { kbd: k('focus') }),
      e('sepAbove', 'New separator above…', () => this.newSeparator(m, false, false), { disabled: ro }),
      e('sepAround', 'New separator around selection…', () => this.newSeparator(m, true, false), { disabled: ro }),
      e('group', 'New group from selection…', () => this.newSeparator(m, true, true), { disabled: ro, kbd: k('group') }),
      e('groupToggle', row.group ? 'Turn into separator' : 'Turn into mod group', () => this.setGroup(row, !row.group), {
        disabled: ro,
        hidden: !row.separator,
      }),
      e('indent', 'Indent (nest)', () => this.setDepth(row, row.level + 1), { disabled: ro, hidden: !row.separator }),
      e('outdent', 'Outdent', () => this.setDepth(row, row.level - 1), { disabled: ro || row.level === 0, hidden: !row.separator }),
      e('rename', 'Rename…', () => this.rename(row), { disabled: ro || n !== 1, kbd: k('rename') }),
      e('reinstall', 'Reinstall…', () => this.reinstall(row), { disabled: ro || n !== 1, hidden: !mod }),
      e('update', `Update${u > 1 ? ` (${u})` : n === 1 ? ` to ${row.newestVersion}` : ''}`, () => this.updateMods(m.indices), {
        disabled: ro,
        hidden: !mod || !u,
        title: 'Download the newest file from Nexus and replace the mod (undoable)',
      }),
      e('redownload', `Download again${many}`, () => this.redownload(m.indices), {
        hidden: !mod || !row.nexusId,
        title: 'Download the installed Nexus files again (Nexus Premium)',
      }),
      e('nexus', 'Open on Nexus', () => row.nexusId && this.openNexus(row.nexusId), { hidden: !mod || !row.nexusId || n !== 1 }),
      e('reconstruct', `Reconstruct FOMOD choices${many}`, () => this.reconstruct(m.indices), {
        disabled: ro,
        hidden: !mod,
        title: 'Work out the FOMOD choices from the download and the installed files',
      }),
      e(
        'fomodMark',
        `${this.has(row.flags, ModFlag.Fomod) ? 'Remove FOMOD mark and choices' : 'Mark as FOMOD install'}${many}`,
        () => this.setFomodMarker(m.indices, !this.has(row.flags, ModFlag.Fomod)),
        { disabled: ro, hidden: !mod },
      ),
      e('xedit', 'Open plugins in xEdit', () => this.openInXedit(row, false), { hidden: row.separator || n !== 1 }),
      e('xeditConflicts', '…with conflicting plugins', () => this.openInXedit(row, true), { hidden: row.separator || n !== 1 }),
      e('bsa', 'Pack into BSA…', () => this.packBsa(row), {
        disabled: ro,
        hidden: row.separator || n !== 1,
        title: "Pack the mod's loose files into BSAs named after its plugin (revertible on the Tools page)",
      }),
      e('remove', `Remove${many}…`, () => this.remove(m.indices), { disabled: ro, danger: true, kbd: k('remove') }),
      e('collapseAll', 'Collapse all', () => this.collapseAll(true)),
      e('expandAll', 'Expand all', () => this.collapseAll(false)),
      {
        id: 'orderFrom',
        label: 'Take the order of profile',
        group: 'list',
        disabled: ro,
        children: this.otherProfiles().map((p) => ({ id: `profile:${p}`, label: p, run: () => void this.orderFrom(p) })),
      },
      e('importLayout', 'Import separator layout…', () => this.importLayout(), { disabled: ro }),
      e('ignored', 'Ignored conflicts…', () => this.editIgnoredConflicts()),
      e('reload', 'Reload from disk', () => this.reloadFromDisk()),
    ];
  }

  /** Header menu: show, hide and move columns. */
  openColumnMenu(e: MouseEvent) {
    e.preventDefault();
    this.columnMenu.set({ x: e.clientX, y: e.clientY });
  }

  columnEntries(): MenuEntry[] {
    const prefs = this.columnPrefs();
    const byId = new Map(MOD_COLUMNS.map((c) => [c.id, c]));
    const shown = prefs.filter((p) => !byId.get(p.id)?.fixed);
    const entries: MenuEntry[] = shown.map((p) => ({
      id: `show:${p.id}`,
      label: `${p.visible ? '✓' : '  '} ${byId.get(p.id)?.menuLabel ?? p.id}`,
      group: 'show',
      run: () => this.setColumn(p.id, { visible: !p.visible }),
    }));
    const move = (dir: -1 | 1): MenuEntry[] =>
      shown.map((p) => ({ id: `${dir}:${p.id}`, label: byId.get(p.id)?.menuLabel ?? p.id, run: () => this.moveColumn(p.id, dir) }));
    entries.push(
      { id: 'left', label: 'Move left', group: 'move', children: move(-1) },
      { id: 'right', label: 'Move right', group: 'move', children: move(1) },
      { id: 'reset', label: 'Reset columns', group: 'reset', run: () => this.prefs.update({ modColumns: undefined }) },
    );
    return entries;
  }

  private setColumn(id: string, patch: Partial<ColumnPref>) {
    this.prefs.update({ modColumns: this.columnPrefs().map((c) => (c.id === id ? { ...c, ...patch } : c)) });
  }

  private moveColumn(id: string, dir: -1 | 1) {
    const cols = this.columnPrefs();
    const fixed = new Set(MOD_COLUMNS.filter((c) => c.id === 'check').map((c) => c.id));
    const i = cols.findIndex((c) => c.id === id);
    let j = i + dir;
    // Skip hidden columns (moving past them would look like nothing happened).
    while (j > 0 && j < cols.length - 1 && !cols[j]!.visible) j += dir;
    if (i < 0 || j < 0 || j >= cols.length || fixed.has(cols[j]!.id)) return;
    const next = cols.slice();
    [next[i], next[j]] = [next[j]!, next[i]!];
    this.prefs.update({ modColumns: next });
  }

  /** Drags the right edge of a header cell. */
  resizeStart(e: MouseEvent, id: string) {
    e.preventDefault();
    e.stopPropagation();
    const start = e.clientX;
    const width = this.columnPrefs().find((c) => c.id === id)?.width ?? 80;
    const move = (ev: MouseEvent) => this.resizing.set({ id, width: Math.max(28, Math.round(width + ev.clientX - start)) });
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      const r = this.resizing();
      this.resizing.set(null);
      if (r) this.setColumn(id, { width: r.width });
      // The mouseup ends on the header button: do not sort.
      this.resized = true;
      setTimeout(() => (this.resized = false));
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }

  // ----- categories and mod information (PLAN Phase 8) --------------------------------

  private async loadCategories() {
    try {
      this.categories.set(await (await this.api()).categoriesList(this.session().handle));
    } catch {
      this.categories.set([]);
    }
  }

  async setCategory(value: string) {
    const id = value === '' ? null : Number(value);
    this.categoryFilter.set(id);
    const client = await this.api();
    const gen = ++this.generation;
    const n = await client.setCategoryFilter(this.session().handle, id);
    if (gen !== this.generation) return;
    this.lastRange = { start: 0, end: 0 };
    this.list().scrollToIndex(0);
    this.reset(n);
  }

  async openCategories(indices: number[]) {
    const rows = indices.map((i) => this.rowByIndex(i)).filter((r): r is ModRow => !!r && !r.separator && r.state !== 'Unmanaged');
    const client = await this.api();
    const h = this.session().handle;
    const current = rows.length === 1 ? await client.modCategories(h, rows[0]!.index) : [];
    const { CategoriesDialog } = await import('../categories-dialog/categories-dialog');
    const changed = await this.dialogs.open<boolean, CategoriesData>(CategoriesDialog, {
      handle: h,
      indices: rows.map((r) => r.index),
      names: rows.map((r) => r.name),
      current,
    });
    if (changed) {
      void this.loadCategories();
      await this.applyFilter(false);
    }
  }

  /** The mod information in a large dialog. */
  async openInfo(row: ModRow, tab?: DetailsTab) {
    if (row.separator) return;
    const { ModInfoDialog } = await import('../mod-info-dialog/mod-info-dialog');
    const r = await this.dialogs.open<ModInfoResult, ModInfoData>(
      ModInfoDialog,
      { handle: this.session().handle, row, tab },
      '.tab.active',
    );
    if (!r) return;
    if (r.action === 'annotated') await this.afterAnnotationChange();
    else if (r.action === 'reinstall') await this.reinstall({ index: r.index, name: row.name });
    else if (r.action === 'reconstruct') await this.reconstruct([r.index]);
    else if (r.action === 'categories') await this.openCategories([r.index]);
  }

  openMenu(e: MouseEvent, row: ModRow, pos: number) {
    e.preventDefault();
    this.hoverEnd();
    let sel = this.selection();
    if (!sel.has(row.index)) {
      sel = new Set([row.index]);
      this.selection.set(sel);
      this.anchor = pos;
    }
    this.menu.set({ x: e.clientX, y: e.clientY, row, indices: [...sel].sort((a, b) => a - b) });
  }

  // ----- hover card ------------------------------------------------------------------

  hoverStart(e: MouseEvent, row: ModRow) {
    if (this.dnd.drag() || this.menu()) return;
    clearTimeout(this.hoverTimer);
    const seq = ++this.hoverSeq;
    const x = Math.min(e.clientX + 16, window.innerWidth - 360);
    const y = Math.min(e.clientY + 14, window.innerHeight - 240);
    this.hoverTimer = setTimeout(async () => {
      try {
        const data = await (await this.api()).modHover(this.session().handle, row.index);
        if (seq === this.hoverSeq && !this.dnd.drag()) this.hover.set({ data, x, y });
      } catch {
        // mod vanished
      }
    }, 600);
  }

  hoverEnd() {
    this.hoverSeq++;
    clearTimeout(this.hoverTimer);
    if (this.hover()) this.hover.set(null);
  }

  // ----- keyboard and wheel ----------------------------------------------------------

  /** Shift + wheel scrolls horizontally (PLAN 4.10). */
  wheel(e: WheelEvent) {
    if (!e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    e.preventDefault();
    this.list().scrollElement.scrollLeft += e.deltaY;
  }

  @HostListener('document:keydown', ['$event'])
  key(e: KeyboardEvent) {
    if (document.querySelector('.cdk-overlay-container .st-dialog')) return;
    const sc = this.shortcuts;
    const sel = [...this.selection()].sort((a, b) => a - b);
    const first = sel[0] !== undefined ? this.rowByIndex(sel[0]) : undefined;
    if (sc.matches('group', e)) {
      e.preventDefault();
      if (first && sel.length && !this.readOnly()) void this.newSeparator({ x: 0, y: 0, row: first, indices: sel }, true, true);
    } else if (sc.matches('jump', e)) {
      e.preventDefault();
      void this.openJump();
    } else if (sc.matches('focus', e)) {
      e.preventDefault();
      void (this.focusCount() ? this.endFocus() : sel.length ? this.focusOn(sel) : undefined);
    } else if (sc.matches('info', e)) {
      e.preventDefault();
      if (first) void this.openInfo(first);
    } else if (sc.matches('pin', e)) {
      e.preventDefault();
      if (first) void this.togglePin(first);
    } else if (e.key === 'Escape') {
      if (this.filterMenu()) this.filterMenu.set(null);
      else if (this.menu()) this.menu.set(null);
      else if (this.columnMenu()) this.columnMenu.set(null);
      else this.selection.set(new Set());
    } else if (!sel.length || this.readOnly()) {
      return;
    } else if (sc.matches('toggle', e)) {
      e.preventDefault();
      if (first) void this.setEnabled(sel, first.separator ? first.blockEnabled < first.blockMods : first.state !== 'Enabled');
    } else if (sc.matches('remove', e)) {
      e.preventDefault();
      void this.remove(sel);
    } else if (sc.matches('rename', e) && sel.length === 1) {
      e.preventDefault();
      if (first) void this.rename(first);
    }
  }
}
