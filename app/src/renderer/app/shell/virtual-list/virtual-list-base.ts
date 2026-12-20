// What both virtual list implementations share: inputs, the range output and scrolling.
import { Directive, type ElementRef, TemplateRef, contentChild, input, output, viewChild } from '@angular/core';

export interface Range {
  start: number;
  end: number;
}

export interface RowItem {
  index: number;
  start: number;
}

@Directive()
export abstract class VirtualListBase {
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
