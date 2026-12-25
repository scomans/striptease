// Hover preview of a moved entry: its place in the new list.
import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

import type { ListMove } from '../../../../shared/backend-api';
import { INDENT } from '../../mods/mod-list-drag';
import { separatorTitle } from '../../shell/format';

/** The rows around a move's new position, looking like the ones of the mod and plugin lists. */
@Component({
  selector: 'st-move-preview',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './move-preview.html',
  styleUrl: './move-preview.css',
})
export class MovePreview {
  readonly move = input.required<ListMove>();
  /** Every move of the diff: rows that moved too are marked. */
  readonly moved = input.required<ListMove[]>();
  readonly rows = computed(() => {
    const from = new Map(this.moved().map((m) => [m.to, m.from]));
    return (this.move().around ?? []).map((r) => {
      const title = separatorTitle(r.name);
      return { ...r, title, separator: title !== r.name, indent: (r.path?.length ?? 0) * INDENT, from: from.get(r.index) };
    });
  });
}
