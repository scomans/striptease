// Context menus with a user-defined layout (PLAN 4.10 "Custom context menus"). A menu is
// a list of entries with stable ids; the user can reorder them, put them into named
// submenus, or hide them. Hidden entries are not removed: they move into a "More"
// submenu at the end. Separators between entries come from `group` changes.
import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';

import type { MenuPref } from '../../../../shared/app-api';
import { MenuAt } from './menu-at';
import { Prefs } from '../prefs';

export interface MenuEntry {
  id: string;
  label: string;
  /** Entries of a menu are separated by a line where the group changes. */
  group?: string;
  kbd?: string;
  title?: string;
  disabled?: boolean;
  danger?: boolean;
  /** AI CLI task: the AI CLI's mark before the label. */
  ai?: boolean;
  /** Left out entirely (does not apply to the clicked row). */
  hidden?: boolean;
  run?: () => void;
  /** Built-in submenu (e.g. the list of profiles). */
  children?: MenuEntry[];
}

/** Catalog entry of a configurable menu (for the settings editor). */
export interface MenuCatalog {
  id: string;
  label: string;
  entries: { id: string; label: string; group?: string }[];
}

export const MORE = 'More';

interface Node {
  entry?: MenuEntry;
  /** Submenu: name and items. */
  sub?: { name: string; items: Node[] };
  sepBefore?: boolean;
}

/** Applies a layout: order, submenus, hidden entries under "More". */
export function layoutMenu(entries: MenuEntry[], pref: MenuPref | undefined): Node[] {
  const visible = entries.filter((e) => !e.hidden);
  const rank = new Map((pref?.order ?? []).map((id, i) => [id, i]));
  const ordered = pref
    ? [...visible].sort((a, b) => (rank.get(a.id) ?? 1e6 + entries.indexOf(a)) - (rank.get(b.id) ?? 1e6 + entries.indexOf(b)))
    : visible;
  const top: Node[] = [];
  const subs = new Map<string, Node[]>();
  let lastGroup: string | undefined;
  for (const e of ordered) {
    const place = pref?.placement[e.id] ?? '';
    if (place) {
      if (!subs.has(place)) {
        const items: Node[] = [];
        subs.set(place, items);
        if (place !== MORE) top.push({ sub: { name: place, items } });
      }
      subs.get(place)!.push({ entry: e });
      continue;
    }
    top.push({ entry: e, sepBefore: lastGroup !== undefined && e.group !== lastGroup });
    lastGroup = e.group;
  }
  const more = subs.get(MORE);
  if (more?.length) top.push({ sub: { name: MORE, items: more }, sepBefore: true });
  return top;
}

/** The menu rendered at a point; closes itself on outside clicks and after an action. */
@Component({
  selector: 'st-context-menu',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MenuAt],
  templateUrl: './context-menu.html',
  styleUrl: './context-menu.css',
})
export class ContextMenu {
  private readonly prefs = inject(Prefs);
  /** Id of the menu layout in the preferences. */
  readonly menuId = input.required<string>();
  readonly entries = input.required<MenuEntry[]>();
  readonly at = input.required<{ x: number; y: number }>();
  readonly closed = output<void>();
  readonly open = signal('');
  /** Viewport position of the open submenu (null sides are unset). */
  readonly subPos = signal<{ left: number | null; right: number | null; top: number | null; bottom: number | null }>({
    left: null,
    right: null,
    top: null,
    bottom: null,
  });

  /** Opens a submenu next to its row; flips left or up when it would leave the window. */
  openSub(name: string, e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const roomRight = window.innerWidth - r.right > 260;
    const roomBelow = window.innerHeight - r.top > window.innerHeight * 0.5;
    this.subPos.set({
      left: roomRight ? r.right - 2 : null,
      right: roomRight ? null : window.innerWidth - r.left - 2,
      top: roomBelow ? r.top - 5 : null,
      bottom: roomBelow ? null : window.innerHeight - r.bottom - 5,
    });
    this.open.set(name);
  }
  readonly nodes = computed(() => layoutMenu(this.entries(), this.prefs.ui().menus?.[this.menuId()]));

  run(e: MenuEntry) {
    if (e.disabled) return;
    this.closed.emit();
    e.run?.();
  }
}
