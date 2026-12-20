// Installer options to review after the FOMOD of an installed mod changed (PLAN Phase 5).
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import type { ReviewEntry, ReviewKind } from '../../../../shared/backend-api';
import { Workspace } from '../../shell/workspace';

const REVIEW_LABEL: Record<ReviewKind, string> = {
  recommended: 'now recommended',
  required: 'now required',
  notUsable: 'chosen, now not usable',
  newStep: 'new step',
};

@Component({
  selector: 'st-fomod-review',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './fomod-review-dialog.html',
  styleUrl: './fomod-review-dialog.css',
})
export class FomodReviewDialog {
  readonly ref = inject<DialogRef<ReviewEntry>>(DialogRef);
  readonly data = inject<{ entries: ReviewEntry[]; dismiss: (e: ReviewEntry) => Promise<void> }>(DIALOG_DATA);
  readonly entries = signal(this.data.entries);
  readonly ws = inject(Workspace);

  askAgent() {
    this.ref.close();
    void this.ws.runInTerminal({ task: 'review-install-options' });
  }

  label(k: ReviewKind): string {
    return REVIEW_LABEL[k];
  }

  async dismiss(e: ReviewEntry) {
    await this.data.dismiss(e);
    this.entries.update((l) => l.filter((x) => x !== e));
  }
}
