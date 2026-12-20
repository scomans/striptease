// Profiles (PLAN Phase 4): create, copy, rename, remove, per-profile INIs and saves.
// Closes with the name of a profile to open (or nothing).
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import type { ProfileInfo } from '../../../../shared/backend-api';
import { Dialogs, validateModName } from '../../shell/dialogs';
import { Backend } from '../../shell/services';

export interface ProfilesData {
  dir: string;
  current: string;
  readOnly: boolean;
}

@Component({
  selector: 'st-profiles-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './profiles-dialog.html',
  styleUrl: './profiles-dialog.css',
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
