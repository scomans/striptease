// Logs tab (PLAN Phase 8 / 4.10 "SKSE-Log-Tab", "Crash-Log-Viewer"): the SKSE plugin
// logs and crash logs of the profile, matched to the mod that wrote them and grouped by
// that mod's separator. A log opens in a viewer with a line filter; crash logs also get
// a short analysis (exception, modules of the call stack, plugins mentioned). "Freeze
// check" (PLAN Phase 9) collects what the logs show for a hang without a crash log.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { CrashSummary, FreezeReport, LogFileInfo } from '../../../shared/backend-api';
import { AssetCheck } from './asset-check';
import { formatSize } from '../mods/mod-overlays';
import { Backend, Trpc } from '../shell/services';
import { Workspace } from '../shell/workspace';

const MAX_BYTES = 2 * 1024 * 1024;

interface Group {
  name: string;
  logs: LogFileInfo[];
}

@Component({
  selector: 'st-logs-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AssetCheck],
  template: `
    <div class="st-toolbar">
      <label class="filter">
        <span class="st-icon" style="--icon: var(--st-icon-search)"></span>
        <input
          class="st-input"
          data-st-filter
          placeholder="Filter logs or mods"
          [value]="text()"
          (input)="text.set($any($event.target).value)"
        />
      </label>
      <select class="st-select" [value]="kind()" (change)="kind.set($any($event.target).value)">
        <option value="">SKSE and crash logs</option>
        <option value="skse">SKSE logs</option>
        <option value="crash">Crash logs</option>
      </select>
      <label class="check"
        ><input type="checkbox" [checked]="grouped()" (change)="grouped.set($any($event.target).checked)" /> Group by separator</label
      >
      <span class="st-spacer"></span>
      <span class="muted">{{ visible().length }} logs</span>
      <button
        class="st-button"
        [class.active]="!!freeze()"
        title="The game hung without a crash log: what the logs of the last session show"
        (click)="toggleFreeze()"
      >
        Freeze check
      </button>
      <button class="st-button" (click)="load()">Reload</button>
    </div>
    @if (error()) {
      <div class="st-banner error msg">
        {{ error() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="error.set('')">Dismiss</button>
      </div>
    }
    <div class="body">
      <nav class="logs">
        @for (g of groups(); track g.name) {
          @if (grouped()) {
            <div class="group">{{ g.name }}</div>
          }
          @for (l of g.logs; track l.path) {
            <button class="log" [class.selected]="selected()?.path === l.path" [title]="l.path" (click)="open(l)">
              <span class="kind" [class.crash]="l.kind === 'crash'">{{ l.kind === 'crash' ? 'crash' : 'skse' }}</span>
              <span class="name">{{ l.name }}</span>
              <span class="mod muted">{{ l.mod ?? '' }}</span>
              <span class="when muted">{{ age(l.modified) }}</span>
            </button>
          }
        } @empty {
          <p class="muted empty">{{ loading() ? 'Looking for logs…' : 'No logs found.' }}</p>
        }
      </nav>
      @if (freeze(); as f) {
        <section class="viewer freeze">
          <div class="viewer-head">
            <h2>Freeze check</h2>
            <span class="muted">
              @if (f.sessionStart) {
                Last session {{ date(f.sessionStart) }}{{ f.sessionEnd ? ' – ' + date(f.sessionEnd) : '' }}
                {{ f.sessionBasis === 'window' ? '(guessed: no SKSE loader log)' : '' }}
              } @else {
                No SKSE logs found.
              }
            </span>
            <span class="st-spacer"></span>
            <button class="st-button st-ai" (click)="ws.runInTerminal({ task: 'analyze-freeze' })">
              Analyze with {{ ws.agentName() }}
            </button>
            <button class="st-button ghost" (click)="freeze.set(null)">Close</button>
          </div>
          <div class="freeze-body">
            @if (f.crashLog) {
              <p class="st-banner warn">
                This session wrote a crash log ({{ f.crashLog }}): it was a crash, not a freeze.
                <span class="st-spacer"></span>
                <button class="st-button" (click)="openByName(f.crashLog)">Open it</button>
              </p>
            }
            <h3>Plugin logs written last</h3>
            @for (l of f.lastLogs; track l.name; let first = $first) {
              <div class="flog" [class.first]="first">
                <div class="flog-head">
                  <button class="link mono" (click)="openByName(l.name)">{{ l.name }}</button>
                  <span class="muted">{{ l.mod ?? 'unknown mod' }} · {{ time(l.modified) }}</span>
                  @if (l.errors) {
                    <span class="bad small">{{ l.errors }} error line(s)</span>
                  }
                </div>
                <pre class="tail">{{
                  l.tail.join(
                    '
'
                  )
                }}</pre>
              </div>
            } @empty {
              <p class="muted">No plugin log was written in this session.</p>
            }
            <h3>Papyrus</h3>
            @if (f.papyrus; as p) {
              @if (!p.inSession) {
                <p class="muted">
                  The Papyrus log is older than the session: logging is probably off. Turn it on in Skyrim.ini under [Papyrus]
                  (bEnableLogging=1, bEnableTrace=1, bLoadDebugInformation=1) and reproduce the freeze.
                </p>
              } @else {
                <p>
                  {{ p.stackDumps }} stack dump(s), {{ p.overstressed }} overload warning(s), {{ p.errors }} error(s).
                  @if (p.overstressed || p.stackDumps) {
                    <span class="bad small">The script engine could not keep up: look at the scripts named most.</span>
                  }
                </p>
                @if (p.scripts.length) {
                  <p>
                    @for (sc of p.scripts; track sc.script) {
                      <span class="chip" [title]="sc.count + ' mentions'"
                        >{{ sc.script }}{{ sc.mod ? ' (' + sc.mod + ')' : '' }} ×{{ sc.count }}</span
                      >
                    }
                  </p>
                }
                <pre class="tail">{{
                  p.tail.join(
                    '
'
                  )
                }}</pre>
              }
            } @else {
              <p class="muted">
                No Papyrus log{{ f.papyrusLog ? ' at ' + f.papyrusLog : '' }}. Turn logging on in Skyrim.ini under [Papyrus]
                (bEnableLogging=1) and reproduce the freeze.
              </p>
            }
          </div>
        </section>
      } @else if (selected(); as l) {
        <section class="viewer">
          <div class="viewer-head">
            <h2 class="mono">{{ l.name }}</h2>
            <span class="muted">{{ size(l.size) }} · {{ date(l.modified) }}{{ l.mod ? ' · ' + l.mod : '' }}</span>
            <span class="st-spacer"></span>
            <input
              class="st-input grep"
              placeholder="Show lines containing"
              [value]="grep()"
              (input)="setGrep($any($event.target).value)"
            />
            <button
              class="st-button st-ai"
              [title]="l.kind === 'crash' ? 'Find the likely cause of this crash' : 'Explain the errors and warnings of this log'"
              (click)="ws.runInTerminal({ task: l.kind === 'crash' ? 'analyze-crash' : 'explain-log', args: [l.name] })"
            >
              {{ l.kind === 'crash' ? 'Analyze' : 'Explain' }} with {{ ws.agentName() }}
            </button>
            <button class="st-button" title="Open in the system's text editor" (click)="openExternal(l.path)">Open in editor</button>
          </div>
          @if (crash(); as c) {
            <div class="crash">
              @if (c.exception) {
                <p>
                  <strong>Exception:</strong> <span class="mono">{{ c.exception }}</span>
                </p>
              }
              @if (c.modules.length) {
                <p>
                  <strong>Call stack modules:</strong>
                  @for (m of c.modules.slice(0, 8); track m.module) {
                    <span class="chip" [title]="m.frames + ' frames, first at ' + m.firstFrame">
                      {{ m.module }}{{ m.mod ? ' (' + m.mod + ')' : '' }}
                    </span>
                  }
                </p>
              }
              <st-asset-check class="assets" scope="crash" [target]="l.name" [linkable]="false" />
              @if (c.plugins.length) {
                <p>
                  <strong>Plugins mentioned:</strong>
                  @for (p of c.plugins.slice(0, 10); track p.plugin) {
                    <span class="chip" [title]="p.mentions + ' mentions'"
                      >{{ p.plugin }}{{ p.mod && p.mod !== 'game' ? ' (' + p.mod + ')' : '' }}</span
                    >
                  }
                </p>
              }
            </div>
          }
          @if (content(); as c) {
            @if (c.truncated) {
              <p class="muted note">Only the last {{ size(maxBytes) }} are shown.</p>
            }
            <pre class="text">{{ c.text || (grep() ? 'No line contains “' + grep() + '”.' : 'The log is empty.') }}</pre>
          } @else {
            <p class="muted note">Loading…</p>
          }
        </section>
      }
    </div>
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
    }
    .filter {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .filter input {
      width: 240px;
    }
    .check {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      white-space: nowrap;
    }
    .msg {
      margin: var(--st-space-2) var(--st-space-3) 0;
    }
    .body {
      flex: 1;
      display: flex;
      min-height: 0;
    }
    .logs {
      width: min(440px, 38%);
      overflow: auto;
      border-right: 1px solid var(--st-color-border);
      padding: var(--st-space-1) 0;
    }
    .group {
      padding: 4px var(--st-space-3);
      background: var(--st-color-separator-bg);
      color: var(--st-color-separator-fg);
      font-size: var(--st-font-size-small);
    }
    .log {
      all: unset;
      display: grid;
      grid-template-columns: 44px minmax(0, 1fr) auto;
      grid-template-rows: auto auto;
      column-gap: var(--st-space-2);
      width: 100%;
      box-sizing: border-box;
      padding: 3px var(--st-space-3);
      cursor: pointer;
    }
    .log:hover {
      background: var(--st-color-row-hover);
    }
    .log.selected {
      background: var(--st-color-selection);
    }
    .kind {
      grid-row: span 2;
      align-self: center;
      font-size: var(--st-font-size-small);
      color: var(--st-color-fg-muted);
    }
    .kind.crash {
      color: var(--st-color-danger);
    }
    .name,
    .mod {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mod {
      grid-column: 2;
      font-size: var(--st-font-size-small);
    }
    .when {
      grid-row: 1;
      grid-column: 3;
      font-size: var(--st-font-size-small);
    }
    .empty {
      padding: var(--st-space-3);
    }
    .viewer {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
    }
    .viewer-head {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: var(--st-space-2) var(--st-space-3);
      border-bottom: 1px solid var(--st-color-border);
    }
    h2 {
      margin: 0;
      font-size: 1em;
    }
    .grep {
      width: 220px;
    }
    .crash {
      padding: var(--st-space-2) var(--st-space-3);
      border-bottom: 1px solid var(--st-color-border);
    }
    .crash p {
      margin: 2px 0;
    }
    .crash .assets {
      margin: 4px 0;
    }
    .chip {
      display: inline-block;
      margin: 1px 2px;
      padding: 0 6px;
      border-radius: var(--st-radius);
      background: var(--st-color-row-alt);
      font-size: var(--st-font-size-small);
    }
    .note {
      margin: var(--st-space-2) var(--st-space-3) 0;
    }
    .freeze-body {
      flex: 1;
      overflow: auto;
      padding: var(--st-space-2) var(--st-space-3);
    }
    .freeze-body h3 {
      margin: var(--st-space-3) 0 var(--st-space-1);
      font-size: 1em;
    }
    .flog {
      margin-bottom: var(--st-space-2);
      padding-left: var(--st-space-2);
      border-left: 3px solid var(--st-color-border);
    }
    .flog.first {
      border-left-color: var(--st-color-warning);
    }
    .flog-head {
      display: flex;
      gap: var(--st-space-2);
      align-items: baseline;
    }
    .tail {
      margin: 2px 0 0;
      font-family: var(--st-font-mono, monospace);
      font-size: var(--st-font-size-small);
      white-space: pre-wrap;
      color: var(--st-color-fg-muted);
    }
    .link {
      all: unset;
      cursor: pointer;
      text-decoration: underline;
    }
    .bad {
      color: var(--st-color-danger);
    }
    .st-button.active {
      background: var(--st-color-selection);
    }
    .text {
      flex: 1;
      margin: 0;
      padding: var(--st-space-2) var(--st-space-3);
      overflow: auto;
      font-family: var(--st-font-mono, monospace);
      font-size: var(--st-font-size-small);
      white-space: pre;
    }
  `,
})
export class LogsPage {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  readonly logs = signal<LogFileInfo[]>([]);
  readonly separators = signal<Map<string, string>>(new Map());
  readonly loading = signal(false);
  readonly error = signal('');
  readonly text = signal('');
  readonly kind = signal<'' | 'skse' | 'crash'>('');
  readonly grouped = signal(true);
  readonly selected = signal<LogFileInfo | null>(null);
  readonly content = signal<{ text: string; truncated: boolean } | null>(null);
  readonly crash = signal<CrashSummary | null>(null);
  readonly freeze = signal<FreezeReport | null>(null);
  readonly grep = signal('');
  readonly maxBytes = MAX_BYTES;
  readonly size = formatSize;
  private grepTimer?: ReturnType<typeof setTimeout>;
  private seq = 0;

  readonly visible = computed(() => {
    const t = this.text().trim().toLowerCase();
    const k = this.kind();
    return this.logs().filter(
      (l) => (!k || l.kind === k) && (!t || l.name.toLowerCase().includes(t) || (l.mod ?? '').toLowerCase().includes(t)),
    );
  });

  /** Crash logs first (newest first), then SKSE logs grouped by the separator of their mod. */
  readonly groups = computed<Group[]>(() => {
    const logs = this.visible();
    if (!this.grouped()) return [{ name: '', logs }];
    const seps = this.separators();
    const out = new Map<string, LogFileInfo[]>();
    for (const l of logs) {
      const g = l.kind === 'crash' ? 'Crash logs' : l.mod ? (seps.get(l.mod) ?? 'No separator') : 'Not matched to a mod';
      if (!out.has(g)) out.set(g, []);
      out.get(g)!.push(l);
    }
    const order = (n: string) => (n === 'Crash logs' ? 0 : n === 'Not matched to a mod' ? 2 : 1);
    return [...out.entries()].map(([name, logs]) => ({ name, logs })).sort((a, b) => order(a.name) - order(b.name));
  });

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      if (s) untracked(() => void this.load());
    });
  }

  async load() {
    const s = this.ws.session();
    if (!s) return;
    this.loading.set(true);
    try {
      const b = await this.backend.ready;
      const logs = await b.skseLogs(s.handle);
      logs.sort((a, b) => (a.kind === b.kind ? b.modified - a.modified : a.kind === 'crash' ? -1 : 1));
      const mods = [...new Set(logs.map((l) => l.mod).filter((m): m is string => !!m))];
      const seps = await b.modSeparators(s.handle, mods);
      this.separators.set(new Map(mods.map((m, i) => [m, seps[i] ?? 'No separator'])));
      this.logs.set(logs);
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.loading.set(false);
    }
  }

  async toggleFreeze() {
    if (this.freeze()) {
      this.freeze.set(null);
      return;
    }
    const s = this.ws.session();
    if (!s) return;
    try {
      this.freeze.set(await (await this.backend.ready).freezeReport(s.handle));
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  openByName(name: string) {
    const l = this.logs().find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (l) this.open(l);
    else this.error.set(`${name} is not in the list (reload).`);
  }

  time(ms: number): string {
    return new Date(ms).toLocaleTimeString();
  }

  open(l: LogFileInfo) {
    this.freeze.set(null);
    this.selected.set(l);
    this.crash.set(null);
    void this.read();
    if (l.kind === 'crash') void this.loadCrash(l);
  }

  private async loadCrash(l: LogFileInfo) {
    const s = this.ws.session();
    if (!s) return;
    try {
      const c = await (await this.backend.ready).crashSummary(s.handle, l.name);
      if (this.selected()?.path === l.path) this.crash.set(c);
    } catch {
      this.crash.set(null);
    }
  }

  setGrep(v: string) {
    this.grep.set(v);
    clearTimeout(this.grepTimer);
    this.grepTimer = setTimeout(() => void this.read(), 150);
  }

  private async read() {
    const s = this.ws.session();
    const l = this.selected();
    if (!s || !l) return;
    const seq = ++this.seq;
    this.content.set(null);
    try {
      const r = await (await this.backend.ready).readSkseLog(s.handle, l.name, this.grep().trim() || null, MAX_BYTES);
      if (seq === this.seq) this.content.set({ text: r.text, truncated: r.truncated });
    } catch (e) {
      if (seq === this.seq) this.content.set({ text: '', truncated: false });
      this.error.set((e as Error).message);
    }
  }

  openExternal(path: string) {
    void this.trpc.openTextFile.mutate(path).catch((e: Error) => this.error.set(e.message));
  }

  age(ms: number): string {
    const d = (Date.now() - ms) / 1000;
    if (d < 3600) return `${Math.max(1, Math.round(d / 60))} min`;
    if (d < 86400) return `${Math.round(d / 3600)} h`;
    return `${Math.round(d / 86400)} d`;
  }

  date(ms: number): string {
    return new Date(ms).toLocaleString();
  }
}
