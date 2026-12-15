// Application settings: appearance (theme, accent color), the interface (tabs, shortcuts,
// context menus; see InterfaceSettings), the goals of the open
// instance's setup (read by the AI CLI) and Nexus Mods (API key, account, rate limits,
// downloads, nxm:// handler). Changes apply immediately and are
// saved right away, so the dialog has no Save button.
import { DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';

import { InterfaceSettings } from './interface-settings';
import { Nexus } from '../downloads/nexus-service';
import { Backend, Themes, Trpc } from '../shell/services';
import { Workspace } from '../shell/workspace';

type SettingsTab = 'appearance' | 'interface' | 'shortcuts' | 'menus' | 'ai' | 'goals' | 'nexus';
const TABS: { id: SettingsTab; label: string }[] = [
  { id: 'appearance', label: 'Appearance' },
  { id: 'interface', label: 'Interface' },
  { id: 'shortcuts', label: 'Shortcuts' },
  { id: 'menus', label: 'Context menus' },
  { id: 'ai', label: 'AI assistant' },
  { id: 'goals', label: 'Goals' },
  { id: 'nexus', label: 'Nexus Mods' },
];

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
  imports: [InterfaceSettings],
  template: `
    <div class="st-dialog settings" role="dialog" aria-label="Settings">
      <h1>Settings</h1>
      <nav class="settings-tabs" role="tablist" aria-label="Settings">
        @for (t of tabs(); track t.id) {
          <button
            role="tab"
            class="settings-tab"
            [class.active]="tab() === t.id"
            [attr.aria-selected]="tab() === t.id"
            (click)="tab.set(t.id)"
          >
            {{ t.label }}
          </button>
        }
      </nav>

      <div class="content">
        @switch (tab()) {
          @case ('appearance') {
            <section>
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
          }
          @case ('interface') {
            <st-interface-settings part="interface" />
          }
          @case ('shortcuts') {
            <st-interface-settings part="shortcuts" />
          }
          @case ('menus') {
            <st-interface-settings part="menus" />
          }
          @case ('ai') {
            <section>
              <div class="field">
                <div class="row">
                  <span class="label grow">AI assistant</span>
                  <button class="st-button ghost" title="Look for installed CLIs again" (click)="ws.loadAgents()">Check again</button>
                </div>
                <span class="muted hint">The CLI that the terminal starts for every AI action. Only installed CLIs can be picked.</span>
              </div>
              <div class="agents" role="radiogroup" aria-label="AI assistant">
                @for (a of ws.agents()?.all ?? []; track a.id) {
                  @let selected = a.id === ws.agents()?.selected;
                  @if (a.found) {
                    <button
                      class="agent"
                      role="radio"
                      [attr.data-agent]="a.id"
                      [attr.aria-checked]="selected"
                      [class.active]="selected"
                      (click)="ws.setAgent(a.id)"
                    >
                      <span class="logo st-ai" aria-hidden="true"></span>
                      <span class="info">
                        <span class="name"
                          ><strong>{{ a.displayName }}</strong>
                          @if (selected) {
                            <span class="tag">In use</span>
                          }
                        </span>
                        <span class="muted small">{{ a.vendor }}</span>
                        <span class="mono path" [title]="a.path">{{ a.path }}</span>
                      </span>
                    </button>
                  } @else {
                    <div class="agent missing" [attr.data-agent]="a.id">
                      <span class="logo st-ai" aria-hidden="true"></span>
                      <span class="info">
                        <span class="name"
                          ><strong>{{ a.displayName }}</strong> <span class="tag muted-tag">Not installed</span></span
                        >
                        <span class="muted small">{{ a.vendor }}</span>
                        <button class="st-button link" (click)="openExternal(a.installUrl)">Installation guide ↗</button>
                      </span>
                    </div>
                  }
                } @empty {
                  <span class="muted">Looking for installed CLIs…</span>
                }
              </div>
              <ul class="how">
                <li>
                  <strong>Your own CLI.</strong> It runs in the terminal panel in the instance folder, with your login and your
                  subscription. The app never installs it, signs in or changes its own settings.
                </li>
                <li>
                  <strong>Project files.</strong> Before a start the app writes rules, ready-made tasks and the connection to its MCP server
                  into the instance folder. Files you edited there are left alone.
                </li>
                <li>
                  <strong>You decide.</strong> The AI changes nothing directly: it proposes change sets that you approve on the Changes
                  page, and every applied change set can be undone.
                </li>
              </ul>
            </section>
          }
          @case ('goals') {
            @if (ws.session(); as ses) {
              <section>
                <label class="goals">
                  <span class="muted hint"
                    >What should the mod setup of {{ ses.instanceDir }} be? Style, focus, what to avoid, hardware limits. The AI CLI follows
                    this when it suggests updates, installer options or an order.</span
                  >
                  <textarea
                    class="st-input"
                    rows="8"
                    placeholder="e.g. Lore-friendly Vanilla+, survival and immersion, no anime or sci-fi, 4K textures only for landscapes, keep it stable for a 300-hour playthrough"
                    [value]="goals()"
                    (input)="editGoals($any($event.target).value)"
                    (blur)="saveGoals()"
                  ></textarea>
                </label>
                <span class="muted hint">{{ goalsState() }}</span>
              </section>
            }
          }
          @case ('nexus') {
            <section>
              @let st = nexus.status();
              <div class="field">
                <span class="label">Account</span>
                @if (st?.account; as a) {
                  <span>
                    {{ a.name }}
                    <span class="tag" [class.premium]="a.isPremium">{{
                      a.isPremium ? 'Premium' : a.isSupporter ? 'Supporter' : 'Free'
                    }}</span>
                  </span>
                  @if (!a.isPremium) {
                    <span class="muted hint"
                      >Free accounts download through the website: click "Mod Manager Download" on a file page (needs the nxm:// handler
                      below). Updates and re-downloads wait for that click.</span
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
                <span class="muted hint">Requests to Nexus identify as {{ st?.userAgent }}.</span>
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
                  >Mod Organizer 2 can only handle them while it is not registered itself; the previous handler is restored on
                  request.</span
                >
              </div>
            </section>
          }
        }
      </div>

      <div class="buttons">
        <button class="st-button primary" (click)="ref.close()">Close</button>
      </div>
    </div>
  `,
  styles: `
    h1 {
      font-size: var(--st-font-size-large);
    }
    /* Fixed size, so switching tabs does not resize the dialog; only the content scrolls. */
    .settings {
      width: min(780px, 92vw);
      height: calc((100vh - var(--st-terminal-h, 0px)) * 0.85);
      overflow: hidden;
    }
    .settings-tabs {
      display: flex;
      flex: none;
      gap: 2px;
      border-bottom: 1px solid var(--st-color-border);
    }
    .settings-tab {
      height: 32px;
      padding: 0 var(--st-space-3);
      border: none;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--st-color-fg-muted);
      font: inherit;
      cursor: pointer;
    }
    .settings-tab:hover {
      color: var(--st-color-fg);
    }
    .settings-tab.active {
      border-bottom-color: var(--st-color-accent);
      color: var(--st-color-fg);
    }
    .content {
      flex: 1;
      min-height: 0;
      overflow: auto;
      padding-right: var(--st-space-2);
    }
    .goals {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
    }
    .goals textarea {
      min-height: 10em;
      resize: vertical;
      font: inherit;
    }
    section {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-3);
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
    .agents {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
      gap: var(--st-space-2);
    }
    .agent {
      display: flex;
      align-items: flex-start;
      gap: var(--st-space-3);
      min-width: 0;
      padding: var(--st-space-3);
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      background: var(--st-color-surface-2);
      color: var(--st-color-fg);
      font: inherit;
      text-align: left;
    }
    button.agent {
      cursor: pointer;
    }
    button.agent:hover {
      border-color: var(--st-color-fg-muted);
    }
    .agent.active {
      border-color: var(--st-color-accent);
      background: var(--st-color-selection);
      box-shadow: inset 0 0 0 1px var(--st-color-accent);
    }
    .agent.missing {
      border-style: dashed;
      background: transparent;
    }
    .agent.missing .logo {
      opacity: 0.5;
    }
    .agent .logo {
      font-size: 32px;
      line-height: 1;
    }
    .agent .logo::before {
      margin: 0;
      vertical-align: top;
    }
    .agent .info {
      display: flex;
      flex: 1;
      flex-direction: column;
      align-items: flex-start;
      gap: 2px;
      min-width: 0;
    }
    .agent .name {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .agent .path {
      max-width: 100%;
      overflow: hidden;
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .agent .tag {
      padding: 0 var(--st-space-2);
      border-radius: 8px;
      background: var(--st-color-accent);
      color: var(--st-color-accent-fg);
      font-size: var(--st-font-size-small);
    }
    .agent .muted-tag {
      background: var(--st-color-surface);
      color: var(--st-color-fg-muted);
    }
    .agent .link {
      height: auto;
      margin-top: var(--st-space-1);
      padding: 0;
      border: none;
      background: none;
      color: var(--st-color-accent);
    }
    .agent .link:hover {
      text-decoration: underline;
    }
    .how {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
      margin: 0;
      padding: var(--st-space-3) var(--st-space-3) var(--st-space-3) calc(var(--st-space-3) + 1.2em);
      border-radius: var(--st-radius);
      background: var(--st-color-surface-2);
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .how strong {
      color: var(--st-color-fg);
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
  private readonly backend = inject(Backend);
  readonly ws = inject(Workspace);
  readonly accents = ACCENTS;

  /** The setup goals of the open instance (saved shortly after typing stops). */
  readonly goals = signal('');
  readonly goalsState = signal('');
  private goalsTimer: ReturnType<typeof setTimeout> | undefined;
  private goalsDirty = false;

  /** The key is only held here until it is saved; it is never shown again. */
  readonly keyInput = signal('');
  readonly keyError = signal('');
  readonly busy = signal(false);
  readonly tab = signal<SettingsTab>('appearance');
  /** Goals belong to the open instance; without one the tab is left out. */
  readonly tabs = computed(() => TABS.filter((t) => t.id !== 'goals' || !!this.ws.session()));

  constructor() {
    void this.ws.loadAgents();
    void this.loadGoals();
    inject(DestroyRef).onDestroy(() => void this.saveGoals());
    this.nexus.start();
    void this.nexus.refresh();
    void this.nexus.refreshNxm();
  }

  private async loadGoals() {
    const dir = this.ws.session()?.instanceDir;
    if (dir) this.goals.set(await (await this.backend.ready).setupGoals(dir));
  }

  editGoals(text: string) {
    this.goals.set(text);
    this.goalsDirty = true;
    this.goalsState.set('');
    clearTimeout(this.goalsTimer);
    this.goalsTimer = setTimeout(() => void this.saveGoals(), 800);
  }

  async saveGoals() {
    clearTimeout(this.goalsTimer);
    const dir = this.ws.session()?.instanceDir;
    if (!this.goalsDirty || !dir) return;
    this.goalsDirty = false;
    try {
      await (await this.backend.ready).setSetupGoals(dir, this.goals());
      this.goalsState.set('Saved in .striptease/setup-goals.md');
    } catch (e) {
      this.goalsState.set(`Not saved: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  openExternal(url: string) {
    void this.trpc.openExternal.mutate(url);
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
