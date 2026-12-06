// App shell: header with page tabs, instance selection, the pages of the opened profile
// and the terminal panel.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, viewChild } from '@angular/core';

import type { StartMode } from '../../shared/app-api';
import { AiQuestions } from './ai-questions';
import { type BenchResult, BenchPage } from './bench-page';
import { ChangesPage } from './changes-page';
import { Dialogs } from './dialogs';
import { ExecutablesPage } from './executables-page';
import { InstancesPage } from './instances-page';
import { ModListPage } from './mod-list-page';
import { OverviewPage } from './overview-page';
import { OverwritePage } from './overwrite-page';
import { PluginsPage } from './plugins-page';
import { ProfilesDialog, type ProfilesData } from './profiles-dialog';
import { Backend, Themes, Trpc } from './services';
import { SksePage } from './skse-page';
import { TerminalPanel } from './terminal-panel';
import { type Page, Workspace } from './workspace';

const PAGES: { id: Page; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'mods', label: 'Mods' },
  { id: 'plugins', label: 'Plugins' },
  { id: 'skse', label: 'SKSE' },
  { id: 'executables', label: 'Run' },
  { id: 'overwrite', label: 'Overwrite' },
  { id: 'changes', label: 'Changes' },
];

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
    ChangesPage,
    AiQuestions,
    TerminalPanel,
  ],
  template: `
    <header class="appbar">
      @if (session(); as s) {
        <button class="st-button ghost" title="Back to instances" (click)="close()">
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
        <button class="st-button ghost" title="Create, copy, rename or remove profiles" (click)="manageProfiles()">Profiles…</button>
        <nav class="tabs">
          @for (p of pages; track p.id) {
            <button class="tab" [class.active]="ws.page() === p.id" (click)="ws.page.set(p.id)">
              {{ p.label }}
              @if (p.id === 'changes' && pendingCount()) {
                <span class="st-badge pending" [title]="pendingCount() + ' change sets wait for approval'">{{ pendingCount() }}</span>
              }
            </button>
          }
        </nav>
        @if (ws.analyzing()) {
          <span class="muted stats">analyzing…</span>
        }
      } @else {
        <div class="logo" aria-label="S.T.R.I.P.T.E.A.S.E."></div>
        <strong class="brand">S.T.R.I.P.T.E.A.S.E.</strong>
      }
      <span class="st-spacer"></span>
      @if (session(); as s) {
        <button class="st-button" [class.primary]="ws.terminalOpen()" title="Terminal in the instance folder" (click)="toggleTerminal()">
          Terminal
        </button>
        <span class="muted stats" [title]="statsTitle()">
          {{ s.activeCount }} active · {{ s.stats.files.toLocaleString() }} files · {{ s.stats.conflictedFiles.toLocaleString() }} conflicts
          · opened in {{ s.stats.totalMs.toFixed(0) }} ms
        </span>
      }
      <select class="st-select" title="Theme" (change)="themes.select($any($event.target).value)">
        @for (t of themes.available(); track t.id) {
          <option [value]="t.id" [selected]="t.id === themes.current()">{{ t.name }}</option>
        }
      </select>
    </header>
    @if (error()) {
      <div class="st-banner error">
        {{ error() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="error.set('')">Dismiss</button>
      </div>
    }
    @if (session() && ws.writeStatus()?.readOnly) {
      <div class="st-banner readonly">Read-only: {{ ws.writeStatus()?.reason }} Editing works again as soon as it is closed.</div>
    }
    @if (session()) {
      <st-ai-questions />
      @if (ws.ai()?.requested?.length && ws.page() !== 'changes') {
        <div class="st-banner waiting">
          Claude is waiting for your approval of {{ ws.ai()?.requested?.length === 1 ? 'a change set' : 'change sets' }}.
          <span class="st-spacer"></span>
          <button class="st-button primary" (click)="ws.page.set('changes')">Review</button>
        </div>
      }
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
            @case ('changes') {
              <st-changes-page />
            }
          }
        </div>
        @if (terminalUsed()) {
          <st-terminal-panel class="terminal" [class.hidden]="!ws.terminalOpen()" [cwd]="s.instanceDir" />
        }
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
      align-items: center;
      gap: var(--st-space-2);
      height: var(--st-header-height);
      padding: 0 var(--st-space-3);
      border-bottom: 1px solid var(--st-color-border);
      background: var(--st-color-surface);
      flex: none;
    }
    .title {
      display: flex;
      flex-direction: column;
      line-height: 1.2;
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
      font-size: var(--st-font-size-small);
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
    .terminal {
      height: 38%;
      flex: none;
    }
    .terminal.hidden {
      display: none;
    }
    .tabs {
      display: flex;
      gap: 2px;
      margin-left: var(--st-space-3);
    }
    .tab {
      height: 28px;
      padding: 0 var(--st-space-3);
      border: none;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--st-color-fg-muted);
      font: inherit;
      cursor: pointer;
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
  readonly pages = PAGES;
  readonly mode = signal<StartMode | null>(null);
  readonly session = this.ws.session;
  /** The terminal panel stays alive (hidden) once opened, so its shell survives. */
  private readonly terminalWasOpen = signal(false);
  readonly terminalUsed = computed(() => this.ws.terminalOpen() || this.terminalWasOpen());
  readonly opening = signal('');
  readonly error = signal('');
  private readonly modList = viewChild(ModListPage);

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

  constructor() {
    effect(() => {
      if (this.ws.terminalOpen()) this.terminalWasOpen.set(true);
    });
    void this.init();
  }

  private async init() {
    const [info] = await Promise.all([this.trpc.appInfo.query(), this.themes.init()]);
    this.mode.set(info.mode);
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

  toggleTerminal() {
    this.terminalWasOpen.set(true);
    this.ws.terminalOpen.update((o) => !o);
  }

  async close() {
    const s = this.session();
    this.session.set(null);
    this.ws.reset();
    this.ws.terminalOpen.set(false);
    this.terminalWasOpen.set(false);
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
