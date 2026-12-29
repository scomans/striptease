// Conflicts tab: the files of the mod that other mods provide too, and who wins them.
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';

import type { ConflictFilePage } from '../../../../../shared/backend-api';
import { Backend, Themes } from '../../../shell/services';
import { RowCache } from '../../../shell/virtual-list/row-cache';
import { VirtualList } from '../../../shell/virtual-list/virtual-list';

type Kind = 'all' | 'winning' | 'losing';
type ConflictFile = ConflictFilePage['files'][number];

@Component({
  selector: 'st-mod-conflicts',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList],
  templateUrl: './mod-conflicts.html',
  styleUrls: ['../tab.css', './mod-conflicts.css'],
})
export class ModConflicts {
  private readonly backend = inject(Backend);
  readonly themes = inject(Themes);
  private readonly list = viewChild(VirtualList);

  readonly handle = input.required<number>();
  readonly mod = input.required<{ index: number; name: string; winning: number; losing: number }>();
  /** Increases when the list changed (reload the files). */
  readonly version = input(0);
  readonly showMod = output<string>();

  readonly kind = signal<Kind>('all');
  readonly filter = signal('');
  readonly loaded = signal(false);
  readonly kinds = computed(() => {
    const { winning, losing } = this.mod();
    return [
      { id: 'all' as const, label: 'All', count: winning + losing },
      { id: 'winning' as const, label: 'Wins', count: winning },
      { id: 'losing' as const, label: 'Loses', count: losing },
    ];
  });
  readonly cache = new RowCache<ConflictFile>(async (start, count) => (await this.fetch(start, count)).files);
  private readonly index = computed(() => this.mod().index);
  private filterTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    effect(() => {
      this.handle();
      this.index();
      this.version();
      this.kind();
      this.filter();
      untracked(() => void this.load());
    });
  }

  private async fetch(start: number, count: number): Promise<ConflictFilePage> {
    const b = await this.backend.ready;
    return b.modConflictFiles(this.handle(), this.index(), this.kind(), this.filter(), start, count);
  }

  private async load() {
    const gen = this.cache.begin();
    const { total } = await this.fetch(0, 0);
    if (!this.cache.current(gen)) return;
    this.cache.reset(total);
    this.loaded.set(true);
    this.list()?.scrollToIndex(0);
    this.list()?.resetRange();
    void this.cache.load({ start: 0, end: Math.min(total, 60) });
  }

  setFilter(text: string) {
    clearTimeout(this.filterTimer);
    this.filterTimer = setTimeout(() => this.filter.set(text), 150);
  }

  others(f: ConflictFile): string {
    return f.providers.filter((p) => p !== f.winner && p !== this.mod().name).join(', ');
  }

  dir(path: string): string {
    return path.slice(0, path.lastIndexOf('/') + 1);
  }

  name(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
  }
}
