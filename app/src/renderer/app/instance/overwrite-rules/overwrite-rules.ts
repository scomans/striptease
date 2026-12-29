// The rules panel of the Overwrite page (PLAN Phase 9): edit, order, save and apply the
// overwrite rules, and take over the ones the AI CLI suggests for the files there now.
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';

import type { OverwriteCoverage, OverwriteRule, OverwriteRules, OverwriteSuggestions } from '../../../../shared/backend-api';
import { Backend } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

/** Wait for a pause in typing before counting the files again. */
const COUNT_DELAY_MS = 200;

@Component({
  selector: 'st-overwrite-rules',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './overwrite-rules.html',
  styleUrl: './overwrite-rules.css',
})
export class OverwriteRulesPanel {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);

  /** The rules as last read from the instance. */
  readonly saved = input.required<OverwriteRules | null>();
  readonly modNames = input.required<string[]>();
  /** Files are counted only while the panel is open. */
  readonly open = input.required<boolean>();
  readonly closed = output();
  /** The saved rules or the files changed. */
  readonly changed = output();

  /** The rules as edited. */
  readonly rules = signal<OverwriteRule[]>([]);
  readonly dirty = signal(false);
  readonly error = signal('');
  readonly info = signal('');
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly presets: { label: string; rule: OverwriteRule }[] = [
    { label: 'xEdit reference caches → discard', rule: rule('*.refcache', 'discard') },
    { label: 'SKSE plugin logs → mark as log', rule: rule('SKSE/Plugins/**/*.log', 'log') },
    { label: 'SKSE plugin logs → discard', rule: rule('SKSE/Plugins/**/*.log', 'discard') },
    { label: 'BodySlide output (meshes) → mod', rule: rule('meshes', 'move', 'BodySlide Output') },
  ];
  /** Files that applying the saved rules moves or discards. */
  readonly applicable = computed(() => {
    const s = this.saved();
    return s?.matches.filter((m) => s.rules[m.rule]?.action !== 'log').length ?? 0;
  });

  private readonly stored = signal<OverwriteSuggestions>({ summary: '', rules: [] });
  readonly summary = computed(() => this.stored().summary);
  /** What the AI suggested and the rules do not have yet. */
  readonly suggestions = computed(() => {
    const have = new Set(this.rules().map((r) => r.pattern.toLowerCase()));
    return this.stored().rules.filter((r) => !have.has(r.pattern.toLowerCase()));
  });
  /** Counts for the edited rules, followed by the suggestions; null until counted. */
  private readonly coverage = signal<OverwriteCoverage | null>(null);
  /** Files that neither a rule nor a suggestion takes. */
  readonly uncovered = computed(() => this.coverage()?.uncovered ?? 0);
  private readonly dir = computed(() => this.ws.session()?.instanceDir);

  constructor() {
    // Unsaved rules belong to the instance they were edited in.
    effect(() => {
      this.dir();
      untracked(() => this.dirty.set(false));
    });
    effect(() => {
      const s = this.saved();
      if (s && !untracked(this.dirty)) this.rules.set(s.rules);
    });
    // New suggestions announce themselves through the AI state's change counter.
    effect(() => {
      this.ws.ai();
      const dir = this.dir();
      untracked(() => void this.loadSuggestions(dir));
    });
    effect((onCleanup) => {
      if (!this.open()) return;
      this.saved(); // read again whenever the files change
      const handle = this.ws.session()?.handle;
      const rules = [...this.rules(), ...this.suggestions().map(toRule)];
      let current = true;
      const timer = setTimeout(async () => {
        if (handle === undefined) return;
        const c = await (await this.backend.ready).overwriteCoverage(handle, rules).catch(() => null);
        if (current) this.coverage.set(c);
      }, COUNT_DELAY_MS);
      onCleanup(() => {
        current = false;
        clearTimeout(timer);
      });
    });
  }

  private async loadSuggestions(dir: string | undefined) {
    const none = { summary: '', rules: [] };
    const stored = dir ? await (await this.backend.ready).overwriteSuggestions(dir).catch(() => none) : none;
    if (this.dir() === dir) this.stored.set(stored);
  }

  /** Files the rule at `i` takes; suggestions count on behind the rules. */
  count(i: number): string {
    const n = this.coverage()?.counts[i];
    return n === undefined ? '' : `${n} ${n === 1 ? 'file' : 'files'}`;
  }

  isInstalled(mod: string): boolean {
    return this.modNames().some((m) => m.toLowerCase() === mod.trim().toLowerCase());
  }

  private edit(change: (rules: OverwriteRule[]) => OverwriteRule[]) {
    this.rules.update(change);
    this.dirty.set(true);
  }

  patch(i: number, p: Partial<OverwriteRule>) {
    this.edit((l) => l.map((r, k) => (k === i ? { ...r, ...p } : r)));
  }

  add(...rules: OverwriteRule[]) {
    this.edit((l) => [...l, ...rules]);
  }

  addEmpty() {
    this.add(rule('', 'move'));
  }

  addPreset(label: string) {
    const p = this.presets.find((x) => x.label === label);
    if (p) this.add({ ...p.rule });
  }

  move(i: number, by: number) {
    this.edit((l) => {
      const next = [...l];
      next.splice(i + by, 0, ...next.splice(i, 1));
      return next;
    });
  }

  remove(i: number) {
    this.edit((l) => l.filter((_, k) => k !== i));
  }

  revert() {
    this.rules.set(this.saved()?.rules ?? []);
    this.dirty.set(false);
    this.error.set('');
  }

  accept(suggested: OverwriteSuggestions['rules']) {
    this.add(...suggested.map(toRule));
  }

  async dismiss(suggested: OverwriteSuggestions['rules']) {
    await this.drop(suggested.map((r) => r.pattern));
  }

  /** Forgets stored suggestions; `ws.ai` then reports the change. */
  private async drop(patterns: string[]) {
    const dir = this.dir();
    if (!dir || !patterns.length) return;
    await (await this.backend.ready).dropOverwriteSuggestions(dir, patterns);
    await this.loadSuggestions(dir);
  }

  private async run(f: (handle: number) => Promise<string>) {
    const s = this.ws.session();
    if (!s) return;
    this.error.set('');
    this.info.set('');
    try {
      this.info.set(await f(s.handle));
      setTimeout(() => this.info.set(''), 5000);
      this.changed.emit();
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    }
  }

  async save() {
    await this.run(async (h) => {
      const rules = this.rules();
      await (await this.backend.ready).setOverwriteRules(h, rules);
      this.dirty.set(false);
      // Suggestions that are rules now must not come back when the rule is removed later.
      const open = new Set(this.suggestions());
      await this.drop(
        this.stored()
          .rules.filter((r) => !open.has(r))
          .map((r) => r.pattern),
      );
      return 'Rules saved.';
    });
  }

  async createTargets() {
    const names = this.saved()?.missingTargets.join(', ');
    await this.run(async (h) => {
      this.ws.afterEdit(await (await this.backend.ready).overwriteRulesCreateTargets(h));
      return `Created ${names}.`;
    });
  }

  async apply() {
    await this.run(async (h) => {
      const r = await (await this.backend.ready).overwriteRulesApply(h);
      this.ws.afterEdit(r.edit);
      if (r.error) this.error.set(`${r.failed} ${r.failed === 1 ? 'file' : 'files'} could not be moved. ${r.error}`);
      const skipped = r.skipped ? `, ${r.skipped} skipped (missing target mod)` : '';
      return `Rules applied: ${r.moved} moved, ${r.discarded} discarded${skipped}.`;
    });
  }
}

function rule(pattern: string, action: OverwriteRule['action'], target = ''): OverwriteRule {
  return { pattern, action, target, enabled: true };
}

function toRule({ pattern, action, target }: OverwriteSuggestions['rules'][number]): OverwriteRule {
  return rule(pattern, action, target);
}
