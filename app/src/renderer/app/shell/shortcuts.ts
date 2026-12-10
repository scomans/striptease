// Keyboard shortcuts (PLAN 4.10 "Keyboard shortcuts"): one registry of actions with default
// keys that the user can change in the settings (stored in the UI preferences). Pages
// ask `matches(action, event)` instead of comparing keys themselves, so a rebinding
// applies everywhere.
import { DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, Injectable, computed, inject } from '@angular/core';

import { Prefs } from './prefs';

export interface ShortcutDef {
  id: string;
  label: string;
  /** Where it works. */
  scope: 'Everywhere' | 'Mod list' | 'Lists';
  default: string;
}

export const SHORTCUTS: ShortcutDef[] = [
  { id: 'help', label: 'Show the keyboard shortcuts', scope: 'Everywhere', default: 'F1' },
  { id: 'filter', label: 'Focus the filter field of the page', scope: 'Everywhere', default: 'Ctrl+F' },
  { id: 'terminal', label: 'Show or hide the terminal panel', scope: 'Everywhere', default: 'Ctrl+`' },
  { id: 'refresh', label: 'Reload the instance from disk', scope: 'Everywhere', default: 'F5' },
  { id: 'tab.prev', label: 'Previous tab', scope: 'Everywhere', default: 'Ctrl+PageUp' },
  { id: 'tab.next', label: 'Next tab', scope: 'Everywhere', default: 'Ctrl+PageDown' },
  { id: 'jump', label: 'Jump to mod', scope: 'Mod list', default: 'Ctrl+G' },
  { id: 'group', label: 'Group the selected mods', scope: 'Mod list', default: 'Ctrl+Shift+G' },
  { id: 'focus', label: 'Focus mode on the selection', scope: 'Mod list', default: 'Ctrl+Shift+Space' },
  { id: 'info', label: 'Mod information of the selection', scope: 'Mod list', default: 'Ctrl+I' },
  { id: 'pin', label: 'Pin or unpin the selection', scope: 'Mod list', default: 'Ctrl+P' },
  { id: 'toggle', label: 'Enable or disable the selection', scope: 'Lists', default: 'Space' },
  { id: 'rename', label: 'Rename', scope: 'Lists', default: 'F2' },
  { id: 'remove', label: 'Remove the selection', scope: 'Lists', default: 'Delete' },
];

const KEY_NAMES: Record<string, string> = {
  ' ': 'Space',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Escape: 'Esc',
};

/** `Ctrl+Shift+G` style name of a key event (`''` for lone modifier keys). */
export function comboOf(e: KeyboardEvent): string {
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return '';
  let key = e.code === 'Space' ? 'Space' : (KEY_NAMES[e.key] ?? e.key);
  if (key.length === 1) key = key.toUpperCase();
  // Shift changes the character of some keys (Ctrl+Shift+1 → "!"); use the physical key.
  if (e.shiftKey && /^Digit\d$/.test(e.code)) key = e.code.slice(5);
  if (e.code === 'Backquote') key = '`';
  const mods = [e.ctrlKey || e.metaKey ? 'Ctrl' : '', e.altKey ? 'Alt' : '', e.shiftKey ? 'Shift' : ''].filter(Boolean);
  return [...mods, key].join('+');
}

/** True when the event comes from a text field (shortcuts without Ctrl/Alt do not apply there). */
export function inTextField(e: Event): boolean {
  const t = e.target as HTMLElement | null;
  return (
    !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable || !!t.closest?.('.xterm'))
  );
}

@Injectable({ providedIn: 'root' })
export class Shortcuts {
  private readonly prefs = inject(Prefs);

  /** Action id → combination in effect. */
  readonly keys = computed(() => {
    const custom = this.prefs.ui().shortcuts ?? {};
    return new Map(SHORTCUTS.map((s) => [s.id, custom[s.id] ?? s.default]));
  });

  key(id: string): string {
    return this.keys().get(id) ?? '';
  }

  /** Whether the event triggers the action. Plain keys do not fire in text fields. */
  matches(id: string, e: KeyboardEvent): boolean {
    const combo = this.key(id);
    if (!combo) return false;
    if (comboOf(e).toLowerCase() !== combo.toLowerCase()) return false;
    return !inTextField(e) || /^(Ctrl|Alt)\+|^F\d+$/.test(combo);
  }

  set(id: string, combo: string | null): void {
    const custom = { ...(this.prefs.ui().shortcuts ?? {}) };
    const def = SHORTCUTS.find((s) => s.id === id)?.default;
    if (combo === null || combo === def) delete custom[id];
    else custom[id] = combo;
    this.prefs.update({ shortcuts: custom });
  }

  /** Other actions using the same combination. */
  clashes(id: string, combo: string): string[] {
    if (!combo) return [];
    return SHORTCUTS.filter((s) => s.id !== id && this.key(s.id).toLowerCase() === combo.toLowerCase()).map((s) => s.label);
  }
}

/** F1: the shortcuts in effect (changed in the settings). */
@Component({
  selector: 'st-shortcuts-help',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog help" role="dialog" aria-label="Keyboard shortcuts">
      <h1>Keyboard shortcuts</h1>
      <table>
        <tbody>
          @for (s of list; track s.id) {
            <tr>
              <td class="combo">
                @for (k of parts(keys.key(s.id)); track $index; let first = $first) {
                  @if (!first) {
                    <span class="plus">+</span>
                  }
                  <kbd>{{ k }}</kbd>
                } @empty {
                  <span class="muted">—</span>
                }
              </td>
              <td>{{ s.label }}</td>
              <td class="muted">{{ s.scope }}</td>
            </tr>
          }
          <tr>
            <td class="combo"><kbd>Shift</kbd><span class="plus">+</span><kbd>Wheel</kbd></td>
            <td>Scroll the mod list sideways</td>
            <td class="muted">Mod list</td>
          </tr>
          <tr>
            <td class="combo"><kbd>Middle click</kbd></td>
            <td>Pin or unpin a mod</td>
            <td class="muted">Mod list</td>
          </tr>
        </tbody>
      </table>
      <p class="muted">Change them under Settings → Shortcuts.</p>
      <div class="buttons"><button class="st-button primary" (click)="ref.close()">Close</button></div>
    </div>
  `,
  styles: `
    .help {
      width: min(560px, 92vw);
    }
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    td {
      padding: 2px var(--st-space-3) 2px 0;
    }
    table {
      border-collapse: collapse;
    }
    .combo {
      white-space: nowrap;
    }
    /* Key caps: raised border at the bottom like a keyboard key. */
    kbd {
      display: inline-block;
      min-width: 1.6em;
      padding: 1px 6px;
      border: 1px solid var(--st-color-border);
      border-bottom-width: 3px;
      border-radius: 5px;
      background: var(--st-color-surface-2, var(--st-color-row-alt));
      color: var(--st-color-fg);
      font: inherit;
      font-size: var(--st-font-size-small);
      font-weight: 600;
      line-height: 1.5;
      text-align: center;
    }
    .plus {
      margin: 0 3px;
      color: var(--st-color-fg-muted);
    }
    .buttons {
      display: flex;
      justify-content: flex-end;
    }
  `,
})
export class ShortcutsHelp {
  readonly ref = inject(DialogRef);
  readonly keys = inject(Shortcuts);
  readonly list = SHORTCUTS;

  /** `Ctrl+Shift+G` → keys; a lone `+` key stays one key. */
  parts(combo: string): string[] {
    if (!combo) return [];
    return combo.split(/\+(?!$)/).map((k) => k || '+');
  }
}
