// Virtualized lists (PLAN 4.7).
//
// `VirtualList` is the one list component of the app: fixed row height (from the theme),
// only visible rows (+ overscan) in the DOM, rows positioned with transforms, and a
// `rangeChange` output so the owner fetches just that slice from the backend.
// Internally @tanstack/virtual-core with our own signal binding.
//
// `SimpleVirtualList` is a minimal implementation with the same API; it exists for the
// benchmark that decides whether TanStack is worth keeping (see BenchPage).
import { NgTemplateOutlet } from '@angular/common';
import {
  type AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  Directive,
  type ElementRef,
  TemplateRef,
  computed,
  contentChild,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Virtualizer, elementScroll, observeElementOffset, observeElementRect } from '@tanstack/virtual-core';

export interface Range {
  start: number;
  end: number;
}

export interface RowItem {
  index: number;
  start: number;
}

/** Shared template and styles of both implementations. */
const TEMPLATE = `
  <div class="viewport" #viewport>
    <div class="canvas" [style.height.px]="totalSize()">
      @for (item of items(); track item.index) {
        <div
          class="row"
          [class.alt]="item.index % 2 === 1"
          [style.height.px]="rowHeight()"
          [style.transform]="'translateY(' + item.start + 'px)'"
        >
          <ng-container [ngTemplateOutlet]="rowTemplate()" [ngTemplateOutletContext]="{ $implicit: item.index }" />
        </div>
      }
    </div>
  </div>
`;

const STYLES = `
  :host { display: block; min-height: 0; contain: strict; }
  .viewport { height: 100%; overflow: auto; overscroll-behavior: contain; }
  /* --vl-min-width: lists with wide columns scroll sideways below it (rows span the canvas). */
  .canvas { position: relative; width: 100%; min-width: var(--vl-min-width, 0); }
  .row { position: absolute; top: 0; left: 0; right: 0; contain: layout style paint; will-change: transform; }
  .row.alt { background: var(--st-color-row-alt); }
  .row:hover { background: var(--st-color-row-hover); }
`;

@Directive()
abstract class VirtualListBase {
  readonly count = input.required<number>();
  readonly rowHeight = input.required<number>();
  readonly overscan = input(8);
  readonly rangeChange = output<Range>();
  readonly rowTemplate = contentChild.required(TemplateRef<{ $implicit: number }>);
  readonly viewportRef = viewChild.required<ElementRef<HTMLElement>>('viewport');

  abstract readonly items: () => RowItem[];
  abstract readonly totalSize: () => number;

  private lastRange: Range = { start: -1, end: -1 };

  protected emitRange(start: number, end: number) {
    if (start === this.lastRange.start && end === this.lastRange.end) return;
    this.lastRange = { start, end };
    this.rangeChange.emit({ start, end });
  }

  /** Forces `rangeChange` to fire again (e.g. after the data was reset). */
  resetRange() {
    this.lastRange = { start: -1, end: -1 };
  }

  get scrollElement(): HTMLElement {
    return this.viewportRef().nativeElement;
  }

  scrollToIndex(index: number) {
    const el = this.scrollElement;
    const top = index * this.rowHeight();
    // The count may have grown in this tick (rows revealed) while the canvas still has
    // the old height: the browser would clamp scrollTop. Grow it now and put the exact
    // height back after the next render (the binding only writes on changes).
    const canvas = el.firstElementChild as HTMLElement | null;
    if (canvas && canvas.offsetHeight < top + el.clientHeight) {
      canvas.style.height = `${top + el.clientHeight}px`;
      requestAnimationFrame(() => (canvas.style.height = `${this.totalSize()}px`));
    }
    el.scrollTop = top;
  }
}

@Component({
  selector: 'st-virtual-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NgTemplateOutlet],
  template: TEMPLATE,
  styles: STYLES,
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

@Component({
  selector: 'st-simple-virtual-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NgTemplateOutlet],
  template: TEMPLATE,
  styles: STYLES,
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
