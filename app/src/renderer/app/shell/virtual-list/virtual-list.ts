// Virtualized lists (PLAN 4.7).
//
// `VirtualList` is the one list component of the app: fixed row height (from the theme),
// only visible rows (+ overscan) in the DOM, rows positioned with transforms, and a
// `rangeChange` output so the owner fetches just that slice from the backend.
// Internally @tanstack/virtual-core with our own signal binding.
import { NgTemplateOutlet } from '@angular/common';
import { type AfterViewInit, ChangeDetectionStrategy, Component, DestroyRef, effect, inject, signal, untracked } from '@angular/core';
import { Virtualizer, elementScroll, observeElementOffset, observeElementRect } from '@tanstack/virtual-core';

import { type RowItem, VirtualListBase } from './virtual-list-base';

@Component({
  selector: 'st-virtual-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NgTemplateOutlet],
  templateUrl: './virtual-list.html',
  styleUrl: './virtual-list.css',
})
export class VirtualList extends VirtualListBase implements AfterViewInit {
  private readonly destroyRef = inject(DestroyRef);
  private virtualizer?: Virtualizer<HTMLElement, Element>;

  readonly items = signal<RowItem[]>([]);
  readonly totalSize = signal(0);

  constructor() {
    super();
    effect(() => {
      const count = this.count();
      const height = this.rowHeight();
      const overscan = this.overscan();
      untracked(() => this.configure(count, height, overscan));
    });
  }

  ngAfterViewInit() {
    this.virtualizer = new Virtualizer<HTMLElement, Element>(this.options(this.count(), this.rowHeight(), this.overscan()));
    const unmount = this.virtualizer._didMount();
    this.virtualizer._willUpdate();
    this.destroyRef.onDestroy(unmount);
  }

  private options(count: number, height: number, overscan: number) {
    return {
      count,
      overscan,
      estimateSize: () => height,
      getScrollElement: () => this.scrollElement,
      observeElementRect,
      observeElementOffset,
      scrollToFn: elementScroll,
      onChange: (v: Virtualizer<HTMLElement, Element>) => this.update(v),
    };
  }

  private configure(count: number, height: number, overscan: number) {
    const v = this.virtualizer;
    if (!v) return;
    v.setOptions({ ...v.options, ...this.options(count, height, overscan) });
    v.measure();
    v._willUpdate();
    this.update(v);
  }

  private update(v: Virtualizer<HTMLElement, Element>) {
    const items = v.getVirtualItems();
    this.items.set(items.map((i) => ({ index: i.index, start: i.start })));
    this.totalSize.set(v.getTotalSize());
    const first = items[0];
    const last = items.at(-1);
    if (first && last) this.emitRange(first.index, last.index + 1);
  }
}
