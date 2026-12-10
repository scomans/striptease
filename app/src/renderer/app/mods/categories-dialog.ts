// Categories (PLAN Phase 8): assign categories to the selected mods (set, add or
// remove, with a primary category) and edit MO2's category list (`categories.dat`).
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import type { CategoryInput, CategoryRow } from '../../../shared/backend-api';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';

export interface CategoriesData {
  handle: number;
  /** Full-list indices of the mods to change (empty: only edit the list). */
  indices: number[];
  names: string[];
  /** Categories of the first mod (primary first), preselected in "set" mode. */
  current: number[];
}

type Mode = 'set' | 'add' | 'remove';

@Component({
  selector: 'st-categories-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog wide" role="dialog" aria-label="Categories">
      <div class="head">
        <h1>{{ editing() ? 'Edit the category list' : 'Categories' }}</h1>
        @if (data.indices.length) {
          <span class="muted">{{ target() }}</span>
        }
        <span class="st-spacer"></span>
        @if (data.indices.length) {
          <button class="st-button ghost" (click)="editing.set(!editing())">
            {{ editing() ? 'Back to assigning' : 'Edit the list…' }}
          </button>
        }
      </div>
      @if (error()) {
        <div class="st-banner error">{{ error() }}</div>
      }
      @if (!editing()) {
        <div class="modes">
          @for (m of modes; track m.mode) {
            <label><input type="radio" name="mode" [checked]="mode() === m.mode" (change)="mode.set(m.mode)" /> {{ m.label }}</label>
          }
          <span class="st-spacer"></span>
          <input class="st-input" placeholder="Filter categories" [value]="filter()" (input)="filter.set($any($event.target).value)" />
        </div>
        <div class="list">
          @for (c of tree(); track c.row.id) {
            <div class="cat" [style.padding-left.px]="8 + c.depth * 18">
              <label>
                <input type="checkbox" [checked]="chosen().has(c.row.id)" (change)="toggle(c.row.id, $any($event.target).checked)" />
                {{ c.row.name }}
              </label>
              <span class="muted small">{{ c.row.mods }} mods</span>
              @if (mode() === 'set' && chosen().has(c.row.id)) {
                <label class="primary" title="Primary category (shown in the list)">
                  <input type="radio" name="primary" [checked]="primary() === c.row.id" (change)="primary.set(c.row.id)" /> primary
                </label>
              }
            </div>
          } @empty {
            <p class="muted">No categories.</p>
          }
        </div>
        <div class="buttons">
          <button class="st-button ghost" (click)="ref.close()">Cancel</button>
          <button class="st-button primary" [disabled]="busy() || readOnly() || (mode() !== 'set' && !chosen().size)" (click)="apply()">
            {{ mode() === 'set' ? 'Set' : mode() === 'add' ? 'Add' : 'Remove' }}
          </button>
        </div>
      } @else {
        <p class="muted small">
          Ids stay fixed: mods keep their category ids, so removing a category leaves those mods with an unknown id. The old list is kept as
          categories.dat.bak.
        </p>
        <div class="list">
          <table>
            <thead>
              <tr>
                <th>Id</th>
                <th>Name</th>
                <th>Parent</th>
                <th class="muted">Mods</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              @for (c of draft(); track c.id; let i = $index) {
                <tr>
                  <td class="muted">{{ c.id }}</td>
                  <td><input class="st-input" [value]="c.name" (change)="rename(i, $any($event.target).value)" /></td>
                  <td>
                    <select class="st-select" [value]="c.parent" (change)="reparent(i, +$any($event.target).value)">
                      <option [value]="0">—</option>
                      @for (p of draft(); track p.id) {
                        @if (p.id !== c.id) {
                          <option [value]="p.id" [selected]="p.id === c.parent">{{ p.name }}</option>
                        }
                      }
                    </select>
                  </td>
                  <td class="muted">{{ usage(c.id) }}</td>
                  <td><button class="st-button ghost" title="Remove" (click)="remove(i)">×</button></td>
                </tr>
              }
            </tbody>
          </table>
        </div>
        <div class="buttons">
          <button class="st-button" (click)="add()">Add category</button>
          <span class="st-spacer"></span>
          <button class="st-button ghost" (click)="data.indices.length ? editing.set(false) : ref.close()">Cancel</button>
          <button class="st-button primary" [disabled]="busy() || readOnly() || !dirty()" (click)="saveList()">Save the list</button>
        </div>
      }
    </div>
  `,
  styles: `
    .wide {
      width: min(640px, 92vw);
      max-height: 86vh;
      display: flex;
      flex-direction: column;
    }
    .head {
      display: flex;
      align-items: baseline;
      gap: var(--st-space-2);
    }
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    .modes {
      display: flex;
      align-items: center;
      gap: var(--st-space-3);
    }
    .list {
      flex: 1;
      min-height: 200px;
      overflow: auto;
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
    }
    .cat {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: 2px 8px;
    }
    .cat:hover {
      background: var(--st-color-row-hover);
    }
    .cat label:first-child {
      flex: 1;
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th {
      text-align: left;
      font-weight: normal;
      color: var(--st-color-fg-muted);
      padding: 4px;
    }
    td {
      padding: 1px 4px;
    }
    td .st-input {
      width: 100%;
    }
    .buttons {
      display: flex;
      justify-content: flex-end;
      gap: var(--st-space-2);
    }
  `,
})
export class CategoriesDialog {
  readonly ref = inject<DialogRef<boolean>>(DialogRef);
  readonly data = inject<CategoriesData>(DIALOG_DATA);
  private readonly backend = inject(Backend);
  private readonly ws = inject(Workspace);
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly modes: { mode: Mode; label: string }[] = [
    { mode: 'set', label: 'Set to' },
    { mode: 'add', label: 'Add' },
    { mode: 'remove', label: 'Remove' },
  ];

  readonly rows = signal<CategoryRow[]>([]);
  readonly editing = signal(this.data.indices.length === 0);
  readonly mode = signal<Mode>('set');
  readonly chosen = signal<ReadonlySet<number>>(new Set(this.data.current));
  readonly primary = signal<number | null>(this.data.current[0] ?? null);
  readonly filter = signal('');
  readonly busy = signal(false);
  readonly error = signal('');
  readonly draft = signal<CategoryInput[]>([]);
  readonly dirty = signal(false);

  readonly target = computed(() => {
    const n = this.data.names;
    return n.length === 1 ? n[0] : `${n.length} mods`;
  });

  /** Categories as a tree (parents first), filtered by name. */
  readonly tree = computed(() => {
    const rows = this.rows();
    const f = this.filter().trim().toLowerCase();
    const byParent = new Map<number, CategoryRow[]>();
    for (const r of rows) {
      const p = rows.some((x) => x.id === r.parent) ? r.parent : 0;
      if (!byParent.has(p)) byParent.set(p, []);
      byParent.get(p)!.push(r);
    }
    const out: { row: CategoryRow; depth: number }[] = [];
    const walk = (parent: number, depth: number, seen: Set<number>) => {
      for (const r of (byParent.get(parent) ?? []).sort((a, b) => a.name.localeCompare(b.name))) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        if (!f || r.name.toLowerCase().includes(f)) out.push({ row: r, depth: f ? 0 : depth });
        walk(r.id, depth + 1, seen);
      }
    };
    walk(0, 0, new Set());
    return out;
  });

  constructor() {
    void this.load();
  }

  private async load() {
    try {
      const rows = await (await this.backend.ready).categoriesList(this.data.handle);
      this.rows.set(rows);
      this.draft.set(rows.map((r) => ({ id: r.id, name: r.name, parent: r.parent })));
      this.dirty.set(false);
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  toggle(id: number, on: boolean) {
    const next = new Set(this.chosen());
    if (on) next.add(id);
    else next.delete(id);
    this.chosen.set(next);
    const p = this.primary();
    if (on && (p === null || !next.has(p))) this.primary.set(id);
    if (!on && p === id) this.primary.set(next.values().next().value ?? null);
  }

  async apply() {
    this.busy.set(true);
    this.error.set('');
    try {
      const ids = [...this.chosen()];
      const primary = this.mode() === 'set' ? this.primary() : null;
      const r = await (await this.backend.ready).setModCategories(this.data.handle, this.data.indices, ids, this.mode(), primary);
      this.ws.afterEdit(r);
      this.ref.close(true);
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }

  // ----- list editor -----

  usage(id: number): string {
    const r = this.rows().find((x) => x.id === id);
    return r ? String(r.mods) : 'new';
  }

  rename(i: number, name: string) {
    this.draft.update((d) => d.map((c, k) => (k === i ? { ...c, name: name.trim() || c.name } : c)));
    this.dirty.set(true);
  }

  reparent(i: number, parent: number) {
    this.draft.update((d) => d.map((c, k) => (k === i ? { ...c, parent } : c)));
    this.dirty.set(true);
  }

  remove(i: number) {
    const id = this.draft()[i]?.id;
    this.draft.update((d) => d.filter((_, k) => k !== i).map((c) => (c.parent === id ? { ...c, parent: 0 } : c)));
    this.dirty.set(true);
  }

  add() {
    const id = Math.max(0, ...this.draft().map((c) => c.id), ...this.rows().map((c) => c.id)) + 1;
    this.draft.update((d) => [...d, { id, name: `New category ${id}`, parent: 0 }]);
    this.dirty.set(true);
  }

  async saveList() {
    this.busy.set(true);
    this.error.set('');
    try {
      const r = await (await this.backend.ready).saveCategories(this.data.handle, this.draft());
      this.ws.afterEdit(r);
      await this.load();
      if (!this.data.indices.length) this.ref.close(true);
      else this.editing.set(false);
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }
}
