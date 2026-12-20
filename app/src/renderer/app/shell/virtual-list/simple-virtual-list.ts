// Minimal virtual list with the API of `VirtualList`; it exists for the benchmark that
// decides whether TanStack is worth keeping (see BenchPage).
import { NgTemplateOutlet } from '@angular/common';
import {
  type AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';

import { type RowItem, VirtualListBase } from './virtual-list-base';

@Component({
  selector: 'st-simple-virtual-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NgTemplateOutlet],
  templateUrl: './virtual-list.html',
  styleUrl: './virtual-list.css',
})
export class SimpleVirtualList extends VirtualListBase implements AfterViewInit {
  private readonly destroyRef = inject(DestroyRef);
  private readonly scrollTop = signal(0);
  private readonly viewportHeight = signal(0);

  readonly totalSize = computed(() => this.count() * this.rowHeight());
  private readonly range = computed(() => {
    const h = this.rowHeight();
    const start = Math.max(0, Math.floor(this.scrollTop() / h) - this.overscan());
    const end = Math.min(this.count(), Math.ceil((this.scrollTop() + this.viewportHeight()) / h) + this.overscan());
    return { start, end };
  });
  readonly items = computed(() => {
    const { start, end } = this.range();
    const h = this.rowHeight();
    const out: RowItem[] = [];
    for (let i = start; i < end; i++) out.push({ index: i, start: i * h });
    return out;
  });

  constructor() {
    super();
    effect(() => {
      const { start, end } = this.range();
      untracked(() => this.emitRange(start, end));
    });
  }

  ngAfterViewInit() {
    const el = this.scrollElement;
    const onScroll = () => this.scrollTop.set(el.scrollTop);
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(() => this.viewportHeight.set(el.clientHeight));
    ro.observe(el);
    this.viewportHeight.set(el.clientHeight);
    this.destroyRef.onDestroy(() => {
      el.removeEventListener('scroll', onScroll);
      ro.disconnect();
    });
  }
}
