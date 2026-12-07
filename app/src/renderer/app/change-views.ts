// Building blocks of the Changes page: list diffs, change-set cards and the dialog that
// previews a backup (or the snapshot an undo goes back to) before restoring it.
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';

import type { BackupInfo, BackupPreview, ChangeOp, ChangeSet, ListDiff, RestoreParts } from '../../shared/backend-api';
import { ApplyProgress } from './apply-progress';
import { Backend } from './services';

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
                  <span class="muted">{{ m.from + 1 }} → {{ m.to + 1 }}</span>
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
      max-height: 240px;
      overflow: auto;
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
    case 'updateMod':
      return `Update ${op.mod}${op.version ? ` to ${op.version}` : ''}${op.risk ? ` (risk ${op.risk})` : ''}`;
  }
}

export function when(ms: number): string {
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
        <span class="st-badge">#{{ c.id }}</span>
        <strong>{{ c.title }}</strong>
        <span class="st-spacer"></span>
        <span class="muted small">{{ c.actor === 'ai' ? 'AI' : c.actor }} · {{ when(c.createdAt) }} · {{ c.profile }}</span>
      </header>
      @if (requested()) {
        <p class="note">The AI is waiting for your decision.</p>
      }
      <p class="status small" [class.bad]="c.status === 'failed'">
        {{ status[c.status] }}
        @if (c.decidedAt) {
          · {{ c.decidedBy }} · {{ when(c.decidedAt) }}
        }
      </p>
      @if (c.error && c.status === 'rejected') {
        <p class="muted">Note: {{ c.error }}</p>
      } @else if (c.error) {
        <div class="st-banner">{{ c.error }}</div>
      }
      @if (c.reason) {
        <p class="reason">{{ c.reason }}</p>
      }
      @for (u of c.result?.updates ?? []; track u.mod) {
        @if (u.needsChoices || u.skipped) {
          <p class="note small">{{ u.mod }}: not updated — {{ u.needsChoices ?? u.skipped }} (install it from the Updates page)</p>
        }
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
      @if (detailed() && c.preview; as p) {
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
            <ul class="plain">
              @for (u of p.updates; track u.mod) {
                <li>
                  <span class="mono">{{ u.mod }}</span> {{ u.from || '?' }} → {{ u.to || 'newest' }}
                  @if (u.risk) {
                    <span class="muted"> · risk {{ u.risk }}</span>
                  }
                  <span class="muted"> · {{ u.downloaded ? 'downloaded' : 'downloaded when applied' }}</span>
                </li>
              }
            </ul>
            <p class="muted small">The old mod folders go to the trash folder; undo puts them back.</p>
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
      }
      @if (working(); as w) {
        <st-apply-progress
          class="progress"
          [title]="workingText[w]"
          [files]="updateFiles()"
          [idleText]="w === 'apply' ? 'writing the lists' + (c.preview?.lootSorted ? ', sorting with LOOT' : '') + '…' : 'working…'"
        />
      }
      <footer>
        @if (!detailed() && c.preview) {
          <button class="st-button ghost" (click)="expanded.set(true)">Show preview</button>
        }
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
    </article>
  `,
  styles: `
    .card {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
      padding: var(--st-space-3);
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
  /** Open sets show their preview right away, history entries on request. */
  readonly open = input(false);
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
    this.set().ops.flatMap((o) => (o.op === 'updateMod' ? [{ modId: o.modId, fileId: o.fileId }] : [])),
  );
  readonly expanded = signal(false);
  readonly detailed = computed(() => this.open() || this.expanded());
  readonly status = STATUS;
  readonly summary = opSummary;
  readonly when = when;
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
