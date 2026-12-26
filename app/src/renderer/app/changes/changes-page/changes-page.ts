// Changes page (PLAN 4.6.6, 4.6.7, 4.10, Phase 3): change sets waiting for approval,
// the history with undo, the autonomy setting, LOOT user rules and named backups.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { Autonomy, BackupInfo, ChangeSet, LootRules, RestoreParts, ToolRun } from '../../../../shared/backend-api';
import { type ChangeAction, ChangeSetCard } from '../change-set-card/change-set-card';
import { when, whenFull } from '../change-text';
import { RestoreDialog, type RestoreDialogData } from '../restore-dialog/restore-dialog';
import { LeftUpdates, leftUpdates } from '../left-updates';
import { buildTimeline } from '../timeline';
import { Dialogs } from '../../shell/dialogs';
import { Backend } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

/**
 * Sets applied or undone in this app run: their card (also in the history) opens on the
 * Apply tab. Module state, so it survives leaving the page.
 */
const actedSets = signal<ReadonlySet<number>>(new Set());

type PageTab = 'approval' | 'rules' | 'backups' | 'history' | 'timeline';
const pageTab = signal<PageTab>('approval');

const SOURCE: Record<BackupInfo['source'], string> = {
  snapshot: 'S.T.R.I.P.T.E.A.S.E.',
  mo2: 'MO2 backup',
  session: 'Editor backup',
  mo2Improved: 'MO2 Improved',
};

const KIND: Record<string, string> = {
  backup: 'named',
  auto: 'automatic',
  beforeRestore: 'before restore',
  imported: 'imported',
};

@Component({
  selector: 'st-changes-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ChangeSetCard],
  templateUrl: './changes-page.html',
  styleUrl: './changes-page.css',
})
export class ChangesPage {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly dialogs = inject(Dialogs);
  private readonly left = inject(LeftUpdates);

  readonly source = SOURCE;
  readonly kind = KIND;
  readonly sourceFilters = (Object.keys(SOURCE) as BackupInfo['source'][]).map((id) => ({ id, label: SOURCE[id] }));

  readonly autonomy = computed<Autonomy>(() => this.ws.ai()?.autonomy ?? { level: 'propose', maxSize: 5 });
  readonly open = computed(() => this.ws.ai()?.open ?? []);
  readonly requested = computed(() => new Set(this.ws.ai()?.requested ?? []));
  readonly history = signal<ChangeSet[]>([]);
  private readonly allSets = signal<ChangeSet[]>([]);
  private readonly runs = signal<ToolRun[]>([]);
  readonly timeline = computed(() => buildTimeline(this.allSets(), this.runs(), this.ws.session()?.profile ?? ''));
  readonly when = when;
  readonly whenFull = whenFull;
  readonly rules = signal<LootRules | null>(null);
  readonly backups = signal<BackupInfo[]>([]);
  readonly importOffer = signal(0);
  readonly shownSources = signal(new Set<BackupInfo['source']>(['snapshot', 'mo2', 'mo2Improved']));
  readonly shownBackups = computed(() => this.backups().filter((b) => this.shownSources().has(b.source)));

  constructor() {
    // Reload history, rules and backups whenever the AI state or the lists change.
    effect(() => {
      this.ws.ai();
      this.ws.editSeq();
      untracked(() => void this.reload());
    });
    void this.loadOffer();
    // The AI asks for a decision: show it.
    let asked = 0;
    effect(() => {
      const n = this.requested().size;
      if (n > asked) this.tab.set('approval');
      asked = n;
    });
    // A running apply shows its result on the Apply tab afterwards, too.
    effect(() => {
      const running = this.applying();
      if ([...running].some((id) => !untracked(this.acted).has(id))) this.acted.update((s) => new Set([...s, ...running]));
    });
  }

  private async reload() {
    const s = this.ws.session();
    if (!s) return;
    const backend = await this.backend.ready;
    try {
      const [all, rules] = await Promise.all([backend.changeSets(s.instanceDir, false, 50), backend.lootRules(s.instanceDir, s.profile)]);
      if (this.ws.session()?.handle !== s.handle) return;
      this.allSets.set(all);
      this.runs.set(await backend.toolRuns(s.instanceDir, 200));
      this.history.set(all.filter((c) => c.status !== 'pending' && c.status !== 'queued'));
      this.rules.set(rules);
      this.backups.set(await backend.backups(s.handle));
    } catch (e) {
      this.ws.editError.set((e as Error).message);
    }
  }

  private async loadOffer() {
    const s = this.ws.session();
    if (!s) return;
    try {
      this.importOffer.set(await (await this.backend.ready).mo2ImprovedSnapshotsOffer(s.handle));
    } catch {
      this.importOffer.set(0);
    }
  }

  sourceCount(id: BackupInfo['source']): number {
    return this.backups().filter((b) => b.source === id).length;
  }

  toggleSource(id: BackupInfo['source']) {
    this.shownSources.update((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }

  async setLevel(level: Autonomy['level']) {
    await this.saveAutonomy({ ...this.autonomy(), level });
  }

  async setMax(maxSize: number) {
    if (!Number.isFinite(maxSize)) return;
    await this.saveAutonomy({ ...this.autonomy(), maxSize: Math.min(50, Math.max(1, Math.round(maxSize))) });
  }

  private async saveAutonomy(value: Autonomy) {
    const s = this.ws.session();
    if (!s) return;
    await this.ws.aiAction(async () => (await this.backend.ready).setAutonomy(s.instanceDir, value));
  }

  /** Change sets with a running action (their card shows progress). */
  readonly working = signal<ReadonlyMap<number, ChangeAction>>(new Map());
  readonly acted = actedSets;
  readonly tabs: { id: PageTab; label: string }[] = [
    { id: 'approval', label: 'Waiting for approval' },
    { id: 'rules', label: 'LOOT user rules' },
    { id: 'backups', label: 'Backups' },
    { id: 'history', label: 'History' },
    { id: 'timeline', label: 'Timeline' },
  ];
  /** The open tab (kept when the page is left and opened again). */
  readonly tab = pageTab;
  tabCount(id: PageTab): number {
    switch (id) {
      case 'approval':
        return this.open().length;
      case 'rules':
        return this.rules()?.rules.length ?? 0;
      case 'backups':
        return this.shownBackups().length;
      case 'history':
      case 'timeline':
        return 0;
    }
  }
  /** Change sets the backend is applying (also those started elsewhere or before a page switch). */
  readonly applying = computed(() => new Set((this.ws.ai()?.applying ?? []).map((a) => a.id)));
  workingOf(id: number): ChangeAction | null {
    return this.working().get(id) ?? (this.applying().has(id) ? 'apply' : null);
  }

  async act(c: ChangeSet, action: ChangeAction) {
    if (!this.workingOf(c.id)) await this.run(c, action);
  }

  /** Runs the backend call of an action with the card showing its progress. */
  private async during<T>(c: ChangeSet, action: ChangeAction, f: () => Promise<T>): Promise<T | undefined> {
    this.working.update((m) => new Map(m).set(c.id, action));
    if (action === 'apply' || action === 'undo') this.acted.update((s) => new Set(s).add(c.id));
    try {
      return await this.ws.aiAction(f);
    } finally {
      this.working.update((m) => {
        const n = new Map(m);
        n.delete(c.id);
        return n;
      });
    }
  }

  private async run(c: ChangeSet, action: ChangeAction) {
    const s = this.ws.session();
    if (!s) return;
    const backend = await this.backend.ready;
    const dir = s.instanceDir;
    switch (action) {
      case 'apply': {
        const done = await this.during(c, action, () => backend.changeSetApply(dir, c.id, c.revision));
        const left = done ? leftUpdates(done) : [];
        if (!left.length || this.ws.session()?.instanceDir !== dir) return;
        // The set is in the history now: show it there, for installers the user cancels.
        this.tab.set('history');
        await this.left.install(c.id, left);
        break;
      }
      case 'refresh':
        await this.during(c, action, () => backend.changeSetRefresh(dir, c.id));
        break;
      case 'reject': {
        const note = await this.dialogs.prompt({
          title: `Reject change set #${c.id}`,
          label: 'Why? (the AI gets this note)',
          value: 'Not wanted',
          ok: 'Reject',
        });
        if (note === undefined) return;
        await this.during(c, action, () => backend.changeSetReject(dir, c.id, note));
        break;
      }
      case 'undo': {
        if (!c.snapshotId) return;
        const ok = await this.dialogs.open<RestoreParts, RestoreDialogData>(RestoreDialog, {
          handle: s.handle,
          id: `snap:${c.snapshotId}`,
          title: `Undo change set #${c.id}: ${c.title}`,
          undo: true,
        });
        if (!ok) return;
        const r = await this.during(c, action, () => backend.changeSetUndo(dir, c.id));
        const missing = [...(r?.restore?.missingMods ?? []), ...(r?.restore?.missingPlugins ?? [])];
        if (missing.length) this.ws.editError.set(`Undone; not available any more and skipped: ${missing.join(', ')}`);
        break;
      }
    }
  }

  async removeRule(plugin: string) {
    const s = this.ws.session();
    if (!s) return;
    const backend = await this.backend.ready;
    await this.ws.aiAction(() =>
      backend.userChange(s.instanceDir, s.profile, `Remove LOOT rule of ${plugin}`, [
        { op: 'removeLootRule', plugin, reason: 'Removed on the Changes page' },
      ]),
    );
  }

  async createBackup() {
    const s = this.ws.session();
    if (!s) return;
    const name = await this.dialogs.prompt({
      title: 'Create backup',
      label: 'Name',
      value: `Backup ${new Date().toLocaleString()}`,
      ok: 'Create',
    });
    if (!name) return;
    const backend = await this.backend.ready;
    await this.ws.edit(async () => backend.backupCreate(s.handle, name, ''));
    await this.reload();
  }

  async edit(b: BackupInfo) {
    const s = this.ws.session();
    if (!s) return;
    const name = await this.dialogs.prompt({ title: 'Rename backup', label: 'Name', value: b.name, ok: 'Save' });
    if (!name) return;
    const note = await this.dialogs.prompt({
      title: 'Backup note',
      label: 'Note (optional, "-" for none)',
      value: b.note || '-',
      ok: 'Save',
    });
    const backend = await this.backend.ready;
    await this.ws.edit(async () => backend.backupEdit(s.handle, b.id, name, note === undefined ? b.note : note === '-' ? '' : note));
    await this.reload();
  }

  async remove(b: BackupInfo) {
    const s = this.ws.session();
    if (!s) return;
    const ok = await this.dialogs.prompt({
      title: `Remove backup "${b.name}"?`,
      label: 'It is moved to .striptease/trash/snapshots. Type "remove" to confirm.',
      ok: 'Remove',
      validate: (v) => (v.toLowerCase() === 'remove' ? null : 'Type "remove"'),
    });
    if (!ok) return;
    const backend = await this.backend.ready;
    await this.ws.edit(async () => backend.backupRemove(s.handle, b.id));
    await this.reload();
  }

  async restore(b: BackupInfo) {
    const s = this.ws.session();
    if (!s) return;
    const parts = await this.dialogs.open<RestoreParts, RestoreDialogData>(RestoreDialog, {
      handle: s.handle,
      id: b.id,
      title: `Restore "${b.name}"`,
      info: b,
    });
    if (!parts) return;
    const backend = await this.backend.ready;
    const r = await this.ws.aiAction(() => backend.backupRestore(s.handle, b.id, parts));
    if (r && (r.missingMods.length || r.missingPlugins.length)) {
      this.ws.editError.set(`Restored; not available any more and skipped: ${[...r.missingMods, ...r.missingPlugins].join(', ')}`);
    }
  }

  async importSnapshots(accept: boolean) {
    const s = this.ws.session();
    if (!s) return;
    const backend = await this.backend.ready;
    await this.ws.edit(async () => backend.importMo2ImprovedSnapshots(s.handle, accept));
    this.importOffer.set(0);
    await this.reload();
  }
}
