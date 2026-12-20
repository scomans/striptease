// A change set on the Changes page.
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
} from '@angular/core';

import type { AppliedUpdate, ChangeSet, FomodSuggestion } from '../../../../shared/backend-api';
import { ApplyProgress } from '../apply-progress/apply-progress';
import { opSummary, when } from '../change-text';
import { ListDiffView } from '../list-diff-view/list-diff-view';
import { Installer } from '../../downloads/installer';
import { Backend } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

export type ChangeAction = 'apply' | 'reject' | 'undo' | 'refresh';

const STATUS: Record<ChangeSet['status'], string> = {
  pending: 'waiting for approval',
  queued: 'approved, waiting for MO2 to close',
  applied: 'applied',
  rejected: 'rejected',
  undone: 'undone',
  failed: 'failed',
};

/** A change set: title, reason, operations with their reasons, preview and actions. */
@Component({
  selector: 'st-change-set-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ListDiffView, ApplyProgress],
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
  /** The mod whose update is being installed with installer choices. */
  readonly installing = signal('');
  /** Updates the apply left for installer choices that have an archive. */
  /** What a label adds to a mod: the entries of `after` it did not have before. */
  added(l: { before: string[]; after: string[] }): string {
    return l.after.filter((x) => !l.before.includes(x)).join(', ');
  }

  readonly choicesLeft = computed(() => (this.set().result?.updates ?? []).filter((u) => u.needsChoices && u.file));
  readonly tab = linkedSignal(() => this.startTab());
  /** Some updates were not installed (skipped or need installer choices). */
  readonly applyBad = computed(
    () => this.set().status === 'failed' || !!this.set().result?.updates?.some((u) => u.skipped || u.needsChoices),
  );
  readonly riskText: Record<string, string> = { low: 'low risk', medium: 'check first', high: 'risky' };
  readonly status = STATUS;
  readonly summary = opSummary;
  readonly when = when;

  private readonly installer = inject(Installer);
  private readonly backend = inject(Backend);
  readonly ws = inject(Workspace);
  /** Installer choices the AI CLI suggested in this instance, by mod. */
  readonly suggested = signal<Record<string, FomodSuggestion>>({});
  readonly suggestedCount = computed(() => {
    const sg = this.suggested();
    return this.choicesLeft().filter((u) => sg[u.mod]?.file === u.file).length;
  });

  /** Installs one update with the installer dialogs; false when it was not installed. */
  async installByHand(u: AppliedUpdate): Promise<boolean> {
    const dir = this.ws.session()?.instanceDir;
    if (!u.file || !dir) return false;
    this.installing.set(u.mod);
    try {
      const done = await this.installer.installUpdate(u.file, u.mod);
      if (!done) return false;
      await this.ws.aiAction(async () => (await this.backend.ready).changeSetUpdateByHand(dir, this.set().id, u.mod));
      return true;
    } finally {
      this.installing.set('');
    }
  }

  /** Goes through every update that needs choices; stops when one is cancelled. */
  async installAll() {
    for (const u of this.choicesLeft()) if (!(await this.installByHand(u))) break;
  }

  constructor() {
    // Suggestions arrive through the AI state's change counter; only sets that wait for choices ask.
    effect(() => {
      this.ws.ai();
      const dir = this.ws.session()?.instanceDir;
      if (!dir || !this.choicesLeft().length) return;
      void untracked(async () => this.suggested.set(await (await this.backend.ready).fomodSuggestions(dir)));
    });
    // Applying or undoing shows its progress (and then the result) in the Apply tab.
    effect(() => {
      const w = this.working();
      if (w === 'apply' || w === 'undo') untracked(() => this.tab.set('apply'));
    });
  }
}
