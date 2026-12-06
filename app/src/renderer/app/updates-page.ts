// Mod updates from Nexus (PLAN Phase 6, 4.6.9): check, the deterministic assessment per
// mod (candidate file, changelog since the installed version, warning signs, risk, the
// link to the SKSE analysis), ignore / fix versions, and updating selected mods as one
// change set (downloads first, old folders to the trash, undoable). "Plan with Claude"
// hands the judgement to the AI CLI (/update-mods), which proposes a change set.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { AppliedUpdate, ChangeOp, ModUpdate, UpdateCheckResult, UpdateRisk } from '../../shared/backend-api';
import { Installer } from './install-ui';
import { Nexus } from './nexus-service';
import { Backend, Trpc } from './services';
import { Dialogs } from './dialogs';
import { Workspace } from './workspace';

const RISK_TEXT: Record<UpdateRisk, string> = { low: 'low risk', medium: 'check first', high: 'risky' };

@Component({
  selector: 'st-updates-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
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
      <label class="muted"
        ><input type="checkbox" [checked]="showIgnored()" (change)="showIgnored.set($any($event.target).checked)" /> ignored</label
      >
      <button class="st-button" [disabled]="!mods().length" (click)="ws.runInTerminal('/update-mods')">Plan with Claude</button>
      <button class="st-button primary" [disabled]="!selected().size || readOnly() || busy()" (click)="updateSelected()">
        Update {{ selected().size || '' }} selected
      </button>
    </div>
    @if (!nexus.status()?.hasKey) {
      <div class="st-banner">
        Connect your Nexus account (personal API key) to check for updates.
        <button class="st-button" (click)="openSettings()">Settings…</button>
      </div>
    }
    @if (error()) {
      <div class="st-banner">{{ error() }}</div>
    }
    @if (results().length) {
      <div class="st-card results">
        <strong>Last update run</strong>
        @for (r of results(); track r.mod) {
          <div class="line">
            <span>{{ r.mod }}</span>
            @if (r.needsChoices) {
              <span class="warn">needs installer choices: {{ r.needsChoices }}</span>
              @if (r.file) {
                <button class="st-button" [disabled]="readOnly()" (click)="installByHand(r)">Install with choices…</button>
              }
            } @else if (r.skipped) {
              <span class="warn">{{ r.skipped }}</span>
            } @else {
              <span class="good">updated{{ r.files ? ' · ' + r.files + ' files' : '' }}</span>
            }
          </div>
        }
        <button class="st-button ghost" (click)="results.set([])">Dismiss</button>
      </div>
    }
    <div class="table">
      <div class="row head">
        <span class="c-check"><input type="checkbox" [checked]="allSelected()" (change)="selectAll($any($event.target).checked)" /></span>
        <span class="c-name">Mod</span>
        <span class="c-ver">Installed → Nexus</span>
        <span class="c-risk">Assessment</span>
        <span class="c-file">File to install</span>
        <span class="c-act"></span>
      </div>
      @for (m of mods(); track m.index) {
        <div class="row" [class.ignored]="m.ignored" [class.open]="open() === m.index">
          <span class="c-check">
            <input
              type="checkbox"
              [disabled]="!chosen(m)"
              [checked]="selected().has(m.index)"
              (change)="toggle(m.index, $any($event.target).checked)"
            />
          </span>
          <span class="c-name" [title]="m.nexus?.summary ?? ''">
            <button class="link" (click)="open.set(open() === m.index ? -1 : m.index)">{{ m.name }}</button>
            @if (!m.enabled) {
              <span class="muted small">disabled</span>
            }
          </span>
          <span class="c-ver"
            >{{ m.version || '?' }} → <strong>{{ m.newestVersion }}</strong></span
          >
          <span class="c-risk">
            <span [class]="'risk ' + m.risk">{{ riskText(m.risk) }}</span>
            @if (m.skse.updateMayFix) {
              <span class="badge good" title="The mod has SKSE plugins that do not load with your game version; this update may fix that"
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
              <span class="badge" title="Installed with a FOMOD installer: the stored choices are reused when they still fit">FOMOD</span>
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
              <span class="muted small">file list not loaded</span>
            } @else {
              <span class="muted small">no matching file</span>
            }
          </span>
          <span class="c-act">
            <button class="st-button ghost" title="Open on Nexus" (click)="openPage(m.url)">↗</button>
            <button class="st-button ghost" [title]="m.ignored ? 'Show this update again' : 'Ignore this version'" (click)="ignore(m)">
              {{ m.ignored ? 'Unignore' : 'Ignore' }}
            </button>
          </span>
        </div>
        @if (open() === m.index) {
          <div class="details">
            @if (m.installedFile; as f) {
              <div class="muted small">
                Installed file: {{ f.name }} {{ f.version || f.modVersion
                }}{{ m.installedFileRemoved ? ' (no longer current on Nexus)' : '' }}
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
      } @empty {
        <div class="muted empty">
          @if (loaded()) {
            No updates known.{{ lastCheck() ? '' : ' Check for updates to compare your mods with Nexus.' }}
          } @else {
            Loading…
          }
        </div>
      }
    </div>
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
    .table {
      flex: 1;
      overflow: auto;
      padding: 0 var(--st-space-3) var(--st-space-3);
    }
    .row {
      display: grid;
      grid-template-columns: 28px minmax(160px, 2fr) minmax(120px, 1fr) minmax(170px, 1.4fr) minmax(200px, 2fr) 130px;
      align-items: center;
      gap: var(--st-space-2);
      padding: 4px 0;
      border-bottom: 1px solid var(--st-color-border);
    }
    .row.head {
      position: sticky;
      top: 0;
      z-index: 1;
      background: var(--st-color-bg);
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .row.ignored {
      opacity: 0.55;
    }
    .row.open {
      border-bottom-color: transparent;
    }
    .c-name,
    .c-risk {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
      min-width: 0;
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
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
      padding: var(--st-space-2) var(--st-space-3) var(--st-space-3) 36px;
      border-bottom: 1px solid var(--st-color-border);
    }
    .log ul {
      margin: 2px 0 0;
      padding-left: 1.2em;
    }
    .results {
      display: flex;
      flex-direction: column;
      gap: 4px;
      margin: 0 var(--st-space-3) var(--st-space-2);
    }
    .results .line {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .empty {
      padding: var(--st-space-4) 0;
    }
  `,
})
export class UpdatesPage {
  readonly ws = inject(Workspace);
  readonly nexus = inject(Nexus);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  private readonly dialogs = inject(Dialogs);
  private readonly installer = inject(Installer);

  readonly all = signal<ModUpdate[]>([]);
  readonly loaded = signal(false);
  readonly showIgnored = signal(false);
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

  readonly readOnly = computed(() => !!this.ws.writeStatus()?.readOnly);
  readonly mods = computed(() => this.all().filter((m) => this.showIgnored() || !m.ignored));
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
    this.busy.set(true);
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
      this.busy.set(false);
    }
  }

  /** An update whose FOMOD installer needs new choices: the normal install dialog. */
  async installByHand(r: AppliedUpdate) {
    if (!r.file) return;
    const done = await this.installer.installUpdate(r.file, r.mod);
    if (done) this.results.update((l) => l.filter((x) => x !== r));
    await this.load();
  }
}
