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
import { AiQuestions } from './changes/ai-questions';
import { AppUpdate } from './shell/app-update';
import { type BenchResult, BenchPage } from './shell/bench-page';
import { ContextMenu, type MenuEntry } from './shell/context-menu';
import { Dialogs } from './shell/dialogs';
import { ExecutablesPage } from './tools/executables-page';
import { InstancesPage } from './instance/instances-page';
import { ModListPage } from './mods/mod-list-page';
import { OverviewPage } from './instance/overview-page';
import { OverwritePage } from './instance/overwrite-page';
import { PluginsPage } from './plugins/plugins-page';
import { Prefs } from './shell/prefs';
import { ProfilesDialog, type ProfilesData } from './instance/profiles-dialog';
import { Backend, Themes, Trpc } from './shell/services';
import { Shortcuts, ShortcutsHelp } from './shell/shortcuts';
import { SksePage } from './plugins/skse-page';
import { Nexus } from './downloads/nexus-service';
import { TerminalPanel } from './tools/terminal-panel';
import { PAGES, type Page, Workspace } from './shell/workspace';

/** Pages loaded on first use (keeps the start bundle small). */
const LAZY: Partial<Record<Page, () => Promise<Type<unknown>>>> = {
  data: () => import('./data/data-page').then((m) => m.DataPage),
  archives: () => import('./data/archives-page').then((m) => m.ArchivesPage),
  saves: () => import('./data/saves-page').then((m) => m.SavesPage),
  world: () => import('./plugins/world-page').then((m) => m.WorldPage),
  logs: () => import('./data/logs-page').then((m) => m.LogsPage),
  updates: () => import('./mods/updates-page').then((m) => m.UpdatesPage),
  tools: () => import('./tools/tools-page').then((m) => m.ToolsPage),
  changes: () => import('./changes/changes-page').then((m) => m.ChangesPage),
};

@Component({
  selector: 'st-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    InstancesPage,
    ModListPage,
    BenchPage,
    OverviewPage,
    PluginsPage,
    SksePage,
    ExecutablesPage,
    OverwritePage,
    NgComponentOutlet,
    AiQuestions,
    TerminalPanel,
    ContextMenu,
  ],
  template: `
    <header class="appbar">
      <div class="bar">
        @if (session(); as s) {
          <button class="st-button ghost icon" title="Back to instances" (click)="close()">
            <span class="st-icon" style="--icon: var(--st-icon-back)"></span>
          </button>
          <div class="title">
            <strong>{{ instanceName() }}</strong>
            <span class="muted">{{ s.gameName }}</span>
          </div>
          <select class="st-select" title="Profile" [value]="s.profile" (change)="switchProfile($any($event.target).value)">
            @for (p of s.profiles; track p) {
              <option [value]="p" [selected]="p === s.profile">{{ p }}</option>
            }
          </select>
          <button
            class="st-button ghost icon"
            title="Profiles: create, copy, rename or remove"
            aria-label="Manage profiles"
            (click)="manageProfiles()"
          >
            <span class="st-icon" style="--icon: var(--st-icon-profiles)"></span>
          </button>
          <span class="st-spacer"></span>
          @if (ws.analyzing()) {
            <span class="muted stats analyzing">analyzing…</span>
          }
          <span class="muted stats" [title]="statsTitle()">
            {{ s.activeCount }} active · {{ s.stats.files.toLocaleString() }} files ·
            {{ s.stats.conflictedFiles.toLocaleString() }} conflicts · opened in {{ s.stats.totalMs.toFixed(0) }} ms
          </span>
        } @else {
          <div class="logo" aria-label="S.T.R.I.P.T.E.A.S.E."></div>
          <strong class="brand">S.T.R.I.P.T.E.A.S.E.</strong>
          <span class="st-spacer"></span>
        }
        <button class="st-button ghost icon" title="Settings" aria-label="Settings" (click)="openSettings()">
          <span class="st-icon" style="--icon: var(--st-icon-settings)"></span>
        </button>
      </div>
      @if (session()) {
        <nav class="tabs" #nav>
          <!-- Invisible copy of all tabs: their widths decide how many fit (see fitTabs). -->
          <div class="measure" aria-hidden="true" #measure>
            @for (p of tabs(); track p.id) {
              <span class="tab"
                >{{ p.label }}
                @if (p.id === 'changes' && pendingCount()) {
                  <span class="st-badge pending">{{ pendingCount() }}</span>
                }
              </span>
            }
          </div>
          @for (p of tabs(); track p.id; let i = $index) {
            @if (i < fitCount()) {
              <button class="tab" [class.active]="ws.page() === p.id" (click)="ws.page.set(p.id)">
                {{ p.label }}
                @if (p.id === 'changes' && pendingCount()) {
                  <span class="st-badge pending" [title]="pendingCount() + ' change sets wait for approval'">{{ pendingCount() }}</span>
                }
              </button>
            }
          }
          @if (overflowTabs().length) {
            <button
              class="tab more"
              [class.active]="overflowActive()"
              [title]="'More pages: ' + overflowLabels()"
              aria-label="More pages"
              (click)="openTabsMenu($event)"
            >
              ⋯
              @if (overflowPending()) {
                <span class="st-badge pending">{{ pendingCount() }}</span>
              }
            </button>
          }
          <span class="st-spacer"></span>
          @if (defaultExe(); as exe) {
            <button
              #run
              class="st-button primary run"
              [disabled]="exe.exists === false || !!running() || starting()"
              [title]="
                exe.exists === false
                  ? exe.binary + ' does not exist'
                  : running()
                    ? exe.title + ' is running (pid ' + running()?.pid + ')'
                    : 'Start ' + exe.title + ' with the mods of this profile (the first entry on the Run page)'
              "
              (click)="runDefault(exe.title)"
            >
              <span class="st-icon" style="--icon: var(--st-icon-play)"></span>
              <span class="run-label">{{ running() ? 'Running…' : exe.title }}</span>
            </button>
          }
        </nav>
        @if (tabsMenu(); as m) {
          <st-context-menu menuId="pages" [entries]="tabsMenuEntries()" [at]="m" (closed)="tabsMenu.set(null)" />
        }
      }
    </header>
    @if (error()) {
      <div class="st-banner error">
        {{ error() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="error.set('')">Dismiss</button>
      </div>
    }
    @if (appUpdate.state(); as u) {
      <div class="st-banner app-update" [class.offer]="u.kind !== 'failed'">
        @switch (u.kind) {
          @case ('ask') {
            Look for new versions of this app automatically at every start? You can change this later in the settings.
          }
          @case ('available') {
            Version {{ u.version }} is available.
          }
          @case ('downloading') {
            Downloading version {{ u.version }}… {{ (u.percent * 100).toFixed(0) }} %
          }
          @case ('failed') {
            Update to {{ u.version }} failed: {{ u.message }}
          }
        }
        <span class="st-spacer"></span>
        @if (u.kind === 'ask') {
          <button class="st-button primary" (click)="appUpdate.setAutomatic(true)">Check automatically</button>
          <button class="st-button ghost" (click)="appUpdate.setAutomatic(false)">Don't check</button>
        } @else if (u.kind !== 'downloading') {
          <button
            class="st-button primary"
            title="Download the update, close the app and start the new version"
            (click)="appUpdate.install()"
          >
            {{ u.kind === 'failed' ? 'Try again' : 'Update and restart' }}
          </button>
          <button class="st-button ghost" (click)="appUpdate.dismiss()">Later</button>
        }
      </div>
    }
    @if (session() && ws.writeStatus()?.readOnly) {
      <div class="st-banner readonly">Read-only: {{ ws.writeStatus()?.reason }} Editing works again as soon as it is closed.</div>
    }
    @if (session()) {
      @for (n of nexus.notices(); track n.at) {
        <div class="st-banner" [class.error]="n.error">
          {{ n.text }}
          <span class="st-spacer"></span>
          @if (n.showDownloads) {
            <button class="st-button" (click)="ws.page.set('mods')">Show in Downloads</button>
          }
          <button class="st-button ghost" (click)="nexus.dismissNotice(n.at)">Dismiss</button>
        </div>
      }
      <st-ai-questions />
      @if (ws.ai()?.requested?.length && ws.page() !== 'changes') {
        <div class="st-banner waiting st-ai">
          {{ ws.agentName() }} is waiting for your approval of {{ ws.ai()?.requested?.length === 1 ? 'a change set' : 'change sets' }}.
          <span class="st-spacer"></span>
          <button class="st-button primary" (click)="ws.page.set('changes')">Review</button>
        </div>
      }
    }
    @if (overwriteWarning(); as n) {
      <div class="st-banner warn-overwrite">
        The overwrite folder has {{ n }} {{ n === 1 ? 'entry' : 'entries' }}: files that tools or the game wrote. Move them into a mod, so
        they do not override everything else.
        <span class="st-spacer"></span>
        <button class="st-button" (click)="ws.page.set('overwrite')">Show</button>
        <button class="st-button ghost" title="Until the next start" (click)="overwriteDismissed.set(true)">Dismiss</button>
        <button class="st-button ghost" title="Can be turned on again in the settings" (click)="prefs.update({ overwriteWarning: false })">
          Do not warn again
        </button>
      </div>
    }
    @if (ws.editError()) {
      <div class="st-banner error">
        {{ ws.editError() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="ws.editError.set('')">Dismiss</button>
      </div>
    }
    <main>
      @if (mode() === 'bench') {
        <st-bench-page (done)="benchDone($event)" />
      } @else if (session(); as s) {
        <div class="pages">
          @switch (ws.page()) {
            @case ('overview') {
              <st-overview-page />
            }
            @case ('mods') {
              <st-mod-list-page [session]="s" (firstRows)="onFirstRows()" />
            }
            @case ('plugins') {
              <st-plugins-page />
            }
            @case ('skse') {
              <st-skse-page />
            }

            @case ('executables') {
              <st-executables-page />
            }

            @case ('overwrite') {
              <st-overwrite-page />
            }
            @default {
              @if (lazyPages()[ws.page()]; as c) {
                <ng-container *ngComponentOutlet="c" />
              }
            }
          }
        </div>
        <st-terminal-panel [cwd]="s.instanceDir" />
      } @else if (opening()) {
        <div class="center muted">Opening {{ opening() }}…</div>
      } @else if (mode() === 'normal') {
        <st-instances-page (open)="open($event)" />
      }
    </main>
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      height: 100vh;
    }
    .appbar {
      display: flex;
      flex-direction: column;
      border-bottom: 1px solid var(--st-color-border);
      background: var(--st-color-surface);
      flex: none;
    }
    .bar {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      height: var(--st-header-height);
      padding: 0 var(--st-space-3);
    }
    .icon {
      padding: 0 var(--st-space-2);
    }
    .run {
      align-self: center;
      flex: none;
      max-width: 200px;
      height: 26px;
      margin: 0 var(--st-space-1) 0 var(--st-space-3);
    }
    .run-label {
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .icon .st-icon {
      width: 16px;
      height: 16px;
    }
    .title {
      display: flex;
      flex-direction: column;
      line-height: 1.2;
      white-space: nowrap;
    }
    .title .muted {
      font-size: var(--st-font-size-small);
    }
    .logo {
      width: 22px;
      height: 22px;
      border-radius: 5px;
      background: var(--st-image-logo, none), var(--st-color-accent);
      background-size: cover;
    }
    .brand {
      letter-spacing: 0.08em;
    }
    .stats {
      overflow: hidden;
      min-width: 0;
      font-size: var(--st-font-size-small);
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .error,
    .waiting,
    .readonly {
      margin: var(--st-space-2);
    }
    .waiting {
      background: color-mix(in srgb, var(--st-color-accent) 22%, transparent);
    }
    .readonly {
      background: color-mix(in srgb, var(--st-color-warning) 22%, transparent);
    }
    .app-update {
      margin: var(--st-space-2);
    }
    .app-update.offer {
      background: color-mix(in srgb, var(--st-color-accent) 22%, transparent);
    }
    main {
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
    }
    .pages {
      flex: 1;
      min-height: 0;
    }
    .tabs {
      position: relative;
      display: flex;
      align-items: flex-end;
      gap: 2px;
      padding: 0 var(--st-space-2);
      /* Tabs that do not fit go to the "⋯" menu; the start button always stays. */
      overflow: hidden;
    }
    .measure {
      position: absolute;
      top: 0;
      left: 0;
      display: flex;
      gap: 2px;
      visibility: hidden;
      pointer-events: none;
    }
    .tab.more {
      letter-spacing: 1px;
    }
    @media (max-width: 1100px) {
      .tab {
        padding: 0 var(--st-space-2);
      }
    }
    .analyzing {
      margin-right: var(--st-space-3);
      color: var(--st-color-accent);
    }
    .tab {
      display: inline-flex;
      flex: none;
      align-items: center;
      height: 32px;
      padding: 0 var(--st-space-3);
      border: none;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--st-color-fg-muted);
      font: inherit;
      white-space: nowrap;
      cursor: pointer;
    }
    .tab:hover {
      color: var(--st-color-fg);
    }
    .pending {
      margin-left: 4px;
      background: var(--st-color-accent);
      color: var(--st-color-accent-fg);
    }
    .tab.active {
      border-bottom-color: var(--st-color-accent);
      color: var(--st-color-fg);
    }
    .center {
      display: grid;
      place-items: center;
      height: 100%;
    }
  `,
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
    void import('./instance/settings-dialog').then((m) => this.dialogs.open(m.SettingsDialog));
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
