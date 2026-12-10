// Small reusable dialogs (CDK overlay): text prompt and choice from a list.
import { Dialog, DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, type ElementRef, Injectable, afterNextRender, inject, signal, viewChild } from '@angular/core';
import { firstValueFrom } from 'rxjs';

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
  template: `
    <form class="st-dialog small" role="dialog" [attr.aria-label]="data.title" (submit)="$event.preventDefault(); ok()">
      <h1>{{ data.title }}</h1>
      @if (data.label) {
        <label class="muted" for="st-prompt">{{ data.label }}</label>
      }
      <input #field id="st-prompt" class="st-input" [value]="value()" (input)="value.set($any($event.target).value)" />
      @if (error()) {
        <div class="st-banner">{{ error() }}</div>
      }
      <div class="buttons">
        <button type="button" class="st-button ghost" (click)="ref.close()">Cancel</button>
        <button type="submit" class="st-button primary" [disabled]="!value().trim()">{{ data.ok ?? 'OK' }}</button>
      </div>
    </form>
  `,
  styles: `
    .small {
      width: min(440px, 90vw);
    }
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    .buttons {
      display: flex;
      justify-content: flex-end;
      gap: var(--st-space-2);
    }
  `,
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

/** Glob patterns whose conflicts do not count (PLAN 4.10). Closes with the new list. */
@Component({
  selector: 'st-ignored-conflicts-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form class="st-dialog small" role="dialog" aria-label="Ignored conflicts" (submit)="$event.preventDefault(); ok()">
      <h1>Ignored conflicts</h1>
      <p class="muted">
        Files matching one of these patterns still come from the winning mod, but they do not count as a conflict (markers, counts, conflict
        lists). One pattern per line: <code>*.txt</code> and <code>readme*</code> match file names, <code>fomod/*</code> or
        <code>textures/**/*.png</code> match paths inside Data. Files hidden with <code>.mohidden</code> never count.
      </p>
      <textarea #field class="st-input area" rows="8" [value]="text()" (input)="text.set($any($event.target).value)"></textarea>
      <div class="buttons">
        <button type="button" class="st-button ghost" (click)="ref.close()">Cancel</button>
        <button type="submit" class="st-button primary">Save</button>
      </div>
    </form>
  `,
  styles: `
    .small {
      width: min(520px, 90vw);
    }
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    .area {
      width: 100%;
      height: auto;
      padding: var(--st-space-1) var(--st-space-2);
      font-family: var(--st-font-mono, monospace);
      resize: vertical;
    }
    .buttons {
      display: flex;
      justify-content: flex-end;
      gap: var(--st-space-2);
    }
  `,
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

@Injectable({ providedIn: 'root' })
export class Dialogs {
  private readonly dialog = inject(Dialog);

  /** Asks for a line of text; `undefined` when cancelled. */
  prompt(data: PromptData): Promise<string | undefined> {
    const ref = this.dialog.open<string, PromptData>(PromptDialog, {
      data,
      hasBackdrop: true,
      backdropClass: 'cdk-overlay-dark-backdrop',
    });
    return firstValueFrom(ref.closed);
  }

  /** Opens a component as a modal dialog and resolves with its result. */
  open<R, D = unknown>(component: new (...args: never[]) => unknown, data?: D): Promise<R | undefined> {
    const ref = this.dialog.open<R, D>(component as never, {
      data,
      hasBackdrop: true,
      backdropClass: 'cdk-overlay-dark-backdrop',
      disableClose: true,
    });
    // Escape and a click on the backdrop close it, but not Escape in the terminal, which
    // stays usable below dialogs (Claude Code takes Escape to interrupt).
    ref.keydownEvents.subscribe((e) => {
      if (e.key === 'Escape' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !inTerminal(e.target)) {
        e.preventDefault();
        ref.close();
      }
    });
    ref.backdropClick.subscribe(() => ref.close());
    return firstValueFrom(ref.closed);
  }
}

function inTerminal(target: EventTarget | null): boolean {
  return target instanceof Element && !!target.closest('st-terminal-panel');
}

/** Separator titles: MO2 forbids characters that are invalid in folder names. */
export function validateModName(name: string): string | null {
  if (/[<>:"/\\|?*]/.test(name)) return 'Not allowed: < > : " / \\ | ? *';
  if (/[. ]$/.test(name)) return 'Must not end with a dot or space';
  return null;
}
