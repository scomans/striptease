// Results of reconstructing installer choices (PLAN Phase 5).
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import type { ReconstructResult } from '../../../../shared/backend-api';

@Component({
  selector: 'st-reconstruct-result',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './reconstruct-result-dialog.html',
  styleUrl: './reconstruct-result-dialog.css',
})
export class ReconstructResultDialog {
  readonly ref = inject(DialogRef);
  readonly data = inject<ReconstructResult[]>(DIALOG_DATA);

  pct(c: number): string {
    return `${Math.round(c * 100)} %`;
  }
}
