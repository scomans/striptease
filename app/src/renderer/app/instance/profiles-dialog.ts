// Profiles (PLAN Phase 4): create, copy, rename, remove, per-profile INIs and saves.
// Closes with the name of a profile to open (or nothing).
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import type { ProfileInfo } from '../../../shared/backend-api';
import { Dialogs, validateModName } from '../shell/dialogs';
import { Backend } from '../shell/services';

export interface ProfilesData {
  dir: string;
  current: string;
  readOnly: boolean;
}

@Component({
  selector: 'st-profiles-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog wide" role="dialog" aria-labelledby="pr-title">
      <h1 id="pr-title">Profiles</h1>
      @if (data.readOnly) {
        <div class="st-banner">The instance is read-only right now (MO2 or another app has it open).</div>
      }
      <table>
        <thead>
          <tr>
            <th>Profile</th>
            <th title="The profile has its own Skyrim.ini, SkyrimPrefs.ini and SkyrimCustom.ini">Own INIs</th>
            <th title="The profile has its own save folder">Own saves</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          @for (p of profiles(); track p.name) {
            <tr [class.current]="p.name === data.current">
              <td>
                {{ p.name }}
                @if (p.name === data.current) {
                  <span class="st-badge">open</span>
                }
                @if (p.selected) {
                  <span class="st-badge" title="MO2 opens this profile">MO2 default</span>
                }
              </td>
              <td>
                <input
                  type="checkbox"
                  [checked]="p.localSettings"
                  [disabled]="data.readOnly"
                  (change)="setSettings(p, $any($event.target).checked, p.localSaves)"
                />
              </td>
              <td>
                <input
                  type="checkbox"
                  [checked]="p.localSaves"
                  [disabled]="data.readOnly"
                  (change)="setSettings(p, p.localSettings, $any($event.target).checked)"
                />
              </td>
              <td class="actions">
                @if (p.name !== data.current) {
                  <button class="st-button" (click)="ref.close(p.name)">Open</button>
                }
                <button class="st-button ghost" [disabled]="data.readOnly" (click)="copy(p)">Copy…</button>
                <button class="st-button ghost" [disabled]="data.readOnly" (click)="rename(p)">Rename…</button>
                @if (!p.selected) {
                  <button class="st-button ghost" [disabled]="data.readOnly" title="MO2 opens this profile next time" (click)="select(p)">
                    Set as MO2 default
                  </button>
                }
                <button
                  class="st-button ghost danger"
                  [disabled]="data.readOnly || p.name === data.current || profiles().length < 2"
                  (click)="remove(p)"
                >
                  Remove…
                </button>
              </td>
            </tr>
          }
        </tbody>
      </table>
      @if (error()) {
        <div class="st-banner">{{ error() }}</div>
      }
      <div class="buttons">
        <button class="st-button" [disabled]="data.readOnly" (click)="create(false)">New empty profile…</button>
        <button
          class="st-button"
          [disabled]="data.readOnly"
          [title]="'Same mods as ' + data.current + ', all disabled'"
          (click)="create(true)"
        >
          New from "{{ data.current }}" mods…
        </button>
        <span class="st-spacer"></span>
        <button class="st-button primary" (click)="ref.close()">Close</button>
      </div>
    </div>
  `,
  styles: `
    .wide {
      width: min(860px, 94vw);
    }
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th {
      text-align: left;
      font-weight: normal;
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    td {
      padding: 3px var(--st-space-1);
    }
    tr.current {
      background: var(--st-color-selection);
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      justify-content: flex-end;
    }
    .actions .st-button {
      height: 24px;
      padding: 0 var(--st-space-2);
    }
    .buttons {
      display: flex;
      gap: var(--st-space-2);
    }
  `,
})
export class ProfilesDialog {
  readonly ref = inject<DialogRef<string>>(DialogRef);
  readonly data = inject<ProfilesData>(DIALOG_DATA);
  private readonly backend = inject(Backend);
  private readonly dialogs = inject(Dialogs);
  readonly profiles = signal<ProfileInfo[]>([]);
  readonly error = signal('');
  /** Profiles changed: the caller must refresh its profile list. */
  changed = false;

  constructor() {
    void this.reload();
  }

  private async reload() {
    this.profiles.set(await (await this.backend.ready).listProfiles(this.data.dir));
  }

  private async run(f: () => unknown) {
    this.error.set('');
    try {
      await f();
      this.changed = true;
      await this.reload();
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  private validName = (v: string) =>
    validateModName(v) ??
    (this.profiles().some((p) => p.name.toLowerCase() === v.toLowerCase()) ? 'A profile with this name exists' : null);

  async create(fromCurrent: boolean) {
    const name = await this.dialogs.prompt({ title: 'New profile', ok: 'Create', validate: this.validName });
    if (!name) return;
    const b = await this.backend.ready;
    await this.run(() => b.createProfile(this.data.dir, name, fromCurrent ? this.data.current : null, false, false));
  }

  async copy(p: ProfileInfo) {
    const name = await this.dialogs.prompt({
      title: `Copy "${p.name}"`,
      label: 'Copies mod list, plugins, INIs and saves of the profile.',
      value: `${p.name} copy`,
      ok: 'Copy',
      validate: this.validName,
    });
    if (!name) return;
    const b = await this.backend.ready;
    await this.run(() => b.copyProfile(this.data.dir, p.name, name));
  }

  async rename(p: ProfileInfo) {
    const name = await this.dialogs.prompt({ title: `Rename "${p.name}"`, value: p.name, ok: 'Rename', validate: this.validName });
    if (!name || name === p.name) return;
    const b = await this.backend.ready;
    await this.run(() => b.renameProfile(this.data.dir, p.name, name));
    if (p.name === this.data.current) this.ref.close(name);
  }

  async remove(p: ProfileInfo) {
    if (!confirm(`Remove the profile "${p.name}"?\n\nIt moves to the instance's trash (.striptease/trash/profiles).`)) return;
    const b = await this.backend.ready;
    await this.run(() => b.removeProfile(this.data.dir, p.name));
  }

  async select(p: ProfileInfo) {
    const b = await this.backend.ready;
    await this.run(() => b.selectProfile(this.data.dir, p.name));
  }

  async setSettings(p: ProfileInfo, localSettings: boolean, localSaves: boolean) {
    const b = await this.backend.ready;
    await this.run(() => b.setProfileSettings(this.data.dir, p.name, localSettings, localSaves));
  }
}
