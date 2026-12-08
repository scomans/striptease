// "Interface" part of the settings (PLAN Phase 8 / 4.10): which header tabs show, small
// toggles (idle Updates/Changes tabs, overwrite warning), keyboard shortcuts and the
// layout of the mod list's context menu. Everything is saved right away.
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import type { MenuPref } from '../../shared/app-api';
import { MORE, type MenuCatalog } from './context-menu';
import { MENU_CATALOGS } from './menu-catalogs';
import { Prefs } from './prefs';
import { SHORTCUTS, Shortcuts, comboOf } from './shortcuts';
import { PAGES } from './workspace';

const MENUS: MenuCatalog[] = MENU_CATALOGS;
/** Tabs that cannot be hidden (the app needs them to be reachable). */
const ALWAYS = new Set(['overview', 'mods']);

@Component({
  selector: 'st-interface-settings',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section>
      <h2>Interface</h2>
      <div class="field">
        <span class="label">Tabs</span>
        <div class="tabs">
          @for (p of pages; track p.id) {
            <label [class.muted]="always.has(p.id)">
              <input
                type="checkbox"
                [checked]="!prefs.hiddenTabs().has(p.id)"
                [disabled]="always.has(p.id)"
                (change)="prefs.setTabHidden(p.id, !$any($event.target).checked)"
              />
              {{ p.label }}
            </label>
          }
        </div>
        <span class="muted hint">Hidden tabs keep working: links from other pages still open them.</span>
      </div>
      <div class="field">
        <span class="label">Small things</span>
        <label>
          <input
            type="checkbox"
            [checked]="prefs.hideIdleUpdates()"
            (change)="prefs.update({ hideIdleUpdates: $any($event.target).checked })"
          />
          Hide the Updates tab while no update is known
        </label>
        <label>
          <input
            type="checkbox"
            [checked]="prefs.hideIdleChanges()"
            (change)="prefs.update({ hideIdleChanges: $any($event.target).checked })"
          />
          Hide the Changes tab while no change set waits
        </label>
        <label>
          <input
            type="checkbox"
            [checked]="prefs.overwriteWarning()"
            (change)="prefs.update({ overwriteWarning: $any($event.target).checked })"
          />
          Warn when the overwrite folder is not empty
        </label>
        <div>
          <button class="st-button" (click)="prefs.update({ modColumns: undefined })">Reset the mod list columns</button>
        </div>
      </div>
    </section>

    <section>
      <h2>Keyboard shortcuts</h2>
      <table class="keys">
        <tbody>
          @for (s of shortcuts; track s.id) {
            @let combo = keys.key(s.id);
            <tr>
              <td>{{ s.label }}</td>
              <td class="muted">{{ s.scope }}</td>
              <td>
                <button
                  class="st-button key"
                  [class.primary]="recording() === s.id"
                  [title]="'Click, then press the new key combination (Esc cancels)'"
                  (click)="recording.set(recording() === s.id ? '' : s.id)"
                  (keydown)="record($event, s.id)"
                >
                  {{ recording() === s.id ? 'Press keys…' : combo || '—' }}
                </button>
              </td>
              <td>
                @if (combo !== s.default) {
                  <button class="st-button ghost" [title]="'Back to ' + s.default" (click)="keys.set(s.id, null)">Reset</button>
                }
                @if (keys.clashes(s.id, combo).length) {
                  <span class="warn" [title]="'Also used by: ' + keys.clashes(s.id, combo).join(', ')">clash</span>
                }
              </td>
            </tr>
          }
        </tbody>
      </table>
    </section>

    <section>
      <h2>Context menus</h2>
      <div class="field">
        <span class="label">Menu</span>
        <select class="st-select" [value]="menuId()" (change)="menuId.set($any($event.target).value)">
          @for (m of menus; track m.id) {
            <option [value]="m.id">{{ m.label }}</option>
          }
        </select>
        <span class="muted hint"
          >Reorder entries, put them into submenus, or move them under "{{ more }}" to hide them. Nothing is removed. Entries that do not
          apply to the clicked row are left out as before.</span
        >
      </div>
      <datalist id="st-menu-subs">
        <option [value]="more"></option>
        @for (n of submenus(); track n) {
          <option [value]="n"></option>
        }
      </datalist>
      <table class="menu-edit">
        <tbody>
          @for (e of layout(); track e.id; let i = $index; let last = $last) {
            <tr>
              <td class="order">
                <button class="st-button ghost" [disabled]="i === 0" title="Up" (click)="move(i, -1)">▲</button>
                <button class="st-button ghost" [disabled]="last" title="Down" (click)="move(i, 1)">▼</button>
              </td>
              <td [class.muted]="e.place === more">{{ e.label }}</td>
              <td>
                <input
                  class="st-input place"
                  list="st-menu-subs"
                  placeholder="top level"
                  [value]="e.place"
                  (change)="place(e.id, $any($event.target).value)"
                />
              </td>
            </tr>
          }
        </tbody>
      </table>
      <button class="st-button" [disabled]="!prefs.menu(menuId())" (click)="prefs.setMenu(menuId(), null)">Reset this menu</button>
    </section>
  `,
  styles: `
    section {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
    }
    h2 {
      margin: var(--st-space-3) 0 0;
      font-size: var(--st-font-size-large);
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .label {
      font-weight: 600;
    }
    .hint {
      font-size: var(--st-font-size-small);
    }
    .tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 4px var(--st-space-3);
    }
    label {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    table {
      border-collapse: collapse;
    }
    td {
      padding: 1px var(--st-space-2) 1px 0;
    }
    .key {
      min-width: 140px;
      font-family: var(--st-font-mono, monospace);
    }
    .warn {
      color: var(--st-color-warning);
      font-size: var(--st-font-size-small);
    }
    .order {
      white-space: nowrap;
    }
    .order .st-button {
      padding: 0 4px;
    }
    .place {
      width: 160px;
    }
  `,
})
export class InterfaceSettings {
  readonly prefs = inject(Prefs);
  readonly keys = inject(Shortcuts);
  readonly pages = PAGES;
  readonly always = ALWAYS;
  readonly shortcuts = SHORTCUTS;
  readonly menus = MENUS;
  readonly more = MORE;
  readonly recording = signal('');
  readonly menuId = signal(MENUS[0]!.id);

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
