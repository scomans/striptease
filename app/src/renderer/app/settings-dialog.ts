// Application settings: appearance (theme, accent color) and Nexus Mods (API key,
// account, rate limits, downloads, nxm:// handler). Changes apply immediately and are
// saved right away, so the dialog has no Save button.
import { DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import { Nexus } from './nexus-service';
import { Themes, Trpc } from './services';

const API_KEY_PAGE = 'https://www.nexusmods.com/settings/api-keys';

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

      <section>
        <h2>Nexus Mods</h2>
        @let st = nexus.status();
        <div class="field">
          <span class="label">Account</span>
          @if (st?.account; as a) {
            <span>
              {{ a.name }}
              <span class="tag" [class.premium]="a.isPremium">{{ a.isPremium ? 'Premium' : a.isSupporter ? 'Supporter' : 'Free' }}</span>
            </span>
            @if (!a.isPremium) {
              <span class="muted hint"
                >Free accounts download through the website: click "Mod Manager Download" on a file page (needs the nxm:// handler below).
                Updates and re-downloads wait for that click.</span
              >
            }
          } @else if (st?.hasKey) {
            <span class="muted">Key stored{{ st.accountError ? ' · ' + st.accountError : ' · checking…' }}</span>
          } @else {
            <span class="muted">Not connected.</span>
          }
          @if (st?.accountError && st?.account) {
            <span class="error hint">{{ st.accountError }}</span>
          }
        </div>
        <div class="field">
          <span class="label">Personal API key</span>
          <div class="row">
            <input
              class="st-input grow"
              type="password"
              autocomplete="off"
              spellcheck="false"
              [placeholder]="st?.hasKey ? 'Replace the stored key' : 'Paste your personal API key'"
              [value]="keyInput()"
              (input)="keyInput.set($any($event.target).value)"
              (keydown.enter)="saveKey()"
            />
            <button class="st-button primary" [disabled]="!keyInput().trim() || busy()" (click)="saveKey()">Save</button>
            @if (st?.hasKey) {
              <button class="st-button" [disabled]="busy()" (click)="clearKey()">Remove</button>
            }
          </div>
          @if (keyError()) {
            <span class="error hint">{{ keyError() }}</span>
          }
          <span class="muted hint">
            Checked with Nexus, then kept in the system keyring ({{
              st?.keystore === 'memory' ? 'memory only in this setup' : 'never in a file'
            }}).
            <a href="#" (click)="$event.preventDefault(); openKeyPage()">Get your key on nexusmods.com</a>
          </span>
        </div>
        @if (st?.rate; as r) {
          <div class="field">
            <span class="label">Rate limits</span>
            <span class="muted">
              @if (r.dailyLimit !== null) {
                Daily {{ r.dailyRemaining }} / {{ r.dailyLimit }} · hourly {{ r.hourlyRemaining }} / {{ r.hourlyLimit }}
              } @else {
                Not known yet (shown after the first request).
              }
              · {{ r.requests }} requests since start
            </span>
            <span class="muted hint">Background checks always leave 20 requests for your own actions.</span>
          </div>
        }
        <div class="field">
          <span class="label">Downloads</span>
          <div class="row">
            <label class="muted"
              >At once
              <select class="st-input" (change)="setParallel($any($event.target).value)">
                @for (n of [1, 2, 3, 4]; track n) {
                  <option [value]="n" [selected]="n === nexus.options().parallel">{{ n }}</option>
                }
              </select>
            </label>
            <label class="muted grow"
              >Preferred server
              <input
                class="st-input"
                placeholder="Nexus default (e.g. Amsterdam)"
                [value]="nexus.options().cdn"
                (change)="setCdn($any($event.target).value)"
              />
            </label>
          </div>
        </div>
        <div class="field">
          <span class="label">nxm:// links ("Mod Manager Download")</span>
          @if (nexus.nxm(); as h) {
            <span class="muted">
              @if (h.isOurs) {
                This app opens Nexus download links.
              } @else if (h.current) {
                Opened by {{ h.current }}.
              } @else {
                No program opens them yet.
              }
            </span>
            <div class="row">
              @if (!h.isOurs) {
                <button class="st-button" (click)="nexus.registerNxm()">Open them with this app</button>
              } @else {
                <button class="st-button" (click)="nexus.unregisterNxm()">
                  {{ nexus.previousNxm() ? 'Give them back to ' + nexus.previousNxm() : 'Stop handling them' }}
                </button>
              }
            </div>
          } @else {
            <span class="muted">Not available on this system.</span>
          }
          <span class="muted hint"
            >Mod Organizer 2 can only handle them while it is not registered itself; the previous handler is restored on request.</span
          >
        </div>
        <span class="muted hint">Requests identify as {{ st?.userAgent }}.</span>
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
    .row {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .row label {
      display: flex;
      align-items: center;
      gap: var(--st-space-1);
    }
    .grow {
      flex: 1;
      min-width: 0;
    }
    .tag {
      margin-left: var(--st-space-1);
      padding: 0 6px;
      border-radius: 8px;
      background: var(--st-color-surface-2);
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .tag.premium {
      color: var(--st-color-warning);
    }
    .error {
      color: var(--st-color-danger);
    }
  `,
})
export class SettingsDialog {
  readonly ref = inject<DialogRef<void>>(DialogRef);
  readonly themes = inject(Themes);
  readonly nexus = inject(Nexus);
  private readonly trpc = inject(Trpc).client;
  readonly accents = ACCENTS;

  /** The key is only held here until it is saved; it is never shown again. */
  readonly keyInput = signal('');
  readonly keyError = signal('');
  readonly busy = signal(false);

  constructor() {
    this.nexus.start();
    void this.nexus.refresh();
    void this.nexus.refreshNxm();
  }

  async saveKey() {
    const key = this.keyInput().trim();
    if (!key || this.busy()) return;
    this.busy.set(true);
    this.keyError.set('');
    try {
      await this.nexus.setKey(key);
      this.keyInput.set('');
    } catch (e) {
      this.keyError.set(e instanceof Error ? e.message : String(e));
    } finally {
      this.busy.set(false);
    }
  }

  async clearKey() {
    this.busy.set(true);
    try {
      await this.nexus.clearKey();
    } finally {
      this.busy.set(false);
    }
  }

  setParallel(v: string) {
    void this.nexus.setOptions({ ...this.nexus.options(), parallel: Number(v) });
  }

  setCdn(v: string) {
    void this.nexus.setOptions({ ...this.nexus.options(), cdn: v });
  }

  openKeyPage() {
    void this.trpc.openExternal.mutate(API_KEY_PAGE);
  }
}
