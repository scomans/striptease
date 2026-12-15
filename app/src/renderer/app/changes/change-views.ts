// Building blocks of the Changes page: list diffs, change-set cards and the dialog that
// previews a backup (or the snapshot an undo goes back to) before restoring it.
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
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

import type {
  AppliedUpdate,
  BackupInfo,
  FomodSuggestion,
  BackupPreview,
  ChangeOp,
  ChangeSet,
  ListDiff,
  ListMove,
  RestoreParts,
} from '../../../shared/backend-api';
import { ApplyProgress } from './apply-progress';
import { Installer } from '../downloads/install-ui';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';

export type ChangeAction = 'apply' | 'reject' | 'undo' | 'refresh';

/** Entries shown per list before "… n more". */
const SHOWN = 40;

/** Compact view of a `ListDiff` (mods or plugins). */
@Component({
  selector: 'st-list-diff',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let d = diff();
    @if (empty()) {
      <p class="muted small">{{ label() }}: no change</p>
    } @else {
      <div class="diff">
        <strong>{{ label() }}</strong>
        @if (d.moved.length) {
          <div class="group">
            <span class="kind">Moved ({{ d.moved.length }})</span>
            <ul>
              @for (m of d.moved.slice(0, shown); track m.name) {
                <li>
                  <span class="mono">{{ m.name }}</span>
                  <span class="muted" [title]="'Position ' + (m.from + 1) + ' → ' + (m.to + 1)">{{ moveText(m) }}</span>
                </li>
              }
              @if (d.moved.length > shown) {
                <li class="muted">… {{ d.moved.length - shown }} more</li>
              }
            </ul>
          </div>
        }
        @for (g of groups(); track g.kind) {
          <div class="group">
            <span [class]="'kind ' + g.tone">{{ g.kind }} ({{ g.names.length }})</span>
            <ul>
              @for (n of g.names.slice(0, shown); track n) {
                <li class="mono">{{ n }}</li>
              }
              @if (g.names.length > shown) {
                <li class="muted">… {{ g.names.length - shown }} more</li>
              }
            </ul>
          </div>
        }
      </div>
    }
  `,
  styles: `
    .diff {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-1);
    }
    .group {
      display: grid;
      grid-template-columns: 120px 1fr;
      gap: var(--st-space-2);
    }
    .kind {
      color: var(--st-color-fg-muted);
    }
    .kind.good {
      color: var(--st-color-success, var(--st-color-accent));
    }
    .kind.bad {
      color: var(--st-color-danger);
    }
    ul {
      margin: 0;
      padding: 0;
      list-style: none;
    }
    li {
      display: flex;
      gap: var(--st-space-2);
    }
    .small {
      margin: 0;
      font-size: var(--st-font-size-small);
    }
  `,
})
export class ListDiffView {
  readonly label = input.required<string>();
  readonly diff = input.required<ListDiff>();
  readonly shown = SHOWN;
  readonly empty = computed(() => {
    const d = this.diff();
    return !d.moved.length && !d.enabled.length && !d.disabled.length && !d.added.length && !d.removed.length;
  });
  readonly moveText = moveText;
  readonly groups = computed(() => {
    const d = this.diff();
    return [
      { kind: 'Enabled', names: d.enabled, tone: 'good' },
      { kind: 'Disabled', names: d.disabled, tone: 'bad' },
      { kind: 'Added', names: d.added, tone: 'good' },
      { kind: 'Removed', names: d.removed, tone: 'bad' },
    ].filter((g) => g.names.length);
  });
}

/** Where a moved entry was and goes: its separator path, else (plugins) its position. */
export function moveText(m: ListMove): string {
  const pos = `${m.from + 1} → ${m.to + 1}`;
  if (!m.fromPath || !m.toPath) return pos;
  const from = pathText(m.fromPath);
  const to = pathText(m.toPath);
  return from === to ? `${from} · ${pos}` : `${from} → ${to}`;
}

function pathText(path: string[]): string {
  return path.length ? path.join(' › ') : 'top level';
}

export function opSummary(op: ChangeOp): string {
  const names = (v: string[]) => (v.length <= 3 ? v.join(', ') : `${v.slice(0, 2).join(', ')}, … (${v.length})`);
  switch (op.op) {
    case 'enableMods':
      return `${op.enabled ? 'Enable' : 'Disable'} ${names(op.mods)}`;
    case 'moveMods':
      if (op.winsOver) return `Move ${names(op.mods)} to win over ${op.winsOver}`;
      if (op.losesTo) return `Move ${names(op.mods)} to lose to ${op.losesTo}`;
      return `Move ${names(op.mods)} into ${op.intoSeparator ?? '?'}`;
    case 'activatePlugins':
      return `${op.active ? 'Activate' : 'Deactivate'} ${names(op.plugins)}`;
    case 'movePlugins':
      return op.loadAfter ? `Load ${names(op.plugins)} after ${op.loadAfter}` : `Load ${names(op.plugins)} before ${op.loadBefore ?? '?'}`;
    case 'addLootRule': {
      const parts = [];
      if (op.loadAfter.length) parts.push(`after ${names(op.loadAfter)}`);
      if (op.group) parts.push(`group "${op.group}"`);
      return `LOOT rule: ${op.plugin} ${parts.join(', ')}`;
    }
    case 'removeLootRule':
      return `Remove LOOT rule of ${op.plugin}`;
    case 'lootSort':
      return 'Sort plugins with LOOT';
    case 'labelMods':
      return `Label ${names(op.items.map((i) => i.mod))}`;
    case 'updateMod':
      return `Update ${op.mod}${op.version ? ` to ${op.version}` : ''}${op.risk ? ` (risk ${op.risk})` : ''}`;
  }
}

/** Date and time to the minute (`whenFull` has the seconds, e.g. for a tooltip). */
export function when(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function whenFull(ms: number): string {
  return new Date(ms).toLocaleString();
}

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
  template: `
    @let c = set();
    <article class="st-card card" [class.requested]="requested()">
      <header>
        <button class="toggle" [attr.aria-expanded]="open()" [title]="open() ? 'Collapse' : 'Show details'" (click)="open.set(!open())">
          {{ open() ? '▾' : '▸' }}
        </button>
        <span class="st-badge">#{{ c.id }}</span>
        <strong>{{ c.title }}</strong>
        @if (choicesLeft().length; as n) {
          <span
            class="count warn"
            [title]="n === 1 ? '1 update needs installer choices (Apply tab)' : n + ' updates need installer choices (Apply tab)'"
            >!</span
          >
        }
        <span class="st-spacer"></span>
        <span class="muted small">{{ c.actor === 'ai' ? 'AI' : c.actor }} · {{ when(c.createdAt) }} · {{ c.profile }}</span>
      </header>
      @if (requested()) {
        <p class="note">The AI is waiting for your decision.</p>
      }
      <p class="status small" [class.bad]="c.status === 'failed'">
        {{ working() === 'apply' ? 'approved, applying…' : status[c.status] }}
        @if (c.decidedAt) {
          · {{ c.decidedBy }} · {{ when(c.decidedAt) }}
        }
      </p>
      @if (c.error && c.status === 'rejected') {
        <p class="muted">Note: {{ c.error }}</p>
      } @else if (c.error) {
        <div class="st-banner">{{ c.error }}</div>
      }
      @if (open()) {
        <nav class="tabs" role="tablist">
          <button role="tab" [class.on]="tab() === 'info'" [attr.aria-selected]="tab() === 'info'" (click)="tab.set('info')">Info</button>
          <button role="tab" [class.on]="tab() === 'changes'" [attr.aria-selected]="tab() === 'changes'" (click)="tab.set('changes')">
            Changes
            @if (c.preview; as p) {
              <span class="count">{{ p.size }}</span>
              @if (p.warnings.length || p.error) {
                <span class="count warn" title="Warnings in the preview">{{ p.warnings.length || '!' }}</span>
              }
            }
          </button>
          <button role="tab" [class.on]="tab() === 'apply'" [attr.aria-selected]="tab() === 'apply'" (click)="tab.set('apply')">
            Apply
            @if (working()) {
              <span class="spin" title="Running"></span>
            } @else if (applyBad()) {
              <span class="count warn" title="Not everything was applied">!</span>
            } @else if (c.status === 'applied') {
              <span class="ok" title="Applied">✓</span>
            }
          </button>
        </nav>
        @if (tab() === 'info') {
          <div class="pane">
            @if (c.reason) {
              <p class="reason">{{ c.reason }}</p>
            }
            <ol class="ops">
              @for (op of c.ops; track $index) {
                <li>
                  {{ summary(op) }}
                  @if (op.reason) {
                    <span class="muted"> — {{ op.reason }}</span>
                  }
                </li>
              }
            </ol>
          </div>
        } @else if (tab() === 'changes') {
          <div class="pane">
            @if (c.preview; as p) {
              @if (p.error) {
                <div class="st-banner">Preview: {{ p.error }}</div>
              }
              @if (p.warnings.length) {
                <ul class="warnings">
                  @for (w of p.warnings; track $index) {
                    <li>{{ w }}</li>
                  }
                </ul>
              }
              @if (p.updates?.length) {
                <div>
                  <strong>Updates</strong>
                  <div class="utable small">
                    <span class="h">Mod</span><span class="h">Version</span><span class="h">Assessment</span><span class="h">Archive</span>
                    @for (u of p.updates; track u.mod) {
                      <span [title]="u.mod">{{ u.mod }}</span>
                      <span>{{ u.from || '?' }} ➔ {{ u.to || 'newest' }}</span>
                      <span [class]="'risk ' + (u.risk ?? '')">{{ u.risk ? riskText[u.risk] : '–' }}</span>
                      <span class="muted">{{ u.downloaded ? 'downloaded' : 'downloaded when applied' }}</span>
                    }
                  </div>
                  <p class="muted small">The old mod folders go to the trash folder; undo puts them back.</p>
                </div>
              }
              @if (p.labels?.length) {
                <div>
                  <strong>Categories and tags</strong>
                  <ul class="plain labels">
                    @for (l of p.labels; track l.mod) {
                      <li>
                        <span [title]="l.mod">{{ l.mod }}</span>
                        @if (added(l.categories); as cats) {
                          <span class="muted">category</span> {{ cats }}
                        }
                        @if (added(l.tags); as tags) {
                          <span class="muted">tags</span> {{ tags }}
                        }
                      </li>
                    }
                  </ul>
                  <p class="muted small">Only adds: what a mod already has stays. Undo puts the earlier labels back.</p>
                </div>
              }
              <st-list-diff label="Mods" [diff]="p.mods" />
              <st-list-diff label="Plugins" [diff]="p.plugins" />
              @if (p.rules.added.length || p.rules.removed.length) {
                <div>
                  <strong>LOOT rules</strong>
                  <ul class="plain">
                    @for (r of p.rules.added; track r.plugin) {
                      <li>
                        <span class="mono">{{ r.plugin }}</span>
                        @if (r.loadAfter.length) {
                          after <span class="mono">{{ r.loadAfter.join(', ') }}</span>
                        }
                        @if (r.group) {
                          in group <span class="mono">{{ r.group }}</span>
                        }
                      </li>
                    }
                    @for (r of p.rules.removed; track r) {
                      <li>
                        <span class="mono">{{ r }}</span>: rule removed
                      </li>
                    }
                  </ul>
                </div>
              }
              @if (p.layoutChanges.length) {
                <div>
                  <strong>Separators</strong>
                  <ul class="plain">
                    @for (l of p.layoutChanges; track $index) {
                      <li>{{ l }}</li>
                    }
                  </ul>
                </div>
              }
              <p class="muted small">
                {{ p.size }} entries touched{{ p.deactivates ? ' · disables or deactivates something' : ''
                }}{{ p.lootSorted ? ' · sorted with LOOT' : '' }} · preview from {{ when(p.computedAt) }}
              </p>
            } @else {
              <p class="muted small">No preview.</p>
            }
          </div>
        }
        @if (tab() === 'apply') {
          <div class="pane">
            @if (working(); as w) {
              <st-apply-progress
                [title]="workingText[w]"
                [files]="updateFiles()"
                [changeSet]="c.id"
                [idleText]="w === 'apply' ? 'writing the lists' + (c.preview?.lootSorted ? ', sorting with LOOT' : '') + '…' : 'working…'"
              />
            } @else if (c.status === 'pending') {
              <p class="muted">
                Not applied yet. Applying takes a snapshot first, so it can be undone{{
                  updateFiles().length ? '; update archives that are not downloaded yet are fetched first' : ''
                }}.
              </p>
            } @else if (c.status === 'rejected') {
              <p class="muted">Rejected; nothing was applied.</p>
            } @else {
              @if (choicesLeft().length) {
                <div class="choices-all">
                  <span class="attn small">
                    {{ choicesLeft().length === 1 ? '1 update needs' : choicesLeft().length + ' updates need' }} installer choices{{
                      suggestedCount() ? ' · ' + ws.agentName() + ' picked options for ' + suggestedCount() : ''
                    }}.
                  </span>
                  <span class="st-spacer"></span>
                  <button
                    class="st-button st-ai"
                    [title]="
                      'Opens the terminal: ' +
                      ws.agentName() +
                      ' reads each installer and picks the options that fit your setup (it installs nothing; you confirm in the installer)'
                    "
                    (click)="ws.runInTerminal({ task: 'pick-installer-options', args: ['' + c.id] })"
                  >
                    Let {{ ws.agentName() }} pick the options
                  </button>
                  @if (choicesLeft().length > 1) {
                    <button class="st-button primary" [disabled]="!!installing()" (click)="installAll()">
                      Install them one after another…
                    </button>
                  }
                </div>
              }
              @if (c.result?.updates?.length) {
                <div class="rtable small">
                  @for (u of c.result!.updates!; track u.mod) {
                    <span class="icon" [class.bad]="!!u.skipped" [class.attn]="!!u.needsChoices">{{
                      u.skipped ? '✕' : u.needsChoices ? '!' : '✓'
                    }}</span>
                    <span [title]="u.mod">{{ u.mod }}</span>
                    <span
                      class="what"
                      [class.bad]="!!u.skipped"
                      [class.attn]="!!u.needsChoices"
                      [title]="u.skipped || u.needsChoices || ''"
                    >
                      @if (u.needsChoices) {
                        @if (installing() === u.mod) {
                          <span class="tag busy">installing…</span>
                        } @else if (u.file) {
                          <button class="st-button" [disabled]="!!installing()" (click)="installByHand(u)">Install with choices…</button>
                        }
                        @if (suggested()[u.mod]?.file === u.file) {
                          <span class="tag ai st-ai" [title]="suggested()[u.mod]?.summary ?? ''">{{ ws.agentName() }} picked</span>
                        }
                        needs installer choices: {{ u.needsChoices }}
                      } @else if (u.byHand) {
                        installed with installer choices
                      } @else if (u.skipped) {
                        {{ u.skipped }}
                      } @else {
                        updated{{ u.files ? ' · ' + u.files + ' files' : '' }}
                      }
                    </span>
                  }
                </div>
              }
              <p class="muted small">
                @switch (c.status) {
                  @case ('failed') {
                    Applying failed and was rolled back; the lists are as before.
                  }
                  @case ('queued') {
                    Approved; MO2 has the instance open, so it is applied as soon as MO2 is closed.
                  }
                  @case ('undone') {
                    Applied and undone later.
                  }
                  @default {
                    Applied. A snapshot was taken first; Undo puts the lists back.
                  }
                }
              </p>
            }
          </div>
        }
        <footer>
          <span class="st-spacer"></span>
          @if (c.status === 'pending' || c.status === 'queued') {
            <button
              class="st-button ghost"
              title="Compute the preview again against the current lists"
              [disabled]="!!working()"
              (click)="act.emit('refresh')"
            >
              {{ working() === 'refresh' ? 'Refreshing…' : 'Refresh preview' }}
            </button>
            <button class="st-button danger" [disabled]="!!working()" (click)="act.emit('reject')">Reject…</button>
            @if (c.status === 'pending') {
              <button class="st-button primary" [disabled]="!!c.preview?.error || !!working()" (click)="act.emit('apply')">
                {{ working() === 'apply' ? 'Applying…' : 'Apply' }}
              </button>
            }
          }
          @if (c.status === 'applied' && c.snapshotId) {
            <button
              class="st-button"
              title="Restore the lists as they were before this change set"
              [disabled]="!!working()"
              (click)="act.emit('undo')"
            >
              {{ working() === 'undo' ? 'Undoing…' : 'Undo…' }}
            </button>
          }
        </footer>
      }
    </article>
  `,
  styles: `
    .card {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
      padding: var(--st-space-3);
    }
    .utable {
      display: grid;
      grid-template-columns: minmax(0, 2fr) minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.2fr);
      column-gap: var(--st-space-3);
      row-gap: 2px;
      margin: 4px 0;
    }
    .utable > span {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    .utable .h {
      color: var(--st-color-fg-muted);
      border-bottom: 1px solid var(--st-color-border);
      padding-bottom: 2px;
    }
    .risk.low {
      color: var(--st-color-success);
    }
    .risk.medium {
      color: var(--st-color-warning);
    }
    .risk.high {
      color: var(--st-color-danger);
    }
    .rtable {
      display: grid;
      grid-template-columns: 18px minmax(0, 1.5fr) minmax(0, 3fr);
      column-gap: var(--st-space-3);
      row-gap: 2px;
    }
    .rtable > span {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    .rtable {
      align-items: center;
    }
    .rtable .what .st-button {
      margin-right: var(--st-space-2);
      padding: 0 var(--st-space-2);
    }
    .tag {
      padding: 1px 8px;
      margin-right: var(--st-space-2);
      border-radius: 8px;
      background: var(--st-color-surface-2);
      font-size: var(--st-font-size-small);
    }
    .tag.busy {
      color: var(--st-color-accent);
    }
    .tag.ai {
      color: var(--st-color-accent);
    }
    .choices-all {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .toggle {
      border: 0;
      background: none;
      color: var(--st-color-fg-muted);
      cursor: pointer;
      padding: 0 2px;
      width: 1.2em;
    }
    .rtable .icon {
      text-align: center;
      color: var(--st-color-success);
    }
    .attn {
      color: var(--st-color-warning);
    }
    .rtable .icon.attn {
      color: var(--st-color-warning);
    }
    .rtable .icon.bad,
    .rtable .what.bad {
      color: var(--st-color-danger);
    }
    .ok {
      color: var(--st-color-success);
    }
    .spin {
      width: 9px;
      height: 9px;
      border: 2px solid var(--st-color-accent);
      border-right-color: transparent;
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
    }
    @keyframes spin {
      to {
        transform: rotate(360deg);
      }
    }
    .tabs {
      display: flex;
      gap: 2px;
      border-bottom: 1px solid var(--st-color-border);
    }
    .tabs button {
      all: unset;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 12px;
      border-bottom: 2px solid transparent;
      color: var(--st-color-fg-muted);
      cursor: pointer;
    }
    .tabs button:hover {
      color: var(--st-color-fg);
    }
    .tabs button.on {
      border-bottom-color: var(--st-color-accent);
      color: var(--st-color-fg);
    }
    .count {
      padding: 0 6px;
      border-radius: 8px;
      background: var(--st-color-surface-2);
      font-size: 10px;
    }
    .count.warn {
      background: color-mix(in srgb, var(--st-color-warning) 30%, transparent);
    }
    .pane {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
    }
    .progress {
      padding: var(--st-space-2) 0;
    }
    .card.requested {
      border-color: var(--st-color-accent);
    }
    header,
    footer {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    p {
      margin: 0;
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .status {
      color: var(--st-color-fg-muted);
    }
    .bad {
      color: var(--st-color-danger);
    }
    .note {
      color: var(--st-color-accent);
    }
    .reason {
      white-space: pre-wrap;
    }
    .ops {
      margin: 0;
      padding-left: 20px;
    }
    .warnings {
      margin: 0;
      padding: var(--st-space-2) var(--st-space-3) var(--st-space-2) 24px;
      border-radius: var(--st-radius);
      background: color-mix(in srgb, var(--st-color-warning) 18%, transparent);
    }
    .plain {
      margin: 0;
      padding-left: 18px;
    }
  `,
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

export interface RestoreDialogData {
  handle: number;
  /** Backup id (`snap:…`, `mo2:…`, `session:…`, `mo2i:…`). */
  id: string;
  title: string;
  /** Undo: restore everything the snapshot has, no part selection. */
  undo?: boolean;
  info?: BackupInfo;
}

/** Preview of a backup against the current lists; closes with the parts to restore. */
@Component({
  selector: 'st-restore-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ListDiffView],
  template: `
    <form class="st-dialog wide" role="dialog" [attr.aria-label]="data.title" (submit)="$event.preventDefault(); ok()">
      <h1>{{ data.title }}</h1>
      @if (error()) {
        <div class="st-banner">{{ error() }}</div>
      }
      @if (preview(); as p) {
        <p class="muted">
          {{ p.name }} · {{ when(p.createdAt) }}
          @if (p.note) {
            <br />{{ p.note }}
          }
        </p>
        <p class="muted small">Changes compared with the current lists:</p>
        @if (p.mods) {
          <st-list-diff label="Mods" [diff]="p.mods" />
        }
        @if (p.plugins) {
          <st-list-diff label="Plugins" [diff]="p.plugins" />
        }
        @if (p.missingMods.length) {
          <p class="warn">Not installed any more (skipped): {{ p.missingMods.join(', ') }}</p>
        }
        @if (p.newMods.length) {
          <p class="muted">Installed since (kept, behind their current neighbour): {{ p.newMods.join(', ') }}</p>
        }
        @if (p.missingPlugins.length) {
          <p class="warn">Plugins not available any more: {{ p.missingPlugins.join(', ') }}</p>
        }
        @if (p.layoutChanges.length) {
          <p class="muted">Separators: {{ p.layoutChanges.join('; ') }}</p>
        }
        @if (p.rules; as r) {
          @if (r.restored.length || r.removed.length) {
            <p class="muted">
              LOOT rules: {{ r.restored.length }} restored{{ r.removed.length ? ', removed: ' + r.removed.join(', ') : '' }}
            </p>
          }
        }
        @if (!data.undo) {
          <fieldset>
            <legend>Restore</legend>
            <label
              ><input type="checkbox" [checked]="parts().mods" [disabled]="!p.mods" (change)="toggle('mods')" /> Mod order and states</label
            >
            <label
              ><input type="checkbox" [checked]="parts().plugins" [disabled]="!p.plugins" (change)="toggle('plugins')" /> Plugin order and
              states</label
            >
            <label
              ><input type="checkbox" [checked]="parts().layout" [disabled]="!data.info?.hasLayout" (change)="toggle('layout')" /> Separator
              layout</label
            >
            <label
              ><input type="checkbox" [checked]="parts().inis" [disabled]="!p.inis.length" (change)="toggle('inis')" /> Profile INI files
              {{ p.inis.length ? '(' + p.inis.join(', ') + ')' : '' }}</label
            >
            <label
              ><input type="checkbox" [checked]="parts().rules" [disabled]="!p.rules" (change)="toggle('rules')" /> LOOT user rules</label
            >
          </fieldset>
        }
        <p class="muted small">A backup of the current state is taken first, so this can be undone too.</p>
      } @else if (!error()) {
        <p class="muted">Comparing…</p>
      }
      <div class="buttons">
        <button type="button" class="st-button ghost" (click)="ref.close()">Cancel</button>
        <button type="submit" class="st-button primary" [disabled]="!preview() || !anyPart()">{{ data.undo ? 'Undo' : 'Restore' }}</button>
      </div>
    </form>
  `,
  styles: `
    .wide {
      width: min(760px, 92vw);
    }
    p {
      margin: 0;
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .warn {
      color: var(--st-color-warning);
    }
    fieldset {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-1);
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
    }
    .buttons {
      display: flex;
      justify-content: flex-end;
      gap: var(--st-space-2);
    }
  `,
})
export class RestoreDialog {
  readonly ref = inject<DialogRef<RestoreParts>>(DialogRef);
  readonly data = inject<RestoreDialogData>(DIALOG_DATA);
  private readonly backend = inject(Backend);
  readonly preview = signal<BackupPreview | null>(null);
  readonly error = signal('');
  readonly parts = signal<RestoreParts>({ mods: true, plugins: true, layout: true, inis: false, rules: true });
  readonly when = when;
  readonly anyPart = computed(() => {
    const p = this.parts();
    return this.data.undo || p.mods || p.plugins || p.layout || p.inis || p.rules;
  });

  constructor() {
    void this.load();
  }

  private async load() {
    try {
      const p = await (await this.backend.ready).backupPreview(this.data.handle, this.data.id);
      this.preview.set(p);
      this.parts.update((v) => ({
        mods: v.mods && !!p.mods,
        plugins: v.plugins && !!p.plugins,
        layout: v.layout && !!this.data.info?.hasLayout,
        inis: false,
        rules: v.rules && !!p.rules,
      }));
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  toggle(k: keyof RestoreParts) {
    this.parts.update((p) => ({ ...p, [k]: !p[k] }));
  }

  ok() {
    if (this.data.undo) this.ref.close({ mods: true, plugins: true, layout: true, inis: true, rules: true });
    else this.ref.close(this.parts());
  }
}
