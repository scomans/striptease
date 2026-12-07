// Mod updates from Nexus (PLAN Phase 6, 4.6.9): check, the deterministic assessment per
// mod (candidate file, changelog since the installed version, warning signs, risk, the
// link to the SKSE analysis), ignore / fix versions, and updating selected mods as one
// change set (downloads first, old folders to the trash, undoable). "Plan with Claude"
// hands the judgement to the AI CLI (/update-mods), which proposes a change set.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { AppliedUpdate, ChangeOp, ModUpdate, QueueItem, UpdateCheckResult, UpdateRisk } from '../../shared/backend-api';
import { Installer, formatSize } from './install-ui';
import { Nexus } from './nexus-service';
import { Backend, Themes, Trpc } from './services';
import { VirtualList } from './virtual-list';
import { Dialogs } from './dialogs';
import { Workspace } from './workspace';

const FILTER_KEY = 'striptease.updates.filter';

interface UpdateFilter {
  /** Assessment levels to show; empty: all. */
  risks: UpdateRisk[];
  /** Only updates with a file to install. */
  updatable: boolean;
  hideDisabled: boolean;
  showIgnored: boolean;
}

function loadFilter(): UpdateFilter {
  try {
    const v = JSON.parse(localStorage.getItem(FILTER_KEY) ?? '{}') as Partial<UpdateFilter>;
    return {
      risks: Array.isArray(v.risks) ? v.risks.filter((r) => r === 'low' || r === 'medium' || r === 'high') : [],
      updatable: !!v.updatable,
      hideDisabled: !!v.hideDisabled,
      showIgnored: !!v.showIgnored,
    };
  } catch {
    return { risks: [], updatable: false, hideDisabled: false, showIgnored: false };
  }
}

const RISK_TEXT: Record<UpdateRisk, string> = { low: 'low risk', medium: 'check first', high: 'risky' };

@Component({
  selector: 'st-updates-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList],
  template: `
    <div class="st-toolbar">
      <button class="st-button primary" [disabled]="checking() || !nexus.status()?.hasKey" (click)="check(false)">
        {{ checking() ? 'Checking ' + progress() : 'Check for updates' }}
      </button>
      <button
        class="st-button ghost"
        [disabled]="checking() || !nexus.status()?.hasKey"
        title="Query every Nexus mod again"
        (click)="check(true)"
      >
        Check all
      </button>
      <span class="muted small">{{ summary() }}</span>
      <span class="st-spacer"></span>
      <button class="st-button" [disabled]="!mods().length" (click)="ws.runInTerminal('/update-mods')">Plan with Claude</button>
      <button class="st-button primary" [disabled]="!selected().size || readOnly() || busy()" (click)="updateSelected()">
        Update {{ selected().size || '' }} selected
      </button>
    </div>
    @if (all().length) {
      <div class="filters">
        <span class="muted small">Show</span>
        @for (r of riskLevels; track r) {
          <button
            class="chip"
            [class.on]="filter().risks.includes(r)"
            [title]="'Only updates assessed as ' + riskText(r) + ' (click more to combine)'"
            (click)="toggleRisk(r)"
          >
            <span [class]="'dot ' + r"></span>{{ riskText(r) }} <span class="n">{{ counts()[r] }}</span>
          </button>
        }
        <span class="sep"></span>
        <button
          class="chip"
          [class.on]="filter().updatable"
          title="Only updates with a file to install"
          (click)="setFilter({ updatable: !filter().updatable })"
        >
          installable <span class="n">{{ counts().updatable }}</span>
        </button>
        <button
          class="chip"
          [class.on]="filter().hideDisabled"
          title="Hide mods that are disabled in this profile"
          (click)="setFilter({ hideDisabled: !filter().hideDisabled })"
        >
          hide disabled <span class="n">{{ counts().disabled }}</span>
        </button>
        <button
          class="chip"
          [class.on]="filter().showIgnored"
          title="Also show updates you ignored"
          (click)="setFilter({ showIgnored: !filter().showIgnored })"
        >
          ignored <span class="n">{{ counts().ignored }}</span>
        </button>
        @if (filtered()) {
          <button class="link small" (click)="resetFilter()">reset</button>
          <span class="muted small">{{ mods().length }} of {{ all().length }} shown</span>
        }
      </div>
    }
    @if (!nexus.status()?.hasKey) {
      <div class="st-banner">
        Connect your Nexus account (personal API key) to check for updates.
        <button class="st-button" (click)="openSettings()">Settings…</button>
      </div>
    }
    @if (error()) {
      <div class="st-banner">{{ error() }}</div>
    }
    @if (ws.editError(); as e) {
      <div class="st-banner">{{ e }}</div>
    }
    @if (installer.busy(); as b) {
      <div class="st-card run">
        <div class="run-head">
          <strong>{{ b }}</strong>
        </div>
        <div class="bar busy"><div></div></div>
      </div>
    }
    @if (run(); as r) {
      <div class="st-card run">
        @if (busy()) {
          <div class="run-head">
            <strong>Updating {{ r.mods.size }} mod(s)</strong>
            <span class="muted small">{{ phaseText() }}</span>
          </div>
          @if (applyProgress(); as ap) {
            <div class="bar"><div [style.width.%]="ap.total ? (100 * ap.done) / ap.total : 0"></div></div>
            @if (ap.current) {
              <div class="muted small">Installing {{ ap.current }}…</div>
            }
          } @else if (downloads(); as d) {
            @if (d.total) {
              <div class="bar"><div [style.width.%]="d.size ? (100 * d.bytes) / d.size : (100 * d.done) / d.total"></div></div>
              @for (q of d.active; track q.id) {
                <div class="dl small">
                  <span class="name">{{ q.info.modName || q.fileName }}</span>
                  <div class="bar"><div [style.width.%]="q.total ? (100 * q.bytes) / q.total : 0"></div></div>
                  <span class="muted">{{ q.total ? size(q.bytes) + ' / ' + size(q.total) : 'starting…' }}</span>
                </div>
              }
              @for (q of d.waiting; track q.id) {
                <div class="dl small">
                  <span class="name">{{ q.info.modName || q.fileName }}</span>
                  <span class="warn">needs "Mod Manager Download" on Nexus</span>
                  <button class="st-button ghost" (click)="openPage(q.pageUrl)">Open page ↗</button>
                </div>
              }
            } @else {
              <div class="bar busy"><div></div></div>
            }
          }
        } @else {
          <div class="run-head">
            <strong>Update finished</strong>
            <span class="muted small">{{ resultSummary() }}</span>
            <span class="st-spacer"></span>
            <button class="st-button ghost" (click)="dismissRun()">Dismiss</button>
          </div>
          <div class="res-list">
            @for (u of results(); track u.mod) {
              <div class="res" [class.bad]="!!u.skipped" [class.attn]="!!u.needsChoices">
                <span class="icon">{{ u.skipped ? '✕' : u.needsChoices ? '!' : '✓' }}</span>
                <span class="name" [title]="u.mod">{{ u.mod }}</span>
                <span class="muted ver">{{ r.mods.get(u.mod)?.from || '?' }} ⇨ {{ r.mods.get(u.mod)?.to || '?' }}</span>
                <span class="what" [title]="u.skipped || u.needsChoices || ''">
                  @if (u.needsChoices) {
                    needs installer choices: {{ u.needsChoices }}
                  } @else if (u.skipped) {
                    {{ u.skipped }}
                  } @else {
                    updated{{ u.files ? ' · ' + u.files + ' files' : ''
                    }}{{ u.plugins?.length ? ' · ' + u.plugins!.length + ' plugin(s)' : '' }}
                  }
                </span>
                <span class="act">
                  @if (installing() === u.mod) {
                    <span class="tag busy">installing…</span>
                  } @else if (u.needsChoices && u.file) {
                    <button class="st-button" [disabled]="readOnly() || !!installing()" (click)="installByHand(u)">
                      Install with choices…
                    </button>
                  }
                </span>
              </div>
            }
          </div>
        }
      </div>
    }
    <div class="head-row cols">
      <span class="c-check" title="Select every shown update that has a file to install"
        ><input type="checkbox" [checked]="allSelected()" (change)="selectAll($any($event.target).checked)"
      /></span>
      <span class="c-name">Mod</span>
      <span class="c-ver">Installed ⇨ Nexus</span>
      <span class="c-risk">Assessment</span>
      <span class="c-file">File to install</span>
      <span class="c-act"></span>
    </div>
    @if (mods().length) {
      <st-virtual-list class="list" [count]="mods().length" [rowHeight]="rowHeight()">
        <ng-template let-i>
          @let m = mods()[i];
          @if (m) {
            <div class="cols" [class.ignored]="m.ignored" [class.open]="openMod() === m">
              <span class="c-check" [title]="blocked(m)" [class.blocked]="!!blocked(m)">
                <input
                  type="checkbox"
                  [disabled]="!!blocked(m)"
                  [checked]="selected().has(m.index)"
                  (change)="toggle(m.index, $any($event.target).checked)"
                />
              </span>
              <span class="c-name" [title]="m.nexus?.summary ?? ''">
                <button class="link" (click)="open.set(open() === m.index ? -1 : m.index)">{{ m.name }}</button>
                @if (!m.enabled) {
                  <span class="badge" title="The mod is disabled in this profile">disabled</span>
                }
              </span>
              <span class="c-ver"
                >{{ m.version || '?' }} ⇨ <strong>{{ m.newestVersion }}</strong></span
              >
              <span class="c-risk">
                <span [class]="'risk ' + m.risk">{{ riskText(m.risk) }}</span>
                @if (m.skse.updateMayFix) {
                  <span
                    class="badge good"
                    title="The mod has SKSE plugins that do not load with your game version; this update may fix that"
                    >may fix SKSE</span
                  >
                }
                @if (m.hints.savegame) {
                  <span class="badge warn" title="The changelog mentions savegames / a new game">save</span>
                }
                @if (m.hints.requirements) {
                  <span class="badge warn" title="The changelog mentions new requirements">requires</span>
                }
                @if (m.hints.skse) {
                  <span class="badge" title="The changelog mentions SKSE / Address Library / game versions">SKSE</span>
                }
                @if (m.fomod) {
                  <span class="badge" title="Installed with a FOMOD installer: the stored choices are reused when they still fit"
                    >FOMOD</span
                  >
                }
              </span>
              <span class="c-file">
                @if (m.candidates.length) {
                  <select class="st-select" (change)="choose(m, $any($event.target).value)">
                    @for (c of m.candidates; track c.file.fileId) {
                      <option [value]="c.file.fileId" [selected]="c.file.fileId === chosen(m)">
                        {{ c.file.name }} {{ c.file.version || c.file.modVersion }} ({{ via(c.via) }}, {{ pct(c.confidence) }})
                      </option>
                    }
                  </select>
                } @else if (!m.filesKnown) {
                  <span class="muted small" [title]="blocked(m)">file list not loaded</span>
                } @else {
                  <span class="muted small" [title]="blocked(m)">no matching file</span>
                }
              </span>
              <span class="c-act">
                <button class="st-button ghost" title="Open on Nexus" (click)="openPage(m.url)">↗</button>
                <button class="st-button ghost" [title]="m.ignored ? 'Show this update again' : 'Ignore this version'" (click)="ignore(m)">
                  {{ m.ignored ? 'Unignore' : 'Ignore' }}
                </button>
              </span>
            </div>
          }
        </ng-template>
      </st-virtual-list>
    } @else {
      <div class="muted empty">
        @if (loaded() && all().length) {
          No update matches the filter. <button class="link" (click)="resetFilter()">Show all</button>
        } @else if (loaded()) {
          No updates known.{{ lastCheck() ? '' : ' Check for updates to compare your mods with Nexus.' }}
        } @else {
          Loading…
        }
      </div>
    }
    @if (openMod(); as m) {
      <div class="details">
        <div class="details-head">
          <strong>{{ m.name }}</strong>
          <span class="muted small">{{ m.version || '?' }} ⇨ {{ m.newestVersion }}</span>
          <span class="st-spacer"></span>
          <button class="st-button ghost" title="Close" (click)="open.set(-1)">✕</button>
        </div>
        @if (m.installedFile; as f) {
          <div class="muted small">
            Installed file: {{ f.name }} {{ f.version || f.modVersion }}{{ m.installedFileRemoved ? ' (no longer current on Nexus)' : '' }}
            @if ((f.version || f.modVersion) && (f.version || f.modVersion) !== m.version) {
              · <button class="link" (click)="fixVersion(m)">set the installed version to {{ f.version || f.modVersion }}</button>
            }
          </div>
        }
        @if (m.changelog.length) {
          @for (c of m.changelog; track c[0]) {
            <div class="log">
              <strong>{{ c[0] }}</strong>
              <ul>
                @for (l of c[1]; track $index) {
                  <li>{{ l }}</li>
                }
              </ul>
            </div>
          }
        } @else {
          <div class="muted small">No changelog on Nexus{{ m.filesKnown ? '' : ' (not loaded yet)' }}.</div>
        }
        @if (m.skse.dlls) {
          <div class="muted small">
            SKSE plugins: {{ m.skse.dlls
            }}{{ m.skse.broken ? ', ' + m.skse.broken + ' do not load with ' + (m.skse.gameRuntime || 'this game version') : '' }}
          </div>
        }
      </div>
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      min-height: 0;
      height: 100%;
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .head-row {
      flex: none;
      overflow: hidden;
      /* Same width as the list below, which has a vertical scrollbar. */
      scrollbar-gutter: stable;
      padding: 4px var(--st-space-3);
      border-bottom: 1px solid var(--st-color-border);
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .list {
      flex: 1;
    }
    .cols {
      display: grid;
      grid-template-columns: 28px minmax(160px, 2fr) minmax(120px, 1fr) minmax(170px, 1.4fr) minmax(200px, 2fr) 130px;
      align-items: center;
      gap: var(--st-space-2);
      box-sizing: border-box;
      height: 100%;
      padding: 0 var(--st-space-3);
    }
    .head-row.cols {
      height: auto;
    }
    .cols.ignored {
      opacity: 0.55;
    }
    .cols.open {
      background: var(--st-color-selection);
    }
    .cols > span {
      min-width: 0;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    .c-name,
    .c-risk {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .c-file select {
      width: 100%;
    }
    .c-act {
      display: flex;
      justify-content: flex-end;
      gap: 2px;
    }
    .link {
      all: unset;
      cursor: pointer;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .link:hover {
      text-decoration: underline;
    }
    .risk {
      padding: 0 6px;
      border-radius: 8px;
      font-size: var(--st-font-size-small);
      background: var(--st-color-surface-2);
    }
    .risk.low,
    .good {
      color: var(--st-color-success);
    }
    .risk.medium,
    .warn {
      color: var(--st-color-warning);
    }
    .risk.high {
      color: var(--st-color-danger);
    }
    .badge {
      padding: 0 5px;
      border-radius: 8px;
      background: var(--st-color-surface-2);
      color: var(--st-color-fg-muted);
      font-size: 10px;
    }
    .badge.good {
      color: var(--st-color-success);
    }
    .badge.warn {
      color: var(--st-color-warning);
    }
    .details {
      flex: none;
      max-height: 40%;
      overflow: auto;
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
      padding: var(--st-space-2) var(--st-space-3) var(--st-space-3);
      border-top: 1px solid var(--st-color-border);
      background: var(--st-color-surface);
    }
    .details-head {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .log ul {
      margin: 2px 0 0;
      padding-left: 1.2em;
    }
    .filters {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
      padding: 2px var(--st-space-3) var(--st-space-2);
    }
    .chip {
      all: unset;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 1px 8px;
      border: 1px solid var(--st-color-border);
      border-radius: 10px;
      cursor: pointer;
      font-size: var(--st-font-size-small);
    }
    .chip:hover {
      background: var(--st-color-row-hover);
    }
    .chip.on {
      background: var(--st-color-selection);
      border-color: var(--st-color-accent);
    }
    .chip .n {
      color: var(--st-color-fg-muted);
      font-size: 10px;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--st-color-fg-muted);
    }
    .dot.low {
      background: var(--st-color-success);
    }
    .dot.medium {
      background: var(--st-color-warning);
    }
    .dot.high {
      background: var(--st-color-danger);
    }
    .filters .link {
      color: var(--st-color-accent);
      font-size: var(--st-font-size-small);
      margin-left: 4px;
    }
    .filters .sep {
      width: 1px;
      height: 14px;
      margin: 0 4px;
      background: var(--st-color-border);
    }
    .c-check.blocked {
      cursor: help;
    }
    .tag {
      padding: 1px 8px;
      border-radius: 8px;
      background: var(--st-color-surface-2);
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
      white-space: nowrap;
    }
    .tag.busy {
      color: var(--st-color-accent);
    }
    .res .act {
      display: flex;
      justify-content: flex-end;
      padding-right: var(--st-space-2);
    }
    .run {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin: 0 var(--st-space-3) var(--st-space-2);
    }
    .run-head {
      display: flex;
      align-items: baseline;
      gap: var(--st-space-2);
    }
    .bar {
      height: 6px;
      border-radius: 3px;
      background: var(--st-color-surface-2);
      overflow: hidden;
    }
    .bar div {
      height: 100%;
      background: var(--st-color-accent);
      transition: width 0.3s;
    }
    .bar.busy div {
      width: 30%;
      animation: slide 1.2s ease-in-out infinite;
    }
    @keyframes slide {
      from {
        transform: translateX(-100%);
      }
      to {
        transform: translateX(340%);
      }
    }
    .dl {
      display: grid;
      grid-template-columns: minmax(120px, 1fr) minmax(100px, 2fr) auto;
      align-items: center;
      gap: var(--st-space-2);
    }
    .dl .bar {
      height: 4px;
    }
    .name {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    .res-list {
      max-height: 30vh;
      overflow: auto;
    }
    .res {
      display: grid;
      grid-template-columns: 18px minmax(140px, 1.5fr) minmax(90px, auto) minmax(160px, 3fr) auto;
      align-items: center;
      gap: var(--st-space-2);
      padding: 2px 0;
      border-bottom: 1px solid var(--st-color-border);
    }
    .res .icon {
      text-align: center;
      font-weight: 600;
      color: var(--st-color-success);
    }
    .res.attn .icon,
    .res.attn .what {
      color: var(--st-color-warning);
    }
    .res.bad .icon,
    .res.bad .what {
      color: var(--st-color-danger);
    }
    .res .what {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
      font-size: var(--st-font-size-small);
    }
    .empty {
      flex: 1;
      padding: var(--st-space-4) var(--st-space-3);
    }
  `,
})
export class UpdatesPage {
  readonly ws = inject(Workspace);
  readonly nexus = inject(Nexus);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  private readonly dialogs = inject(Dialogs);
  readonly installer = inject(Installer);
  private readonly themes = inject(Themes);

  readonly all = signal<ModUpdate[]>([]);
  readonly loaded = signal(false);
  readonly riskLevels: UpdateRisk[] = ['low', 'medium', 'high'];
  readonly filter = signal<UpdateFilter>(loadFilter());
  readonly selected = signal<ReadonlySet<number>>(new Set());
  /** Chosen file per mod (list index → file id); default: the best candidate. */
  readonly choice = signal<ReadonlyMap<number, number>>(new Map());
  readonly open = signal(-1);
  readonly checking = signal(false);
  readonly progress = signal('');
  readonly lastCheck = signal<UpdateCheckResult | null>(null);
  readonly error = signal('');
  readonly busy = signal(false);
  readonly results = signal<AppliedUpdate[]>([]);
  /** The mod being installed by hand (installer dialogs, then the install). */
  readonly installing = signal('');
  /** The running or last update run: the mods with their versions (from → to). */
  readonly run = signal<{ mods: Map<string, { modId: number; fileId: number; from: string; to: string }> } | null>(null);
  /** Native install progress; null until the change set's install step starts. */
  readonly applyProgress = signal<{ done: number; total: number; current: string } | null>(null);
  /** The queue items of this run (newest per file). */
  readonly downloads = computed(() => {
    const r = this.run();
    if (!r) return null;
    const want = new Set([...r.mods.values()].map((m) => `${m.modId}:${m.fileId}`));
    const byFile = new Map<string, QueueItem>();
    for (const q of this.nexus.queue()) {
      const k = `${q.info.modId}:${q.info.fileId}`;
      if (q.purpose === 'update' && want.has(k) && (byFile.get(k)?.id ?? -1) < q.id) byFile.set(k, q);
    }
    const items = [...byFile.values()];
    return {
      total: items.length,
      done: items.filter((q) => q.status === 'done').length,
      bytes: items.reduce((n, q) => n + (q.status === 'done' ? q.total || q.bytes : q.bytes), 0),
      size: items.every((q) => q.total > 0) ? items.reduce((n, q) => n + q.total, 0) : 0,
      speed: items.reduce((n, q) => n + (q.status === 'downloading' ? q.speed : 0), 0),
      active: items.filter((q) => q.status === 'downloading' || q.status === 'queued'),
      waiting: items.filter((q) => q.status === 'waitingForNxm'),
    };
  });
  readonly phaseText = computed(() => {
    const ap = this.applyProgress();
    if (ap) return `installing ${Math.min(ap.done + 1, ap.total)} of ${ap.total}`;
    const d = this.downloads();
    if (!d?.total) return 'preparing…';
    const speed = d.speed ? ` · ${this.size(d.speed)}/s` : '';
    return d.done < d.total ? `downloading ${d.done} of ${d.total} files${speed}` : 'downloads complete, preparing install…';
  });
  readonly resultSummary = computed(() => {
    const r = this.results();
    const ok = r.filter((u) => !u.skipped && !u.needsChoices).length;
    const choices = r.filter((u) => u.needsChoices).length;
    const skipped = r.filter((u) => u.skipped).length;
    return [`${ok} updated`, choices ? `${choices} need installer choices` : '', skipped ? `${skipped} not updated` : '']
      .filter(Boolean)
      .join(' · ');
  });

  /** Fixed row height for the virtual list: room for the file dropdown. */
  readonly rowHeight = computed(() => Math.max(30, this.themes.rowHeight() + 6));
  /** The mod whose details (changelog, installed file) are shown below the list. */
  readonly openMod = computed(() => this.all().find((m) => m.index === this.open()) ?? null);
  readonly readOnly = computed(() => !!this.ws.writeStatus()?.readOnly);
  readonly mods = computed(() => {
    const f = this.filter();
    return this.all().filter(
      (m) =>
        (f.showIgnored || !m.ignored) &&
        (!f.hideDisabled || m.enabled) &&
        (!f.risks.length || f.risks.includes(m.risk)) &&
        (!f.updatable || m.candidates.length > 0),
    );
  });
  /** Counts per filter chip (over the updates that are not ignored). */
  readonly counts = computed(() => {
    const live = this.all().filter((m) => !m.ignored);
    return {
      low: live.filter((m) => m.risk === 'low').length,
      medium: live.filter((m) => m.risk === 'medium').length,
      high: live.filter((m) => m.risk === 'high').length,
      updatable: live.filter((m) => m.candidates.length > 0).length,
      disabled: live.filter((m) => !m.enabled).length,
      ignored: this.all().length - live.length,
    };
  });
  readonly filtered = computed(() => {
    const f = this.filter();
    return f.risks.length > 0 || f.updatable || f.hideDisabled || f.showIgnored;
  });
  readonly allSelected = computed(() => {
    const sel = this.selected();
    const pickable = this.mods().filter((m) => this.chosen(m) !== null);
    return pickable.length > 0 && pickable.every((m) => sel.has(m.index));
  });
  readonly summary = computed(() => {
    const c = this.lastCheck();
    const n = this.all().filter((m) => !m.ignored).length;
    if (!c) return n ? `${n} update(s) known` : '';
    const parts = [`${c.updates} update(s)`, `${c.checked} of ${c.nexusMods} Nexus mods queried`];
    if (c.deferred) parts.push(`${c.deferred} left for later (rate limit)`);
    if (c.missing.length) parts.push(`${c.missing.length} no longer on Nexus`);
    if (c.errors.length) parts.push(`${c.errors.length} failed`);
    if (c.rateLimited) parts.push(`rate limit reached (resets ${c.rateLimited})`);
    return parts.join(' · ');
  });

  constructor() {
    this.nexus.start();
    void this.nexus.refresh();
    effect(() => {
      this.ws.session();
      this.ws.editSeq();
      untracked(() => void this.load());
    });
  }

  private handle(): number | undefined {
    return this.ws.session()?.handle;
  }

  async load() {
    const h = this.handle();
    if (h === undefined) return;
    try {
      const r = await (await this.backend.ready).nexusUpdates(h, false);
      if (this.handle() !== h) return;
      this.all.set(r.mods);
      const keep = new Set(r.mods.map((m) => m.index));
      this.selected.update((s) => new Set([...s].filter((i) => keep.has(i))));
      this.error.set('');
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : String(e));
    } finally {
      this.loaded.set(true);
    }
  }

  async check(force: boolean) {
    const h = this.handle();
    if (h === undefined || this.checking()) return;
    const api = await this.backend.ready;
    this.checking.set(true);
    this.error.set('');
    const timer = setInterval(async () => {
      const p = await api.nexusCheckProgress();
      this.progress.set(p.total ? `${p.done}/${p.total}…` : '…');
    }, 400);
    try {
      this.lastCheck.set(await api.nexusCheckUpdates(h, force));
      await this.ws.refreshCounts();
      await this.load();
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : String(e));
    } finally {
      clearInterval(timer);
      this.checking.set(false);
      this.progress.set('');
      void this.nexus.refresh();
    }
  }

  setFilter(patch: Partial<UpdateFilter>) {
    this.filter.update((f) => ({ ...f, ...patch }));
    localStorage.setItem(FILTER_KEY, JSON.stringify(this.filter()));
    this.dropHidden();
  }

  toggleRisk(r: UpdateRisk) {
    const risks = this.filter().risks;
    this.setFilter({ risks: risks.includes(r) ? risks.filter((x) => x !== r) : [...risks, r] });
  }

  resetFilter() {
    this.setFilter({ risks: [], updatable: false, hideDisabled: false, showIgnored: false });
  }

  /** Selected rows that a filter hides are deselected (the button updates what you see). */
  private dropHidden() {
    const shown = new Set(this.mods().map((m) => m.index));
    this.selected.update((s) => new Set([...s].filter((i) => shown.has(i))));
  }

  /** Why a row cannot be selected for updating ('' when it can). */
  blocked(m: ModUpdate): string {
    if (this.chosen(m) !== null) return '';
    if (!m.filesKnown) return 'The file list of this mod is not loaded yet. Run "Check for updates" (or "Check all") to fetch it.';
    return 'No file on Nexus matches the installed one (no update link from the author, no file with the same name, no single main file). Pick the file on the Nexus page (↗) and install it by hand.';
  }

  chosen(m: ModUpdate): number | null {
    return this.choice().get(m.index) ?? m.candidates[0]?.file.fileId ?? null;
  }

  choose(m: ModUpdate, fileId: string) {
    this.choice.update((c) => new Map(c).set(m.index, Number(fileId)));
  }

  toggle(index: number, on: boolean) {
    this.selected.update((s) => {
      const n = new Set(s);
      if (on) n.add(index);
      else n.delete(index);
      return n;
    });
  }

  selectAll(on: boolean) {
    this.selected.set(
      on
        ? new Set(
            this.mods()
              .filter((m) => this.chosen(m) !== null)
              .map((m) => m.index),
          )
        : new Set(),
    );
  }

  riskText(r: UpdateRisk) {
    return RISK_TEXT[r];
  }

  via(v: string) {
    return v === 'chain' ? 'linked by the author' : v === 'nameMatch' ? 'same name' : 'only main file';
  }

  pct(c: number) {
    return `${Math.round(c * 100)}%`;
  }

  openPage(url: string) {
    void this.trpc.openExternal.mutate(url);
  }

  openSettings() {
    void import('./settings-dialog').then(async (m) => {
      await this.dialogs.open(m.SettingsDialog);
      await this.nexus.refresh();
    });
  }

  async ignore(m: ModUpdate) {
    const h = this.handle();
    if (h === undefined) return;
    await this.ws.edit(async () => (await this.backend.ready).nexusIgnoreUpdate(h, [m.index], !m.ignored));
    await this.ws.refreshCounts();
    await this.load();
  }

  async fixVersion(m: ModUpdate) {
    const h = this.handle();
    if (h === undefined) return;
    await this.ws.edit(async () => (await this.backend.ready).nexusFixVersions(h, [m.index]));
    await this.ws.refreshCounts();
    await this.load();
  }

  /**
   * Updates the selected mods as one change set by the user: the app downloads the files
   * (Premium; free accounts get queue items that wait for "Mod Manager Download"),
   * replaces the mod folders (old ones to the trash) and keeps it undoable.
   */
  async updateSelected() {
    const s = this.ws.session();
    if (!s) return;
    const sel = this.selected();
    const ops: ChangeOp[] = [];
    for (const m of this.all()) {
      const fileId = sel.has(m.index) ? this.chosen(m) : null;
      if (fileId === null) continue;
      const c = m.candidates.find((x) => x.file.fileId === fileId);
      ops.push({
        op: 'updateMod',
        mod: m.name,
        modId: m.modId,
        fileId,
        version: c ? c.file.version || c.file.modVersion : m.newestVersion,
        risk: m.risk,
      });
    }
    if (!ops.length) return;
    const mods = new Map<string, { modId: number; fileId: number; from: string; to: string }>();
    for (const o of ops) {
      if (o.op !== 'updateMod') continue;
      const m = this.all().find((x) => x.name === o.mod);
      mods.set(o.mod, { modId: o.modId, fileId: o.fileId, from: m?.version ?? '', to: o.version ?? '' });
    }
    this.results.set([]);
    this.applyProgress.set(null);
    this.run.set({ mods });
    this.busy.set(true);
    const api = await this.backend.ready;
    const timer = setInterval(() => {
      const p = api.updateApplyProgress();
      void Promise.resolve(p).then((p) => {
        if (p.running && this.busy()) this.applyProgress.set({ done: p.done, total: p.total, current: p.current });
      });
    }, 400);
    try {
      const title = ops.length === 1 ? `Update ${ops[0]!.op === 'updateMod' ? ops[0]!.mod : ''}` : `Update ${ops.length} mods`;
      const cs = await this.ws.aiAction(async () => (await this.backend.ready).userChange(s.instanceDir, s.profile, title, ops));
      if (cs?.status === 'failed') this.error.set(cs.error ?? 'The update failed and was rolled back.');
      this.results.set(cs?.result?.updates ?? []);
      this.selected.set(new Set());
      this.installer.downloadsSeq.update((n) => n + 1);
      await this.ws.refreshCounts();
      await this.load();
    } finally {
      clearInterval(timer);
      this.applyProgress.set(null);
      this.busy.set(false);
      if (!this.results().length) this.run.set(null);
    }
  }

  dismissRun() {
    this.results.set([]);
    this.run.set(null);
  }

  size(bytes: number) {
    return formatSize(bytes);
  }

  /** An update whose FOMOD installer needs new choices: the normal install dialog. */
  async installByHand(r: AppliedUpdate) {
    if (!r.file) return;
    this.installing.set(r.mod);
    try {
      const done = await this.installer.installUpdate(r.file, r.mod);
      if (done) this.results.update((l) => l.map((x) => (x === r ? { ...x, needsChoices: undefined } : x)));
    } finally {
      this.installing.set('');
      await this.load();
    }
  }
}
