// Mod information (PLAN Phase 8 "Mod-Info-Dialog"): the header and one component per tab.
// Shown in the mod information dialog.
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
} from '@angular/core';

import { type CategoryRow, ModFlag, type ModDetails, type ModRow } from '../../../../shared/backend-api';
import { Backend } from '../../shell/services';
import { Workspace } from '../../shell/workspace';
import { ModConflicts } from './conflicts/mod-conflicts';
import { ModFiles } from './files/mod-files';
import { ModFomod } from './fomod/mod-fomod';
import { ModImages } from './images/mod-images';
import { ModInis } from './inis/mod-inis';
import { ModNexus } from './nexus/mod-nexus';
import { ModOverview } from './overview/mod-overview';

export type DetailsTab = 'info' | 'files' | 'conflicts' | 'inis' | 'images' | 'nexus' | 'fomod';

@Component({
  selector: 'st-mod-details',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ModConflicts, ModFiles, ModFomod, ModImages, ModInis, ModNexus, ModOverview],
  templateUrl: './mod-details.html',
  styleUrl: './mod-details.css',
})
export class ModDetailsPanel {
  private readonly backend = inject(Backend);
  readonly ws = inject(Workspace);

  readonly handle = input.required<number>();
  readonly row = input.required<ModRow>();
  /** Increases when the list changed (reload the details). */
  readonly version = input(0);
  readonly initialTab = input<DetailsTab>('info');
  readonly closed = output<void>();
  /** Notes or tags changed: the list should re-apply its filter. */
  readonly annotated = output<number>();
  readonly reinstall = output<number>();
  readonly reconstruct = output<number>();
  readonly editCategories = output<number>();
  readonly showMod = output<string>();

  readonly error = signal('');
  readonly categories = signal<CategoryRow[]>([]);
  readonly details = signal<ModDetails | null>(null);
  /** The numbers of the mod: from the details once loaded, they follow edits. */
  readonly mod = computed(() => {
    const row = this.row();
    const d = this.details();
    return d?.index === row.index ? d : row;
  });
  readonly tabs = computed(() => {
    const row = this.row();
    const mod = this.mod();
    // Separators and game files (Creation Club, DLC) have no mod folder.
    const folder = !row.separator && row.state !== 'Unmanaged';
    const conflicts = mod.winning + mod.losing;
    const tabs: { id: DetailsTab; label: string; count?: number; off: boolean }[] = [
      { id: 'info', label: 'Info', off: false },
      { id: 'files', label: 'Files', count: mod.files, off: !folder },
      { id: 'conflicts', label: 'Conflicts', count: conflicts, off: !conflicts },
      { id: 'inis', label: 'INIs', off: !folder },
      { id: 'images', label: 'Images', off: !folder },
      { id: 'nexus', label: 'Nexus', off: !folder },
      { id: 'fomod', label: 'FOMOD', off: !(row.flags & ModFlag.Fomod) },
    ];
    return tabs;
  });
  private readonly wanted = linkedSignal(() => this.initialTab());
  readonly tab = computed(() => (this.tabs().find((t) => t.id === this.wanted())?.off ? 'info' : this.wanted()));
  /** The INIs tab stays once opened: a change that is not saved survives other tabs. */
  readonly inisOpened = signal(false);

  constructor() {
    effect(() => {
      const index = this.row().index;
      const handle = this.handle();
      this.version();
      untracked(() => void this.loadDetails(handle, index));
    });
    effect(() => {
      if (this.tab() === 'inis') this.inisOpened.set(true);
    });
  }

  show(t: DetailsTab) {
    this.wanted.set(t);
  }

  private async loadDetails(handle: number, index: number) {
    const client = await this.backend.ready;
    try {
      const d = await client.modDetails(handle, index);
      if (this.row().index === index) this.details.set(d);
      this.categories.set(await client.categoriesList(handle));
    } catch (e) {
      this.details.set(null);
      this.error.set((e as Error).message);
    }
  }
}
