// App shell: two-row header (instance and profile, then page tabs), instance selection, the pages of the opened profile
// and the terminal panel.
import { NgComponentOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  HostListener,
  type Type,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import type { StartMode } from '../../shared/app-api';
import type { Executable, LaunchInfo, OpenResult } from '../../shared/backend-api';
import { AiQuestions } from './changes/ai-questions/ai-questions';
import { AppUpdate } from './shell/app-update';
import { type BenchResult, BenchPage } from './shell/bench-page/bench-page';
import { ContextMenu, type MenuEntry } from './shell/context-menu/context-menu';
import { Dialogs } from './shell/dialogs';
import { InstancesPage } from './instance/instances-page/instances-page';
import { ModListPage } from './mods/mod-list-page/mod-list-page';
import { OverviewPage } from './instance/overview-page/overview-page';
import { Prefs } from './shell/prefs';
import { ProfilesDialog, type ProfilesData } from './instance/profiles-dialog/profiles-dialog';
import { Backend, Themes, Trpc } from './shell/services';
import { Shortcuts, ShortcutsHelp } from './shell/shortcuts/shortcuts';
import { Nexus } from './downloads/nexus-service';
import { TerminalPanel } from './tools/terminal-panel/terminal-panel';
import { PAGES, type Page, Workspace } from './shell/workspace';

/** Pages loaded on first use (keeps the start bundle small). */
const LAZY: Partial<Record<Page, () => Promise<Type<unknown>>>> = {
  plugins: () => import('./plugins/plugins-page/plugins-page').then((m) => m.PluginsPage),
  skse: () => import('./plugins/skse-page/skse-page').then((m) => m.SksePage),
  executables: () => import('./tools/executables-page/executables-page').then((m) => m.ExecutablesPage),
  overwrite: () => import('./instance/overwrite-page/overwrite-page').then((m) => m.OverwritePage),
  data: () => import('./data/data-page/data-page').then((m) => m.DataPage),
  archives: () => import('./data/archives-page/archives-page').then((m) => m.ArchivesPage),
  saves: () => import('./data/saves-page/saves-page').then((m) => m.SavesPage),
  world: () => import('./plugins/world-page/world-page').then((m) => m.WorldPage),
  logs: () => import('./data/logs-page/logs-page').then((m) => m.LogsPage),
  updates: () => import('./mods/updates-page/updates-page').then((m) => m.UpdatesPage),
  tools: () => import('./tools/tools-page/tools-page').then((m) => m.ToolsPage),
  changes: () => import('./changes/changes-page/changes-page').then((m) => m.ChangesPage),
};

@Component({
  selector: 'st-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [InstancesPage, ModListPage, BenchPage, OverviewPage, NgComponentOutlet, AiQuestions, TerminalPanel, ContextMenu],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {
  readonly themes = inject(Themes);
  private readonly trpc = inject(Trpc).client;
  private readonly backend = inject(Backend);
  private readonly dialogs = inject(Dialogs);

  readonly ws = inject(Workspace);
  readonly prefs = inject(Prefs);
  private readonly shortcuts = inject(Shortcuts);
  /** Polls the download queue and NXM link results (links from the browser). */
  readonly nexus = inject(Nexus);
  readonly appUpdate = inject(AppUpdate);
  readonly mode = signal<StartMode | null>(null);
  readonly session = this.ws.session;
  readonly opening = signal('');
  readonly error = signal('');
  private readonly modList = viewChild(ModListPage);

  /** The default executable (first of the Run page) and its launch while it runs. */
  readonly defaultExe = signal<Executable | null>(null);
  readonly running = signal<LaunchInfo | null>(null);
  readonly starting = signal(false);

  readonly pendingCount = computed(() => this.ws.ai()?.open.filter((c) => c.status === 'pending').length ?? 0);

  readonly instanceName = computed(() => {
    const dir = this.session()?.instanceDir ?? '';
    return dir.split(/[\\/]/).filter(Boolean).at(-1) ?? dir;
  });
  readonly statsTitle = computed(() => {
    const s = this.session()?.stats;
    if (!s) return '';
    return [
      `total ${s.totalMs.toFixed(1)} ms`,
      `meta.ini + cache check ${s.metaAndValidateMs.toFixed(1)} ms`,
      `scan ${s.scanMs.toFixed(1)} ms (${s.scannedOrigins} folders; ${s.cachedOrigins} from cache)`,
      `conflict tree ${s.treeMs.toFixed(1)} ms`,
    ].join('\n');
  });

  private selftest?: { t0: number; resolveFirstRows: () => void };

  /** Components of the pages in `LAZY` loaded so far. */
  readonly lazyPages = signal<Partial<Record<Page, Type<unknown>>>>({});
  /** Entries in the overwrite folder (for the warning). */
  readonly overwriteCount = signal(0);
  readonly overwriteDismissed = signal(false);
  readonly overwriteWarning = computed(() =>
    this.prefs.overwriteWarning() && !this.overwriteDismissed() && this.ws.page() !== 'overwrite' ? this.overwriteCount() : 0,
  );
  /** Mods with a known update (for hiding an idle Updates tab). */
  readonly updateCount = signal(0);
  /** Header tabs without the ones hidden in the settings (the open page stays visible). */
  readonly tabs = computed(() => {
    const hidden = this.prefs.hiddenTabs();
    const page = this.ws.page();
    return PAGES.filter((p) => {
      if (p.id === page) return true;
      if (hidden.has(p.id)) return false;
      if (p.id === 'updates' && this.prefs.hideIdleUpdates() && !this.updateCount()) return false;
      if (p.id === 'changes' && this.prefs.hideIdleChanges() && !this.pendingCount() && !this.ws.ai()?.requested?.length) return false;
      return true;
    });
  });

  private readonly navEl = viewChild<ElementRef<HTMLElement>>('nav');
  private readonly measureEl = viewChild<ElementRef<HTMLElement>>('measure');
  private readonly runEl = viewChild<ElementRef<HTMLElement>>('run');
  /** How many header tabs fit next to the start button; the rest are in the "⋯" menu. */
  readonly fitCount = signal(Number.POSITIVE_INFINITY);
  readonly overflowTabs = computed(() => this.tabs().slice(this.fitCount()));
  readonly overflowActive = computed(() => this.overflowTabs().some((p) => p.id === this.ws.page()));
  readonly overflowPending = computed(() => !!this.pendingCount() && this.overflowTabs().some((p) => p.id === 'changes'));
  readonly overflowLabels = computed(() =>
    this.overflowTabs()
      .map((p) => p.label)
      .join(', '),
  );
  readonly tabsMenu = signal<{ x: number; y: number } | null>(null);
  readonly tabsMenuEntries = computed<MenuEntry[]>(() =>
    this.overflowTabs().map((p) => ({
      id: p.id,
      label:
        (p.id === this.ws.page() ? '✓ ' : '') + p.label + (p.id === 'changes' && this.pendingCount() ? ` (${this.pendingCount()})` : ''),
      run: () => this.ws.page.set(p.id),
    })),
  );

  openTabsMenu(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    this.tabsMenu.set({ x: r.left, y: r.bottom });
  }

  /** Counts the tabs that fit, from the widths of the invisible copy. */
  private fitTabs() {
    const nav = this.navEl()?.nativeElement;
    const measure = this.measureEl()?.nativeElement;
    if (!nav || !measure) return;
    const gap = 2;
    const widths = [...measure.children].map((c) => (c as HTMLElement).offsetWidth);
    const css = getComputedStyle(nav);
    const run = this.runEl()?.nativeElement;
    const runCss = run ? getComputedStyle(run) : null;
    const runWidth = run && runCss ? run.offsetWidth + parseFloat(runCss.marginLeft) + parseFloat(runCss.marginRight) : 0;
    const avail = nav.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight) - runWidth;
    const used = (k: number) => widths.slice(0, k).reduce((a, b) => a + b, 0) + Math.max(0, k - 1) * gap;
    if (used(widths.length) <= avail) {
      this.fitCount.set(widths.length);
      return;
    }
    const more = 48;
    let k = widths.length;
    while (k > 0 && used(k) + gap + more > avail) k--;
    this.fitCount.set(k);
  }

  constructor() {
    // Header tabs: recount when the window, the tab set or the start button changes size.
    effect((onCleanup) => {
      const nav = this.navEl()?.nativeElement;
      const measure = this.measureEl()?.nativeElement;
      if (!nav || !measure) return;
      const ro = new ResizeObserver(() => this.fitTabs());
      ro.observe(nav);
      ro.observe(measure);
      const run = this.runEl()?.nativeElement;
      if (run) ro.observe(run);
      onCleanup(() => ro.disconnect());
    });
    this.nexus.start();
    // The selected AI CLI: its name in labels, its mark (styles.css) before AI buttons.
    void this.ws.loadAgents();
    effect(() => {
      const id = this.ws.agent()?.id;
      if (id) document.documentElement.dataset['agent'] = id;
    });
    effect(() => {
      const page = this.ws.page();
      const load = LAZY[page];
      if (load && !untracked(this.lazyPages)[page]) void load().then((c) => this.lazyPages.update((m) => ({ ...m, [page]: c })));
    });
    effect(() => {
      const s = this.session();
      this.ws.editSeq();
      if (s && this.prefs.hideIdleUpdates()) untracked(() => void this.loadUpdateCount(s.handle));
    });
    effect(() => {
      const s = this.session();
      this.ws.editSeq();
      this.ws.page();
      if (s && this.prefs.overwriteWarning()) untracked(() => void this.loadOverwriteCount(s.handle));
    });
    effect(() => {
      const s = this.session();
      this.ws.executablesSeq();
      this.ws.editSeq();
      untracked(() => void this.loadDefaultExe(s));
    });
    const launchTimer = setInterval(() => void this.refreshRunning(), 3000);
    inject(DestroyRef).onDestroy(() => clearInterval(launchTimer));
    void this.init();
  }

  private async init() {
    const [info] = await Promise.all([this.trpc.appInfo.query(), this.themes.init()]);
    this.mode.set(info.mode);
    if (info.mode === 'normal') this.appUpdate.start().catch((e: unknown) => console.warn('update start failed', e));
    if (info.mode === 'selftest') await this.runSelftest(info.defaultInstance);
  }

  async open(dir: string, profile?: string) {
    this.error.set('');
    this.opening.set(dir);
    try {
      const backend = await this.backend.ready;
      const previous = this.session();
      const s = await backend.openSession(dir, profile);
      this.ws.reset();
      this.session.set(s);
      this.ws.watchWriteStatus();
      this.ws.watchAi();
      if (previous) backend.closeSession(previous.handle);
      // Measurements open the mod list directly and skip the analysis.
      if (this.mode() === 'selftest') this.ws.page.set('mods');
      else void this.ws.analyze();
      await this.trpc.instances.opened.mutate(dir);
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.opening.set('');
    }
  }

  async switchProfile(profile: string) {
    const s = this.session();
    if (s && profile !== s.profile) await this.open(s.instanceDir, profile);
  }

  async manageProfiles() {
    const s = this.session();
    if (!s) return;
    const data: ProfilesData = { dir: s.instanceDir, current: s.profile, readOnly: this.ws.writeStatus()?.readOnly ?? false };
    const open = await this.dialogs.open<string, ProfilesData>(ProfilesDialog, data);
    if (open) {
      await this.open(s.instanceDir, open);
      return;
    }
    // Refresh the profile list of the header.
    const info = await (await this.backend.ready).instanceInfo(s.instanceDir);
    const cur = this.session();
    if (cur?.handle === s.handle) this.session.set({ ...cur, profiles: info.profiles });
  }

  private async loadOverwriteCount(handle: number) {
    try {
      const entries = await (await this.backend.ready).overwriteEntries(handle, '');
      if (this.session()?.handle === handle) this.overwriteCount.set(entries.length);
    } catch {
      this.overwriteCount.set(0);
    }
  }

  /** Shortcuts that work on every page (PLAN Phase 8 "Keyboard shortcuts"). */
  @HostListener('document:keydown', ['$event'])
  globalKey(e: KeyboardEvent) {
    const sc = this.shortcuts;
    if (sc.matches('help', e)) {
      e.preventDefault();
      if (!document.querySelector('.cdk-overlay-container .st-dialog')) void this.dialogs.open(ShortcutsHelp);
      return;
    }
    if (document.querySelector('.cdk-overlay-container .st-dialog') || !this.session()) return;
    if (sc.matches('filter', e)) {
      const field = document.querySelector<HTMLInputElement>('main [data-st-filter]');
      if (field) {
        e.preventDefault();
        field.focus();
        field.select();
      }
    } else if (sc.matches('terminal', e)) {
      e.preventDefault();
      this.ws.terminalOpen.update((o) => !o);
    } else if (sc.matches('refresh', e)) {
      e.preventDefault();
      void this.reloadFromDisk();
    } else if (sc.matches('tab.prev', e) || sc.matches('tab.next', e)) {
      e.preventDefault();
      const tabs = this.tabs();
      const i = tabs.findIndex((t) => t.id === this.ws.page());
      const next = tabs[(i + (sc.matches('tab.next', e) ? 1 : -1) + tabs.length) % tabs.length];
      if (next) this.ws.page.set(next.id);
    }
  }

  /** F5: reload the profile from disk (changes made outside the app). */
  private async reloadFromDisk() {
    const s = this.session();
    if (!s) return;
    const r = await this.ws.edit(async () => (await this.backend.ready).refreshSession(s.handle));
    if (r) this.ws.afterEdit(r, 300);
  }

  private async loadUpdateCount(handle: number) {
    try {
      const r = await (await this.backend.ready).nexusUpdates(handle, false);
      if (this.session()?.handle === handle) this.updateCount.set(r.mods.length);
    } catch {
      this.updateCount.set(0);
    }
  }

  private async loadDefaultExe(s: OpenResult | null) {
    if (!s) {
      this.defaultExe.set(null);
      this.running.set(null);
      return;
    }
    try {
      const list = await (await this.backend.ready).listExecutables(s.instanceDir, s.profile);
      if (this.session()?.handle === s.handle) this.defaultExe.set(list[0] ?? null);
    } catch {
      this.defaultExe.set(null);
    }
    void this.refreshRunning();
  }

  private async refreshRunning() {
    const exe = this.defaultExe();
    const s = this.session();
    if (!exe || !s) return;
    const launches = await (await this.backend.ready).launches();
    const run = launches.find((l) => l.exitCode === null && l.title === exe.title && l.profile === s.profile) ?? null;
    if (run?.pid !== this.running()?.pid) this.running.set(run);
  }

  async runDefault(title: string) {
    const s = this.session();
    if (!s) return;
    this.error.set('');
    this.starting.set(true);
    try {
      await (await this.backend.ready).launch(s.instanceDir, s.profile, title);
      await this.refreshRunning();
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.starting.set(false);
    }
  }

  openSettings() {
    // Loaded on first use (keeps the start bundle small).
    void import('./instance/settings-dialog/settings-dialog').then((m) => this.dialogs.open(m.SettingsDialog));
  }

  async close() {
    const s = this.session();
    this.session.set(null);
    this.ws.reset();
    this.ws.terminalOpen.set(false);
    if (s) (await this.backend.ready).closeSession(s.handle);
  }

  onFirstRows() {
    this.selftest?.resolveFirstRows();
  }

  benchDone(results: BenchResult[]) {
    void this.trpc.report.mutate({ kind: 'bench', data: { results, rowHeight: this.themes.rowHeight() } });
  }

  /**
   * Phase 1 "done" check: open a large instance through the UI and measure until the
   * first rows are painted and the last rows are reachable.
   */
  private async runSelftest(instance: string) {
    const report: Record<string, unknown> = { instance };
    try {
      if (!instance) throw new Error('set STRIPTEASE_INSTANCE');
      const backend = await this.backend.ready;
      // Cold path for comparison: no index cache.
      const cold = await backend.openSession(instance, undefined, false);
      backend.closeSession(cold.handle);
      report['backendNoCacheMs'] = cold.stats.totalMs;

      const firstRows = new Promise<void>((resolve) => (this.selftest = { t0: 0, resolveFirstRows: resolve }));
      const t0 = performance.now();
      await this.open(instance);
      const s = this.session();
      if (!s) throw new Error(this.error() || 'open failed');
      report['backendStats'] = s.stats;
      report['openRoundtripMs'] = performance.now() - t0;
      await firstRows;
      report['firstRowsPaintedMs'] = performance.now() - t0;
      await this.modList()?.scrollToEndAndWait();
      report['lastRowsLoadedMs'] = performance.now() - t0;
      report['mods'] = s.modCount;
      report['activeMods'] = s.activeCount;
      report['ok'] = (report['firstRowsPaintedMs'] as number) < 3000;
    } catch (e) {
      report['error'] = (e as Error).message;
    }
    await this.trpc.report.mutate({ kind: 'selftest', data: report });
  }
}
