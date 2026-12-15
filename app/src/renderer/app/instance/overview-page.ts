// Dashboard of the opened profile (PLAN 4.6.10): a summary strip, a "needs attention" list
// that turns the analysis into next steps, mod states with counts (click → filtered mod
// list), then the detail cards (plugins, SKSE, LOOT, overwrite, system, AI CLI).
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import { type MasterlistStatus, ModFlag, type SystemStatus, type Whiteout, flagCount } from '../../../shared/backend-api';
import { Backend, Trpc } from '../shell/services';
import { type Page, Workspace } from '../shell/workspace';

interface StateTile {
  flag: number;
  label: string;
  hint: string;
  tone: 'danger' | 'warning' | 'info' | 'muted';
}

/** One next step derived from the analysis; `run` opens the place where it is solved. */
interface Attention {
  tone: 'danger' | 'warning' | 'info';
  title: string;
  detail: string;
  action: string;
  run: () => void;
}

/** Slots of the load order: 254 full plugins, 4096 light ones (not in VR). */
const FULL_SLOTS = 254;
const LIGHT_SLOTS = 4096;
/** Game 1.6.1130 introduced header 1.71: light plugins may use object ids 0x000–0xFFF instead of 0x800–0xFFF. */
const ESL_WIDE_RANGE_FROM = [1, 6, 1130];

const TILES: StateTile[] = [
  { flag: ModFlag.SkseBroken, label: 'SKSE plugin broken', hint: 'Does not load on the installed game', tone: 'danger' },
  { flag: ModFlag.PluginProblem, label: 'Plugin problems', hint: 'Missing or late masters, unreadable', tone: 'danger' },
  { flag: ModFlag.Dirty, label: 'Dirty plugins', hint: 'LOOT recommends cleaning', tone: 'warning' },
  { flag: ModFlag.LootWarning, label: 'LOOT warnings', hint: 'Warnings or errors from the masterlist', tone: 'warning' },
  { flag: ModFlag.UpdateAvailable, label: 'Updates available', hint: 'Newer version on Nexus', tone: 'info' },
  { flag: ModFlag.Disabled, label: 'Disabled', hint: 'Installed but not active', tone: 'muted' },
  { flag: ModFlag.Unused, label: 'Unused', hint: 'Active, but no file wins', tone: 'muted' },
  { flag: ModFlag.HasNotes, label: 'With notes', hint: 'Notes in MO2 or here', tone: 'muted' },
  { flag: ModFlag.HasTags, label: 'With tags', hint: 'Tagged in the knowledge base', tone: 'muted' },
  { flag: ModFlag.NoSummary, label: 'No summary', hint: 'Ask the AI CLI: summarize-mods', tone: 'muted' },
  { flag: ModFlag.NoCategory, label: 'No category', hint: 'Ask the AI CLI: label-mods', tone: 'muted' },
];

const EXPLORE: { page: Page; label: string; hint: string }[] = [
  { page: 'mods', label: 'Mods', hint: 'Order, conflicts, install' },
  { page: 'plugins', label: 'Plugins', hint: 'Load order, LOOT, ESL' },
  { page: 'data', label: 'Data', hint: 'Virtual file tree' },
  { page: 'archives', label: 'Archives', hint: 'BSA / BA2 contents' },
  { page: 'saves', label: 'Saves', hint: 'Details, missing mods' },
  { page: 'world', label: 'World', hint: 'Heatmap of the map' },
  { page: 'logs', label: 'Logs', hint: 'Crash and SKSE logs' },
  { page: 'updates', label: 'Updates', hint: 'Nexus and GitHub' },
  { page: 'tools', label: 'Tools', hint: 'Patchers, cleaners' },
  { page: 'changes', label: 'Changes', hint: 'Proposals and undo' },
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
        @if (ws.session(); as s) {
          <header class="hero st-card">
            <div class="title">
              <h1>{{ s.gameName }}</h1>
              <span class="muted"
                >Profile <b>{{ s.profile }}</b>{{ a.skse.vr ? ' · VR' : '' }}</span
              >
            </div>
            <div class="stats">
              <button class="stat" (click)="ws.page.set('mods')" title="Open the mod list">
                <span class="n"
                  >{{ s.activeCount }}<small> / {{ s.modCount }}</small></span
                >
                <span class="label">mods active</span>
              </button>
              <button class="stat" (click)="ws.page.set('plugins')" title="Open the plugin list">
                <span class="n"
                  >{{ a.plugins.stats.active }}<small> / {{ a.plugins.total }}</small></span
                >
                <span class="label">plugins active</span>
              </button>
              <button class="stat" (click)="ws.page.set('data')" title="Open the virtual file tree">
                <span class="n">{{ s.stats.files.toLocaleString() }}</span>
                <span class="label">files in the tree</span>
              </button>
              <button class="stat" (click)="ws.page.set('mods')" title="Open the mod list">
                <span class="n">{{ s.stats.conflictedFiles.toLocaleString() }}</span>
                <span class="label">conflicted files</span>
              </button>
              <button class="stat" (click)="ws.page.set('overwrite')" title="Open overwrite">
                <span class="n" [class.zero]="!s.overwriteFiles">{{ s.overwriteFiles.toLocaleString() }}</span>
                <span class="label">files in overwrite</span>
              </button>
            </div>
            <div class="health" [class]="'health ' + health().tone">
              <span class="dot"></span>
              {{ health().text }}
            </div>
          </header>
        }

        <section class="attention st-card">
          <h2>{{ attention().length ? 'Needs attention' : 'Everything in order' }}</h2>
          @for (item of attention(); track item.title) {
            <div [class]="'row ' + item.tone">
              <span class="bar"></span>
              <div class="text">
                <b>{{ item.title }}</b>
                <span class="muted small">{{ item.detail }}</span>
              </div>
              <button class="st-button" (click)="item.run()">{{ item.action }}</button>
            </div>
          } @empty {
            <p class="muted">
              No broken SKSE plugins, plugin problems, pending updates or open proposals. Mod states and the details are below.
            </p>
          }
        </section>

        <section class="tiles">
          @for (t of tiles; track t.flag) {
            @let n = count(t.flag);
            <button [class]="'tile st-card ' + (n ? t.tone : 'zero')" [title]="t.hint" (click)="ws.showMods(t.flag)">
              <span class="n">{{ n }}</span>
              <span class="label">{{ t.label }}</span>
            </button>
          }
        </section>

        <section class="explore">
          @for (e of explore; track e.page) {
            <button class="link" (click)="ws.page.set(e.page)">
              <b>{{ e.label }}</b>
              <span class="muted small">{{ e.hint }}</span>
            </button>
          }
        </section>

        <section class="grid">
          <div class="st-card card">
            <h2>Plugins</h2>
            <div class="meter" [title]="a.plugins.stats.activeRegular + ' of ' + fullSlots + ' full slots'">
              <div class="meter-head">
                <span>Full slots</span>
                <span class="muted">{{ a.plugins.stats.activeRegular }} / {{ fullSlots }}</span>
              </div>
              <div class="track">
                <div
                  [class]="'fill ' + slotTone(a.plugins.stats.activeRegular, fullSlots)"
                  [style.width.%]="pct(a.plugins.stats.activeRegular, fullSlots)"
                ></div>
              </div>
            </div>
            @if (!a.skse.vr) {
              <div class="meter" [title]="a.plugins.stats.activeLight + ' of ' + lightSlots + ' light slots'">
                <div class="meter-head">
                  <span>Light slots</span>
                  <span class="muted">{{ a.plugins.stats.activeLight }} / {{ lightSlots }}</span>
                </div>
                <div class="track"><div class="fill ok" [style.width.%]="pct(a.plugins.stats.activeLight, lightSlots)"></div></div>
              </div>
            }
            <dl>
              @if (!a.skse.vr) {
                <dt>Light plugin size</dt>
                <dd [title]="eslRange().hint">{{ eslRange().text }}</dd>
              }
              <dt>Problems</dt>
              <dd [class.bad]="a.plugins.withProblems > 0">{{ a.plugins.withProblems }}</dd>
              <dt>Record conflicts</dt>
              <dd>{{ a.plugins.stats.conflictedRecords.toLocaleString() }} records</dd>
              <dt>Could be ESL</dt>
              <dd>{{ a.plugins.eslEligible }}</dd>
            </dl>
            <div class="actions">
              <button class="st-button" (click)="ws.page.set('plugins')">Plugin list</button>
              <button class="st-button st-ai" (click)="ws.runInTerminal({ task: 'check-load-order' })">
                Check with {{ ws.agentName() }}
              </button>
            </div>
          </div>

          <div class="st-card card">
            <h2>SKSE</h2>
            <div class="chips">
              <span [class]="'chip ' + (a.skse.skseRuntimes.length ? (a.skse.skseMatchesGame ? 'ok' : 'bad') : 'warn')">
                {{
                  a.skse.skseRuntimes.length
                    ? a.skse.skseMatchesGame
                      ? 'SKSE matches the game'
                      : 'SKSE does not match'
                    : 'SKSE not installed'
                }}
              </span>
              <span [class]="'chip ' + (a.skse.addressLibraryPresent ? 'ok' : 'bad')">
                Address Library {{ a.skse.addressLibraryPresent ? 'present' : 'missing' }}
              </span>
              <span [class]="'chip ' + (a.skse.brokenMods ? 'bad' : 'ok')">{{ a.skse.brokenMods }} broken</span>
              @if (a.skse.updatePending) {
                <span class="chip warn">Game update waiting</span>
              }
            </div>
            <dl>
              <dt>Game</dt>
              <dd>{{ a.skse.gameRuntime ?? 'unknown' }}</dd>
              <dt>SKSE</dt>
              <dd>{{ a.skse.skseRuntimes.join(', ') || 'not installed' }}</dd>
              @if (a.skse.addressLibraryFile) {
                <dt>Address Library</dt>
                <dd class="muted mono small">{{ a.skse.addressLibraryFile }}</dd>
              }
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
              @if (a.skse.updatePending) {
                <button
                  class="st-button primary"
                  [title]="'Steam has a game update waiting. Opens the terminal and has ' + ws.agentName() + ' check the SKSE plugins'"
                  (click)="ws.runInTerminal({ task: 'check-after-update' })"
                >
                  Check before the Skyrim update
                </button>
              }
            </div>
          </div>

          <div class="st-card card">
            <h2>LOOT</h2>
            @if (a.loot.ok) {
              <div class="chips">
                <span [class]="'chip ' + (a.loot.errors ? 'bad' : 'ok')">{{ a.loot.errors }} errors</span>
                <span [class]="'chip ' + (a.loot.warnings ? 'warn' : 'ok')">{{ a.loot.warnings }} warnings</span>
                <span [class]="'chip ' + (a.loot.dirty ? 'warn' : 'ok')">{{ a.loot.dirty }} dirty</span>
              </div>
              <p class="muted small">{{ a.loot.general }} general messages, {{ a.loot.pluginsWithEntries }} plugins with entries</p>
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
            <div class="actions">
              <button class="st-button" (click)="ws.page.set('overwrite')">Open overwrite</button>
            </div>
          </div>

          @if (system(); as sys) {
            @if (sys.userns) {
              <div class="st-card card" id="system-card">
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
                  <div class="chips"><span class="chip ok">Overlay deployment works</span></div>
                  <p class="muted small">User namespaces are available on this system.</p>
                }
              </div>
            }
          }

          <div class="st-card card">
            <h2 class="st-ai">{{ ws.agent()?.displayName ?? 'AI CLI' }}</h2>
            @if (ws.agent(); as cli) {
              @if (cli.found) {
                <p class="muted small">
                  Found: <span class="mono">{{ cli.path }}</span>
                </p>
                <p class="small">
                  The terminal starts in the instance folder. The project files the app writes there connect
                  {{ cli.displayName }} to this app. Pick another AI CLI in the settings.
                </p>
              } @else {
                <p>{{ cli.displayName }} is not installed. The app only starts an installed CLI; it never installs or signs in.</p>
                <button class="st-button" (click)="openExternal(cli.installUrl)">Installation guide</button>
              }
            }
            <div class="actions">
              <button class="st-button" (click)="ws.runInTerminal()">Open terminal</button>
              <button class="st-button st-ai" [disabled]="!ws.agent()?.found" (click)="ws.runInTerminal(null)">
                Start {{ ws.agent()?.displayName ?? 'the AI CLI' }}
              </button>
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
      max-width: 1400px;
    }
    h1 {
      margin: 0;
      font-size: 20px;
      font-weight: 600;
    }
    .hero {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--st-space-3) var(--st-space-4);
      padding: var(--st-space-3) var(--st-space-4);
      border-left: 3px solid var(--st-color-accent);
    }
    .title {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 180px;
    }
    .stats {
      display: flex;
      flex: 1;
      flex-wrap: wrap;
      gap: var(--st-space-2) var(--st-space-4);
    }
    .stat {
      display: flex;
      flex-direction: column;
      gap: 2px;
      padding: 4px var(--st-space-2);
      color: var(--st-color-fg);
      font: inherit;
      text-align: left;
      background: none;
      border: 0;
      border-radius: var(--st-radius);
      cursor: pointer;
    }
    .stat:hover {
      background: var(--st-color-row-hover);
    }
    .stat .n {
      font-size: 24px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .stat .n small {
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size);
      font-weight: 400;
    }
    .stat .n.zero {
      color: var(--st-color-fg-disabled);
    }
    .stat .label {
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .health {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: 4px var(--st-space-3);
      border-radius: 999px;
      background: var(--st-color-surface-2);
      font-weight: 600;
    }
    .health .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--st-color-success);
    }
    .health.warning .dot {
      background: var(--st-color-warning);
    }
    .health.danger .dot {
      background: var(--st-color-danger);
    }
    .attention {
      padding: var(--st-space-3);
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
    }
    .row {
      display: flex;
      align-items: center;
      gap: var(--st-space-3);
      padding: var(--st-space-2) var(--st-space-3);
      background: var(--st-color-surface-2);
      border-radius: var(--st-radius);
    }
    .row .bar {
      align-self: stretch;
      width: 3px;
      border-radius: 2px;
      background: var(--st-color-info);
    }
    .row.danger .bar {
      background: var(--st-color-danger);
    }
    .row.warning .bar {
      background: var(--st-color-warning);
    }
    .row .text {
      display: flex;
      flex: 1;
      flex-direction: column;
      gap: 2px;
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
    .explore {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
      gap: var(--st-space-2);
    }
    .link {
      display: flex;
      flex-direction: column;
      gap: 2px;
      padding: var(--st-space-2) var(--st-space-3);
      color: var(--st-color-fg);
      font: inherit;
      text-align: left;
      background: none;
      border: 1px dashed var(--st-color-border);
      border-radius: var(--st-radius);
      cursor: pointer;
    }
    .link:hover {
      background: var(--st-color-row-hover);
      border-style: solid;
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
    h2 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    .meter {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .meter-head {
      display: flex;
      justify-content: space-between;
    }
    .track {
      height: 6px;
      overflow: hidden;
      background: var(--st-color-surface-2);
      border-radius: 3px;
    }
    .fill {
      height: 100%;
      min-width: 2px;
      border-radius: 3px;
      background: var(--st-color-success);
    }
    .fill.warn {
      background: var(--st-color-warning);
    }
    .fill.bad {
      background: var(--st-color-danger);
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: var(--st-space-2);
    }
    .chip {
      padding: 2px var(--st-space-2);
      font-size: var(--st-font-size-small);
      border: 1px solid var(--st-color-border);
      border-radius: 999px;
    }
    .chip.ok {
      color: var(--st-color-success);
      border-color: color-mix(in srgb, var(--st-color-success) 40%, transparent);
    }
    .chip.warn {
      color: var(--st-color-warning);
      border-color: color-mix(in srgb, var(--st-color-warning) 40%, transparent);
    }
    .chip.bad {
      color: var(--st-color-danger);
      border-color: color-mix(in srgb, var(--st-color-danger) 40%, transparent);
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
  readonly explore = EXPLORE;
  readonly fullSlots = FULL_SLOTS;
  readonly lightSlots = LIGHT_SLOTS;

  readonly masterlist = signal<MasterlistStatus | null>(null);
  readonly whiteouts = signal<Whiteout[]>([]);
  readonly system = signal<SystemStatus | null>(null);
  readonly downloading = signal(false);
  readonly downloadError = signal('');
  readonly removing = signal(false);
  private readonly vr = computed(() => this.ws.analysis()?.skse.vr ?? /vr/i.test(this.ws.session()?.gameName ?? ''));

  /** Next steps from the analysis, most severe first. Empty when nothing needs a decision. */
  readonly attention = computed<Attention[]>(() => {
    const a = this.ws.analysis();
    if (!a) return [];
    const go = (page: Page) => () => this.ws.page.set(page);
    const out: Attention[] = [];
    const broken = this.count(ModFlag.SkseBroken);
    if (broken || !a.skse.skseMatchesGame || !a.skse.addressLibraryPresent) {
      const why = !a.skse.skseMatchesGame
        ? 'SKSE does not match the installed game'
        : !a.skse.addressLibraryPresent
          ? 'Address Library is missing'
          : '';
      out.push({
        tone: 'danger',
        title: broken ? `${broken} SKSE plugin mod(s) will not load` : 'SKSE setup is incomplete',
        detail: why || 'They do not support the installed game version.',
        action: 'SKSE report',
        run: go('skse'),
      });
    }
    if (a.plugins.withProblems) {
      out.push({
        tone: 'danger',
        title: `${a.plugins.withProblems} plugin(s) with problems`,
        detail: 'Missing or late masters, unreadable files.',
        action: 'Show mods',
        run: () => this.ws.showMods(ModFlag.PluginProblem),
      });
    }
    if (a.skse.updatePending) {
      out.push({
        tone: 'warning',
        title: 'Skyrim update waiting in Steam',
        detail: 'Check the SKSE plugins before the game updates.',
        action: `Check with ${this.ws.agentName()}`,
        run: () => this.ws.runInTerminal({ task: 'check-after-update' }),
      });
    }
    if (a.loot.ok && (a.loot.errors || a.loot.dirty)) {
      out.push({
        tone: 'warning',
        title: `LOOT: ${a.loot.errors} error(s), ${a.loot.dirty} dirty plugin(s)`,
        detail: 'Cleaning recommendations and load order errors from the masterlist.',
        action: 'Show plugins',
        run: go('plugins'),
      });
    }
    const updates = this.count(ModFlag.UpdateAvailable);
    if (updates) {
      out.push({
        tone: 'info',
        title: `${updates} mod update(s) available`,
        detail: 'Newer versions on Nexus.',
        action: 'Updates',
        run: go('updates'),
      });
    }
    const open = this.ws.ai()?.open.length ?? 0;
    if (open) {
      out.push({
        tone: 'info',
        title: `${open} open proposal(s) from ${this.ws.agentName()}`,
        detail: 'Change sets waiting for your decision.',
        action: 'Changes',
        run: go('changes'),
      });
    }
    if (this.whiteouts().length) {
      out.push({
        tone: 'info',
        title: `${this.whiteouts().length} overlay deletion marker(s)`,
        detail: 'Hidden files in overwrite that MO2 does not know.',
        action: 'Overwrite',
        run: go('overwrite'),
      });
    }
    if (this.system()?.userns?.problem) {
      out.push({
        tone: 'danger',
        title: 'Overlay deployment is blocked',
        detail: 'User namespaces are not allowed on this system.',
        action: 'Show fix',
        run: () => document.getElementById('system-card')?.scrollIntoView({ behavior: 'smooth' }),
      });
    }
    if (this.masterlist() && !this.masterlist()?.present) {
      out.push({
        tone: 'info',
        title: 'LOOT masterlist not downloaded',
        detail: 'Without it LOOT has no messages or sorting rules.',
        action: 'Download',
        run: () => void this.updateMasterlist(),
      });
    }
    return out;
  });

  readonly health = computed(() => {
    const items = this.attention();
    if (items.some((i) => i.tone === 'danger')) return { tone: 'danger', text: 'Problems found' };
    if (items.some((i) => i.tone === 'warning')) return { tone: 'warning', text: 'Needs a look' };
    return { tone: 'ok', text: 'Healthy' };
  });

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
    const [masterlist, system, agents] = await Promise.all([b.masterlistStatus(this.vr()), b.systemStatus(), b.agents()]);
    this.masterlist.set(masterlist);
    this.system.set(system);
    this.ws.agents.set(agents);
    if (analyzed) this.whiteouts.set(await b.whiteouts(handle));
  }

  count(flag: number): number {
    return flagCount(this.ws.analysis()?.flagCounts ?? [], flag);
  }

  /** Records a light plugin may hold; depends on the installed game version. */
  readonly eslRange = computed(() => {
    const parts = (this.ws.analysis()?.skse.gameRuntime ?? '').split('.').map(Number);
    const known = parts.length >= 3 && parts.every((n) => Number.isFinite(n));
    const wide = known && this.atLeast(parts, ESL_WIDE_RANGE_FROM);
    if (!known) return { text: 'depends on game version', hint: 'The game version is unknown' };
    return wide
      ? { text: '4,096 records (0x000–0xFFF)', hint: 'Game 1.6.1130 and newer, plugin header 1.71' }
      : { text: '2,048 records (0x800–0xFFF)', hint: 'Games before 1.6.1130 only accept object ids from 0x800' };
  });

  private atLeast(version: number[], min: number[]): boolean {
    for (const [i, m] of min.entries()) {
      const v = version[i] ?? 0;
      if (v !== m) return v > m;
    }
    return true;
  }

  pct(n: number, max: number): number {
    return Math.min(100, (n / max) * 100);
  }

  slotTone(n: number, max: number): string {
    return n / max > 0.95 ? 'bad' : n / max > 0.8 ? 'warn' : 'ok';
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
