// "Move to…" of the mod list (PLAN 4.10).
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, type ElementRef, afterNextRender, inject, signal, viewChild } from '@angular/core';

import { separatorTitle } from '../../shell/format';
import { Backend } from '../../shell/services';

/** Where "Move to…" puts the selection: before full-list index `target`, or into a block. */
export interface MoveTarget {
  target: number;
  into?: number;
}

interface MoveOption {
  key: string;
  label: string;
  hint: string;
  result: MoveTarget;
}

/** "Move to…": a separator or group (into its block), a priority, or the end of the list. */
@Component({
  selector: 'st-move-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './move-dialog.html',
  styleUrl: './move-dialog.css',
})
export class MoveDialog {
  readonly ref = inject<DialogRef<MoveTarget>>(DialogRef);
  readonly data = inject<{ handle: number; label: string; modCount: number; exclude: number[] }>(DIALOG_DATA);
  private readonly backend = inject(Backend);
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  readonly query = signal('');
  readonly options = signal<MoveOption[]>([]);
  readonly active = signal(0);
  private seq = 0;

  constructor() {
    afterNextRender(() => this.field().nativeElement.focus());
    void this.search('');
  }

  async search(q: string) {
    this.query.set(q);
    const seq = ++this.seq;
    const text = q.trim();
    const client = await this.backend.ready;
    const out: MoveOption[] = [];
    if (/^\d+$/.test(text)) {
      const hit = (await client.jumpCandidates(this.data.handle, text, 1))[0];
      if (hit && hit.priority === Number(text)) {
        const name = hit.separator ? separatorTitle(hit.name) : hit.name;
        out.push({ key: `p${hit.index}`, label: `Priority ${hit.priority}`, hint: `before ${name}`, result: { target: hit.index } });
      }
    }
    if (!text || 'end'.startsWith(text.toLowerCase()) || 'highest'.startsWith(text.toLowerCase())) {
      out.push({ key: 'end', label: 'End of the list', hint: 'highest priority, wins conflicts', result: { target: this.data.modCount } });
    }
    // Every separator name ends in "_separator": an empty query lists them all.
    const seps = (await client.jumpCandidates(this.data.handle, text && !/^\d+$/.test(text) ? text : '_separator', 500)).filter(
      (r) => r.separator && !this.data.exclude.includes(r.index),
    );
    seps.sort((a, b) => a.index - b.index);
    for (const r of seps) {
      out.push({
        key: `s${r.index}`,
        label: `${'  '.repeat(r.level)}${separatorTitle(r.name)}`,
        hint: r.group ? 'into group' : 'into separator',
        result: { target: r.index, into: r.index },
      });
    }
    if (seq !== this.seq) return;
    this.options.set(out);
    this.active.set(0);
  }

  key(e: KeyboardEvent) {
    const n = this.options().length;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.active.update((a) => (n ? (a + 1) % n : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.active.update((a) => (n ? (a - 1 + n) % n : 0));
    } else if (e.key === 'Enter') {
      const o = this.options()[this.active()];
      if (o) this.ref.close(o.result);
    }
  }
}
