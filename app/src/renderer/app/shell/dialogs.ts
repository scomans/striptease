// Opening modal dialogs (CDK overlay), the text prompt, and mod name validation.
import { Dialog } from '@angular/cdk/dialog';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { PromptDialog, type PromptData } from './prompt-dialog/prompt-dialog';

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

  /**
   * Opens a component as a modal dialog and resolves with its result. The focus goes to the
   * first control, or to the element `focus` (a CSS selector) names.
   */
  open<R, D = unknown>(component: new (...args: never[]) => unknown, data?: D, focus = 'first-tabbable'): Promise<R | undefined> {
    const ref = this.dialog.open<R, D>(component as never, {
      data,
      hasBackdrop: true,
      backdropClass: 'cdk-overlay-dark-backdrop',
      disableClose: true,
      autoFocus: focus,
    });
    // Escape and a click on the backdrop close it, but not Escape in the terminal, which
    // stays usable below dialogs (AI CLIs take Escape to interrupt).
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
