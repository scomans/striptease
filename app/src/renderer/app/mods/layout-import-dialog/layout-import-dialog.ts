// Separator layout import of the mod list (PLAN 4.10).
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import type { LayoutProposal } from '../../../../shared/backend-api';
import { separatorTitle } from '../../shell/format';

/** Preview of separator layouts from other MO2 plugins; closes with `true` to apply. */
@Component({
  selector: 'st-layout-import-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './layout-import-dialog.html',
  styleUrl: './layout-import-dialog.css',
})
export class LayoutImportDialog {
  readonly ref = inject<DialogRef<boolean>>(DialogRef);
  readonly items = signal<LayoutProposal[]>(inject<{ items: LayoutProposal[] }>(DIALOG_DATA).items);
  title = separatorTitle;
}
