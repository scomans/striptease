// App shell: header, instance selection and the mod list of the opened profile.
import { ChangeDetectionStrategy, Component, computed, inject, signal, viewChild } from '@angular/core';

import type { StartMode } from '../../shared/app-api';
import type { OpenResult } from '../../shared/backend-api';
import { type BenchResult, BenchPage } from './bench-page';
import { InstancesPage } from './instances-page';
import { ModListPage } from './mod-list-page';
import { Backend, Themes, Trpc } from './services';

@Component({
  selector: 'st-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [InstancesPage, ModListPage, BenchPage],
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
      } @else {
        <div class="logo" aria-label="S.T.R.I.P.T.E.A.S.E."></div>
        <strong class="brand">S.T.R.I.P.T.E.A.S.E.</strong>
      }
      <span class="st-spacer"></span>
      @if (session(); as s) {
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
    <main>
      @if (mode() === 'bench') {
        <st-bench-page (done)="benchDone($event)" />
      } @else if (session(); as s) {
        <st-mod-list-page [session]="s" (firstRows)="onFirstRows()" />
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
    .error {
      margin: var(--st-space-2);
    }
    main {
      flex: 1;
      min-height: 0;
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

  readonly mode = signal<StartMode | null>(null);
  readonly session = signal<OpenResult | null>(null);
  readonly opening = signal('');
  readonly error = signal('');
  private readonly modList = viewChild(ModListPage);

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
      this.session.set(s);
      if (previous) backend.closeSession(previous.handle);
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

  async close() {
    const s = this.session();
    this.session.set(null);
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
