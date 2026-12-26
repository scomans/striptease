// Installer options to review after the FOMOD of an installed mod changed (PLAN Phase 5).
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import type { ReviewEntry, ReviewItem, ReviewKind } from '../../../../shared/backend-api';
import { Workspace } from '../../shell/workspace';

const REVIEW_LABEL: Record<ReviewKind, string> = {
  recommended: 'recommended, not chosen',
  required: 'required, not chosen',
  notUsable: 'chosen, no longer usable',
  newStep: 'new step, not answered yet',
};

/** A group that takes one option while the installer recommends several, the chosen one included. */
interface OneOfSeveral {
  step: string;
  group: string;
  chosen: string;
  others: string[];
}

function oneOfSeveral(items: ReviewItem[]): OneOfSeveral[] {
  const out: OneOfSeveral[] = [];
  for (const { step, group, option, chosenInstead } of items) {
    if (chosenInstead === null) continue;
    const same = out.find((x) => x.step === step && x.group === group);
    if (same) same.others.push(option);
    else out.push({ step, group, chosen: chosenInstead, others: [option] });
  }
  return out;
}

@Component({
  selector: 'st-fomod-review',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './fomod-review-dialog.html',
  styleUrl: './fomod-review-dialog.css',
})
export class FomodReviewDialog {
  readonly ref = inject<DialogRef<ReviewEntry>>(DialogRef);
  readonly data = inject<{ entries: ReviewEntry[]; dismiss: (e: ReviewEntry) => Promise<void> }>(DIALOG_DATA);
  readonly entries = signal(this.data.entries);
  readonly rows = computed(() =>
    this.entries().map((entry) => ({
      entry,
      changes: entry.items.filter((i) => i.chosenInstead === null),
      oneOfSeveral: oneOfSeveral(entry.items),
    })),
  );
  readonly ws = inject(Workspace);

  askAgent() {
    this.ref.close();
    void this.ws.runInTerminal({ task: 'review-install-options' });
  }

  label(k: ReviewKind): string {
    return REVIEW_LABEL[k];
  }

  async dismiss(e: ReviewEntry) {
    await this.data.dismiss(e);
    this.entries.update((l) => l.filter((x) => x !== e));
  }
}
