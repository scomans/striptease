// Hover card of the mod list (PLAN 4.10).
import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import type { ModHover } from '../../../../shared/backend-api';
import { formatSize } from '../../shell/format';

/** Hover card: size, textures by resolution, plugins, BSAs, conflicts. */
@Component({
  selector: 'st-mod-hover-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './mod-hover-card.html',
  styleUrl: './mod-hover-card.css',
})
export class ModHoverCard {
  readonly data = input.required<ModHover>();
  size = formatSize;
}
