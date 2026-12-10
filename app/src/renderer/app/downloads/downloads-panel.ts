// Downloads panel next to the mod list (PLAN Phase 5, 4.10, Phase 6): the downloads
// folder with archive kinds (FOMOD, BAIN, simple; detected from the listing, cached by
// size and date), download tags (colors, filters, pins, protection, separator links),
// status filters, sorting, a compact view, batch install / hide / delete (to the system
// trash; protected and FOMOD archives stay), and the Nexus download queue. Drag onto the
// mod list to install at that position, double-click to install (tag link or the end).
import { NgComponentOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type Type,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';

import type { DownloadRow, DownloadTag, QueueItem } from '../../../shared/backend-api';
import type { DeleteData, TagManagerData } from './download-dialogs';
import { Dialogs } from '../shell/dialogs';
import { formatSize } from './install-ui';
import { Endorsements } from './endorse';
import { Nexus } from './nexus-service';
import { Backend, Themes, Trpc } from '../shell/services';
import { ContextMenu, type MenuEntry } from '../shell/context-menu';
import { DOWNLOAD_MENU } from '../shell/menu-catalogs';
import { VirtualList } from '../shell/virtual-list';

export interface DownloadDrag {
  files: string[];
  event: MouseEvent;
}

export interface DownloadsActions {
  closed(): void;
  /** Install at the tag link or the end. */
  install(files: string[]): void;
  dragStart(d: DownloadDrag): void;
}

const WIDTH_KEY = 'striptease.downloads.width';
const VIEW_KEY = 'striptease.downloads.view';

type StatusFilter = 'all' | 'new' | 'installed' | 'fomod' | 'hidden';
type SortKey = 'date' | 'name' | 'size';

interface ViewState {
  status: StatusFilter;
  sort: SortKey;
  compact: boolean;
  tag: string;
}

function loadView(): ViewState {
  const d: ViewState = { status: 'all', sort: 'date', compact: false, tag: '' };
  try {
    return { ...d, ...(JSON.parse(localStorage.getItem(VIEW_KEY) ?? '{}') as Partial<ViewState>) };
  } catch {
    return d;
  }
}

/** File name without extension and Nexus' `-modid-version-timestamp` suffix. */
export function cleanName(file: string): string {
  const base = file.replace(/\.(7z|zip|rar|fomod|omod)$/i, '');
  const cleaned = base.replace(/-\d+(-[\dA-Za-z]+)*-\d{9,11}$/, '').replace(/[_]+/g, ' ');
  return cleaned.trim() || base;
}

const DEFAULT_WIDTH = 360;
const MIN_WIDTH = 260;

/** Archive kinds shown as a colored dot (plain archives get none). */
const KIND_BADGE: Record<string, { title: string }> = {
  fomod: { title: 'FOMOD: has an installer with options' },
  bain: { title: 'BAIN: packages in numbered folders' },
  unknown: { title: 'Unknown layout: no game data at the top of the archive; you choose the folder when installing' },
  broken: { title: 'Broken: the archive cannot be read' },
  empty: { title: 'Empty archive' },
};

@Component({
  selector: 'st-downloads-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList, NgComponentOutlet, ContextMenu],
  host: { '[style.width.px]': 'width()' },
  template: `
    <div class="grip" title="Drag to resize, double-click to reset" (pointerdown)="startResize($event)" (dblclick)="resetWidth()"></div>
    <div class="head">
      <strong>Downloads</strong>
      <div class="tabs" role="tablist">
        <button role="tab" [class.on]="tab() === 'files'" (click)="tab.set('files')">
          Files <span class="muted small">{{ shown().length }}{{ shown().length !== rows().length ? '/' + rows().length : '' }}</span>
        </button>
        <button role="tab" [class.on]="tab() === 'queue'" (click)="tab.set('queue')">
          Queue
          @if (nexus.active()) {
            <span class="count">{{ nexus.active() }}</span>
          } @else if (nexus.queue().length) {
            <span class="muted small">{{ nexus.queue().length }}</span>
          }
        </button>
      </div>
      @if (detecting()) {
        <span class="muted small" title="Reading archive listings (no extraction)">checking {{ detecting() }}…</span>
      }
      <span class="st-spacer"></span>
      <button class="st-button ghost" title="Download tags" (click)="manageTags()">🏷</button>
      <button class="st-button ghost" title="Clean up installed downloads (to the trash)" [disabled]="readOnly()" (click)="cleanup(false)">
        🧹
      </button>
      <button
        class="st-button ghost"
        title="Clean up downloads whose mod no longer exists (to the trash)"
        [disabled]="readOnly()"
        (click)="cleanup(true)"
      >
        🗑
      </button>
      <button class="st-button ghost" title="Reload" (click)="reload()">↻</button>
      <button class="st-button ghost" title="Close" (click)="actions().closed()">✕</button>
    </div>
    @if (tab() === 'queue') {
      @if (queueView(); as c) {
        <ng-container *ngComponentOutlet="c" />
      }
    } @else {
      <div class="tools">
        <input class="st-input" placeholder="Filter downloads" [value]="filter()" (input)="filter.set($any($event.target).value)" />
        <select class="st-input" title="Status" [value]="view().status" (change)="setView({ status: $any($event.target).value })">
          <option value="all">All</option>
          <option value="new">Not installed</option>
          <option value="installed">Installed</option>
          <option value="fomod">FOMOD</option>
          <option value="hidden">Hidden</option>
        </select>
        <select class="st-input" title="Sort" [value]="view().sort" (change)="setView({ sort: $any($event.target).value })">
          <option value="date">Newest</option>
          <option value="name">Name</option>
          <option value="size">Size</option>
        </select>
        <button class="st-button ghost" [class.on]="view().compact" title="Compact view" (click)="setView({ compact: !view().compact })">
          ☰
        </button>
      </div>
      @if (filterTags().length) {
        <div class="chips">
          @for (t of filterTags(); track t.id) {
            <button class="chip" [class.on]="view().tag === t.id" (click)="setView({ tag: view().tag === t.id ? '' : t.id })">
              <span class="dot" [style.background]="t.color || 'var(--st-color-fg-muted)'"></span>{{ t.name }}
            </button>
          }
        </div>
      }
      @if (importOffer()) {
        <div class="notice">MO2 Improved has download tags here. <button class="st-button" (click)="manageTags()">Review…</button></div>
      }
      @if (incoming().length) {
        <div class="incoming" aria-label="Downloads in progress">
          @for (q of incoming(); track q.id) {
            <div
              class="inc"
              [class.failed]="q.status === 'failed'"
              title="Pause, resume or cancel in the Queue tab"
              tabindex="0"
              (click)="tab.set('queue')"
              (keydown.enter)="tab.set('queue')"
            >
              <div class="inc-line">
                <span class="name">{{ queueName(q) }}</span>
                @if (q.status === 'waitingForNxm' && !nexus.premium()) {
                  <button
                    class="st-button ghost mini"
                    title="Open the file page; click Mod Manager Download there"
                    (click)="$event.stopPropagation(); openPage(q.pageUrl)"
                  >
                    Nexus
                  </button>
                }
                @if (q.status === 'failed' || q.status === 'paused' || (q.status === 'waitingForNxm' && nexus.premium())) {
                  <button
                    class="st-button ghost mini"
                    [title]="q.status === 'paused' ? 'Resume' : 'Try again'"
                    (click)="$event.stopPropagation(); nexus.queueAction('resume', q.id)"
                  >
                    {{ q.status === 'paused' ? '▶' : '↻' }}
                  </button>
                }
                <button
                  class="st-button ghost mini"
                  title="Cancel this download"
                  (click)="$event.stopPropagation(); nexus.queueAction('cancel', q.id)"
                >
                  ✕
                </button>
              </div>
              <div class="muted small">{{ queueState(q) }}</div>
              @if (q.status === 'downloading' || q.status === 'paused' || q.status === 'queued') {
                <div class="bar" [class.indeterminate]="q.status !== 'paused' && !q.total">
                  <div [style.width.%]="q.total ? (100 * q.bytes) / q.total : 0"></div>
                </div>
              }
            </div>
          }
        </div>
      }
      <st-virtual-list class="list" [class.compact]="view().compact" [count]="shown().length" [rowHeight]="rowHeight()">
        <ng-template let-i>
          @let d = shown()[i];
          @if (d) {
            <div
              class="row"
              [class.selected]="selection().has(d.file)"
              [class.installed]="!!d.installedAs || d.installed"
              [class.hidden]="d.removed"
              [title]="tooltip(d)"
              (mousedown)="down($event, d, i)"
              (contextmenu)="openMenu($event, d)"
              (dblclick)="actions().install([d.file])"
            >
              @if (badge(d.kind); as b) {
                <span [class]="'dot kind ' + d.kind" [title]="b.title"></span>
              }
              @for (t of rowTags(d); track t.id) {
                <span class="dot" [style.background]="t.color || 'var(--st-color-fg-muted)'" [title]="t.name"></span>
              }
              @if (d.pinned) {
                <span class="pin" title="Pinned by a tag">📌</span>
              }
              <span class="name">{{ label(d) }}</span>
              @if (!view().compact && d.version) {
                <span class="muted small ver">{{ d.version }}</span>
              }
              @if (d.protected) {
                <span title="Protected by a tag">🔒</span>
              }
              @if (d.modId && endorse.endorsed(d.modId)) {
                <span class="endorsed" title="Endorsed on Nexus"
                  ><svg class="thumb" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
                    <path
                      fill="currentColor"
                      d="M2 21h4V9H2v12zm20-11a2 2 0 0 0-2-2h-6.3l1-4.6v-.3c0-.4-.2-.8-.4-1.1L13.2 1 6.6 7.6C6.2 7.9 6 8.4 6 9v10a2 2 0 0 0 2 2h9c.8 0 1.5-.5 1.8-1.2l3-7.1c.1-.2.2-.5.2-.7v-2z"
                    /></svg
                ></span>
              }
              @if (d.installedAs || d.installed) {
                <span class="mark" [title]="d.installedAs ? 'Installed as ' + d.installedAs : 'Installed (by MO2, or as a tool)'">✓</span>
              }
              <span class="size muted">{{ size(d.size) }}</span>
            </div>
          }
        </ng-template>
      </st-virtual-list>
      <div class="foot muted small">
        @if (selection().size) {
          <span>{{ selection().size }} selected</span>
          <button class="st-button" [disabled]="readOnly()" (click)="actions().install(selectedFiles())">Install</button>
          <button class="st-button ghost" (click)="hide(selectedFiles(), !allHidden())">{{ allHidden() ? 'Show' : 'Hide' }}</button>
          <button class="st-button ghost danger" (click)="remove(selectedFiles())">Delete…</button>
        } @else {
          Drag onto the mod list to install there; double-click installs (tag link or the end). Right-click for more.
        }
      </div>
    }
    @if (menu(); as m) {
      <st-context-menu menuId="downloads" [entries]="menuEntries(m)" [at]="m" (closed)="menu.set(null)" />
    }
  `,
  styles: `
    :host {
      position: relative;
      flex: none;
      display: flex;
      flex-direction: column;
      min-height: 0;
      border-left: 1px solid var(--st-color-border);
      background: var(--st-color-surface);
      container: dlpanel / inline-size;
    }
    /* Narrow window: the panel floats over the mod list instead of squeezing it. */
    @media (max-width: 900px) {
      :host {
        position: absolute;
        top: 0;
        right: 0;
        bottom: 0;
        z-index: 5;
        max-width: calc(100% - 48px);
        box-shadow: -8px 0 24px rgb(0 0 0 / 0.4);
        transition: opacity 0.15s;
      }
      /* While a download is dragged onto the list, the list below must be visible. */
      :host-context(.file-dragging) {
        opacity: 0.15;
        pointer-events: none;
      }
    }
    .grip {
      position: absolute;
      top: 0;
      bottom: 0;
      left: -3px;
      z-index: 1;
      width: 5px;
      cursor: ew-resize;
    }
    .grip:hover {
      background: var(--st-color-accent);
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
    /* A narrow panel: compact icon buttons, and no title (the tabs say where you are). */
    .head > .st-button.ghost {
      flex: none;
      padding: 0 5px;
    }
    @container dlpanel (max-width: 420px) {
      .head > strong {
        display: none;
      }
    }
    .tools select.st-input {
      flex: 0 1 auto;
      min-width: 72px;
    }
    .foot {
      border-top: 1px solid var(--st-color-border);
      flex-wrap: wrap;
    }
    .list {
      flex: 1;
    }
    /* Downloads still running, above the files (they join the list once finished). */
    .incoming {
      flex: none;
      max-height: 30%;
      overflow: auto;
      padding: 0 var(--st-space-2);
      border-bottom: 1px solid var(--st-color-border);
    }
    .inc {
      display: flex;
      flex-direction: column;
      gap: 3px;
      padding: 4px 0;
      cursor: pointer;
    }
    .inc + .inc {
      border-top: 1px solid var(--st-color-border);
    }
    .inc-line {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .inc-line .name {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .st-button.mini {
      height: 20px;
      min-width: 20px;
      padding: 0 5px;
      font-size: var(--st-font-size-small);
    }
    .inc.failed .small {
      color: var(--st-color-danger);
    }
    .bar {
      position: relative;
      height: 4px;
      border-radius: 2px;
      background: var(--st-color-surface-2);
      overflow: hidden;
    }
    .bar div {
      height: 100%;
      background: var(--st-color-accent);
      transition: width 0.5s linear;
    }
    /* No size known yet (queued, waiting for the link, starting). */
    .bar.indeterminate div {
      position: absolute;
      width: 30% !important;
      animation: st-indeterminate 1.2s ease-in-out infinite;
    }
    @keyframes st-indeterminate {
      from {
        left: -30%;
      }
      to {
        left: 100%;
      }
    }
    .endorsed {
      color: var(--st-color-success);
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
    /* Archive kind as a dot before the tag dots (the tooltip names it). */
    .dot.kind.fomod {
      background: var(--st-color-info);
    }
    .dot.kind.bain {
      background: var(--st-color-success);
    }
    /* Warnings are rings, so they do not read as the amber/red tag dots. */
    .dot.kind.unknown,
    .dot.kind.broken,
    .dot.kind.empty {
      background: transparent;
      box-shadow: inset 0 0 0 2px var(--ring);
    }
    .dot.kind.unknown {
      --ring: var(--st-color-warning);
    }
    .dot.kind.broken {
      --ring: var(--st-color-danger);
    }
    .dot.kind.empty {
      --ring: var(--st-color-fg-muted);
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
    .tabs {
      display: flex;
      gap: 2px;
    }
    .tabs button,
    .chip {
      all: unset;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1px 8px;
      border-radius: 10px;
      cursor: pointer;
      font-size: var(--st-font-size-small);
    }
    .tabs button.on,
    .chip.on,
    .st-button.on {
      background: var(--st-color-selection);
    }
    .count {
      padding: 0 5px;
      border-radius: 8px;
      background: var(--st-color-accent);
      color: var(--st-color-bg);
      font-size: 10px;
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      padding: 0 var(--st-space-2) var(--st-space-1);
    }
    .chip {
      border: 1px solid var(--st-color-border);
    }
    .dot {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex: none;
    }
    .pin {
      font-size: 10px;
    }
    .ver {
      flex: none;
      max-width: 80px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .row.hidden .name {
      font-style: italic;
      opacity: 0.6;
    }
    .compact .row {
      gap: 4px;
      font-size: var(--st-font-size-small);
    }
    .notice {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      margin: 0 var(--st-space-2) var(--st-space-1);
      padding: 2px var(--st-space-2);
      border-radius: var(--st-radius);
      background: var(--st-color-surface-2);
      font-size: var(--st-font-size-small);
    }
    .notice.error,
    .err,
    .danger {
      color: var(--st-color-danger);
    }
    .menu-backdrop {
      position: fixed;
      inset: 0;
      z-index: 999;
    }
    .menu {
      position: fixed;
      z-index: 1000;
      display: flex;
      flex-direction: column;
      min-width: 220px;
      max-height: 70vh;
      overflow: auto;
      padding: 4px;
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius-large);
      background: var(--st-color-surface);
      box-shadow: 0 8px 28px rgb(0 0 0 / 0.45);
    }
    .menu button {
      all: unset;
      display: flex;
      justify-content: space-between;
      gap: var(--st-space-3);
      padding: 3px var(--st-space-2);
      border-radius: var(--st-radius);
      cursor: pointer;
    }
    .menu button:hover:not(:disabled) {
      background: var(--st-color-selection);
    }
    .menu button:disabled {
      color: var(--st-color-fg-disabled);
      cursor: default;
    }
    .menu hr {
      width: 100%;
      margin: 3px 0;
      border: none;
      border-top: 1px solid var(--st-color-border);
    }
    .menu-head {
      padding: 3px var(--st-space-2);
      font-size: var(--st-font-size-small);
    }
  `,
})
export class DownloadsPanel {
  readonly themes = inject(Themes);
  readonly nexus = inject(Nexus);
  readonly endorse = inject(Endorsements);
  private readonly backend = inject(Backend);
  private readonly dialogs = inject(Dialogs);
  private readonly trpc = inject(Trpc).client;
  private readonly destroyRef = inject(DestroyRef);

  readonly handle = input.required<number>();
  /** Reload trigger (installs mark downloads as installed). */
  readonly version = input(0);
  readonly readOnly = input(false);
  /** Callbacks of the mod list (the panel is created dynamically, so no outputs). */
  readonly actions = input.required<DownloadsActions>();

  /** Width set by dragging the left edge; remembered across sessions. */
  readonly width = signal(loadWidth());
  readonly rows = signal<DownloadRow[]>([]);
  readonly filter = signal('');
  readonly view = signal<ViewState>(loadView());
  readonly tab = signal<'files' | 'queue'>('files');
  /** The queue view is loaded on first use (keeps the start bundle small). */
  readonly queueView = signal<Type<unknown> | null>(null);
  readonly tags = signal<DownloadTag[]>([]);
  readonly importOffer = signal(false);
  readonly menu = signal<{ x: number; y: number; row: DownloadRow; files: string[] } | null>(null);
  readonly selection = signal<ReadonlySet<string>>(new Set());
  readonly detecting = signal(0);
  private anchor = 0;
  private loadSeq = 0;
  private destroyed = false;

  readonly rowHeight = computed(() => (this.view().compact ? Math.max(18, this.themes.rowHeight() - 4) : this.themes.rowHeight()));
  readonly filterTags = computed(() => this.tags().filter((t) => t.filter));
  private readonly tagById = computed(() => new Map(this.tags().map((t) => [t.id, t])));

  readonly shown = computed(() => {
    const f = this.filter().trim().toLowerCase();
    const { status, sort, tag } = this.view();
    const rows = this.rows().filter((d) => {
      if (status === 'hidden' ? !d.removed : d.removed) return false;
      const installed = !!d.installedAs || d.installed;
      if (status === 'new' && installed) return false;
      if (status === 'installed' && !installed) return false;
      if (status === 'fomod' && d.kind !== 'fomod') return false;
      if (tag && !d.tags.includes(tag)) return false;
      return !f || d.file.toLowerCase().includes(f) || d.modName.toLowerCase().includes(f) || d.name.toLowerCase().includes(f);
    });
    const by: Record<SortKey, (a: DownloadRow, b: DownloadRow) => number> = {
      date: (a, b) => b.mtime - a.mtime,
      name: (a, b) => this.label(a).localeCompare(this.label(b)),
      size: (a, b) => b.size - a.size,
    };
    return rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || by[sort](a, b));
  });

  readonly allHidden = computed(() => {
    const sel = this.selection();
    const rows = this.rows().filter((d) => sel.has(d.file));
    return rows.length > 0 && rows.every((d) => d.removed);
  });

  constructor() {
    this.nexus.start();
    effect(() => {
      if (this.tab() === 'queue' && !untracked(this.queueView))
        void import('./download-queue').then((m) => this.queueView.set(m.DownloadQueue));
    });
    effect(() => {
      this.handle();
      this.version();
      this.nexus.finishedSeq();
      untracked(() => void this.reload());
    });
    this.destroyRef.onDestroy(() => (this.destroyed = true));
  }

  async reload() {
    const seq = ++this.loadSeq;
    const api = await this.backend.ready;
    const [rows, tags] = await Promise.all([api.downloadsList(this.handle()), api.downloadTags(this.handle())]);
    if (seq !== this.loadSeq) return;
    this.rows.set(rows);
    this.tags.set(tags.tags);
    this.importOffer.set(tags.importOffer);
    void this.detectKinds(seq);
  }

  setView(change: Partial<ViewState>) {
    this.view.update((v) => ({ ...v, ...change }));
    localStorage.setItem(VIEW_KEY, JSON.stringify(this.view()));
  }

  rowTags(d: DownloadRow): DownloadTag[] {
    const m = this.tagById();
    return d.tags.map((id) => m.get(id)).filter((t): t is DownloadTag => !!t && t.label);
  }

  modPage(d: DownloadRow): string {
    return `https://www.nexusmods.com/skyrimspecialedition/mods/${d.modId}`;
  }

  openPage(url: string) {
    if (url) void this.trpc.openExternal.mutate(url);
  }

  openMenu(e: MouseEvent, d: DownloadRow) {
    e.preventDefault();
    const sel = this.selection();
    const files = sel.has(d.file) ? this.selectedFiles() : [d.file];
    if (!sel.has(d.file)) this.selection.set(new Set([d.file]));
    this.menu.set({ x: e.clientX, y: e.clientY, row: d, files });
  }

  /** Context menu entries (layout from the settings). */
  menuEntries(m: { row: DownloadRow; files: string[] }): MenuEntry[] {
    const n = m.files.length;
    const many = n > 1 ? ` (${n})` : '';
    const group = (id: string) => DOWNLOAD_MENU.entries.find((e) => e.id === id)?.group;
    const modId = m.row.modId;
    return [
      {
        id: 'install',
        label: `Install${many}`,
        group: group('install'),
        disabled: this.readOnly(),
        run: () => this.actions().install(m.files),
      },
      {
        id: 'nexus',
        label: 'Open on Nexus',
        group: group('nexus'),
        hidden: !modId || n !== 1,
        run: () => void this.openPage(this.modPage(m.row)),
      },
      {
        id: 'endorse',
        label: modId && this.endorse.endorsed(modId) ? 'Withdraw endorsement' : 'Endorse on Nexus',
        group: group('endorse'),
        hidden: !modId || n !== 1 || !this.endorse.available(),
        disabled: !!modId && this.endorse.busy().has(modId),
        run: () => modId && void this.endorse.toggle(modId, m.row.modName || this.label(m.row)),
      },
      {
        id: 'tags',
        label: 'Tags',
        group: group('tags'),
        children: this.tags().map((t) => ({
          id: `tag:${t.id}`,
          label: `${m.row.tags.includes(t.id) ? '✓ ' : ''}${t.name}`,
          run: () => void this.toggleTag(m.files, t, !m.row.tags.includes(t.id)),
        })),
      },
      { id: 'manageTags', label: 'Manage tags…', group: group('manageTags'), run: () => void this.manageTags() },
      {
        id: 'hide',
        label: `${m.row.removed ? 'Show again' : 'Hide'}${many}`,
        group: group('hide'),
        run: () => void this.hide(m.files, !m.row.removed),
      },
      { id: 'delete', label: `Delete to trash${many}…`, group: group('delete'), danger: true, run: () => void this.remove(m.files) },
    ];
  }

  async toggleTag(files: string[], t: DownloadTag, on: boolean) {
    await (await this.backend.ready).downloadTagsSet(this.handle(), files, t.id, on);
    await this.reload();
  }

  async manageTags() {
    const { TagManagerDialog } = await import('./download-dialogs');
    await this.dialogs.open<boolean, TagManagerData>(TagManagerDialog, { handle: this.handle(), readOnly: this.readOnly() });
    await this.reload();
  }

  async hide(files: string[], hidden: boolean) {
    await (await this.backend.ready).downloadsHide(this.handle(), files, hidden);
    await this.reload();
  }

  /** Deletes to the trash after asking; protected and FOMOD archives are kept. */
  async remove(files: string[]) {
    const byFile = new Map(this.rows().map((d) => [d.file, d]));
    const kept = files.filter((f) => byFile.get(f)?.protected).map((file) => ({ file, reason: 'protected' }));
    const fomod = files.filter((f) => !byFile.get(f)?.protected && byFile.get(f)?.kind === 'fomod');
    const plain = files.filter((f) => !byFile.get(f)?.protected && byFile.get(f)?.kind !== 'fomod');
    const { DeleteDownloadsDialog } = await import('./download-dialogs');
    const r = await this.dialogs.open<{ includeFomod: boolean }, DeleteData>(DeleteDownloadsDialog, {
      title: 'Delete downloads',
      files: plain,
      bytes: plain.reduce((n, f) => n + (byFile.get(f)?.size ?? 0), 0),
      kept,
      fomodCount: fomod.length,
    });
    if (!r) return;
    await (await this.backend.ready).downloadsDelete(this.handle(), r.includeFomod ? [...plain, ...fomod] : plain, r.includeFomod);
    this.selection.set(new Set());
    await this.reload();
  }

  /**
   * Deletes installed downloads (not protected, not FOMOD) after a preview; with
   * `removedOnly` just those whose mod was deleted.
   */
  async cleanup(removedOnly: boolean) {
    const api = await this.backend.ready;
    const p = await api.downloadsCleanupPreview(this.handle(), removedOnly);
    const { DeleteDownloadsDialog } = await import('./download-dialogs');
    const r = await this.dialogs.open<{ includeFomod: boolean }, DeleteData>(DeleteDownloadsDialog, {
      title: removedOnly ? 'Clean up downloads of removed mods' : 'Clean up installed downloads',
      files: p.files,
      bytes: p.bytes,
      kept: p.kept,
      fomodCount: 0,
    });
    if (!r || !p.files.length) return;
    await api.downloadsDelete(this.handle(), p.files, false);
    await this.reload();
  }

  /** Lists unknown archives in batches, newest first, so the kind dots fill in quickly. */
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
    return d.modName || d.name || cleanName(d.file);
  }

  /** Queue items not finished yet, oldest first (failed ones stay until retried or cleared). */
  readonly incoming = computed(() => this.nexus.queue().filter((q) => q.status !== 'done' && q.status !== 'cancelled'));

  queueName(q: QueueItem): string {
    const name = q.info.modName || q.fileName || `Mod ${q.info.modId}`;
    return q.info.name && q.info.name !== q.info.modName ? `${name} – ${q.info.name}` : name;
  }

  queueState(q: QueueItem): string {
    switch (q.status) {
      case 'downloading': {
        const pct = q.total ? `${Math.floor((100 * q.bytes) / q.total)} % · ` : '';
        return `${pct}${this.size(q.bytes)}${q.total ? ' / ' + this.size(q.total) : ''} · ${this.size(q.speed)}/s`;
      }
      case 'paused':
        return `paused · ${q.total ? Math.floor((100 * q.bytes) / q.total) + ' %' : this.size(q.bytes)}`;
      case 'waitingForNxm':
        return 'waiting for "Mod Manager Download"';
      case 'failed':
        return q.error ? `failed: ${q.error}` : 'failed';
      default:
        return 'queued';
    }
  }

  size(n: number): string {
    return formatSize(n);
  }

  tooltip(d: DownloadRow): string {
    const parts = [d.file];
    if (d.version) parts.push(`Version ${d.version}`);
    parts.push(new Date(d.mtime * 1000).toLocaleString());
    if (d.installedAs) parts.push(`Installed as ${d.installedAs}`);
    else if (d.installed) parts.push('Installed (by MO2, or as a tool)');
    const tags = d.tags.map((id) => this.tagById().get(id)?.name).filter(Boolean);
    if (tags.length) parts.push(`Tags: ${tags.join(', ')}`);
    if (d.protected) parts.push('Protected from deleting');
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
    if (!this.readOnly()) this.actions().dragStart({ files: keep ? this.selectedFiles() : [d.file], event: e });
  }

  startResize(down: PointerEvent) {
    if (down.button !== 0) return;
    down.preventDefault();
    const grip = down.target as HTMLElement;
    grip.setPointerCapture(down.pointerId);
    const startX = down.clientX;
    const startWidth = this.width();
    const move = (ev: PointerEvent) => this.width.set(clampWidth(startWidth + startX - ev.clientX));
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      saveWidth(this.width());
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  }

  resetWidth() {
    this.width.set(DEFAULT_WIDTH);
    saveWidth(null);
  }
}

/** Keeps at least this much room for the mod list next to the panel. */
function clampWidth(w: number): number {
  const max = Math.max(MIN_WIDTH, window.innerWidth - 420);
  return Math.round(Math.min(max, Math.max(MIN_WIDTH, w)));
}

function loadWidth(): number {
  try {
    const v = Number(localStorage.getItem(WIDTH_KEY));
    return v >= MIN_WIDTH ? clampWidth(v) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

function saveWidth(width: number | null) {
  try {
    if (width === null) localStorage.removeItem(WIDTH_KEY);
    else localStorage.setItem(WIDTH_KEY, String(width));
  } catch {
    // Storage unavailable: the width just is not remembered.
  }
}
