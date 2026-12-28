// Interface preferences (PLAN Phase 8): mod list columns, context menu layouts, keyboard
// shortcuts, hidden header tabs and small toggles. Kept in the app's settings.json (main
// process) and loaded once at start; every change is saved right away.
import { Injectable, computed, inject, signal } from '@angular/core';

import type { ColumnPref, MenuPref, UiPrefs } from '../../../shared/app-api';
import { Trpc } from './services';

@Injectable({ providedIn: 'root' })
export class Prefs {
  private readonly trpc = inject(Trpc).client;
  readonly ui = signal<UiPrefs>({});
  readonly loaded: Promise<void>;

  readonly hiddenTabs = computed(() => new Set(this.ui().hiddenTabs ?? []));
  readonly hideIdleUpdates = computed(() => this.ui().hideIdleUpdates ?? false);
  readonly hideIdleChanges = computed(() => this.ui().hideIdleChanges ?? false);
  readonly overwriteWarning = computed(() => this.ui().overwriteWarning ?? true);
  readonly taskTabs = computed(() => this.ui().taskTabs ?? true);
  /** Minutes; 0: never. */
  readonly closeTaskTabsAfter = computed(() => this.ui().closeTaskTabsAfter ?? 10);
  readonly notifyReviews = computed(() => this.ui().notifyReviews ?? false);
  readonly notifyQuestions = computed(() => this.ui().notifyQuestions ?? false);
  readonly notifyInFront = computed(() => this.ui().notifyInFront ?? false);

  constructor() {
    this.loaded = this.trpc.settings.get
      .query()
      .then((s) => this.ui.set(s.ui ?? {}))
      .catch(() => undefined);
  }

  update(patch: Partial<UiPrefs>): void {
    const next = { ...this.ui(), ...patch };
    this.ui.set(next);
    void this.trpc.settings.setUi.mutate(next as Record<string, unknown>);
  }

  setTabHidden(id: string, hidden: boolean): void {
    const set = new Set(this.ui().hiddenTabs ?? []);
    if (hidden) set.add(id);
    else set.delete(id);
    this.update({ hiddenTabs: [...set] });
  }

  columns(defaults: ColumnPref[]): ColumnPref[] {
    return mergeColumns(this.ui().modColumns, defaults);
  }

  menu(id: string): MenuPref | undefined {
    return this.ui().menus?.[id];
  }

  setMenu(id: string, pref: MenuPref | null): void {
    const menus = { ...(this.ui().menus ?? {}) };
    if (pref) menus[id] = pref;
    else delete menus[id];
    this.update({ menus });
  }
}

/** Saved columns in their saved order, new columns appended, unknown ones dropped. */
export function mergeColumns(saved: ColumnPref[] | undefined, defaults: ColumnPref[]): ColumnPref[] {
  if (!saved?.length) return defaults.map((c) => ({ ...c }));
  const known = new Map(defaults.map((c) => [c.id, c]));
  const out = saved.filter((c) => known.has(c.id)).map((c) => ({ ...c }));
  for (const d of defaults) if (!out.some((c) => c.id === d.id)) out.push({ ...d });
  return out;
}
