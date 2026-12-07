// Places a fixed-position menu at a point (the mouse) and keeps it inside the window:
// measured after rendering (and whenever its size changes, e.g. a submenu), it opens to
// the left / upwards when it does not fit, like a native menu, and is clamped to the
// window edges; a menu taller than the window scrolls.
import { DestroyRef, Directive, ElementRef, afterRenderEffect, inject, input } from '@angular/core';

const MARGIN = 4;

@Directive({ selector: '[stMenuAt]' })
export class MenuAt {
  /** The point the menu opens at (client coordinates). */
  readonly stMenuAt = input.required<{ x: number; y: number }>();
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  constructor() {
    afterRenderEffect(() => this.place(this.stMenuAt()));
    const refit = () => this.place(this.stMenuAt());
    const ro = new ResizeObserver(refit);
    ro.observe(this.el);
    window.addEventListener('resize', refit);
    inject(DestroyRef).onDestroy(() => {
      ro.disconnect();
      window.removeEventListener('resize', refit);
    });
  }

  private place({ x, y }: { x: number; y: number }) {
    const s = this.el.style;
    s.maxHeight = `${window.innerHeight - 2 * MARGIN}px`;
    s.left = `${fit(x, this.el.offsetWidth, window.innerWidth)}px`;
    s.top = `${fit(y, this.el.offsetHeight, window.innerHeight)}px`;
  }
}

/** Start of a box of `size` opened at `at` within `[0, room)`: after the point, else before it, else clamped. */
function fit(at: number, size: number, room: number): number {
  if (at + size <= room - MARGIN) return at;
  if (at - size >= MARGIN) return at - size;
  return Math.max(MARGIN, room - size - MARGIN);
}
