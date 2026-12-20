// Asks for a line of text (see `Dialogs.prompt`).
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, type ElementRef, afterNextRender, inject, signal, viewChild } from '@angular/core';

export interface PromptData {
  title: string;
  label?: string;
  value?: string;
  ok?: string;
  /** Returns an error text for invalid input. */
  validate?: (value: string) => string | null;
}

@Component({
  selector: 'st-prompt-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './prompt-dialog.html',
  styleUrl: './prompt-dialog.css',
})
export class PromptDialog {
  readonly ref = inject<DialogRef<string>>(DialogRef);
  readonly data = inject<PromptData>(DIALOG_DATA);
  readonly value = signal(this.data.value ?? '');
  readonly error = signal('');
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');

  constructor() {
    afterNextRender(() => {
      this.field().nativeElement.focus();
      this.field().nativeElement.select();
    });
  }

  ok() {
    const v = this.value().trim();
    if (!v) return;
    const err = this.data.validate?.(v) ?? null;
    if (err) this.error.set(err);
    else this.ref.close(v);
  }
}
