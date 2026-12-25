// Compact view of a list diff, used by change-set cards and the restore dialog.
import { ChangeDetectionStrategy, Component, computed, input, linkedSignal } from '@angular/core';

import type { ListDiff, ListMove } from '../../../../shared/backend-api';
import { moveText } from '../change-text';
import { MovePreview } from '../move-preview/move-preview';

/** Entries shown per list before "… n more". */
const SHOWN = 40;

/** The hovered move and where its preview goes (viewport pixels; `null` = not set). */
interface MoveHover {
  move: ListMove;
  left: number;
  top: number | null;
  bottom: number | null;
}

/** Compact view of a `ListDiff` (mods or plugins). */
@Component({
  selector: 'st-list-diff',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MovePreview],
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
  /** Closes when the diff changes (its row may be gone without a mouseleave). */
  readonly hover = linkedSignal<ListDiff, MoveHover | null>({ source: this.diff, computation: () => null });

  hoverStart(e: MouseEvent, move: ListMove) {
    if (!move.around) return;
    const row = (e.currentTarget as HTMLElement).getBoundingClientRect();
    // Below the row, or above it in the lower half of the window.
    const above = row.top > window.innerHeight / 2;
    this.hover.set({
      move,
      left: Math.max(0, Math.min(row.left, window.innerWidth - 400)),
      top: above ? null : row.bottom + 4,
      bottom: above ? window.innerHeight - row.top + 4 : null,
    });
  }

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
