// Desktop notifications for what the AI CLI waits for: the approval of a change set and
// answers to its questions. Off until turned on in the settings (AI assistant). The app
// shows both itself, so by default they only appear while its main window is not in front.
import { Injectable, effect, inject, untracked } from '@angular/core';

import type { AiState } from '../../../shared/backend-api';
import { Pages } from '../shell/pages';
import { Prefs } from '../shell/prefs';
import { Trpc } from '../shell/services';
import { Workspace } from '../shell/workspace';

interface Request {
  kind: 'review' | 'question';
  text: string;
}

/** What the AI waits for now, by a key that is unique across instances. */
function openRequests(dir: string, ai: AiState): Map<string, Request> {
  const out = new Map<string, Request>();
  for (const id of ai.requested) {
    const title = ai.open.find((c) => c.id === id)?.title ?? `Change set #${id}`;
    out.set(`${dir}\0review\0${id}`, { kind: 'review', text: title });
  }
  for (const q of ai.questions) if (q.status === 'open') out.set(`${dir}\0question\0${q.id}`, { kind: 'question', text: q.question });
  return out;
}

@Injectable({ providedIn: 'root' })
export class AiNotifications {
  private readonly ws = inject(Workspace);
  private readonly pages = inject(Pages);
  private readonly prefs = inject(Prefs);
  private readonly trpc = inject(Trpc).client;
  /** Requests of the latest state, with their notification if one was shown. */
  private known = new Map<string, Notification | null>();

  constructor() {
    effect(() => {
      const ai = this.ws.ai();
      untracked(() => {
        const dir = this.ws.session()?.instanceDir;
        // No state yet (another profile opens): keep what is known, so nothing is announced twice.
        if (ai && dir) this.update(openRequests(dir, ai));
        else if (!dir) this.update(new Map());
      });
    });
  }

  private update(open: Map<string, Request>): void {
    // Decided, answered or timed out: the notification is out of date.
    for (const [key, shown] of this.known) if (!open.has(key)) shown?.close();
    this.known = new Map([...open].map(([key, r]) => [key, this.known.has(key) ? this.known.get(key)! : this.announce(r)]));
  }

  private announce(r: Request): Notification | null {
    const wanted = r.kind === 'review' ? this.prefs.notifyReviews() : this.prefs.notifyQuestions();
    if (!wanted || (document.hasFocus() && !this.prefs.notifyInFront())) return null;
    const agent = this.ws.agentName();
    const n = new Notification(r.kind === 'review' ? `${agent} is waiting for your approval` : `${agent} has a question`, { body: r.text });
    n.onclick = () => {
      void this.trpc.focusMainWindow.mutate();
      // A question opens as a dialog over any page.
      if (r.kind === 'review') void this.pages.go('changes');
    };
    return n;
  }
}
