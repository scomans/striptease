// A change set on the Changes page.
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, linkedSignal, output, untracked } from '@angular/core';

import type { ChangeSet } from '../../../../shared/backend-api';
import { ApplyProgress } from '../apply-progress/apply-progress';
import { opSummary, when } from '../change-text';
import { FileEditsView } from '../file-edits-view/file-edits-view';
import { ListDiffView } from '../list-diff-view/list-diff-view';
import { Installer } from '../../downloads/installer';
import { InstallerSuggestions } from '../../downloads/installer-suggestions';
import { LeftUpdates, leftUpdates } from '../left-updates';
import { formatSize } from '../../shell/format';
import { Workspace } from '../../shell/workspace';

export type ChangeAction = 'apply' | 'reject' | 'undo' | 'refresh';

const STATUS: Record<ChangeSet['status'], string> = {
  pending: 'waiting for approval',
  queued: 'approved, waiting for MO2 to close',
  applied: 'applied',
  rejected: 'rejected',
  withdrawn: 'withdrawn, cannot be applied any more',
  undone: 'undone',
  failed: 'failed',
};

/** A change set: title, reason, operations with their reasons, preview and actions. */
@Component({
  selector: 'st-change-set-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ListDiffView, FileEditsView, ApplyProgress],
  templateUrl: './change-set-card.html',
  styleUrl: './change-set-card.css',
})
export class ChangeSetCard {
  readonly set = input.required<ChangeSet>();
  readonly requested = input(false);
  readonly act = output<ChangeAction>();
  /** The action running on this set (buttons disabled, progress shown). */
  readonly working = input<ChangeAction | null>(null);
  readonly workingText: Record<ChangeAction, string> = {
    apply: 'Applying…',
    refresh: 'Refreshing the preview…',
    reject: 'Rejecting…',
    undo: 'Undoing…',
  };
  readonly updateFiles = computed(() =>
    this.set().ops.flatMap((o) => (o.op === 'updateMod' ? [{ modId: o.modId, fileId: o.fileId, name: o.mod }] : [])),
  );
  /** Info: the reason and the operations; Changes: the preview of what applying does. */
  /** Tab to start on (the Changes page opens the Apply tab of sets applied from here). */
  readonly startTab = input<'info' | 'changes' | 'apply'>('info');
  /** Whether the details (tabs, actions) start shown; a running action shows them. */
  readonly expanded = input(true);
  readonly open = linkedSignal(() => this.expanded() || !!this.working());
  /** What a label adds to a mod: the entries of `after` it did not have before. */
  added(l: { before: string[]; after: string[] }): string {
    return l.after.filter((x) => !l.before.includes(x)).join(', ');
  }

  readonly installer = inject(Installer);
  /** Updates the apply left for installer choices, without those already being installed. */
  readonly choicesLeft = computed(() => leftUpdates(this.set()).filter((u) => !this.installer.updates().has(u.mod)));
  readonly tab = linkedSignal(() => this.startTab());
  /** Some updates were not installed (skipped or need installer choices). */
  readonly applyBad = computed(
    () => this.set().status === 'failed' || !!this.set().result?.updates?.some((u) => u.skipped || u.needsChoices),
  );
  readonly riskText: Record<string, string> = { low: 'low risk', medium: 'check first', high: 'risky' };
  readonly status = STATUS;
  /** Who proposed or decided it, as shown. */
  readonly who = (actor: string | null) => (actor === 'ai' ? 'AI' : actor);
  readonly summary = opSummary;
  readonly when = when;
  readonly size = formatSize;

  readonly left = inject(LeftUpdates);
  readonly ws = inject(Workspace);
  /** Installer choices the AI CLI picked, also when they equal last time's. */
  readonly suggestions = inject(InstallerSuggestions);
  readonly suggestedCount = computed(() => this.choicesLeft().filter((u) => this.suggestions.for(u)).length);

  constructor() {
    // Applying or undoing shows its progress (and then the result) in the Apply tab.
    effect(() => {
      const w = this.working();
      if (w === 'apply' || w === 'undo') untracked(() => this.tab.set('apply'));
    });
  }
}
