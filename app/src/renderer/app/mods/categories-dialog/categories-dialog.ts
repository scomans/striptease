// Categories (PLAN Phase 8): assign categories to the selected mods (set, add or
// remove, with a primary category) and edit MO2's category list (`categories.dat`).
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import type { CategoryInput, CategoryRow } from '../../../../shared/backend-api';
import { Backend } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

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
  templateUrl: './categories-dialog.html',
  styleUrl: './categories-dialog.css',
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
