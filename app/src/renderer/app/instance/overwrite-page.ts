// Overwrite folder (PLAN Phase 4): browse what tools wrote there, move it into a mod,
// make a new mod from it, or discard it (into the instance's trash). Overwrite rules
// (PLAN Phase 9) do that automatically for known files after a program exits.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { OverwriteEntry, OverwriteRule, OverwriteRules } from '../../../shared/backend-api';
import { Dialogs, validateModName } from '../shell/dialogs';
import { formatSize } from '../mods/mod-overlays';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';

@Component({
  selector: 'st-overwrite-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-toolbar">
      <nav class="crumbs" aria-label="Folder">
        <button class="crumb" (click)="open('')">overwrite</button>
        @for (c of crumbs(); track c.path) {
          <span class="muted">/</span>
          <button class="crumb" (click)="open(c.path)">{{ c.name }}</button>
        }
      </nav>
      <span class="st-spacer"></span>
      <span class="muted">{{ scopeLabel() }}</span>
      <input
        class="st-input target"
        list="st-overwrite-mods"
        placeholder="Target mod"
        [value]="target()"
        (input)="target.set($any($event.target).value)"
      />
      <datalist id="st-overwrite-mods">
        @for (m of modNames(); track m) {
          <option [value]="m"></option>
        }
      </datalist>
      <button class="st-button" [disabled]="readOnly() || !validTarget() || empty()" (click)="moveToMod()">Move into mod</button>
      <button class="st-button" [disabled]="readOnly() || empty()" (click)="newMod()">New mod from it…</button>
      <button class="st-button danger" [disabled]="readOnly() || empty()" (click)="discard()">Discard…</button>
      <button class="st-button" [class.active]="rulesOpen()" (click)="rulesOpen.set(!rulesOpen())">Rules ({{ rules().length }})</button>
    </div>
    @if (rulesOpen()) {
      <section class="rules" aria-label="Overwrite rules">
        <p class="muted small">
          After a program started from here exits, files matching a rule move into its mod or to the trash. The first matching rule wins.
          Patterns ignore case; <code>*</code> and <code>?</code> match within a name, <code>**</code> any folders; a pattern without
          <code>/</code> matches a file or folder name anywhere.
        </p>
        @for (r of rules(); track $index; let i = $index) {
          <div class="rule">
            <input
              type="checkbox"
              title="Enabled"
              [checked]="r.enabled"
              (change)="patchRule(i, { enabled: $any($event.target).checked })"
            />
            <input
              class="st-input mono pattern"
              placeholder="Pattern, e.g. *.refcache"
              [value]="r.pattern"
              (input)="patchRule(i, { pattern: $any($event.target).value })"
            />
            <select class="st-input" [value]="r.action" (change)="patchRule(i, { action: $any($event.target).value })">
              <option value="move">move into</option>
              <option value="discard">discard</option>
            </select>
            @if (r.action === 'move') {
              <input
                class="st-input target"
                list="st-overwrite-mods"
                placeholder="Target mod"
                [class.bad]="!!r.target && !modNames().includes(r.target)"
                [value]="r.target"
                (input)="patchRule(i, { target: $any($event.target).value })"
              />
            } @else {
              <span class="target"></span>
            }
            <span class="muted small count">{{ dirty() ? '' : matchCount(i) + ' files now' }}</span>
            <button class="st-button ghost" title="Up" [disabled]="i === 0" (click)="moveRule(i, -1)">↑</button>
            <button class="st-button ghost" title="Remove" (click)="removeRule(i)">✕</button>
          </div>
        }
        <div class="rule-actions">
          <button class="st-button" (click)="addRule()">Add rule</button>
          <select class="st-input" (change)="addPreset($any($event.target).value); $any($event.target).value = ''">
            <option value="">Add a common rule…</option>
            @for (p of presets; track p.label) {
              <option [value]="p.label">{{ p.label }}</option>
            }
          </select>
          <span class="st-spacer"></span>
          @if (saved()?.missingTargets?.length) {
            <span class="bad small">Missing target mod: {{ saved()!.missingTargets.join(', ') }}</span>
          }
          <button class="st-button" [disabled]="!dirty()" (click)="saveRules()">Save rules</button>
          <button class="st-button" [disabled]="readOnly() || dirty() || !saved()?.matches?.length" (click)="applyRules()">
            Apply now ({{ saved()?.matches?.length ?? 0 }})
          </button>
        </div>
      </section>
    }
    @if (error()) {
      <div class="st-banner msg">
        {{ error() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="error.set('')">Dismiss</button>
      </div>
    }
    @if (info()) {
      <div class="st-banner msg ok">{{ info() }}</div>
    }
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th class="check">
              <input
                type="checkbox"
                [checked]="allPicked()"
                [disabled]="!entries().length"
                (change)="pickAll($any($event.target).checked)"
              />
            </th>
            <th>Name</th>
            <th class="num">Files</th>
            <th class="num">Size</th>
          </tr>
        </thead>
        <tbody>
          @for (e of entries(); track e.path) {
            <tr [class.picked]="picked().has(e.path)">
              <td class="check">
                <input type="checkbox" [checked]="picked().has(e.path)" (change)="pick(e, $any($event.target).checked)" />
              </td>
              <td>
                @if (e.isDir) {
                  <button class="link" (click)="open(e.path)">
                    <span class="st-icon" style="--icon: var(--st-icon-folder)"></span> {{ e.name }}
                  </button>
                } @else {
                  <span class="mono">{{ e.name }}</span>
                }
              </td>
              <td class="num muted">{{ e.files }}</td>
              <td class="num muted">{{ size(e.size) }}</td>
            </tr>
          } @empty {
            <tr>
              <td colspan="4" class="muted empty">{{ path() ? 'This folder is empty.' : 'The overwrite folder is empty.' }}</td>
            </tr>
          }
        </tbody>
      </table>
    </div>
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
    }
    .crumbs {
      display: flex;
      align-items: center;
      gap: 2px;
      min-width: 0;
      overflow: hidden;
    }
    .crumb,
    .link {
      all: unset;
      cursor: pointer;
      padding: 0 3px;
      border-radius: var(--st-radius);
      white-space: nowrap;
    }
    .crumb:hover,
    .link:hover {
      background: var(--st-color-row-hover);
    }
    .link {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .target {
      width: 260px;
    }
    .msg {
      margin: var(--st-space-2) var(--st-space-3) 0;
    }
    .msg.ok {
      background: color-mix(in srgb, var(--st-color-success) 18%, transparent);
    }
    .table-wrap {
      flex: 1;
      min-height: 0;
      overflow: auto;
      padding: 0 var(--st-space-3);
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
      height: calc(var(--st-row-height) - 4px);
    }
    tr.picked {
      background: var(--st-color-selection);
    }
    .check {
      width: 24px;
    }
    .num {
      text-align: right;
      width: 90px;
      font-variant-numeric: tabular-nums;
    }
    .empty {
      padding: var(--st-space-4);
    }
    .rules {
      margin: var(--st-space-2) var(--st-space-3) 0;
      padding: var(--st-space-2) var(--st-space-3);
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      display: flex;
      flex-direction: column;
      gap: var(--st-space-1);
    }
    .rules p {
      margin: 0 0 var(--st-space-1);
    }
    .rule,
    .rule-actions {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .rule .pattern {
      flex: 1;
      min-width: 160px;
    }
    .rule .count {
      width: 80px;
      text-align: right;
    }
    .bad {
      color: var(--st-color-danger);
    }
    input.bad {
      outline: 1px solid var(--st-color-danger);
    }
    .st-button.active {
      background: var(--st-color-selection);
    }
  `,
})
export class OverwritePage {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly dialogs = inject(Dialogs);
  readonly path = signal('');
  readonly entries = signal<OverwriteEntry[]>([]);
  readonly picked = signal<ReadonlySet<string>>(new Set());
  readonly modNames = signal<string[]>([]);
  readonly target = signal('');
  readonly error = signal('');
  readonly info = signal('');
  readonly size = formatSize;
  readonly rulesOpen = signal(false);
  /** Rules as edited; `saved` is the last state read from the instance. */
  readonly rules = signal<OverwriteRule[]>([]);
  readonly saved = signal<OverwriteRules | null>(null);
  readonly dirty = signal(false);
  readonly presets: { label: string; rule: OverwriteRule }[] = [
    { label: 'xEdit reference caches → discard', rule: rule('*.refcache', 'discard') },
    { label: 'SKSE plugin logs → discard', rule: rule('SKSE/Plugins/**/*.log', 'discard') },
    { label: 'BodySlide output (meshes) → mod', rule: rule('meshes', 'move', 'BodySlide Output') },
  ];
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly crumbs = computed(() => {
    const parts = this.path().split('/').filter(Boolean);
    return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join('/') }));
  });
  readonly allPicked = computed(() => this.entries().length > 0 && this.entries().every((e) => this.picked().has(e.path)));
  readonly empty = computed(() => this.entries().length === 0);
  readonly validTarget = computed(() => this.modNames().includes(this.target()));
  /** What the actions apply to: the checked entries, else the whole current folder. */
  readonly scope = computed(() => (this.picked().size ? [...this.picked()] : this.path() ? [this.path()] : []));
  readonly scopeLabel = computed(() => {
    if (this.picked().size) return `${this.picked().size} selected`;
    return this.path() ? 'whole folder' : 'everything';
  });

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      if (s) untracked(() => void this.reload());
    });
  }

  private async reload() {
    const s = this.ws.session();
    if (!s) return;
    const b = await this.backend.ready;
    try {
      let entries = await b.overwriteEntries(s.handle, this.path());
      // The folder vanished (moved away): go back to the top.
      if (!entries.length && this.path()) {
        this.path.set('');
        entries = await b.overwriteEntries(s.handle, '');
      }
      this.entries.set(entries);
      this.modNames.set(await b.modNames(s.handle));
      const rules = await b.overwriteRules(s.handle);
      this.saved.set(rules);
      if (!this.dirty()) this.rules.set(rules.rules);
    } catch (e) {
      this.error.set((e as Error).message);
    }
    this.picked.set(new Set());
  }

  open(path: string) {
    this.path.set(path);
    void this.reload();
  }

  pick(e: OverwriteEntry, on: boolean) {
    const next = new Set(this.picked());
    if (on) next.add(e.path);
    else next.delete(e.path);
    this.picked.set(next);
  }

  pickAll(on: boolean) {
    this.picked.set(new Set(on ? this.entries().map((e) => e.path) : []));
  }

  private async run(f: (handle: number) => Promise<unknown>, done: string) {
    const s = this.ws.session();
    if (!s) return;
    this.error.set('');
    try {
      const r = await f(s.handle);
      this.ws.afterEdit(r && typeof r === 'object' && 'modCount' in r ? (r as never) : undefined);
      this.info.set(done);
      setTimeout(() => this.info.set(''), 3000);
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    }
  }

  matchCount(rule: number): number {
    return this.saved()?.matches.filter((m) => m.rule === rule).length ?? 0;
  }

  patchRule(i: number, p: Partial<OverwriteRule>) {
    this.rules.update((l) => l.map((r, k) => (k === i ? { ...r, ...p } : r)));
    this.dirty.set(true);
  }

  addRule() {
    this.rules.update((l) => [...l, rule('', 'move', this.target())]);
    this.dirty.set(true);
  }

  addPreset(label: string) {
    const p = this.presets.find((x) => x.label === label);
    if (!p) return;
    this.rules.update((l) => [...l, { ...p.rule }]);
    this.dirty.set(true);
  }

  moveRule(i: number, by: number) {
    this.rules.update((l) => {
      const next = [...l];
      const [r] = next.splice(i, 1);
      if (r) next.splice(i + by, 0, r);
      return next;
    });
    this.dirty.set(true);
  }

  removeRule(i: number) {
    this.rules.update((l) => l.filter((_, k) => k !== i));
    this.dirty.set(true);
  }

  async saveRules() {
    const s = this.ws.session();
    if (!s) return;
    this.error.set('');
    try {
      const b = await this.backend.ready;
      await b.setOverwriteRules(s.handle, this.rules());
      this.dirty.set(false);
      const rules = await b.overwriteRules(s.handle);
      this.saved.set(rules);
      this.rules.set(rules.rules);
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  async applyRules() {
    const s = this.ws.session();
    if (!s) return;
    this.error.set('');
    try {
      const r = await (await this.backend.ready).overwriteRulesApply(s.handle);
      this.ws.afterEdit(r.edit);
      const skipped = r.skipped ? `, ${r.skipped} skipped (missing target mod)` : '';
      this.info.set(`Rules applied: ${r.moved} moved, ${r.discarded} discarded${skipped}.`);
      setTimeout(() => this.info.set(''), 5000);
      if (!r.edit) void this.reload();
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    }
  }

  async moveToMod() {
    const mod = this.target();
    const paths = this.scope();
    await this.run(async (h) => (await this.backend.ready).overwriteToMod(h, paths, mod), `Moved into ${mod}.`);
  }

  async newMod() {
    const name = await this.dialogs.prompt({
      title: 'New mod from overwrite',
      label: 'The mod is enabled at the highest priority in this profile and added disabled to the others.',
      ok: 'Create',
      validate: (v) => validateModName(v) ?? (this.modNames().includes(v) ? 'A mod with this name exists' : null),
    });
    if (!name) return;
    const paths = this.scope();
    await this.run(async (h) => (await this.backend.ready).overwriteToNewMod(h, paths, name), `Created ${name}.`);
  }

  async discard() {
    const what = this.scopeLabel();
    if (!confirm(`Discard ${what} of the overwrite folder?\n\nThe files move to the instance's trash (.striptease/trash).`)) return;
    const paths = this.scope();
    await this.run(async (h) => (await this.backend.ready).overwriteDiscard(h, paths), 'Moved to the trash.');
  }
}

function rule(pattern: string, action: OverwriteRule['action'], target = ''): OverwriteRule {
  return { pattern, action, target, enabled: true };
}
