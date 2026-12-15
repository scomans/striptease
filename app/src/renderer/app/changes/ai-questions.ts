// Questions the AI asks through the MCP tool `ask_user` (Phase 3). A new question opens
// as a dialog over the current page; "Later" closes it into a slim banner below the
// header (the waiting tool call keeps waiting). The waiting tool call gets the answer.
import { Dialog, DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import type { Question } from '../../../shared/backend-api';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';

interface QuestionData {
  question: Question;
  /** Sends the answer (null: dismissed); resolves when the backend has it. */
  answer: (value: string | null) => Promise<void>;
}

/** Closes with 'answered' or 'later'. */
@Component({
  selector: 'st-question-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form class="st-dialog question" role="dialog" [attr.aria-label]="name() + ' asks'" (submit)="$event.preventDefault(); send(text())">
      <span class="who st-ai">{{ name() }} asks</span>
      <p class="text">{{ q.question }}</p>
      @if (q.context) {
        <p class="muted small">{{ q.context }}</p>
      }
      @if (q.choices.length) {
        <div class="choices">
          @for (c of q.choices; track c) {
            <button type="button" class="st-button" [disabled]="sending()" (click)="send(c)">{{ c }}</button>
          }
        </div>
      }
      @if (q.allowText || !q.choices.length) {
        <div class="free">
          <input
            #field
            class="st-input"
            placeholder="Your answer"
            [value]="text()"
            [disabled]="sending()"
            (input)="text.set($any($event.target).value)"
          />
          <button type="submit" class="st-button primary" [disabled]="!text().trim() || sending()">
            {{ sending() ? 'Sending…' : 'Send' }}
          </button>
        </div>
      }
      <div class="buttons">
        <button
          type="button"
          class="st-button ghost"
          [title]="'Tell ' + name() + ' you will not answer'"
          [disabled]="sending()"
          (click)="send(null)"
        >
          Don't answer
        </button>
        <span class="st-spacer"></span>
        <button type="button" class="st-button ghost" title="Close; the question stays open below the header" (click)="ref.close('later')">
          Later
        </button>
      </div>
    </form>
  `,
  styles: `
    .question {
      width: min(560px, 90vw);
      border-color: var(--st-color-accent);
    }
    .who {
      color: var(--st-color-accent);
      font-weight: 600;
    }
    p {
      margin: 0;
    }
    .text {
      white-space: pre-wrap;
    }
    .small {
      font-size: var(--st-font-size-small);
      white-space: pre-wrap;
    }
    .choices {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
    }
    .choices .st-button {
      width: 100%;
      box-sizing: border-box;
      justify-content: flex-start;
      text-align: left;
      white-space: normal;
      padding: var(--st-space-2) var(--st-space-3);
    }
    .free {
      display: flex;
      gap: var(--st-space-2);
    }
    .free .st-input {
      flex: 1;
    }
    .buttons {
      display: flex;
      gap: var(--st-space-2);
    }
  `,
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

/** Opens open questions as dialogs; questions put off with "Later" wait in a banner. */
@Component({
  selector: 'st-ai-questions',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @for (q of later(); track q.id) {
      <div class="st-banner ask">
        <strong class="who st-ai">{{ ws.agentName() }} asks</strong>
        <span class="text" [title]="q.question">{{ q.question }}</span>
        <button class="st-button primary" (click)="show(q)">Answer…</button>
      </div>
    }
  `,
  styles: `
    :host {
      display: contents;
    }
    .ask {
      margin: var(--st-space-2) var(--st-space-2) 0;
      background: color-mix(in srgb, var(--st-color-accent) 16%, transparent);
    }
    .who {
      color: var(--st-color-accent);
      white-space: nowrap;
    }
    .text {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
  `,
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
