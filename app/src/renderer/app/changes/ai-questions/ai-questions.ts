// Questions the AI asks through the MCP tool `ask_user` (Phase 3). A new question opens
// as a dialog over the current page; "Later" closes it into a slim banner below the
// header (the waiting tool call keeps waiting). The waiting tool call gets the answer.
import { Dialog, type DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';

import type { Question } from '../../../../shared/backend-api';
import { QuestionDialog, type QuestionData } from '../question-dialog/question-dialog';
import { Backend } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

/** Opens open questions as dialogs; questions put off with "Later" wait in a banner. */
@Component({
  selector: 'st-ai-questions',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './ai-questions.html',
  styleUrl: './ai-questions.css',
})
export class AiQuestions {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly dialog = inject(Dialog);
  readonly questions = computed(() => (this.ws.ai()?.questions ?? []).filter((q) => q.status === 'open'));
  /** Questions the user put off ("Later"). */
  private readonly deferred = signal<ReadonlySet<number>>(new Set());
  readonly later = computed(() => this.questions().filter((q) => this.deferred().has(q.id)));
  private openRef: { id: number; ref: DialogRef<'answered' | 'later'> } | null = null;

  constructor() {
    effect(() => {
      const open = this.questions();
      const deferred = this.deferred();
      untracked(() => {
        // Answered elsewhere (MCP timeout, another window): close its dialog.
        if (this.openRef && !open.some((q) => q.id === this.openRef!.id)) {
          this.openRef.ref.close();
          this.openRef = null;
        }
        const next = open.find((q) => !deferred.has(q.id));
        if (next && !this.openRef) this.show(next);
      });
    });
    inject(DestroyRef).onDestroy(() => this.openRef?.ref.close());
  }

  show(q: Question) {
    if (this.openRef) {
      if (this.openRef.id === q.id) return;
      this.openRef.ref.close('later');
    }
    this.deferred.update((s) => {
      const n = new Set(s);
      n.delete(q.id);
      return n;
    });
    const ref = this.dialog.open<'answered' | 'later', QuestionData>(QuestionDialog, {
      data: { question: q, answer: (v) => this.answer(q, v) },
      hasBackdrop: true,
      backdropClass: 'cdk-overlay-dark-backdrop',
      disableClose: true,
    });
    this.openRef = { id: q.id, ref };
    ref.closed.subscribe((how) => {
      if (this.openRef?.ref === ref) this.openRef = null;
      if (how !== 'answered' && this.questions().some((x) => x.id === q.id)) this.deferred.update((s) => new Set(s).add(q.id));
      else {
        // The next open question, if any.
        const next = this.questions().find((x) => x.id !== q.id && !this.deferred().has(x.id));
        if (next && !this.openRef) this.show(next);
      }
    });
  }

  private async answer(q: Question, value: string | null): Promise<void> {
    await this.ws.aiAction(async () => (await this.backend.ready).answerQuestion(q.id, value));
  }
}
