// Context menus with a user-defined layout (PLAN 4.10 "Custom context menus"). A menu is
// a list of entries with stable ids; the user can reorder them, put them into named
// submenus, or hide them. Hidden entries are not removed: they move into a "More"
// submenu at the end. Separators between entries come from `group` changes.
import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';

import type { MenuPref } from '../../../shared/app-api';
import { MenuAt } from './menu-at';
import { Prefs } from './prefs';

export interface MenuEntry {
  id: string;
  label: string;
  /** Entries of a menu are separated by a line where the group changes. */
  group?: string;
  kbd?: string;
  title?: string;
  disabled?: boolean;
  danger?: boolean;
  /** Claude Code task: the Claude mark before the label. */
  claude?: boolean;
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
  template: `
    <div class="menu-backdrop" (mousedown)="closed.emit()" (contextmenu)="$event.preventDefault(); closed.emit()"></div>
    <div class="menu" role="menu" [stMenuAt]="at()">
      @for (n of nodes(); track $index) {
        @if (n.sepBefore) {
          <hr />
        }
        @if (n.entry; as e) {
          @if (e.children) {
            <div class="sub" (mouseenter)="openSub('#' + e.id, $event)">
              <button role="menuitem" aria-haspopup="menu" [disabled]="e.disabled">{{ e.label }} <span class="arrow">▸</span></button>
              @if (open() === '#' + e.id) {
                <div
                  class="menu submenu"
                  role="menu"
                  [style.left.px]="subPos().left"
                  [style.right.px]="subPos().right"
                  [style.top.px]="subPos().top"
                  [style.bottom.px]="subPos().bottom"
                >
                  @for (c of e.children; track c.id) {
                    <button role="menuitem" [disabled]="c.disabled" [title]="c.title ?? ''" (click)="run(c)">{{ c.label }}</button>
                  } @empty {
                    <div class="menu-head muted">Nothing here</div>
                  }
                </div>
              }
            </div>
          } @else {
            <button
              role="menuitem"
              [class.danger]="e.danger"
              [class.st-claude]="e.claude"
              [disabled]="e.disabled"
              [title]="e.title ?? ''"
              (mouseenter)="open.set('')"
              (click)="run(e)"
            >
              {{ e.label }}
              @if (e.kbd) {
                <kbd>{{ e.kbd }}</kbd>
              }
            </button>
          }
        } @else if (n.sub; as s) {
          <div class="sub" (mouseenter)="openSub(s.name, $event)">
            <button role="menuitem" aria-haspopup="menu">{{ s.name }} <span class="arrow">▸</span></button>
            @if (open() === s.name) {
              <div
                class="menu submenu"
                role="menu"
                [style.left.px]="subPos().left"
                [style.right.px]="subPos().right"
                [style.top.px]="subPos().top"
                [style.bottom.px]="subPos().bottom"
              >
                @for (c of s.items; track $index) {
                  @if (c.entry; as e) {
                    <button
                      role="menuitem"
                      [class.danger]="e.danger"
                      [class.st-claude]="e.claude"
                      [disabled]="e.disabled"
                      [title]="e.title ?? ''"
                      (click)="run(e)"
                    >
                      {{ e.label }}
                      @if (e.kbd) {
                        <kbd>{{ e.kbd }}</kbd>
                      }
                    </button>
                  }
                }
              </div>
            }
          </div>
        }
      }
    </div>
  `,
  styles: `
    .menu-backdrop {
      position: fixed;
      inset: 0;
      z-index: 50;
    }
    .menu {
      position: fixed;
      z-index: 51;
      display: flex;
      flex-direction: column;
      min-width: 220px;
      padding: 4px 0;
      overflow: auto;
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      background: var(--st-color-surface);
      box-shadow: 0 8px 24px rgb(0 0 0 / 0.4);
    }
    .sub {
      position: relative;
    }
    /* Fixed, so the scrolling parent menu does not clip it; placed by openSub(). */
    .submenu {
      max-height: 70vh;
      z-index: 52;
    }
    button {
      display: flex;
      align-items: center;
      gap: var(--st-space-3);
      width: 100%;
      padding: 4px var(--st-space-3);
      border: none;
      background: transparent;
      color: var(--st-color-fg);
      font: inherit;
      text-align: left;
      white-space: nowrap;
      cursor: pointer;
    }
    button:hover:not(:disabled),
    button:focus-visible {
      background: var(--st-color-row-hover);
    }
    button:disabled {
      color: var(--st-color-fg-disabled);
      cursor: default;
    }
    button.danger:not(:disabled) {
      color: var(--st-color-danger);
    }
    button.st-claude {
      gap: var(--st-space-2);
    }
    button.st-claude::before {
      margin-right: 0;
    }
    button.st-claude:disabled::before {
      opacity: 0.45;
    }
    kbd,
    .arrow {
      margin-left: auto;
      color: var(--st-color-fg-muted);
      font: inherit;
      font-size: var(--st-font-size-small);
    }
    hr {
      width: 100%;
      margin: 4px 0;
      border: none;
      border-top: 1px solid var(--st-color-border);
    }
    .menu-head {
      padding: 4px var(--st-space-3);
      font-size: var(--st-font-size-small);
    }
  `,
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
