// Application settings: appearance (theme, accent color), the interface (tabs, shortcuts,
// context menus; see InterfaceSettings), the goals of the open
// instance's setup (read by the AI CLI) and Nexus Mods (API key, account, rate limits,
// downloads, nxm:// handler). Changes apply immediately and are
// saved right away, so the dialog has no Save button.
import { DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';

import { InterfaceSettings } from '../interface-settings/interface-settings';
import { Nexus } from '../../downloads/nexus-service';
import { Prefs } from '../../shell/prefs';
import { Backend, Themes, Trpc } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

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
  templateUrl: './settings-dialog.html',
  styleUrl: './settings-dialog.css',
})
export class SettingsDialog {
  readonly ref = inject<DialogRef<void>>(DialogRef);
  readonly themes = inject(Themes);
  readonly nexus = inject(Nexus);
  private readonly trpc = inject(Trpc).client;
  private readonly backend = inject(Backend);
  readonly ws = inject(Workspace);
  readonly prefs = inject(Prefs);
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
