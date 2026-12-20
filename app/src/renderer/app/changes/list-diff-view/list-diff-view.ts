// Compact view of a list diff, used by change-set cards and the restore dialog.
import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

import type { ListDiff } from '../../../../shared/backend-api';
import { moveText } from '../change-text';

/** Entries shown per list before "… n more". */
const SHOWN = 40;

/** Compact view of a `ListDiff` (mods or plugins). */
@Component({
  selector: 'st-list-diff',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './list-diff-view.html',
  styleUrl: './list-diff-view.css',
})
export class ListDiffView {
  readonly label = input.required<string>();
  readonly diff = input.required<ListDiff>();
  readonly shown = SHOWN;
  readonly empty = computed(() => {
    const d = this.diff();
    return !d.moved.length && !d.enabled.length && !d.disabled.length && !d.added.length && !d.removed.length;
  });
  readonly moveText = moveText;
  readonly groups = computed(() => {
    const d = this.diff();
    return [
      { kind: 'Enabled', names: d.enabled, tone: 'good' },
      { kind: 'Disabled', names: d.disabled, tone: 'bad' },
      { kind: 'Added', names: d.added, tone: 'good' },
      { kind: 'Removed', names: d.removed, tone: 'bad' },
    ].filter((g) => g.names.length);
  });
}
