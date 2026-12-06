// Dashboard of the opened profile (PLAN 4.6.10): mod states with counts (click → filtered
// mod list), SKSE status incl. the next game update, plugins, LOOT, overwrite markers,
// system checks and the AI CLI entry points.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import { type MasterlistStatus, ModFlag, type SystemStatus, type Whiteout, flagCount } from '../../shared/backend-api';
import { Backend, Trpc } from './services';
import { Workspace } from './workspace';

interface StateTile {
  flag: number;
  label: string;
  hint: string;
  tone: 'danger' | 'warning' | 'info' | 'muted';
}

const TILES: StateTile[] = [
  { flag: ModFlag.SkseBroken, label: 'SKSE plugin broken', hint: 'Does not load on the installed game', tone: 'danger' },
  {
    flag: ModFlag.SkseBreaksOnUpdate,
    label: 'Breaks on next update',
    hint: 'Works now, lists fixed game versions',
    tone: 'warning',
  },
  { flag: ModFlag.PluginProblem, label: 'Plugin problems', hint: 'Missing or late masters, unreadable', tone: 'danger' },
  { flag: ModFlag.Dirty, label: 'Dirty plugins', hint: 'LOOT recommends cleaning', tone: 'warning' },
  { flag: ModFlag.LootWarning, label: 'LOOT warnings', hint: 'Warnings or errors from the masterlist', tone: 'warning' },
  { flag: ModFlag.UpdateAvailable, label: 'Updates available', hint: 'Newer version on Nexus', tone: 'info' },
  { flag: ModFlag.Disabled, label: 'Disabled', hint: 'Installed but not active', tone: 'muted' },
  { flag: ModFlag.Unused, label: 'Unused', hint: 'Active, but no file wins', tone: 'muted' },
  { flag: ModFlag.HasNotes, label: 'With notes', hint: 'Notes in MO2 or here', tone: 'muted' },
  { flag: ModFlag.HasTags, label: 'With tags', hint: 'Tagged in the knowledge base', tone: 'muted' },
];

@Component({
  selector: 'st-overview-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="page">
      @if (ws.analysisError()) {
        <div class="st-banner">{{ ws.analysisError() }}</div>
      }
      @if (ws.analysis(); as a) {
        <section class="tiles">
          @for (t of tiles; track t.flag) {
            @let n = count(t.flag);
            <button [class]="'tile st-card ' + (n ? t.tone : 'zero')" [title]="t.hint" (click)="ws.showMods(t.flag)">
              <span class="n">{{ n }}</span>
              <span class="label">{{ t.label }}</span>
            </button>
          }
        </section>

        <section class="grid">
          <div class="st-card card">
            <h2>SKSE</h2>
            <dl>
              <dt>Game</dt>
              <dd>{{ a.skse.gameRuntime ?? 'unknown' }}{{ a.skse.vr ? ' (VR)' : '' }}</dd>
              <dt>SKSE</dt>
              <dd [class.bad]="!a.skse.skseMatchesGame">
                {{ a.skse.skseRuntimes.join(', ') || 'not installed' }}
                @if (!a.skse.skseMatchesGame) {
                  — does not match the game
                }
              </dd>
              <dt>Address Library</dt>
              <dd [class.bad]="!a.skse.addressLibraryPresent">
                {{ a.skse.addressLibraryPresent ? 'present' : 'missing' }} <span class="muted mono">{{ a.skse.addressLibraryFile }}</span>
              </dd>
              <dt>Broken now</dt>
              <dd [class.bad]="a.skse.brokenMods > 0">{{ a.skse.brokenMods }} mods</dd>
              <dt>After next update</dt>
              <dd [class.warn]="a.skse.breakingOnUpdate > 0">{{ a.skse.breakingOnUpdate }} more mods break</dd>
            </dl>
            @if (a.skse.notes.length) {
              <ul class="notes">
                @for (n of a.skse.notes; track $index) {
                  <li>{{ n }}</li>
                }
              </ul>
            }
            <div class="actions">
              <button class="st-button" (click)="ws.page.set('skse')">SKSE report</button>
              <button
                class="st-button primary"
                title="Opens the terminal and runs /check-after-update in Claude Code"
                (click)="ws.runInTerminal('/check-after-update')"
              >
                Check after Skyrim update
              </button>
            </div>
          </div>

          <div class="st-card card">
            <h2>Plugins</h2>
            <dl>
              <dt>Active</dt>
              <dd>
                {{ a.plugins.stats.active }} of {{ a.plugins.total }} ({{ a.plugins.stats.activeRegular }} full,
                {{ a.plugins.stats.activeLight }} light)
              </dd>
              <dt>Problems</dt>
              <dd [class.bad]="a.plugins.withProblems > 0">{{ a.plugins.withProblems }}</dd>
              <dt>Record conflicts</dt>
              <dd>{{ a.plugins.stats.conflictedRecords.toLocaleString() }} records</dd>
              <dt>Could be ESL</dt>
              <dd>{{ a.plugins.eslEligible }}</dd>
            </dl>
            <div class="actions">
              <button class="st-button" (click)="ws.page.set('plugins')">Plugin list</button>
              <button class="st-button" (click)="ws.runInTerminal('/check-load-order')">Check with Claude</button>
            </div>
          </div>

          <div class="st-card card">
            <h2>LOOT</h2>
            @if (a.loot.ok) {
              <dl>
                <dt>Messages</dt>
                <dd>{{ a.loot.general }} general, {{ a.loot.pluginsWithEntries }} plugins</dd>
                <dt>Errors / warnings</dt>
                <dd [class.bad]="a.loot.errors > 0">{{ a.loot.errors }} / {{ a.loot.warnings }}</dd>
                <dt>Dirty</dt>
                <dd [class.warn]="a.loot.dirty > 0">{{ a.loot.dirty }} plugins</dd>
              </dl>
            } @else {
              <p class="muted">{{ a.loot.error }}</p>
            }
            @if (masterlist(); as m) {
              <p class="muted small">Masterlist: {{ m.present ? 'downloaded ' + age(m.updatedAt) : 'not downloaded' }}</p>
            }
            <div class="actions">
              <button class="st-button" [disabled]="downloading()" (click)="updateMasterlist()">
                {{ downloading() ? 'Downloading…' : masterlist()?.present ? 'Update masterlist' : 'Download masterlist' }}
              </button>
              @if (a.loot.ok) {
                <button class="st-button" (click)="ws.page.set('plugins')">Show plugins</button>
              }
            </div>
            @if (downloadError()) {
              <p class="bad small">{{ downloadError() }}</p>
            }
          </div>

          <div class="st-card card">
            <h2>Overwrite</h2>
            @if (whiteouts().length) {
              <p>
                {{ whiteouts().length }} overlay deletion marker(s): files a program deleted inside the overlay. They hide the file from its
                mod; MO2 does not know them.
              </p>
              <ul class="markers mono">
                @for (w of whiteouts().slice(0, 8); track w.path) {
                  <li>{{ w.kind === 'opaque' ? '[folder hidden] ' : '' }}{{ w.path }}</li>
                }
              </ul>
              <div class="actions">
                <button class="st-button danger" [disabled]="removing()" (click)="removeWhiteouts()">Remove markers</button>
              </div>
            } @else {
              <p class="muted">No overlay deletion markers.</p>
            }
          </div>

          @if (system(); as sys) {
            @if (sys.userns) {
              <div class="st-card card">
                <h2>System</h2>
                @if (sys.userns.problem) {
                  <p class="bad">{{ sys.userns.problem }}</p>
                  @if (sys.installCommands) {
                    <p class="small">
                      Ubuntu 23.10 and newer only allow user namespaces for programs with an AppArmor profile. Save this profile as
                      <span class="mono">{{ sys.apparmorProfileFile }}</span> and run:
                    </p>
                    <pre>{{ sys.installCommands }}</pre>
                    <details>
                      <summary>Profile</summary>
                      <pre>{{ sys.apparmorProfile }}</pre>
                    </details>
                  }
                } @else {
                  <p class="muted">Overlay deployment works on this system (user namespaces available).</p>
                }
              </div>
            }
          }

          <div class="st-card card">
            <h2>Claude Code</h2>
            @if (ws.cli(); as cli) {
              @if (cli.found) {
                <p class="muted small">
                  Found: <span class="mono">{{ cli.path }}</span>
                </p>
                <p class="small">
                  The terminal starts in the instance folder. <span class="mono">.mcp.json</span> and
                  <span class="mono">.claude/</span> there connect Claude Code to this app (read-only tools in this version).
                </p>
              } @else {
                <p>Claude Code is not installed. The app only starts an installed CLI; it never installs or signs in.</p>
                <button class="st-button" (click)="openExternal(cli.installUrl)">Installation guide</button>
              }
            }
            <div class="actions">
              <button class="st-button" (click)="ws.runInTerminal()">Open terminal</button>
              <button class="st-button" [disabled]="!ws.cli()?.found" (click)="ws.runInTerminal('')">Start Claude Code</button>
            </div>
          </div>
        </section>
        <p class="muted small timing">
          Analysis {{ a.timings.totalMs.toFixed(0) }} ms (plugins {{ a.timings.pluginsMs.toFixed(0) }}, SKSE
          {{ a.timings.skseMs.toFixed(0) }}, LOOT {{ a.timings.lootMs.toFixed(0) }})
          <button class="st-button ghost" [disabled]="ws.analyzing()" (click)="ws.analyze(true)">Re-analyze</button>
        </p>
      } @else {
        <div class="center muted">{{ ws.analyzing() ? 'Analyzing plugins, SKSE and LOOT…' : 'No analysis yet' }}</div>
      }
    </div>
  `,
  styles: `
    :host {
      display: block;
      height: 100%;
      overflow: auto;
    }
    .page {
      padding: var(--st-space-3);
      display: flex;
      flex-direction: column;
      gap: var(--st-space-3);
    }
    .tiles {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
      gap: var(--st-space-2);
    }
    .tile {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 2px;
      padding: var(--st-space-2) var(--st-space-3);
      color: var(--st-color-fg);
      font: inherit;
      text-align: left;
      cursor: pointer;
      border-left: 3px solid var(--st-color-border);
    }
    .tile:hover {
      border-color: var(--st-color-fg-muted);
    }
    .tile .n {
      font-size: 22px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .tile .label {
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .tile.danger {
      border-left-color: var(--st-color-danger);
    }
    .tile.warning {
      border-left-color: var(--st-color-warning);
    }
    .tile.info {
      border-left-color: var(--st-color-info);
    }
    .tile.zero .n {
      color: var(--st-color-fg-disabled);
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
      gap: var(--st-space-3);
      align-items: start;
    }
    .card {
      padding: var(--st-space-3);
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
    }
    dl {
      display: grid;
      grid-template-columns: max-content 1fr;
      gap: 2px var(--st-space-3);
      margin: 0;
    }
    dt {
      color: var(--st-color-fg-muted);
    }
    dd {
      margin: 0;
    }
    p {
      margin: 0;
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
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: var(--st-space-2);
    }
    .notes {
      margin: 0;
      padding-left: var(--st-space-3);
      font-size: var(--st-font-size-small);
      color: var(--st-color-warning);
    }
    .notes li + li {
      margin-top: 2px;
    }
    .markers {
      margin: 0;
      padding-left: var(--st-space-3);
      font-size: var(--st-font-size-small);
    }
    pre {
      margin: 0;
      padding: var(--st-space-2);
      overflow: auto;
      background: var(--st-color-bg);
      border-radius: var(--st-radius);
      font: var(--st-font-size-small) / 1.4 var(--st-font-mono);
    }
    .center {
      display: grid;
      place-items: center;
      min-height: 200px;
    }
    .timing {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
  `,
})
export class OverviewPage {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  readonly tiles = TILES;

  readonly masterlist = signal<MasterlistStatus | null>(null);
  readonly whiteouts = signal<Whiteout[]>([]);
  readonly system = signal<SystemStatus | null>(null);
  readonly downloading = signal(false);
  readonly downloadError = signal('');
  readonly removing = signal(false);
  private readonly vr = computed(() => this.ws.analysis()?.skse.vr ?? /vr/i.test(this.ws.session()?.gameName ?? ''));

  constructor() {
    effect(() => {
      const a = this.ws.analysis();
      const s = this.ws.session();
      if (!s) return;
      untracked(() => void this.load(s.handle, a !== null));
    });
  }

  private async load(handle: number, analyzed: boolean) {
    const b = await this.backend.ready;
    const [masterlist, system, cli] = await Promise.all([b.masterlistStatus(this.vr()), b.systemStatus(), b.cliStatus()]);
    this.masterlist.set(masterlist);
    this.system.set(system);
    this.ws.cli.set(cli);
    if (analyzed) this.whiteouts.set(await b.whiteouts(handle));
  }

  count(flag: number): number {
    return flagCount(this.ws.analysis()?.flagCounts ?? [], flag);
  }

  age(ms: number | null): string {
    if (!ms) return '';
    const days = Math.floor((Date.now() - ms) / 86_400_000);
    return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
  }

  async updateMasterlist() {
    this.downloading.set(true);
    this.downloadError.set('');
    try {
      this.masterlist.set(await (await this.backend.ready).updateMasterlist(this.vr()));
      await this.ws.analyze(true);
    } catch (e) {
      this.downloadError.set((e as Error).message);
    } finally {
      this.downloading.set(false);
    }
  }

  async removeWhiteouts() {
    const s = this.ws.session();
    if (!s) return;
    const list = this.whiteouts();
    if (
      !confirm(
        `Remove ${list.length} deletion marker(s)? The hidden files reappear from their mods. Only do this while no game or tool runs.`,
      )
    )
      return;
    this.removing.set(true);
    try {
      const b = await this.backend.ready;
      await b.removeWhiteouts(
        s.handle,
        list.map((w) => w.path),
      );
      this.whiteouts.set(await b.whiteouts(s.handle));
    } finally {
      this.removing.set(false);
    }
  }

  openExternal(url: string) {
    void this.trpc.openExternal.mutate(url);
  }
}
