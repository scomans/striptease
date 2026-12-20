// Editor for the ignored-conflict patterns of the mod list.
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, type ElementRef, afterNextRender, inject, signal, viewChild } from '@angular/core';

/** Glob patterns whose conflicts do not count (PLAN 4.10). Closes with the new list. */
@Component({
  selector: 'st-ignored-conflicts-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './ignored-conflicts-dialog.html',
  styleUrl: './ignored-conflicts-dialog.css',
})
export class IgnoredConflictsDialog {
  readonly ref = inject<DialogRef<string[]>>(DialogRef);
  readonly data = inject<{ patterns: string[] }>(DIALOG_DATA);
  readonly text = signal(this.data.patterns.join('\n'));
  private readonly field = viewChild.required<ElementRef<HTMLTextAreaElement>>('field');

  constructor() {
    afterNextRender(() => this.field().nativeElement.focus());
  }

  ok() {
    this.ref.close(
      this.text()
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
    );
  }
}
