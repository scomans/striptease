// The mod information in a large dialog (PLAN Phase 8 "Mod-Info-Dialog"): the same
// panel as under the mod list, with more room. Actions that belong to the mod list
// (reinstall, reconstruct) close the dialog and are handed back to it.
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import type { ModRow } from '../../../../shared/backend-api';
import { type DetailsTab, ModDetailsPanel } from '../mod-details/mod-details';
import { Workspace } from '../../shell/workspace';

export interface ModInfoData {
  handle: number;
  row: ModRow;
  tab?: DetailsTab;
}

export type ModInfoResult = { action: 'reinstall' | 'reconstruct' | 'categories' | 'annotated'; index: number };

@Component({
  selector: 'st-mod-info-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ModDetailsPanel],
  templateUrl: './mod-info-dialog.html',
  styleUrl: './mod-info-dialog.css',
})
export class ModInfoDialog {
  readonly ref = inject<DialogRef<ModInfoResult>>(DialogRef);
  readonly data = inject<ModInfoData>(DIALOG_DATA);
  readonly ws = inject(Workspace);
  /** Notes or tags changed: the list re-applies its filter afterwards. */
  annotated = false;

  close() {
    this.ref.close(this.annotated ? { action: 'annotated', index: this.data.row.index } : undefined);
  }
}
