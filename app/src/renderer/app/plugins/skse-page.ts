// SKSE report (PLAN 4.6.2) with a what-if target: the next (unknown) game update, a
// known version, or none. A few hundred DLLs at most, so a plain table is enough.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { SkseDll, SkseReport, SkseState } from '../../../shared/backend-api';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';

const STATE_LABEL: Record<SkseState, string> = {
  Incompatible: 'Incompatible',
  MissingAddressLibrary: 'Address Library missing',
  Error: 'Unreadable',
  Unknown: 'Checks at runtime',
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
  template: `
    <div class="st-toolbar">
      <span class="muted">What if the game is</span>
      <select class="st-select" [value]="target()" (change)="setTarget($any($event.target).value)">
        <option value="none">
          the installed version{{ ws.analysis()?.skse?.gameRuntime ? ' (' + ws.analysis()?.skse?.gameRuntime + ')' : '' }}
        </option>
        <option value="next">the next update (unknown version)</option>
        @for (v of report()?.candidateTargets ?? []; track v) {
          @if (v !== 'next' && v !== 'none' && v !== ws.analysis()?.skse?.gameRuntime) {
            <option [value]="v">{{ v }}</option>
          }
        }
      </select>
      <span class="st-spacer"></span>
      <label class="muted"
        ><input type="checkbox" [checked]="problemsOnly()" (change)="problemsOnly.set($any($event.target).checked)" /> Only problems</label
      >
      <button
        class="st-button primary st-ai"
        (click)="ws.runInTerminal({ task: 'check-after-update', args: target() === 'next' || target() === 'none' ? [] : [target()] })"
      >
        Check with {{ ws.agentName() }}
      </button>
    </div>
    @if (error()) {
      <div class="st-banner">{{ error() }}</div>
    }
    @if (report(); as r) {
      <div class="page">
        @if (!tableFull()) {
          @if (r.notes.length) {
            <section class="st-card notes">
              <h3>Why plugins do not load</h3>
              <ul>
                @for (n of r.notes; track $index) {
                  <li>{{ n }}</li>
                }
              </ul>
            </section>
          }
          <section class="summary">
            <div class="st-card line">
              <strong>Installed {{ r.gameRuntime ?? 'unknown' }}</strong>
              <span [class.bad]="!r.skseMatchesGame"
                >SKSE {{ r.skseRuntimes.join(', ') || 'missing' }}{{ r.skseMatchesGame ? '' : ' (does not match)' }}</span
              >
              <span [class.bad]="!r.addressLibraryPresent">Address Library {{ r.addressLibraryPresent ? 'present' : 'missing' }}</span>
              @for (s of states(r.counts); track s.state) {
                <span [class]="tone(s.state)">{{ s.count }} {{ label(s.state) }}</span>
              }
            </div>
            @if (r.target; as t) {
              <div class="st-card line">
                <strong>{{ t.unknownFuture ? 'Next update (hypothetical)' : 'Target ' + t.runtime }}</strong>
                <span [class.bad]="!t.skseInstalled">SKSE {{ t.skseInstalled ? 'installed' : 'not installed' }}</span>
                <span [class.bad]="!t.addressLibraryPresent"
                  >Address Library {{ t.addressLibraryPresent ? 'present' : 'not installed' }}</span
                >
                @for (s of states(r.targetCounts); track s.state) {
                  <span [class]="tone(s.state)">{{ s.count }} {{ label(s.state) }}</span>
                }
              </div>
            }
          </section>
        }

        <div class="table-head">
          <h2>All SKSE plugins ({{ dlls().length }})</h2>
          <span class="st-spacer"></span>
          <button
            class="st-button ghost"
            [title]="tableFull() ? 'Show the summary again (Esc)' : 'Use the whole page for the table'"
            (click)="tableFull.update((v) => !v)"
          >
            {{ tableFull() ? 'Exit full view' : 'Full view' }}
          </button>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                @for (c of columns(); track c.key) {
                  <th
                    class="sortable"
                    [attr.aria-sort]="sort().key === c.key ? (sort().desc ? 'descending' : 'ascending') : null"
                    title="Sort by this column"
                    (click)="sortBy(c.key)"
                  >
                    {{ c.label }}<span class="arrow">{{ sort().key === c.key ? (sort().desc ? '▼' : '▲') : '' }}</span>
                  </th>
                }
              </tr>
            </thead>
            <tbody>
              @for (d of dlls(); track d.mod + d.file) {
                <tr>
                  <td [title]="d.file">{{ d.name }}</td>
                  <td class="muted">
                    <button class="mod-link" title="Show this mod in the mod list" (click)="ws.showMod(d.mod)">{{ d.mod }}</button>
                  </td>
                  <td [class]="tone(d.state)" [title]="d.reason ?? ''">{{ label(d.state) }}</td>
                  @if (r.target) {
                    <td [class]="d.targetState ? tone(d.targetState) : ''" [title]="d.targetReason ?? ''">
                      {{ d.targetState ? label(d.targetState) : '' }}
                    </td>
                  }
                  <td class="muted" [title]="d.compatibleVersions.length ? 'Built for ' + d.compatibleVersions.join(', ') : ''">
                    {{ kind(d) }}
                  </td>
                  <td class="why-cell muted small" [title]="d.reason ?? d.targetReason ?? ''">{{ d.reason ?? d.targetReason ?? '' }}</td>
                </tr>
              }
            </tbody>
          </table>
        </div>

        @if (!tableFull()) {
          <details class="by-mod">
            <summary>
              By mod: {{ r.brokenMods.length }} broken now{{ r.target ? ' · ' + r.breakingMods.length + ' break on the target' : '' }}
            </summary>
            <div class="by-mod-body">
              @if (r.brokenMods.length) {
                <h3>Broken now ({{ r.brokenMods.length }} mods)</h3>
                <ul class="mods">
                  @for (m of r.brokenMods; track m.mod) {
                    <li>
                      <button class="mod-link strong" title="Show this mod in the mod list" (click)="ws.showMod(m.mod)">{{ m.mod }}</button>
                      <span class="muted mono">{{ m.dlls.join(', ') }}</span>
                      <div class="why">{{ reasonOf(r, m.mod, false) }}</div>
                    </li>
                  }
                </ul>
              }
              @if (r.target) {
                <h3>Break on the target ({{ r.breakingMods.length }} more mods)</h3>
                <ul class="mods">
                  @for (m of r.breakingMods; track m.mod) {
                    <li>
                      <button class="mod-link strong" title="Show this mod in the mod list" (click)="ws.showMod(m.mod)">{{ m.mod }}</button>
                      <span class="muted mono">{{ m.dlls.join(', ') }}</span>
                      <div class="why">{{ reasonOf(r, m.mod, true) }}</div>
                    </li>
                  } @empty {
                    <li class="muted">None of the currently working plugins lists fixed game versions.</li>
                  }
                </ul>
              }
            </div>
          </details>
        }
      </div>
    } @else if (!error()) {
      <div class="center muted">{{ ws.analyzing() ? 'Analyzing…' : 'No analysis yet' }}</div>
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
    }
    .page {
      flex: 1;
      min-height: 0;
      /* The plugin table fills the rest of the page and scrolls on its own (sticky
         header); the page scrolls only when the window is too small for that. */
      overflow: auto;
      padding: var(--st-space-3);
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
    }
    .page > * {
      flex: none;
    }
    .page > .table-wrap {
      flex: 1 1 0;
      min-height: 200px;
      overflow: auto;
      border: 1px solid var(--st-color-border);
    }
    .table-head {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .table-head h2 {
      margin: 0;
    }
    .by-mod summary {
      cursor: pointer;
      color: var(--st-color-fg-muted);
      padding: var(--st-space-1) 0;
    }
    .by-mod-body {
      max-height: 35vh;
      overflow: auto;
    }
    .by-mod h3 {
      margin: var(--st-space-2) 0 0;
    }
    .summary {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-1);
    }
    .line {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      column-gap: var(--st-space-2);
      row-gap: 2px;
      padding: var(--st-space-1) var(--st-space-3);
    }
    .line > * + *::before {
      content: '·';
      color: var(--st-color-fg-muted);
      margin-right: var(--st-space-2);
    }
    .mods {
      list-style: none;
      margin: var(--st-space-1) 0 0;
      padding: 0;
    }
    .mods li {
      padding: 1px 0;
    }
    h2 {
      margin-top: var(--st-space-2);
    }
    table {
      border-collapse: collapse;
      width: 100%;
    }
    th.sortable {
      cursor: pointer;
      user-select: none;
    }
    th.sortable:hover {
      color: var(--st-color-fg);
    }
    .arrow {
      display: inline-block;
      width: 1.2em;
      font-size: 0.8em;
      padding-left: 2px;
    }
    th {
      position: sticky;
      top: 0;
      z-index: 1;
      background: var(--st-color-surface);
      color: var(--st-color-fg-muted);
      font-weight: 500;
      text-align: left;
      font-size: var(--st-font-size-small);
    }
    th,
    td {
      padding: 2px var(--st-space-2);
      border-bottom: 1px solid var(--st-color-border);
      white-space: nowrap;
    }
    .notes {
      padding: var(--st-space-2) var(--st-space-3);
      border-left: 3px solid var(--st-color-warning);
    }
    .notes ul {
      margin: var(--st-space-1) 0 0;
      padding-left: var(--st-space-3);
    }
    .notes li + li {
      margin-top: 3px;
    }
    .why {
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
      margin: 0 0 var(--st-space-1) var(--st-space-3);
    }
    .why-cell {
      max-width: 520px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mod-link {
      all: unset;
      cursor: pointer;
      color: inherit;
    }
    .mod-link:hover,
    .mod-link:focus-visible {
      color: var(--st-color-accent);
      text-decoration: underline;
    }
    .mod-link.strong {
      font-weight: 600;
      color: var(--st-color-fg);
    }
    .bad {
      color: var(--st-color-danger);
    }
    .warn {
      color: var(--st-color-warning);
    }
    .ok {
      color: var(--st-color-success);
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .center {
      display: grid;
      place-items: center;
      flex: 1;
    }
  `,
})
export class SksePage {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);

  /** Target the user picked; until then the installed version, or the next update while
   *  Steam has one waiting. */
  private readonly chosenTarget = signal<string | null>(null);
  readonly target = computed(() => this.chosenTarget() ?? (this.ws.analysis()?.skse.updatePending ? 'next' : 'none'));
  readonly problemsOnly = signal(false);
  readonly sort = signal<{ key: SortKey; desc: boolean }>({ key: 'now', desc: false });
  readonly columns = computed(() => COLUMNS.filter((c) => c.key !== 'target' || !!this.report()?.target));
  /** The plugin table uses the whole page (summary, notes and per-mod lists hidden). */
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
