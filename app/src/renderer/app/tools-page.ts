// Tools page (PLAN Phase 7): the modding tools found in the instance with what the app can
// do with each of them, starting actions, and the history of runs with their result
// (files the tool wrote, logs, summary), applying and reverting them.
//
// Loaded on first use (see app.ts).
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { InstalledTool, ToolActionDef, ToolAutomation, ToolDef, ToolRun, ToolsInfo } from '../../shared/backend-api';
import { formatSize } from './mod-overlays';
import { Backend } from './services';
import { Workspace } from './workspace';

const AUTOMATION: Record<ToolAutomation, { label: string; hint: string }> = {
  builtin: { label: 'built in', hint: 'Done by the app itself, no external program' },
  cli: { label: 'automatic', hint: 'Runs without a window; the result is evaluated and applied' },
  assisted: { label: 'assisted', hint: 'Opens prepared (plugins, mode); you work in the tool, the result is collected when it closes' },
  gui: { label: 'manual', hint: 'Opens the tool; the result is collected when it closes' },
};

interface Picked {
  tool: ToolDef;
  action: ToolActionDef;
  install: InstalledTool | null;
}

@Component({
  selector: 'st-tools-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-toolbar">
      <strong>Tools</strong>
      <span class="muted">{{ installed().length }} found</span>
      <span class="st-spacer"></span>
      <span
        class="st-badge"
        [title]="info()?.recordsHelper ?? 'Field-level record diffs need the Mutagen helper'"
      >
        Record helper: {{ info()?.recordsHelper ? 'found' : 'not installed' }}
      </span>
      <button class="st-button" (click)="reload()">Refresh</button>
    </div>
    @if (error()) {
      <div class="st-banner msg">
        {{ error() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="error.set('')">Dismiss</button>
      </div>
    }
    <div class="body">
      <section class="tools">
        @for (t of installedDefs(); track t.def.id) {
          <div class="tool">
            <div class="tool-head">
              <span class="name">{{ t.def.name }}</span>
              <span class="muted small">{{ t.def.purpose }}</span>
            </div>
            @for (i of t.installs; track i.binary) {
              <div class="muted small mono" [class.bad]="!i.exists" [title]="i.binary">
                {{ i.source.kind === 'executable' ? i.source.title : i.source.mod }}{{ i.exists ? '' : ' (file missing)' }}
              </div>
            }
            <div class="actions">
              @for (a of t.def.actions; track a.id) {
                <button
                  class="st-button"
                  [class.active]="picked()?.tool?.id === t.def.id && picked()?.action?.id === a.id"
                  [title]="a.description"
                  (click)="pick(t.def, a, t.installs[0] ?? null)"
                >
                  {{ a.title }} <span class="auto">{{ auto[a.automation].label }}</span>
                </button>
              }
            </div>
          </div>
        } @empty {
          <p class="muted pad">No tools found in the executables or mods of this instance.</p>
        }
        @if (builtins().length) {
          <div class="tool">
            <div class="tool-head"><span class="name">Built in</span></div>
            <div class="actions">
              @for (b of builtins(); track b.def.id + b.action.id) {
                <button
                  class="st-button"
                  [class.active]="picked()?.action === b.action"
                  [title]="b.action.description"
                  (click)="pick(b.def, b.action, null)"
                >
                  {{ b.def.name }}: {{ b.action.title }}
                </button>
              }
            </div>
          </div>
        }
        @if (missing().length) {
          <details class="missing">
            <summary class="muted">Supported, not found ({{ missing().length }})</summary>
            @for (t of missing(); track t.id) {
              <div class="tool">
                <div class="tool-head">
                  <span class="name">{{ t.name }}</span>
                  <span class="st-badge" [title]="auto[t.automation].hint">{{ auto[t.automation].label }}</span>
                </div>
                <div class="muted small">{{ t.purpose }}</div>
                <div class="small">{{ t.notes }}</div>
              </div>
            }
          </details>
        }
      </section>

      <section class="form">
        @if (picked(); as p) {
          <h3>{{ p.tool.name }}: {{ p.action.title }}</h3>
          <p class="small">
            <span class="st-badge" [title]="auto[p.action.automation].hint">{{ auto[p.action.automation].label }}</span>
            {{ p.action.description }}
          </p>
          @if (p.tool.notes) {
            <p class="muted small">{{ p.tool.notes }}</p>
          }
          @for (prm of p.action.params; track prm.id) {
            @if (prm.kind === 'flag') {
              <label class="param check">
                <input type="checkbox" [checked]="!!params()[prm.id]" (change)="setParam(prm.id, $any($event.target).checked)" />
                {{ prm.description }}
              </label>
            } @else {
              <label class="param">
                {{ prm.description }}{{ prm.required ? '' : ' (optional)' }}
                <input
                  class="st-input"
                  [attr.list]="prm.kind === 'mod' ? 'st-tools-mods' : null"
                  [placeholder]="prm.kind === 'plugins' ? 'A.esp, B.esp' : prm.kind === 'plugin' ? 'Plugin.esp' : ''"
                  [value]="params()[prm.id] ?? ''"
                  (input)="setParam(prm.id, $any($event.target).value)"
                />
              </label>
            }
          }
          <datalist id="st-tools-mods">
            @for (m of modNames(); track m) {
              <option [value]="m"></option>
            }
          </datalist>
          @if (p.action.automation === 'builtin' && p.action.output !== 'none') {
            <p class="muted small">This runs from the plugin list (Sort with LOOT).</p>
          } @else {
            <div class="row">
              <button class="st-button primary" [disabled]="readOnly() || busy() || !canRun()" (click)="run()">
                {{ p.action.automation === 'builtin' ? 'Do it' : 'Start' }}
              </button>
              @if (p.action.outputMod) {
                <span class="muted small">Output goes to the mod "{{ p.action.outputMod }}".</span>
              }
            </div>
          }
        } @else {
          <p class="muted pad">Pick an action on the left.</p>
        }
      </section>

      <section class="runs">
        <div class="runs-head">
          <strong>Runs</strong>
          <span class="st-spacer"></span>
          <span class="muted small">Tools run with their own output folder: nothing reaches your mods until the run is applied.</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Started</th>
                <th>Action</th>
                <th>By</th>
                <th>Status</th>
                <th class="num">Files</th>
              </tr>
            </thead>
            <tbody>
              @for (r of runs(); track r.id) {
                <tr [class.picked]="openRun()?.id === r.id" (click)="openRun.set(r)">
                  <td class="muted">{{ time(r.startedAt) }}</td>
                  <td>{{ r.title }}</td>
                  <td class="muted">{{ r.by }}</td>
                  <td [class]="'status ' + r.status">{{ r.status }}</td>
                  <td class="num muted">{{ r.files.length }}</td>
                </tr>
              } @empty {
                <tr>
                  <td colspan="5" class="muted pad">No runs yet.</td>
                </tr>
              }
            </tbody>
          </table>
        </div>
        @if (openRun(); as r) {
          <div class="run">
            <div class="row">
              <strong>{{ r.title }}</strong>
              <span [class]="'status ' + r.status">{{ r.status }}</span>
              @if (r.exitCode !== null) {
                <span class="muted small">exit code {{ r.exitCode }}</span>
              }
              <span class="st-spacer"></span>
              @if (r.status === 'finished') {
                <button class="st-button primary" [disabled]="readOnly() || busy()" (click)="apply(r)">Apply</button>
              }
              @if (r.status === 'applied') {
                <button class="st-button" [disabled]="readOnly() || busy()" (click)="revert(r)">Revert</button>
              }
              <button class="st-button ghost" (click)="openRun.set(null)">Close</button>
            </div>
            @if (r.error) {
              <p class="bad">{{ r.error }}</p>
            }
            @for (n of r.notes; track $index) {
              <p class="warn small">{{ n }}</p>
            }
            @if (r.invocation; as inv) {
              <p class="mono small muted cmd">{{ inv.program }} {{ inv.args.join(' ') }}</p>
            }
            @if (r.summary) {
              <pre class="small">{{ json(r.summary) }}</pre>
            }
            @if (r.files.length) {
              <h4>Files ({{ r.files.length }})</h4>
              <table class="files">
                @for (f of r.files.slice(0, 300); track f.path) {
                  <tr>
                    <td [class]="'change ' + f.change">{{ f.change }}</td>
                    <td class="mono">{{ f.path }}</td>
                    <td class="muted">{{ f.destination ?? f.origin ?? '' }}</td>
                    <td class="num muted">{{ size(f.size) }}</td>
                  </tr>
                }
              </table>
              @if (r.files.length > 300) {
                <p class="muted small">… {{ r.files.length - 300 }} more</p>
              }
            }
            @for (l of r.logs; track l.path) {
              <details>
                <summary class="small">{{ l.name }} ({{ l.lines }} lines)</summary>
                <pre class="small">{{ l.tail.join('\\n') }}</pre>
              </details>
            }
          </div>
        }
      </section>
    </div>
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
    }
    .msg {
      margin: var(--st-space-2) var(--st-space-3) 0;
    }
    .body {
      flex: 1;
      min-height: 0;
      display: grid;
      grid-template-columns: minmax(280px, 1fr) minmax(260px, 1fr) minmax(360px, 1.4fr);
      gap: var(--st-space-3);
      padding: var(--st-space-3);
    }
    section {
      min-height: 0;
      overflow: auto;
    }
    .tool {
      padding: var(--st-space-2) 0;
      border-bottom: 1px solid var(--st-color-border);
    }
    .tool-head {
      display: flex;
      align-items: baseline;
      gap: var(--st-space-2);
    }
    .name {
      font-weight: 600;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-top: 4px;
    }
    .st-button.active {
      outline: 2px solid var(--st-color-accent);
    }
    .auto {
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .missing {
      margin-top: var(--st-space-3);
    }
    .param {
      display: flex;
      flex-direction: column;
      gap: 2px;
      margin-bottom: var(--st-space-2);
    }
    .param.check {
      flex-direction: row;
      align-items: center;
      gap: var(--st-space-2);
    }
    .row {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .runs {
      display: flex;
      flex-direction: column;
    }
    .runs-head {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .table-wrap {
      max-height: 40%;
      overflow: auto;
      flex: none;
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th {
      position: sticky;
      top: 0;
      text-align: left;
      font-weight: normal;
      color: var(--st-color-fg-muted);
      background: var(--st-color-bg);
      font-size: var(--st-font-size-small);
    }
    td,
    th {
      padding: 2px var(--st-space-2);
    }
    tbody tr {
      cursor: pointer;
    }
    tbody tr:hover {
      background: var(--st-color-row-hover);
    }
    tr.picked {
      background: var(--st-color-selection);
    }
    .num {
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .run {
      margin-top: var(--st-space-3);
      padding-top: var(--st-space-2);
      border-top: 1px solid var(--st-color-border);
    }
    .files td {
      padding: 0 var(--st-space-2);
    }
    pre {
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 300px;
      overflow: auto;
      background: var(--st-color-surface);
      padding: var(--st-space-2);
      border-radius: var(--st-radius);
    }
    .cmd {
      word-break: break-all;
    }
    .status.failed,
    .bad {
      color: var(--st-color-danger);
    }
    .status.running,
    .warn {
      color: var(--st-color-warning);
    }
    .status.applied,
    .change.new {
      color: var(--st-color-success);
    }
    .change.deleted {
      color: var(--st-color-danger);
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .pad {
      padding: var(--st-space-3) 0;
    }
  `,
})
export class ToolsPage {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  readonly auto = AUTOMATION;
  readonly size = formatSize;
  readonly info = signal<ToolsInfo | null>(null);
  readonly runs = signal<ToolRun[]>([]);
  readonly modNames = signal<string[]>([]);
  readonly picked = signal<Picked | null>(null);
  readonly params = signal<Record<string, string | boolean>>({});
  readonly openRun = signal<ToolRun | null>(null);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly installed = computed(() => this.info()?.installed ?? []);
  readonly installedDefs = computed(() => {
    const info = this.info();
    if (!info) return [];
    return info.catalog
      .map((def) => ({ def, installs: info.installed.filter((i) => i.id === def.id) }))
      .filter((t) => t.installs.length && t.def.automation !== 'builtin');
  });
  readonly builtins = computed(() =>
    (this.info()?.catalog ?? []).filter((t) => t.automation === 'builtin').flatMap((def) => def.actions.map((action) => ({ def, action }))),
  );
  readonly missing = computed(() => {
    const info = this.info();
    if (!info) return [];
    return info.catalog.filter((t) => t.automation !== 'builtin' && !info.installed.some((i) => i.id === t.id));
  });
  readonly canRun = computed(() => {
    const p = this.picked();
    if (!p) return false;
    return p.action.params.every((prm) => !prm.required || String(this.params()[prm.id] ?? '').trim());
  });
  private pollTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      this.ws.toolSeq();
      this.ws.ai();
      if (s) untracked(() => void this.reload());
    });
  }

  async reload() {
    const s = this.ws.session();
    if (!s) return;
    const b = await this.backend.ready;
    try {
      const [info, runs, mods] = await Promise.all([b.toolsInfo(s.handle), b.toolRuns(s.instanceDir, 50), b.modNames(s.handle)]);
      this.info.set(info);
      this.runs.set(runs);
      this.modNames.set(mods);
      const open = this.openRun();
      if (open) this.openRun.set(runs.find((r) => r.id === open.id) ?? null);
      else if (runs[0]?.status === 'running') this.openRun.set(runs[0]);
      // A running tool: look again in a moment (the backend also signals the end).
      clearTimeout(this.pollTimer);
      if (runs.some((r) => r.status === 'running')) this.pollTimer = setTimeout(() => void this.reload(), 3000);
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  pick(tool: ToolDef, action: ToolActionDef, install: InstalledTool | null) {
    this.picked.set({ tool, action, install });
    this.params.set({});
  }

  setParam(id: string, v: string | boolean) {
    this.params.update((p) => ({ ...p, [id]: v }));
  }

  async run() {
    const p = this.picked();
    if (!p) return;
    const params: Record<string, unknown> = {};
    for (const prm of p.action.params) {
      const v = this.params()[prm.id];
      if (v === undefined || v === '') continue;
      params[prm.id] =
        prm.kind === 'plugins' && typeof v === 'string'
          ? v
              .split(',')
              .map((x) => x.trim())
              .filter(Boolean)
          : v;
    }
    this.busy.set(true);
    this.error.set('');
    try {
      const r = await this.ws.runTool({ tool: p.tool.id, action: p.action.id, params, binary: p.install?.binary });
      if (r) this.openRun.set(r);
      else this.error.set(this.ws.editError());
    } finally {
      this.busy.set(false);
    }
  }

  private async act(f: (dir: string, profile: string) => Promise<ToolRun>) {
    const s = this.ws.session();
    if (!s) return;
    this.busy.set(true);
    this.error.set('');
    try {
      this.openRun.set(await f(s.instanceDir, s.profile));
      this.ws.afterEdit();
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    } finally {
      this.busy.set(false);
    }
  }

  async apply(r: ToolRun) {
    const b = await this.backend.ready;
    await this.act((dir, profile) => b.toolRunApply(dir, profile, r.id));
  }

  async revert(r: ToolRun) {
    if (!confirm(`Revert "${r.title}"?\n\nFiles the run added are removed and the files it replaced come back.`)) return;
    const b = await this.backend.ready;
    await this.act((dir, profile) => b.toolRunRevert(dir, profile, r.id));
  }

  time(ms: number): string {
    return new Date(ms).toLocaleString();
  }

  json(v: unknown): string {
    return JSON.stringify(v, null, 2);
  }
}
