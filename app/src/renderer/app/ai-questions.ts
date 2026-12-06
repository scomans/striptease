// Questions the AI asks through the MCP tool `ask_user` (Phase 3). They appear below the
// header on every page; the waiting tool call gets the answer.
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import type { Question } from '../../shared/backend-api';
import { Backend } from './services';
import { Workspace } from './workspace';

@Component({
  selector: 'st-ai-questions',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @for (q of questions(); track q.id) {
      <form class="st-card question" (submit)="$event.preventDefault(); answer(q, text(q.id))">
        <span class="who">Claude asks</span>
        <div class="body">
          <p class="text">{{ q.question }}</p>
          @if (q.context) {
            <p class="muted small">{{ q.context }}</p>
          }
          <div class="answers">
            @for (c of q.choices; track c) {
              <button type="button" class="st-button" (click)="answer(q, c)">{{ c }}</button>
            }
            @if (q.allowText || !q.choices.length) {
              <input class="st-input" placeholder="Your answer" [value]="text(q.id)" (input)="setText(q.id, $any($event.target).value)" />
              <button type="submit" class="st-button primary" [disabled]="!text(q.id).trim()">Send</button>
            }
            <span class="st-spacer"></span>
            <button type="button" class="st-button ghost" title="Tell Claude you will not answer" (click)="answer(q, null)">Dismiss</button>
          </div>
        </div>
      </form>
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
    }
    :host:empty {
      display: none;
    }
    .question {
      display: flex;
      gap: var(--st-space-3);
      margin: var(--st-space-2) var(--st-space-2) 0;
      padding: var(--st-space-2) var(--st-space-3);
      border-color: var(--st-color-accent);
    }
    .who {
      color: var(--st-color-accent);
      font-weight: 600;
      white-space: nowrap;
    }
    .body {
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: var(--st-space-1);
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
    .answers {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--st-space-2);
    }
    .answers .st-input {
      flex: 1;
      min-width: 200px;
    }
  `,
})
export class AiQuestions {
  private readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly texts = signal<Record<number, string>>({});
  readonly questions = computed(() => (this.ws.ai()?.questions ?? []).filter((q) => q.status === 'open'));

  text(id: number): string {
    return this.texts()[id] ?? '';
  }

  setText(id: number, value: string) {
    this.texts.update((t) => ({ ...t, [id]: value }));
  }

  async answer(q: Question, value: string | null) {
    if (value !== null && !value.trim()) return;
    await this.ws.aiAction(async () => (await this.backend.ready).answerQuestion(q.id, value === null ? null : value.trim()));
  }
}
