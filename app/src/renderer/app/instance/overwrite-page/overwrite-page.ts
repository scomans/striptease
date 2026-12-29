// Overwrite folder (PLAN Phase 4): browse what tools wrote there, move it into a mod,
// make a new mod from it, or discard it (into the instance's trash). Overwrite rules
// (PLAN Phase 9) do that automatically for known files after a program exits.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { OverwriteEntry, OverwriteRule, OverwriteRules } from '../../../../shared/backend-api';
import { Dialogs, validateModName } from '../../shell/dialogs';
import { formatSize } from '../../shell/format';
import { Pages } from '../../shell/pages';
import { Backend } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

@Component({
  selector: 'st-overwrite-page',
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
  /** Rules as edited; `saved` is the last state read from the instance. */
  readonly rules = signal<OverwriteRule[]>([]);
  readonly saved = signal<OverwriteRules | null>(null);
  readonly dirty = signal(false);
  /** Files marked as logs: not listed here, and no action touches them. */
  readonly hiddenLogs = computed(() => {
    const s = this.saved();
    return s?.matches.filter((m) => s.rules[m.rule]?.action === 'log').length ?? 0;
  });
  /** Files that applying the rules moves or discards. */
  readonly applicable = computed(() => (this.saved()?.matches.length ?? 0) - this.hiddenLogs());
  readonly presets: { label: string; rule: OverwriteRule }[] = [
    { label: 'xEdit reference caches → discard', rule: rule('*.refcache', 'discard') },
    { label: 'SKSE plugin logs → mark as log', rule: rule('SKSE/Plugins/**/*.log', 'log') },
    { label: 'SKSE plugin logs → discard', rule: rule('SKSE/Plugins/**/*.log', 'discard') },
    { label: 'BodySlide output (meshes) → mod', rule: rule('meshes', 'move', 'BodySlide Output') },
  ];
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

  private async reload() {
    const s = this.ws.session();
    if (!s) return;
    const b = await this.backend.ready;
    try {
      let entries = await b.overwriteEntries(s.handle, this.path());
      // The folder vanished (moved away): go back to the top.
      if (!entries.length && this.path()) {
        this.path.set('');
        entries = await b.overwriteEntries(s.handle, '');
      }
      this.entries.set(entries);
      this.modNames.set(await b.modNames(s.handle));
      const rules = await b.overwriteRules(s.handle);
      this.saved.set(rules);
      if (!this.dirty()) this.rules.set(rules.rules);
    } catch (e) {
      this.error.set((e as Error).message);
    }
    this.picked.set(new Set());
  }

  open(path: string) {
    this.path.set(path);
    void this.reload();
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

  matchCount(rule: number): number {
    return this.saved()?.matches.filter((m) => m.rule === rule).length ?? 0;
  }

  patchRule(i: number, p: Partial<OverwriteRule>) {
    this.rules.update((l) => l.map((r, k) => (k === i ? { ...r, ...p } : r)));
    this.dirty.set(true);
  }

  addRule() {
    this.rules.update((l) => [...l, rule('', 'move', this.target())]);
    this.dirty.set(true);
  }

  addPreset(label: string) {
    const p = this.presets.find((x) => x.label === label);
    if (!p) return;
    this.rules.update((l) => [...l, { ...p.rule }]);
    this.dirty.set(true);
  }

  moveRule(i: number, by: number) {
    this.rules.update((l) => {
      const next = [...l];
      const [r] = next.splice(i, 1);
      if (r) next.splice(i + by, 0, r);
      return next;
    });
    this.dirty.set(true);
  }

  removeRule(i: number) {
    this.rules.update((l) => l.filter((_, k) => k !== i));
    this.dirty.set(true);
  }

  async saveRules() {
    const s = this.ws.session();
    if (!s) return;
    this.error.set('');
    try {
      const b = await this.backend.ready;
      await b.setOverwriteRules(s.handle, this.rules());
      this.dirty.set(false);
      // The rules decide which files are listed here.
      await this.reload();
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  async createTargets() {
    const names = this.saved()?.missingTargets.join(', ');
    await this.run(async (h) => (await this.backend.ready).overwriteRulesCreateTargets(h), `Created ${names}.`);
  }

  async applyRules() {
    const s = this.ws.session();
    if (!s) return;
    this.error.set('');
    try {
      const r = await (await this.backend.ready).overwriteRulesApply(s.handle);
      this.ws.afterEdit(r.edit);
      const skipped = r.skipped ? `, ${r.skipped} skipped (missing target mod)` : '';
      this.info.set(`Rules applied: ${r.moved} moved, ${r.discarded} discarded${skipped}.`);
      setTimeout(() => this.info.set(''), 5000);
      if (!r.edit) void this.reload();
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

function rule(pattern: string, action: OverwriteRule['action'], target = ''): OverwriteRule {
  return { pattern, action, target, enabled: true };
}
