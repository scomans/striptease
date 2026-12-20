// Where the plugins of an installed mod went (PLAN Phase 5).
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import type { AddPluginsResult } from '../../../../shared/backend-api';

export interface PluginPlacementData {
  mod: string;
  result: AddPluginsResult;
}

/** Where the plugins of an installed mod went; closes with `'show'` to open the Plugins page. */
@Component({
  selector: 'st-plugin-placement',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './plugin-placement-dialog.html',
  styleUrl: './plugin-placement-dialog.css',
})
export class PluginPlacementDialog {
  readonly ref = inject<DialogRef<'show'>>(DialogRef);
  readonly data = inject<PluginPlacementData>(DIALOG_DATA);
}
