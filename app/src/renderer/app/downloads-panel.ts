// Downloads panel next to the mod list (PLAN Phase 5): the downloads folder with archive
// kinds (FOMOD, BAIN, simple; detected from the listing, cached by size and date),
// multi-selection, drag onto the mod list to install at that position, double-click to
// install at the end.
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, output, signal, untracked } from '@angular/core';

import type { DownloadRow } from '../../shared/backend-api';
import { formatSize } from './install-ui';
import { Backend, Themes } from './services';
import { VirtualList } from './virtual-list';

export interface DownloadDrag {
  files: string[];
  event: MouseEvent;
}

const KIND_BADGE: Record<string, { text: string; title: string }> = {
  fomod: { text: 'FOMOD', title: 'Has a FOMOD installer' },
  bain: { text: 'BAIN', title: 'BAIN packages (numbered folders)' },
  unknown: { text: '?', title: 'No game data at the top of the archive: you choose the folder when installing' },
  broken: { text: '!', title: 'The archive cannot be read' },
  empty: { text: '∅', title: 'Empty archive' },
};

@Component({
  selector: 'st-downloads-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList],
  template: `
    <div class="head">
      <strong>Downloads</strong>
      <span class="muted small">{{ shown().length }}{{ shown().length !== rows().length ? ' of ' + rows().length : '' }}</span>
      @if (detecting()) {
        <span class="muted small" title="Reading archive listings (no extraction)">· checking {{ detecting() }}…</span>
      }
      <span class="st-spacer"></span>
      <button class="st-button ghost" title="Reload" (click)="reload()">↻</button>
      <button class="st-button ghost" title="Close" (click)="closed.emit()">✕</button>
    </div>
    <div class="tools">
      <input class="st-input" placeholder="Filter downloads" [value]="filter()" (input)="filter.set($any($event.target).value)" />
      <label class="small" title="Hide downloads that a mod of this profile was installed from">
        <input type="checkbox" [checked]="hideInstalled()" (change)="hideInstalled.set($any($event.target).checked)" /> hide installed
      </label>
    </div>
    <st-virtual-list class="list" [count]="shown().length" [rowHeight]="themes.rowHeight()">
      <ng-template let-i>
        @let d = shown()[i];
        @if (d) {
          <div
            class="row"
            [class.selected]="selection().has(d.file)"
            [class.installed]="!!d.installedAs"
            [title]="tooltip(d)"
            (mousedown)="down($event, d, i)"
            (dblclick)="install.emit([d.file])"
          >
            <span class="kind">
              @if (badge(d.kind); as b) {
                <span [class]="'badge ' + d.kind" [title]="b.title">{{ b.text }}</span>
              }
            </span>
            <span class="name">{{ label(d) }}</span>
            @if (d.installedAs) {
              <span class="mark" [title]="'Installed as ' + d.installedAs">✓</span>
            }
            <span class="size muted">{{ size(d.size) }}</span>
          </div>
        }
      </ng-template>
    </st-virtual-list>
    <div class="foot muted small">
      @if (selection().size > 1) {
        {{ selection().size }} selected ·
      }
      Drag onto the mod list to install there; double-click installs at the end.
      @if (selection().size) {
        <button class="st-button" [disabled]="readOnly()" (click)="install.emit(selectedFiles())">Install</button>
      }
    </div>
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      min-height: 0;
      border-left: 1px solid var(--st-color-border);
      background: var(--st-color-surface);
    }
    .head,
    .tools,
    .foot {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: var(--st-space-1) var(--st-space-2);
    }
    .tools .st-input {
      flex: 1;
      min-width: 0;
    }
    .foot {
      border-top: 1px solid var(--st-color-border);
      flex-wrap: wrap;
    }
    .list {
      flex: 1;
    }
    .row {
      display: flex;
      align-items: center;
      gap: 6px;
      height: 100%;
      padding: 0 var(--st-space-2);
      cursor: default;
      user-select: none;
      white-space: nowrap;
    }
    .row.selected {
      background: var(--st-color-selection);
    }
    .row.installed .name {
      color: var(--st-color-fg-muted);
    }
    .kind {
      width: 44px;
      flex: none;
    }
    .badge {
      font-size: 10px;
      padding: 0 5px;
      border-radius: 8px;
      background: var(--st-color-surface-2);
      color: var(--st-color-fg-muted);
    }
    .badge.fomod {
      color: var(--st-color-info);
    }
    .badge.bain {
      color: var(--st-color-success);
    }
    .badge.broken,
    .badge.unknown {
      color: var(--st-color-warning);
    }
    .name {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .mark {
      color: var(--st-color-success);
    }
    .size {
      width: 58px;
      text-align: right;
      flex: none;
      font-size: var(--st-font-size-small);
    }
    .small {
      font-size: var(--st-font-size-small);
    }
  `,
})
export class DownloadsPanel {
  readonly themes = inject(Themes);
  private readonly backend = inject(Backend);
  private readonly destroyRef = inject(DestroyRef);

  readonly handle = input.required<number>();
  /** Reload trigger (installs mark downloads as installed). */
  readonly version = input(0);
  readonly readOnly = input(false);
  readonly closed = output<void>();
  readonly install = output<string[]>();
  readonly dragStart = output<DownloadDrag>();

  readonly rows = signal<DownloadRow[]>([]);
  readonly filter = signal('');
  readonly hideInstalled = signal(false);
  readonly selection = signal<ReadonlySet<string>>(new Set());
  readonly detecting = signal(0);
  private anchor = 0;
  private loadSeq = 0;
  private destroyed = false;

  readonly shown = computed(() => {
    const f = this.filter().trim().toLowerCase();
    const hide = this.hideInstalled();
    return this.rows().filter(
      (d) =>
        (!hide || !d.installedAs) &&
        (!f || d.file.toLowerCase().includes(f) || d.modName.toLowerCase().includes(f) || d.name.toLowerCase().includes(f)),
    );
  });

  constructor() {
    effect(() => {
      this.handle();
      this.version();
      untracked(() => void this.reload());
    });
    this.destroyRef.onDestroy(() => (this.destroyed = true));
  }

  async reload() {
    const seq = ++this.loadSeq;
    const api = await this.backend.ready;
    const rows = await api.downloadsList(this.handle());
    if (seq !== this.loadSeq) return;
    this.rows.set(rows);
    void this.detectKinds(seq);
  }

  /** Lists unknown archives in batches, newest first, so the badges fill in quickly. */
  private async detectKinds(seq: number) {
    const api = await this.backend.ready;
    const todo = this.rows()
      .filter((d) => !d.kind)
      .map((d) => d.file);
    const BATCH = 48;
    for (let k = 0; k < todo.length && !this.destroyed && seq === this.loadSeq; k += BATCH) {
      this.detecting.set(todo.length - k);
      const part = todo.slice(k, k + BATCH);
      const kinds = await api.detectDownloadKinds(this.handle(), part);
      if (seq !== this.loadSeq) return;
      const byFile = new Map(part.map((f, j) => [f, kinds[j] ?? null]));
      this.rows.update((all) => all.map((d) => (byFile.has(d.file) ? { ...d, kind: byFile.get(d.file) ?? undefined } : d)));
    }
    this.detecting.set(0);
  }

  badge(kind: string | null | undefined) {
    return kind ? KIND_BADGE[kind] : undefined;
  }

  label(d: DownloadRow): string {
    if (d.modName && d.name && d.name !== d.modName && !d.isMain) return `${d.modName} – ${d.name}`;
    return d.modName || d.name || d.file;
  }

  size(n: number): string {
    return formatSize(n);
  }

  tooltip(d: DownloadRow): string {
    const parts = [d.file];
    if (d.version) parts.push(`Version ${d.version}`);
    parts.push(new Date(d.mtime * 1000).toLocaleString());
    if (d.installedAs) parts.push(`Installed as ${d.installedAs}`);
    else if (d.installed) parts.push('Installed (MO2)');
    return parts.join('\n');
  }

  selectedFiles(): string[] {
    const sel = this.selection();
    return this.shown()
      .filter((d) => sel.has(d.file))
      .map((d) => d.file);
  }

  down(e: MouseEvent, d: DownloadRow, pos: number) {
    if (e.button !== 0) return;
    const sel = this.selection();
    if (e.shiftKey) {
      e.preventDefault();
      const [lo, hi] = this.anchor < pos ? [this.anchor, pos] : [pos, this.anchor];
      const range = this.shown()
        .slice(lo, hi + 1)
        .map((x) => x.file);
      this.selection.set(new Set(e.ctrlKey ? [...sel, ...range] : range));
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(sel);
      if (next.has(d.file)) next.delete(d.file);
      else next.add(d.file);
      this.selection.set(next);
      this.anchor = pos;
      return;
    }
    const keep = sel.has(d.file) && sel.size > 1;
    if (!keep) this.selection.set(new Set([d.file]));
    this.anchor = pos;
    if (!this.readOnly()) this.dragStart.emit({ files: keep ? this.selectedFiles() : [d.file], event: e });
  }
}
