// "Jump to mod" (Ctrl+G) of the mod list (PLAN 4.10).
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, type ElementRef, afterNextRender, inject, signal, viewChild } from '@angular/core';

import type { ModRow } from '../../../../shared/backend-api';
import { separatorTitle } from '../../shell/format';
import { Backend } from '../../shell/services';

/** Ctrl+G: type a name or a priority, Enter jumps there. Closes with the mod's index. */
@Component({
  selector: 'st-jump-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './jump-dialog.html',
  styleUrl: './jump-dialog.css',
})
export class JumpDialog {
  readonly ref = inject<DialogRef<number>>(DialogRef);
  private readonly data = inject<{ handle: number }>(DIALOG_DATA);
  private readonly backend = inject(Backend);
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  readonly query = signal('');
  readonly results = signal<ModRow[]>([]);
  readonly active = signal(0);
  private seq = 0;

  constructor() {
    afterNextRender(() => this.field().nativeElement.focus());
  }

  title = separatorTitle;

  async search(q: string) {
    this.query.set(q);
    const seq = ++this.seq;
    const rows = q.trim() ? await (await this.backend.ready).jumpCandidates(this.data.handle, q.trim(), 30) : [];
    if (seq !== this.seq) return;
    this.results.set(rows);
    this.active.set(0);
  }

  key(e: KeyboardEvent) {
    const n = this.results().length;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.active.update((a) => (n ? (a + 1) % n : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.active.update((a) => (n ? (a - 1 + n) % n : 0));
    } else if (e.key === 'Enter') {
      const r = this.results()[this.active()];
      if (r) this.ref.close(r.index);
    }
  }
}
