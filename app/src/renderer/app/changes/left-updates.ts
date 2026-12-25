// Updates an applied change set left because their installer needs the user's choices:
// downloaded, but not installed until the user goes through the installer.
import { Injectable, inject } from '@angular/core';

import type { AppliedUpdate, ChangeSet } from '../../../shared/backend-api';
import { Installer } from '../downloads/installer';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';

/** The updates of a change set that wait for installer choices and have an archive. */
export function leftUpdates(cs: ChangeSet): AppliedUpdate[] {
  return (cs.result?.updates ?? []).filter((u) => u.needsChoices && u.file);
}

@Injectable({ providedIn: 'root' })
export class LeftUpdates {
  private readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly installer = inject(Installer);

  /**
   * Opens the installers of `updates` one after another; stops when the user cancels one.
   * The installs run in the background.
   */
  async install(set: number, updates: AppliedUpdate[]): Promise<void> {
    const dir = this.ws.session()?.instanceDir;
    if (!dir) return;
    for (const u of updates) {
      if (!u.file || this.ws.session()?.instanceDir !== dir) return;
      const done = () => this.ws.aiAction(async () => (await this.backend.ready).changeSetUpdateByHand(dir, set, u.mod));
      if (!(await this.installer.installUpdate(u.file, u.mod, done))) return;
    }
  }
}
