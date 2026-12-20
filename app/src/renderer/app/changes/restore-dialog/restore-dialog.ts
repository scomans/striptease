// Previews a backup (or the snapshot an undo goes back to) before restoring it.
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import type { BackupInfo, BackupPreview, RestoreParts } from '../../../../shared/backend-api';
import { when } from '../change-text';
import { ListDiffView } from '../list-diff-view/list-diff-view';
import { Backend } from '../../shell/services';

export interface RestoreDialogData {
  handle: number;
  /** Backup id (`snap:…`, `mo2:…`, `session:…`, `mo2i:…`). */
  id: string;
  title: string;
  /** Undo: restore everything the snapshot has, no part selection. */
  undo?: boolean;
  info?: BackupInfo;
}

/** Preview of a backup against the current lists; closes with the parts to restore. */
@Component({
  selector: 'st-restore-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ListDiffView],
  templateUrl: './restore-dialog.html',
  styleUrl: './restore-dialog.css',
})
export class RestoreDialog {
  readonly ref = inject<DialogRef<RestoreParts>>(DialogRef);
  readonly data = inject<RestoreDialogData>(DIALOG_DATA);
  private readonly backend = inject(Backend);
  readonly preview = signal<BackupPreview | null>(null);
  readonly error = signal('');
  readonly parts = signal<RestoreParts>({ mods: true, plugins: true, layout: true, inis: false, rules: true });
  readonly when = when;
  readonly anyPart = computed(() => {
    const p = this.parts();
    return this.data.undo || p.mods || p.plugins || p.layout || p.inis || p.rules;
  });

  constructor() {
    void this.load();
  }

  private async load() {
    try {
      const p = await (await this.backend.ready).backupPreview(this.data.handle, this.data.id);
      this.preview.set(p);
      this.parts.update((v) => ({
        mods: v.mods && !!p.mods,
        plugins: v.plugins && !!p.plugins,
        layout: v.layout && !!this.data.info?.hasLayout,
        inis: false,
        rules: v.rules && !!p.rules,
      }));
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  toggle(k: keyof RestoreParts) {
    this.parts.update((p) => ({ ...p, [k]: !p[k] }));
  }

  ok() {
    if (this.data.undo) this.ref.close({ mods: true, plugins: true, layout: true, inis: true, rules: true });
    else this.ref.close(this.parts());
  }
}
