// Mod updates from Nexus (PLAN Phase 6, 4.6.9): check, the deterministic assessment per
// mod (candidate file, changelog since the installed version, warning signs, risk, the
// link to the SKSE analysis), ignore / fix versions, and updating selected mods as one
// change set (downloads first, old folders to the trash, undoable). "Plan with <AI CLI>"
// hands the judgement to the AI CLI (/update-mods), which proposes a change set.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';

import type { GithubCheckResult, ModUpdate, NexusIdCandidates, UpdateCheckResult, UpdateRisk } from '../../../shared/backend-api';
import { Installer } from '../downloads/install-ui';
import { ModUpdates } from './mod-updates';
import { SafeHtmlPipe } from '../shell/safe-html';
import { Nexus } from '../downloads/nexus-service';
import { Backend, Themes, Trpc } from '../shell/services';
import { VirtualList } from '../shell/virtual-list';
import { ApplyProgress } from '../changes/apply-progress';
import { Dialogs } from '../shell/dialogs';
import { Workspace } from '../shell/workspace';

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
  imports: [VirtualList, ApplyProgress, SafeHtmlPipe],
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
      <button
        class="st-button ghost"
        [disabled]="checking() || githubChecking()"
        title="Mods whose web page is a GitHub repository: compare with the newest release (no login)"
        (click)="checkGithub()"
      >
        {{ githubChecking() ? 'Checking GitHub…' : 'Check GitHub mods' }}
      </button>
      <span class="muted small">{{ summary() }}</span>
      <span class="st-spacer"></span>
      <button class="st-button st-ai" [disabled]="!mods().length" (click)="ws.runInTerminal({ task: 'update-mods' })">
        Plan with {{ ws.agentName() }}
      </button>
      <button class="st-button primary" [disabled]="!selected().size || readOnly() || busy()" (click)="updateSelected()">
        Update {{ selected().size || '' }} selected
      </button>
    </div>
    @if (github(); as g) {
      <div class="github muted small">
        GitHub: {{ g.checked }} of {{ g.repos }} repositories checked, {{ g.updates.length }} update(s).
        @for (u of g.updates; track u.mod) {
          <button class="st-button ghost" [title]="u.url" (click)="openRelease(u.url)">{{ u.mod }} {{ u.version }} → {{ u.newest }}</button>
        }
        @for (e of g.errors; track e.mod) {
          <span class="bad" [title]="e.error">{{ e.mod }}: {{ e.error }}</span>
        }
      </div>
    }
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
    @if (ids()?.candidates?.length) {
      <div class="st-banner ids">
        <details>
          <summary>
            {{ ids()!.missing }} mod(s) have no Nexus ID; {{ ids()!.candidates.length }} can be read from their archive name, so update
            checks cover them too.
          </summary>
          <ul>
            @for (x of ids()!.candidates; track x.index) {
              <li>
                {{ x.mod }} → {{ x.modId }}{{ x.version ? ' · ' + x.version : '' }} <span class="muted">({{ x.file }})</span>
              </li>
            }
          </ul>
        </details>
        <span class="st-spacer"></span>
        <button
          class="st-button"
          [disabled]="readOnly() || busy()"
          title="Writes the Nexus ID (and the version, where none is set) into each mod's meta.ini"
          (click)="fillIds()"
        >
          Fill in {{ ids()!.candidates.length }}
        </button>
      </div>
    }
    @if (error()) {
      <div class="st-banner">{{ error() }}</div>
    }
    @if (updater.error(); as e) {
      <div class="st-banner">{{ e }}</div>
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
    @if (!busy() && elsewhere(); as o) {
      <div class="st-card run">
        <st-apply-progress [title]="o.title" [files]="o.files" [changeSet]="o.id" idleText="preparing…" />
      </div>
    }
    @if (run(); as r) {
      <div class="st-card run">
        @if (busy()) {
          <st-apply-progress [title]="'Updating ' + r.mods.size + ' mod(s)'" [files]="runFiles()" idleText="preparing…" />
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
                <span class="muted ver">{{ r.mods.get(u.mod)?.from || '?' }} ➔ {{ r.mods.get(u.mod)?.to || '?' }}</span>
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
    <div class="head-clip">
      <div class="head-row cols" [style.transform]="'translateX(' + -scrollLeft() + 'px)'">
        <span class="c-check" title="Select every shown update that has a file to install"
          ><input type="checkbox" [checked]="allSelected()" (change)="selectAll($any($event.target).checked)"
        /></span>
        <span class="c-name">Mod</span>
        <span class="c-ver">Installed ➔ Nexus</span>
        <span class="c-risk">Assessment</span>
        <span class="c-file">File to install</span>
        <span class="c-act"></span>
      </div>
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
                >{{ m.version || '?' }} ➔ <strong>{{ m.newestVersion }}</strong></span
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
                <button
                  class="st-button"
                  [disabled]="!!blocked(m) || readOnly() || busy()"
                  [title]="blocked(m) || 'Update this mod now to the file chosen in this row'"
                  (click)="updateOne(m)"
                >
                  Update
                </button>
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
          <span class="muted small">{{ m.version || '?' }} ➔ {{ m.newestVersion }}</span>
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
                  <li [innerHTML]="l | stSafeHtml"></li>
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
    /* The header follows the list's horizontal scroll (below 930px). */
    .head-clip {
      flex: none;
      overflow: hidden;
      /* Same width as the list below, which has a vertical scrollbar. */
      scrollbar-gutter: stable;
      border-bottom: 1px solid var(--st-color-border);
    }
    .head-row {
      padding: 4px var(--st-space-3);
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .list {
      flex: 1;
      --vl-min-width: 930px;
    }
    .cols {
      display: grid;
      grid-template-columns: 28px minmax(160px, 2fr) minmax(120px, 1fr) minmax(170px, 1.4fr) minmax(200px, 2fr) 200px;
      align-items: center;
      gap: var(--st-space-2);
      box-sizing: border-box;
      height: 100%;
      padding: 0 var(--st-space-3);
      min-width: 930px;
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
    .log li p,
    .log li ul,
    .log li ol {
      margin: 0;
    }
    .log li a {
      color: var(--st-color-accent);
    }
    .ids {
      align-items: flex-start;
    }
    .ids details {
      min-width: 0;
    }
    .ids summary {
      cursor: pointer;
    }
    .ids ul {
      max-height: 160px;
      overflow: auto;
      margin: var(--st-space-1) 0 0;
      font-size: var(--st-font-size-small);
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
      padding: var(--st-space-2) var(--st-space-3);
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
  readonly githubChecking = signal(false);
  readonly github = signal<GithubCheckResult | null>(null);
  readonly error = signal('');
  readonly updater = inject(ModUpdates);
  readonly busy = this.updater.busy;
  readonly results = this.updater.results;
  readonly installing = this.updater.installing;
  readonly run = this.updater.run;
  /**
   * A change set being applied that this page did not start here (the Changes page, the
   * AI, or a run started before the page was left): its progress, from the backend.
   */
  readonly elsewhere = computed(() => {
    const ai = this.ws.ai();
    const run = ai?.applying[0];
    const cs = run && ai.open.find((c) => c.id === run.id);
    if (!cs) return null;
    const files = (cs.preview?.updates ?? []).map((u) => ({ modId: u.modId, fileId: u.fileId, name: u.mod }));
    return { id: cs.id, title: `Applying #${cs.id}: ${cs.title}`, files };
  });
  readonly runFiles = computed(() => [...(this.run()?.mods.entries() ?? [])].map(([name, m]) => ({ ...m, name })));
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
  /** Mods without a Nexus ID and those whose archive name gives one (PLAN Phase 9). */
  readonly ids = signal<NexusIdCandidates | null>(null);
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

  private readonly list = viewChild(VirtualList);
  /** Horizontal scroll of the list, mirrored by the header. */
  readonly scrollLeft = signal(0);

  constructor() {
    effect((onCleanup) => {
      const el = this.list()?.scrollElement;
      if (!el) return;
      const onScroll = () => {
        if (el.scrollLeft !== this.scrollLeft()) this.scrollLeft.set(el.scrollLeft);
      };
      el.addEventListener('scroll', onScroll, { passive: true });
      onCleanup(() => el.removeEventListener('scroll', onScroll));
    });
    this.nexus.start();
    void this.nexus.refresh();
    effect(() => {
      this.ws.session();
      this.ws.editSeq();
      this.updater.seq();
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
      const api = await this.backend.ready;
      const r = await api.nexusUpdates(h, false);
      if (this.handle() !== h) return;
      this.ids.set(await api.nexusIdCandidates(h));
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

  async checkGithub() {
    const h = this.handle();
    if (h === undefined || this.githubChecking()) return;
    this.githubChecking.set(true);
    this.error.set('');
    try {
      this.github.set(await (await this.backend.ready).githubCheckUpdates(h));
      await this.ws.refreshCounts();
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : String(e));
    } finally {
      this.githubChecking.set(false);
    }
  }

  openRelease(url: string) {
    void this.trpc.openExternal.mutate(url).catch((e: Error) => this.error.set(e.message));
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
    void import('../instance/settings-dialog').then(async (m) => {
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

  async fillIds() {
    const h = this.handle();
    const c = this.ids();
    if (h === undefined || !c) return;
    await this.ws.edit(async () =>
      (await this.backend.ready).nexusIdsFill(
        h,
        c.candidates.map((x) => x.index),
      ),
    );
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

  /** Updates the selected mods as one change set (see `ModUpdates`). */
  async updateSelected() {
    const sel = this.selected();
    const mods = this.all()
      .filter((m) => sel.has(m.index))
      .map((mod) => ({ mod, fileId: this.chosen(mod) }));
    await this.updater.update(mods);
    this.selected.set(new Set());
  }

  /** One click in a row: updates just this mod to the file chosen in its row. */
  async updateOne(m: ModUpdate) {
    await this.updater.update([{ mod: m, fileId: this.chosen(m) }]);
    this.selected.update((s) => {
      const n = new Set(s);
      n.delete(m.index);
      return n;
    });
  }

  dismissRun() {
    this.updater.dismiss();
  }

  installByHand(r: Parameters<ModUpdates['installByHand']>[0]) {
    void this.updater.installByHand(r);
  }
}
