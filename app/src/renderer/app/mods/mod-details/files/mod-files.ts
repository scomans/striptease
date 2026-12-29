// Files tab of the mod information: the mod's folder as a tree, with a preview. Files and
// whole folders can be hidden from the game (`.mohidden`, like MO2).
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked, viewChild } from '@angular/core';

import type { FilePreview, ModFilePage } from '../../../../../shared/backend-api';
import { FilePreviewView } from '../../../data/file-preview/file-preview';
import { ContextMenu, type MenuEntry } from '../../../shell/context-menu/context-menu';
import { formatSize } from '../../../shell/format';
import { Backend, Themes } from '../../../shell/services';
import { VirtualList } from '../../../shell/virtual-list/virtual-list';
import { Workspace } from '../../../shell/workspace';
import { type TreeRow, buildTree, treeRows, visiblePath } from './file-tree';

/** All files at once: the tree needs every folder. */
const ALL = 0xffff_ffff;

@Component({
  selector: 'st-mod-files',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList, FilePreviewView, ContextMenu],
  templateUrl: './mod-files.html',
  styleUrls: ['../tab.css', './mod-files.css'],
})
export class ModFiles {
  private readonly backend = inject(Backend);
  private readonly ws = inject(Workspace);
  readonly themes = inject(Themes);
  private readonly list = viewChild(VirtualList);

  readonly handle = input.required<number>();
  readonly index = input.required<number>();
  /** Increases when the list changed (reload the files). */
  readonly version = input(0);
  readonly failed = output<string>();

  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly size = formatSize;
  readonly filter = signal('');
  readonly showHidden = signal(false);
  readonly page = signal<ModFilePage | null>(null);
  /** Folders the user opened, and those closed while a filter shows every match. */
  private readonly opened = signal<ReadonlySet<string>>(new Set());
  private readonly closedInFilter = signal<ReadonlySet<string>>(new Set());
  private readonly filtering = computed(() => !!this.filter().trim());
  private readonly tree = computed(() => buildTree(this.page()?.files ?? []));
  readonly rows = computed(() => {
    const [opened, closed, filtering] = [this.opened(), this.closedInFilter(), this.filtering()];
    return treeRows(this.tree(), (path) => (filtering ? !closed.has(visiblePath(path)) : opened.has(visiblePath(path))));
  });
  readonly picked = signal<ReadonlySet<string>>(new Set());
  private readonly pickedRows = computed(() => this.rows().filter((r) => this.picked().has(r.path)));
  readonly toHide = computed(() => this.pickedRows().filter((r) => !r.hidden));
  readonly toUnhide = computed(() => this.pickedRows().filter((r) => r.ownHidden));
  readonly preview = signal<FilePreview | null>(null);
  readonly menu = signal<{ x: number; y: number } | null>(null);
  /** Row a range selection starts at. */
  private anchor = '';
  private filterTimer?: ReturnType<typeof setTimeout>;
  private loadSeq = 0;
  private previewSeq = 0;

  constructor() {
    effect(() => {
      this.index();
      untracked(() => {
        this.opened.set(new Set());
        this.page.set(null);
        this.pick([]);
      });
    });
    effect(() => {
      this.handle();
      this.index();
      this.version();
      untracked(() => void this.load());
    });
  }

  setFilter(text: string) {
    clearTimeout(this.filterTimer);
    this.filterTimer = setTimeout(() => {
      this.filter.set(text);
      this.closedInFilter.set(new Set());
      this.list()?.scrollToIndex(0);
      void this.load();
    }, 150);
  }

  setShowHidden(v: boolean) {
    this.showHidden.set(v);
    void this.load();
  }

  private async load() {
    const seq = ++this.loadSeq;
    try {
      const b = await this.backend.ready;
      const page = await b.modFiles(this.handle(), this.index(), this.filter(), '', this.showHidden(), 0, ALL);
      if (seq === this.loadSeq) this.page.set(page);
    } catch (e) {
      if (seq === this.loadSeq) this.failed.emit((e as Error).message);
    }
  }

  toggle(r: TreeRow) {
    if (r.file) return;
    const folders = this.filtering() ? this.closedInFilter : this.opened;
    const next = new Set(folders());
    const path = visiblePath(r.path);
    if (!next.delete(path)) next.add(path);
    folders.set(next);
  }

  collapseAll() {
    if (this.filtering()) this.filter.set('');
    this.opened.set(new Set());
    void this.load();
  }

  /** Click: this row; with Ctrl: add or remove it; with Shift: all rows up to it. */
  select(r: TreeRow, e: MouseEvent) {
    const rows = this.rows();
    const from = rows.findIndex((x) => x.path === this.anchor);
    if (e.shiftKey && from >= 0) {
      const to = rows.indexOf(r);
      this.picked.set(new Set(rows.slice(Math.min(from, to), Math.max(from, to) + 1).map((x) => x.path)));
      return;
    }
    this.anchor = r.path;
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(this.picked());
      if (!next.delete(r.path)) next.add(r.path);
      this.picked.set(next);
    } else this.pick([r]);
  }

  private pick(rows: TreeRow[]) {
    this.picked.set(new Set(rows.map((r) => r.path)));
    const seq = ++this.previewSeq;
    const file = rows[0]?.file;
    if (file) void this.loadPreview(file.path, seq);
    else this.preview.set(null);
  }

  private async loadPreview(path: string, seq: number) {
    try {
      const p = await (await this.backend.ready).modFilePreview(this.handle(), this.index(), path, 1024);
      if (seq === this.previewSeq) this.preview.set(p);
    } catch (e) {
      if (seq !== this.previewSeq) return;
      this.preview.set(null);
      this.failed.emit((e as Error).message);
    }
  }

  openMenu(r: TreeRow, e: MouseEvent) {
    e.preventDefault();
    if (!this.picked().has(r.path)) {
      this.anchor = r.path;
      this.pick([r]);
    }
    this.menu.set({ x: e.clientX, y: e.clientY });
  }

  menuEntries(): MenuEntry[] {
    const [hide, unhide] = [this.toHide(), this.toUnhide()];
    const many = (rows: TreeRow[]) => (rows.length > 1 ? ` (${rows.length})` : '');
    const ro = this.readOnly();
    return [
      { id: 'hide', label: `Hide${many(hide)}`, disabled: ro || !hide.length, run: () => void this.setHidden(true) },
      { id: 'unhide', label: `Unhide${many(unhide)}`, disabled: ro || !unhide.length, run: () => void this.setHidden(false) },
    ];
  }

  async setHidden(hidden: boolean) {
    const paths = (hidden ? this.toHide() : this.toUnhide()).map((r) => r.path);
    if (!paths.length) return;
    const index = this.index();
    const r = await this.ws.edit(async () => (await this.backend.ready).setFilesHidden(this.handle(), index, paths, hidden));
    if (!r) return;
    this.pick([]);
    this.ws.afterEdit(r);
  }

  rowTitle(r: TreeRow): string {
    if (r.hidden && !r.ownHidden) return `${r.path}\nHidden with its folder: unhide the folder`;
    if (r.file || !this.filtering()) return r.path;
    return `${r.path}\nHide and Unhide apply to the whole folder, also to files the filter leaves out`;
  }
}
