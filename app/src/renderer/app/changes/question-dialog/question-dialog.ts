// One question the AI asks through `ask_user`; "Later" puts it off.
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, type ElementRef, afterNextRender, inject, signal, viewChild } from '@angular/core';

import type { Question } from '../../../../shared/backend-api';
import { Workspace } from '../../shell/workspace';

export interface QuestionData {
  question: Question;
  /** Sends the answer (null: dismissed); resolves when the backend has it. */
  answer: (value: string | null) => Promise<void>;
}

/** Closes with 'answered' or 'later'. */
@Component({
  selector: 'st-question-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './question-dialog.html',
  styleUrl: './question-dialog.css',
})
export class QuestionDialog {
  readonly ref = inject<DialogRef<'answered' | 'later'>>(DialogRef);
  private readonly data = inject<QuestionData>(DIALOG_DATA);
  readonly q = this.data.question;
  /** The selected AI CLI's short name. */
  readonly name = inject(Workspace).agentName;
  readonly text = signal('');
  readonly sending = signal(false);
  private readonly field = viewChild<ElementRef<HTMLInputElement>>('field');

  constructor() {
    afterNextRender(() => this.field()?.nativeElement.focus());
  }

  async send(value: string | null) {
    if (value !== null && !value.trim()) return;
    this.sending.set(true);
    try {
      await this.data.answer(value === null ? null : value.trim());
      this.ref.close('answered');
    } finally {
      this.sending.set(false);
    }
  }
}
