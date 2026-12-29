// SKSE report (PLAN 4.6.2) with a what-if target: the next (unknown) game update, a
// known version, or none. A few hundred DLLs at most, so a plain table is enough.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { SkseDll, SkseReport, SkseState } from '../../../../shared/backend-api';
import { Backend } from '../../shell/services';
import { Pages } from '../../shell/pages';
import { Workspace } from '../../shell/workspace';

const STATE_LABEL: Record<SkseState, string> = {
  Incompatible: 'Incompatible',
  MissingAddressLibrary: 'Address Library missing',
  Error: 'Unreadable',
  Unknown: 'Unknown until started',
  VersionIndependent: 'Version independent',
  Compatible: 'Compatible',
  NotAPlugin: 'Helper library',
};

const STATE_ORDER: SkseState[] = [
  'Incompatible',
  'MissingAddressLibrary',
  'Error',
  'Unknown',
  'VersionIndependent',
  'Compatible',
  'NotAPlugin',
];

@Component({
  selector: 'st-skse-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown.escape)': 'tableFull.set(false)' },
  templateUrl: './skse-page.html',
  styleUrl: './skse-page.css',
})
export class SksePage {
  readonly ws = inject(Workspace);
  readonly pages = inject(Pages);
  private readonly backend = inject(Backend);

  /** Target the user picked; until then the installed version, or the next update while
   *  Steam has one waiting. */
  private readonly chosenTarget = signal<string | null>(null);
  readonly target = computed(() => this.chosenTarget() ?? (this.ws.analysis()?.skse.updatePending ? 'next' : 'none'));
  readonly problemsOnly = signal(false);
  readonly sort = signal<{ key: SortKey; desc: boolean }>({ key: 'now', desc: false });
  readonly columns = computed(() => COLUMNS.filter((c) => c.key !== 'target' || !!this.report()?.target));
  /** What the list shows: every plugin, or the mods whose plugins do not load. */
  readonly view = signal<'plugins' | 'mods'>('plugins');
  /** The list uses the whole page (summary and notes hidden). */
  readonly tableFull = signal(false);
  readonly report = signal<SkseReport | null>(null);
  readonly error = signal('');
  readonly dlls = computed(() => {
    const r = this.report();
    if (!r) return [];
    const list = this.problemsOnly()
      ? r.dlls.filter((d) => isBroken(d.state) || (d.targetState && isBroken(d.targetState)))
      : r.dlls.filter((d) => d.state !== 'NotAPlugin');
    const state = (x: SkseState | null) => (x ? STATE_ORDER.indexOf(x) : STATE_ORDER.length);
    const text = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });
    const byKey: Record<SortKey, (a: SkseDll, b: SkseDll) => number> = {
      name: (a, b) => text(a.name, b.name),
      mod: (a, b) => text(a.mod, b.mod),
      now: (a, b) => state(a.state) - state(b.state),
      target: (a, b) => state(a.targetState) - state(b.targetState),
      type: (a, b) => text(this.kind(a), this.kind(b)),
      why: (a, b) => text(a.reason ?? a.targetReason ?? '~', b.reason ?? b.targetReason ?? '~'),
    };
    const { key, desc } = this.sort();
    const primary = byKey[key];
    // Ties: state now, then target state, then name (the previous fixed order).
    const tie = (a: SkseDll, b: SkseDll) => byKey.now(a, b) || byKey.target(a, b) || byKey.name(a, b);
    return [...list].sort((a, b) => (desc ? -primary(a, b) : primary(a, b)) || tie(a, b));
  });

  constructor() {
    effect(() => {
      const analysis = this.ws.analysis();
      const target = this.target();
      if (analysis) untracked(() => void this.load(target));
    });
  }

  private async load(target: string) {
    const s = this.ws.session();
    if (!s) return;
    try {
      this.error.set('');
      this.report.set(await (await this.backend.ready).skseReport(s.handle, target));
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  /** Click on a header: sort by it, a second click reverses the order. */
  sortBy(key: SortKey) {
    this.sort.update((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: false }));
  }

  setTarget(v: string) {
    this.chosenTarget.set(v);
  }

  /** Reasons of a mod's affected DLLs (usually one shared reason). */
  reasonOf(r: SkseReport, mod: string, target: boolean): string {
    const reasons = new Set(
      r.dlls
        .filter((d) => d.mod === mod && (target ? !!d.targetState && isBroken(d.targetState) && !isBroken(d.state) : isBroken(d.state)))
        .map((d) => (target ? d.targetReason : d.reason) ?? ''),
    );
    return [...reasons].filter(Boolean).join(' · ');
  }

  states(counts: Partial<Record<SkseState, number>>) {
    return STATE_ORDER.filter((s) => counts[s]).map((state) => ({ state, count: counts[state] ?? 0 }));
  }

  label(s: SkseState): string {
    return STATE_LABEL[s];
  }

  tone(s: SkseState): string {
    if (isBroken(s)) return 'bad';
    if (s === 'Unknown') return 'warn';
    if (s === 'Compatible' || s === 'VersionIndependent') return 'ok';
    return 'muted';
  }

  kind(d: SkseDll): string {
    if (d.kind === 'legacy') return 'legacy (SE)';
    if (d.kind === 'helper') return 'helper';
    if (d.usesAddressLibrary) return 'Address Library';
    if (d.signatureScanning) return 'signature scan';
    return 'fixed versions';
  }
}

type SortKey = 'name' | 'mod' | 'now' | 'target' | 'type' | 'why';

const COLUMNS: { key: SortKey; label: string }[] = [
  { key: 'name', label: 'Plugin' },
  { key: 'mod', label: 'Mod' },
  { key: 'now', label: 'Now' },
  { key: 'target', label: 'Target' },
  { key: 'type', label: 'Type' },
  { key: 'why', label: 'Why' },
];

function isBroken(s: SkseState): boolean {
  return s === 'Incompatible' || s === 'MissingAddressLibrary' || s === 'Error';
}
