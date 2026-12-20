// "Interface" part of the settings (PLAN Phase 8 / 4.10): which header tabs show, small
// toggles (idle Updates/Changes tabs, overwrite warning), the app update check, keyboard shortcuts and the
// layout of the mod list's context menu. Everything is saved right away.
import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';

import type { MenuPref } from '../../../shared/app-api';
import { AppUpdate, type CheckResult } from '../shell/app-update';
import { MORE, type MenuCatalog } from '../shell/context-menu';
import { MENU_CATALOGS } from '../shell/menu-catalogs';
import { Prefs } from '../shell/prefs';
import { SHORTCUTS, Shortcuts, comboOf } from '../shell/shortcuts';
import { PAGES } from '../shell/workspace';

const MENUS: MenuCatalog[] = MENU_CATALOGS;
/** Tabs that cannot be hidden (the app needs them to be reachable). */
const ALWAYS = new Set(['overview', 'mods']);

@Component({
  selector: 'st-interface-settings',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (part() === 'interface') {
      <section>
        <div class="field">
          <span class="label">Tabs</span>
          <div class="tab-grid">
            @for (p of pages; track p.id) {
              <label
                class="tab-tile"
                [class.on]="!prefs.hiddenTabs().has(p.id)"
                [class.fixed]="always.has(p.id)"
                [title]="always.has(p.id) ? 'Always shown' : ''"
              >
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
        <div class="field">
          <span class="label">App updates</span>
          @if (updates.applies()) {
            <label>
              <input
                type="checkbox"
                [checked]="updates.automatic() === true"
                (change)="updates.setAutomatic($any($event.target).checked)"
              />
              Look for a new version at every start
            </label>
            <div class="key-row">
              <button class="st-button" [disabled]="checking()" (click)="checkNow()">Check now</button>
              @if (checking()) {
                <span class="muted hint">Checking…</span>
              } @else if (checkResult(); as r) {
                <span class="muted hint">{{ checkText[r] }}</span>
              }
            </div>
            <span class="muted hint">Updates are only installed when you click "Update and restart".</span>
          } @else {
            <span class="muted hint">This build cannot update itself (development run or unpacked folder).</span>
          }
        </div>
      </section>
    }
    @if (part() === 'shortcuts') {
      <section>
        <table class="keys">
          <tbody>
            @for (s of shortcuts; track s.id) {
              @let combo = keys.key(s.id);
              <tr>
                <td class="nowrap">{{ s.label }}</td>
                <td class="muted nowrap">{{ s.scope }}</td>
                <td class="fill">
                  <div class="key-row">
                    <button
                      class="st-button key"
                      [class.primary]="recording() === s.id"
                      [title]="'Click, then press the new key combination (Esc cancels)'"
                      (click)="recording.set(recording() === s.id ? '' : s.id)"
                      (keydown)="record($event, s.id)"
                    >
                      {{ recording() === s.id ? 'Press keys…' : combo || '—' }}
                    </button>
                    @if (keys.clashes(s.id, combo).length) {
                      <span class="warn" [title]="'Also used by: ' + keys.clashes(s.id, combo).join(', ')">clash</span>
                    }
                    @if (combo !== s.default) {
                      <button class="st-button ghost" [title]="'Back to ' + s.default" (click)="keys.set(s.id, null)">Reset</button>
                    }
                  </div>
                </td>
              </tr>
            }
          </tbody>
        </table>
      </section>
    }
    @if (part() === 'menus') {
      <section>
        <nav class="menu-tabs" role="tablist" aria-label="Menu">
          @for (m of menus; track m.id) {
            <button
              role="tab"
              class="menu-tab"
              [class.active]="menuId() === m.id"
              [attr.aria-selected]="menuId() === m.id"
              (click)="menuId.set(m.id)"
            >
              {{ m.label }}
            </button>
          }
        </nav>
        <div class="field">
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
                <td class="label-cell" [class.muted]="e.place === more">{{ e.label }}</td>
                <td class="place-cell">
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
    }
  `,
  styles: `
    section {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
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
    .tab-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(130px, 1fr));
      gap: var(--st-space-2);
    }
    .tab-tile {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: 6px var(--st-space-2);
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      color: var(--st-color-fg-muted);
      cursor: pointer;
    }
    .tab-tile:hover {
      background: var(--st-color-row-hover);
    }
    .tab-tile.on {
      border-color: var(--st-color-accent);
      color: var(--st-color-fg);
      background: color-mix(in srgb, var(--st-color-accent) 10%, transparent);
    }
    .tab-tile.fixed {
      cursor: default;
      opacity: 0.75;
    }
    .menu-tabs {
      display: flex;
      gap: 2px;
      border-bottom: 1px solid var(--st-color-border);
    }
    .menu-tab {
      height: 30px;
      padding: 0 var(--st-space-3);
      border: none;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--st-color-fg-muted);
      font: inherit;
      cursor: pointer;
    }
    .menu-tab:hover {
      color: var(--st-color-fg);
    }
    .menu-tab.active {
      border-bottom-color: var(--st-color-accent);
      color: var(--st-color-fg);
    }
    .keys {
      width: 100%;
    }
    .nowrap {
      white-space: nowrap;
    }
    .fill {
      width: 100%;
    }
    .key-row {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .key-row .key {
      flex: 1;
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
      padding: 2px var(--st-space-4) 2px 0;
    }
    td:last-child {
      padding-right: 0;
    }
    .order {
      padding-right: var(--st-space-2);
    }
    .key {
      min-width: 140px;
      justify-content: flex-start;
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
    .menu-edit {
      width: 100%;
    }
    .menu-edit .label-cell {
      white-space: nowrap;
    }
    .menu-edit .place-cell {
      width: 100%;
    }
    .place {
      width: 100%;
      box-sizing: border-box;
    }
  `,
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
