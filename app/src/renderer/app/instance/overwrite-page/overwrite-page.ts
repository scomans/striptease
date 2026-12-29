// Overwrite folder (PLAN Phase 4): browse what tools wrote there, move it into a mod,
// make a new mod from it, or discard it (into the instance's trash). Overwrite rules
// (PLAN Phase 9, `overwrite-rules/`) do that automatically for known files after a
// program exits.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { OverwriteEntry, OverwriteRules } from '../../../../shared/backend-api';
import { Dialogs, validateModName } from '../../shell/dialogs';
import { formatSize } from '../../shell/format';
import { Pages } from '../../shell/pages';
import { Backend } from '../../shell/services';
import { Workspace } from '../../shell/workspace';
import { OverwriteRulesPanel } from '../overwrite-rules/overwrite-rules';

@Component({
  selector: 'st-overwrite-page',
  imports: [OverwriteRulesPanel],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './overwrite-page.html',
  styleUrl: './overwrite-page.css',
})
export class OverwritePage {
  readonly ws = inject(Workspace);
  readonly pages = inject(Pages);
  private readonly backend = inject(Backend);
  private readonly dialogs = inject(Dialogs);
  readonly path = signal('');
  readonly entries = signal<OverwriteEntry[]>([]);
  readonly picked = signal<ReadonlySet<string>>(new Set());
  readonly modNames = signal<string[]>([]);
  readonly target = signal('');
  readonly error = signal('');
  readonly info = signal('');
  readonly size = formatSize;
  readonly rulesOpen = signal(false);
  /** The saved rules; the rules panel edits a copy. */
  readonly saved = signal<OverwriteRules | null>(null);
  /** Files marked as logs: not listed here, and no action touches them. */
  readonly hiddenLogs = computed(() => {
    const s = this.saved();
    return s?.matches.filter((m) => s.rules[m.rule]?.action === 'log').length ?? 0;
  });
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly crumbs = computed(() => {
    const parts = this.path().split('/').filter(Boolean);
    return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join('/') }));
  });
  readonly allPicked = computed(() => this.entries().length > 0 && this.entries().every((e) => this.picked().has(e.path)));
  readonly empty = computed(() => this.entries().length === 0);
  readonly validTarget = computed(() => this.modNames().includes(this.target()));
  /** What the actions apply to: the checked entries, else the whole current folder. */
  readonly scope = computed(() => (this.picked().size ? [...this.picked()] : this.path() ? [this.path()] : []));
  readonly scopeLabel = computed(() => {
    if (this.picked().size) return `${this.picked().size} selected`;
    return this.path() ? 'whole folder' : 'everything';
  });

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      if (s) untracked(() => void this.reload());
    });
  }

  /** Reads the open folder, the mods and the rules again. */
  async reload() {
    await this.loadFolder();
    const s = this.ws.session();
    if (!s) return;
    const b = await this.backend.ready;
    try {
      this.modNames.set(await b.modNames(s.handle));
      this.saved.set(await b.overwriteRules(s.handle));
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  /** Only the open folder: the rules go through all files, too slow for every click. */
  private async loadFolder() {
    const s = this.ws.session();
    if (!s) return;
    const b = await this.backend.ready;
    const path = this.path();
    try {
      let entries = await b.overwriteEntries(s.handle, path);
      if (this.path() !== path) return; // another folder was opened meanwhile
      // The folder vanished (moved away): go back to the top.
      if (!entries.length && path) {
        this.path.set('');
        entries = await b.overwriteEntries(s.handle, '');
      }
      this.entries.set(entries);
    } catch (e) {
      this.error.set((e as Error).message);
    }
    this.picked.set(new Set());
  }

  open(path: string) {
    this.path.set(path);
    void this.loadFolder();
  }

  pick(e: OverwriteEntry, on: boolean) {
    const next = new Set(this.picked());
    if (on) next.add(e.path);
    else next.delete(e.path);
    this.picked.set(next);
  }

  pickAll(on: boolean) {
    this.picked.set(new Set(on ? this.entries().map((e) => e.path) : []));
  }

  private async run(f: (handle: number) => Promise<unknown>, done: string) {
    const s = this.ws.session();
    if (!s) return;
    this.error.set('');
    try {
      const r = await f(s.handle);
      this.ws.afterEdit(r && typeof r === 'object' && 'modCount' in r ? (r as never) : undefined);
      this.info.set(done);
      setTimeout(() => this.info.set(''), 3000);
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    }
  }

  async moveToMod() {
    const mod = this.target();
    const paths = this.scope();
    await this.run(async (h) => (await this.backend.ready).overwriteToMod(h, paths, mod), `Moved into ${mod}.`);
  }

  async newMod() {
    const name = await this.dialogs.prompt({
      title: 'New mod from overwrite',
      label: 'The mod is enabled at the highest priority in this profile and added disabled to the others.',
      ok: 'Create',
      validate: (v) => validateModName(v) ?? (this.modNames().includes(v) ? 'A mod with this name exists' : null),
    });
    if (!name) return;
    const paths = this.scope();
    await this.run(async (h) => (await this.backend.ready).overwriteToNewMod(h, paths, name), `Created ${name}.`);
  }

  async discard() {
    const what = this.scopeLabel();
    if (!confirm(`Discard ${what} of the overwrite folder?\n\nThe files move to the instance's trash (.striptease/trash).`)) return;
    const paths = this.scope();
    await this.run(async (h) => (await this.backend.ready).overwriteDiscard(h, paths), 'Moved to the trash.');
  }
}
