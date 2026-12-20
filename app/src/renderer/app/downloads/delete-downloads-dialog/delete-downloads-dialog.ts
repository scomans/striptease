// Confirms deleting downloads to the trash (PLAN 4.10, Phase 6).
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import { formatSize } from '../../shell/format';

export interface DeleteData {
  title: string;
  files: string[];
  bytes?: number;
  kept?: { file: string; reason: string }[];
  /** Offer to include FOMOD archives (normally kept). */
  fomodCount: number;
}

/** Confirms moving downloads to the trash. Resolves with `{ includeFomod }`. */
@Component({
  selector: 'st-delete-downloads',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './delete-downloads-dialog.html',
  styleUrl: './delete-downloads-dialog.css',
})
export class DeleteDownloadsDialog {
  readonly ref = inject<DialogRef<{ includeFomod: boolean }>>(DialogRef);
  readonly data = inject<DeleteData>(DIALOG_DATA);
  readonly fomod = signal(false);

  size(n: number) {
    return formatSize(n);
  }
}
