// Application settings. For now only appearance: theme and accent color. Changes apply
// immediately and are saved right away, so the dialog has no Save button.
import { DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { Themes } from './services';

const ACCENTS: { color: string; name: string }[] = [
  { color: '#3f7fd0', name: 'Blue' },
  { color: '#2a9d8f', name: 'Teal' },
  { color: '#4f9a52', name: 'Green' },
  { color: '#c08a2e', name: 'Amber' },
  { color: '#c25b3a', name: 'Rust' },
  { color: '#8a63d2', name: 'Violet' },
  { color: '#6b7685', name: 'Slate' },
];

@Component({
  selector: 'st-settings-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog" role="dialog" aria-label="Settings">
      <h1>Settings</h1>

      <section>
        <h2>Appearance</h2>
        <div class="field">
          <span class="label">Theme</span>
          <div class="themes" role="radiogroup" aria-label="Theme">
            @for (t of themes.available(); track t.id) {
              <button
                class="theme"
                role="radio"
                [attr.aria-checked]="t.id === themes.current()"
                [class.active]="t.id === themes.current()"
                (click)="themes.select(t.id)"
              >
                <strong>{{ t.name }}</strong>
                <span class="muted">{{ t.base === 'light' ? 'light' : 'dark' }}{{ t.author ? ' · ' + t.author : '' }}</span>
              </button>
            }
          </div>
        </div>

        <div class="field">
          <span class="label">Accent color</span>
          <div class="accents" role="radiogroup" aria-label="Accent color">
            <button
              class="swatch default"
              role="radio"
              title="Theme default"
              [attr.aria-checked]="!themes.accent()"
              [class.active]="!themes.accent()"
              (click)="themes.setAccent(null)"
            >
              Theme
            </button>
            @for (a of accents; track a.color) {
              <button
                class="swatch"
                role="radio"
                [title]="a.name"
                [attr.aria-label]="a.name"
                [attr.aria-checked]="themes.accent() === a.color"
                [class.active]="themes.accent() === a.color"
                [style.background]="a.color"
                (click)="themes.setAccent(a.color)"
              ></button>
            }
            <label class="custom" title="Custom color">
              <input type="color" [value]="themes.accent() ?? '#3f7fd0'" (change)="themes.setAccent($any($event.target).value)" />
              <span class="muted">Custom</span>
            </label>
          </div>
          <span class="muted hint">Some themes (High contrast) set their own selection and focus colors.</span>
        </div>
      </section>

      <div class="buttons">
        <button class="st-button primary" (click)="ref.close()">Close</button>
      </div>
    </div>
  `,
  styles: `
    h1 {
      font-size: var(--st-font-size-large);
    }
    section {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-3);
    }
    h2 {
      padding-bottom: var(--st-space-1);
      border-bottom: 1px solid var(--st-color-border);
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
      text-transform: uppercase;
      letter-spacing: 0.06em;
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
    }
    .label {
      font-weight: 600;
    }
    .hint {
      font-size: var(--st-font-size-small);
    }
    .themes {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
      gap: var(--st-space-2);
    }
    .theme {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 2px;
      padding: var(--st-space-2) var(--st-space-3);
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      background: var(--st-color-surface-2);
      color: var(--st-color-fg);
      font: inherit;
      text-align: left;
      cursor: pointer;
    }
    .theme .muted {
      font-size: var(--st-font-size-small);
    }
    .theme:hover {
      border-color: var(--st-color-fg-muted);
    }
    .theme.active {
      border-color: var(--st-color-accent);
      background: var(--st-color-selection);
    }
    .accents {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--st-space-2);
    }
    .swatch {
      width: 28px;
      height: 28px;
      padding: 0;
      border: 2px solid transparent;
      border-radius: 50%;
      outline: 1px solid var(--st-color-border);
      cursor: pointer;
    }
    .swatch.active {
      border-color: var(--st-color-bg);
      outline: 2px solid var(--st-color-fg);
    }
    .swatch.default {
      width: auto;
      padding: 0 var(--st-space-2);
      border-radius: 14px;
      background: var(--st-color-surface-2);
      color: var(--st-color-fg);
      font: inherit;
      font-size: var(--st-font-size-small);
    }
    .custom {
      display: inline-flex;
      align-items: center;
      gap: var(--st-space-1);
      cursor: pointer;
    }
    .custom input {
      width: 28px;
      height: 28px;
      padding: 0;
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      background: none;
      cursor: pointer;
    }
    .buttons {
      display: flex;
      justify-content: flex-end;
    }
  `,
})
export class SettingsDialog {
  readonly ref = inject<DialogRef<void>>(DialogRef);
  readonly themes = inject(Themes);
  readonly accents = ACCENTS;
}
