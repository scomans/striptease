// "Interface" part of the settings (PLAN Phase 8 / 4.10): which header tabs show, small
// toggles (idle Updates/Changes tabs, overwrite warning), the app update check, keyboard shortcuts and the
// layout of the mod list's context menu. Everything is saved right away.
import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';

import type { MenuPref } from '../../../../shared/app-api';
import { AppUpdate, type CheckResult } from '../../shell/app-update';
import { MORE, type MenuCatalog } from '../../shell/context-menu/context-menu';
import { MENU_CATALOGS } from '../../shell/context-menu/menu-catalogs';
import { Prefs } from '../../shell/prefs';
import { SHORTCUTS, Shortcuts, comboOf } from '../../shell/shortcuts/shortcuts';
import { PAGES } from '../../shell/workspace';

const MENUS: MenuCatalog[] = MENU_CATALOGS;
/** Tabs that cannot be hidden (the app needs them to be reachable). */
const ALWAYS = new Set(['overview', 'mods']);

@Component({
  selector: 'st-interface-settings',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './interface-settings.html',
  styleUrl: './interface-settings.css',
})
export class InterfaceSettings {
  /** Which part to show (the settings dialog has one tab per part). */
  readonly part = input.required<'interface' | 'shortcuts' | 'menus'>();
  readonly prefs = inject(Prefs);
  readonly updates = inject(AppUpdate);
  readonly keys = inject(Shortcuts);
  readonly pages = PAGES;
  readonly always = ALWAYS;
  readonly shortcuts = SHORTCUTS;
  readonly menus = MENUS;
  readonly more = MORE;
  readonly recording = signal('');
  readonly menuId = signal(MENUS[0]!.id);
  readonly checking = signal(false);
  readonly checkResult = signal<CheckResult | null>(null);
  readonly checkText: Record<CheckResult, string> = {
    available: 'A new version is available (see the bar at the top).',
    latest: 'This is the latest version.',
    failed: 'The check failed (offline?).',
  };

  async checkNow() {
    this.checking.set(true);
    this.checkResult.set(await this.updates.check());
    this.checking.set(false);
  }

  /** Entries of the chosen menu in their order with their placement. */
  readonly layout = computed(() => {
    const cat = MENUS.find((m) => m.id === this.menuId())!;
    const pref = this.prefs.menu(cat.id);
    const rank = new Map((pref?.order ?? []).map((id, i) => [id, i]));
    return [...cat.entries]
      .map((e, i) => ({ ...e, i }))
      .sort((a, b) => (rank.get(a.id) ?? 1e6 + a.i) - (rank.get(b.id) ?? 1e6 + b.i))
      .map((e) => ({ id: e.id, label: e.label, place: pref?.placement[e.id] ?? '' }));
  });
  readonly submenus = computed(() => [...new Set(this.layout().map((e) => e.place))].filter((p) => p && p !== MORE));

  record(e: KeyboardEvent, id: string) {
    if (this.recording() !== id) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') {
      this.recording.set('');
      return;
    }
    const combo = comboOf(e);
    if (!combo) return;
    this.keys.set(id, combo);
    this.recording.set('');
  }

  private save(order: string[], placement: Record<string, string>) {
    const pref: MenuPref = { order, placement };
    this.prefs.setMenu(this.menuId(), pref);
  }

  private current(): { order: string[]; placement: Record<string, string> } {
    const l = this.layout();
    return { order: l.map((e) => e.id), placement: Object.fromEntries(l.filter((e) => e.place).map((e) => [e.id, e.place])) };
  }

  move(i: number, dir: -1 | 1) {
    const { order, placement } = this.current();
    const j = i + dir;
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j]!, order[i]!];
    this.save(order, placement);
  }

  place(id: string, value: string) {
    const { order, placement } = this.current();
    const v = value.trim();
    if (v) placement[id] = v;
    else delete placement[id];
    this.save(order, placement);
  }
}
