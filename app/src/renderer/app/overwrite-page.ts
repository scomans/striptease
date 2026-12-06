// Overwrite folder (PLAN Phase 4): browse what tools wrote there, move it into a mod,
// make a new mod from it, or discard it (into the instance's trash).
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { OverwriteEntry } from '../../shared/backend-api';
import { Dialogs, validateModName } from './dialogs';
import { formatSize } from './mod-overlays';
import { Backend } from './services';
import { Workspace } from './workspace';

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
    </div>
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
