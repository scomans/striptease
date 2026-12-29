// Pointer drags of the mod list: rows dragged to reorder, downloads dragged from the
// panel to install at a position, and archives dropped from the desktop. All three share
// one drop-position model (`dropAt`) and the auto-scroll near the list's edges; the page
// only learns the outcome through `DragHost`.
import { computed, signal } from '@angular/core';

import type { ModRow } from '../../../shared/backend-api';
import type { DownloadDrag } from '../downloads/downloads-panel/downloads-panel';

/** Sideways pixels per separator level. */
export const INDENT = 14;
/** Archives, and the setup program of ReShade, which a mod is built from. */
const ARCHIVE = /(\.(7z|zip|rar)|[\\/]reshade_setup[^\\/]*\.exe)$/i;
const NO_ENTRIES = { indices: [] as number[], separators: false, startX: 0 };

/** Where a drag would drop. `line` is the y of the insert line (or of the target row). */
export interface DropTarget {
  target: number;
  into?: number;
  depth?: number;
  line: number;
  intoPos?: number;
}

export interface DragState {
  startX: number;
  startY: number;
  pos: number;
  row: ModRow;
  active: boolean;
  indices: number[];
  separators: boolean;
  drop: DropTarget | null;
  x: number;
  y: number;
}

/** Downloads dragged from the panel. */
export interface FileDrag {
  files: string[];
  startX: number;
  startY: number;
  active: boolean;
  drop: DropTarget | null;
  x: number;
  y: number;
}

/** What the drags need from the page, and how they report back. */
export interface DragHost {
  scrollElement(): HTMLElement;
  rowHeight(): number;
  rows(): readonly (ModRow | undefined)[];
  /** Rows in the (filtered) list. */
  count(): number;
  /** Mods in the whole profile. */
  modCount(): number;
  /** No filter, flag or focus narrows the list. */
  unfiltered(): boolean;
  /** Reordering needs a writable list in MO2 order. */
  canReorder(): boolean;
  readOnly(): boolean;
  rowByIndex(index: number): ModRow | undefined;
  /** A press-and-release without dragging. */
  clicked(row: ModRow): void;
  reorder(indices: number[], names: string[], drop: DropTarget): void;
  install(files: string[], drop: DropTarget | null): void;
  reject(message: string): void;
}

/** Paths of files dropped from the desktop (exposed by the preload). */
function droppedPath(f: File): string | undefined {
  const bridge = (window as unknown as { stripteaseFiles?: { pathFor(f: File): string } }).stripteaseFiles;
  return bridge?.pathFor(f) || undefined;
}

export class ModListDrag {
  readonly drag = signal<DragState | null>(null);
  readonly fileDrag = signal<FileDrag | null>(null);
  private readonly osDrop_ = signal<DropTarget | null>(null);
  /** The insert marker to draw, whichever drag is going. */
  readonly dropTarget = computed(() => this.drag()?.drop ?? this.fileDrag()?.drop ?? this.osDrop_());
  private autoScroll?: ReturnType<typeof setInterval>;

  constructor(private readonly host: DragHost) {}

  /** A press on a row; `indices` are the rows that move with it. */
  begin(e: MouseEvent, row: ModRow, pos: number, indices: number[]) {
    this.drag.set({
      startX: e.clientX,
      startY: e.clientY,
      pos,
      row,
      active: false,
      indices,
      separators: indices.some((i) => (i === row.index ? row.separator : this.host.rowByIndex(i)?.separator)),
      drop: null,
      x: e.clientX,
      y: e.clientY,
    });
    window.addEventListener('mousemove', this.onMove);
    window.addEventListener('mouseup', this.onUp);
  }

  /** A drag from the downloads panel. */
  startFileDrag(d: DownloadDrag) {
    this.fileDrag.set({
      files: d.files,
      startX: d.event.clientX,
      startY: d.event.clientY,
      active: false,
      drop: null,
      x: d.event.clientX,
      y: d.event.clientY,
    });
    window.addEventListener('mousemove', this.onFileMove);
    window.addEventListener('mouseup', this.onFileUp);
  }

  osDragOver(e: DragEvent) {
    if (!e.dataTransfer?.types.includes('Files') || this.host.readOnly()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    this.osDrop_.set(this.dropOnList(e.clientX, e.clientY));
  }

  osDragLeave(e: DragEvent) {
    const to = e.relatedTarget as Node | null;
    if (!to || !(e.currentTarget as HTMLElement).contains(to)) this.osDrop_.set(null);
  }

  osDrop(e: DragEvent) {
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    const drop = this.dropOnList(e.clientX, e.clientY);
    this.osDrop_.set(null);
    const paths = [...e.dataTransfer.files].map(droppedPath).filter((p): p is string => !!p && ARCHIVE.test(p));
    if (!paths.length) {
      this.host.reject('Only .7z, .zip and .rar archives and the setup program of ReShade can be installed.');
      return;
    }
    this.host.install(paths, drop);
  }

  /** Left edge of the insert line: the indent of the row it sits at. */
  dropIndent(d: DropTarget, scrollLeft: number): number {
    const el = this.host.scrollElement();
    const row = this.host.rows()[Math.round((d.line + el.scrollTop) / this.host.rowHeight())];
    const level = d.depth ?? row?.level ?? 0;
    return 80 + level * INDENT - scrollLeft;
  }

  /** Stops timers and listeners (the page is going away). */
  dispose() {
    clearInterval(this.autoScroll);
    window.removeEventListener('mousemove', this.onMove);
    window.removeEventListener('mouseup', this.onUp);
    window.removeEventListener('mousemove', this.onFileMove);
    window.removeEventListener('mouseup', this.onFileUp);
  }

  private readonly onMove = (e: MouseEvent) => {
    const d = this.drag();
    if (!d) return;
    if (!d.active) {
      if (Math.abs(e.clientX - d.startX) + Math.abs(e.clientY - d.startY) < 5 || !this.host.canReorder()) return;
      d.active = true;
      this.startAutoScroll();
    }
    this.drag.set({ ...d, x: e.clientX, y: e.clientY, drop: this.dropAt(e.clientX, e.clientY, e.altKey, d) });
  };

  private readonly onUp = (e: MouseEvent) => {
    window.removeEventListener('mousemove', this.onMove);
    window.removeEventListener('mouseup', this.onUp);
    clearInterval(this.autoScroll);
    const d = this.drag();
    this.drag.set(null);
    if (!d) return;
    if (!d.active) {
      this.host.clicked(d.row);
      return;
    }
    const drop = this.dropAt(e.clientX, e.clientY, e.altKey, d);
    if (!drop) return;
    const names = d.indices.map((i) => (i === d.row.index ? d.row.name : this.host.rowByIndex(i)?.name)).filter((n): n is string => !!n);
    this.host.reorder(d.indices, names, drop);
  };

  private readonly onFileMove = (e: MouseEvent) => {
    const d = this.fileDrag();
    if (!d) return;
    if (!d.active) {
      if (Math.abs(e.clientX - d.startX) + Math.abs(e.clientY - d.startY) < 5 || this.host.readOnly()) return;
      d.active = true;
      this.startAutoScroll();
    }
    this.fileDrag.set({ ...d, x: e.clientX, y: e.clientY, drop: this.dropOnList(e.clientX, e.clientY) });
  };

  private readonly onFileUp = (e: MouseEvent) => {
    window.removeEventListener('mousemove', this.onFileMove);
    window.removeEventListener('mouseup', this.onFileUp);
    clearInterval(this.autoScroll);
    const d = this.fileDrag();
    this.fileDrag.set(null);
    if (!d?.active) return;
    const drop = this.dropOnList(e.clientX, e.clientY);
    if (drop) this.host.install(d.files, drop);
  };

  /** Scrolls while the pointer is near the top or bottom edge during a drag. */
  private startAutoScroll() {
    clearInterval(this.autoScroll);
    this.autoScroll = setInterval(() => {
      const d = this.drag() ?? this.fileDrag();
      if (!d?.active) return;
      const el = this.host.scrollElement();
      const r = el.getBoundingClientRect();
      const edge = 32;
      let dy = 0;
      if (d.y < r.top + edge) dy = -Math.ceil((r.top + edge - d.y) / 2);
      else if (d.y > r.bottom - edge) dy = Math.ceil((d.y - (r.bottom - edge)) / 2);
      if (dy) {
        el.scrollTop += dy;
        const drag = this.drag();
        const files = this.fileDrag();
        if (drag) this.drag.set({ ...drag, drop: this.dropAt(drag.x, drag.y, false, drag) });
        else if (files) this.fileDrag.set({ ...files, drop: this.dropAt(files.x, files.y, false, NO_ENTRIES) });
      }
    }, 30);
  }

  /** Drop position for installs: only over the list, and only in MO2 order. */
  private dropOnList(x: number, y: number): DropTarget | null {
    const r = this.host.scrollElement().getBoundingClientRect();
    if (x < r.left || x > r.right || !this.host.canReorder()) return null;
    return this.dropAt(x, y, false, NO_ENTRIES);
  }

  /**
   * Drop position under the pointer. Upper half of a row: before it; lower half: after
   * it; middle half of a separator row: into its block. With Alt, a dragged separator
   * changes its level by the sideways pointer movement.
   */
  private dropAt(
    x: number,
    y: number,
    alt: boolean,
    d: { indices: number[]; separators: boolean; startX: number; row?: ModRow },
  ): DropTarget | null {
    const el = this.host.scrollElement();
    const r = el.getBoundingClientRect();
    if (y < r.top - 8 || y > r.bottom + 8) return null;
    const h = this.host.rowHeight();
    const offset = Math.max(0, y - r.top + el.scrollTop);
    const n = this.host.count();
    const pos = Math.min(n, Math.floor(offset / h));
    const frac = (offset - pos * h) / h;
    const toView = (p: number) => p * h - el.scrollTop;
    // Alt: one level per indent step the pointer moved sideways since the drag started.
    const depth = alt && d.separators ? Math.max(0, Math.min(8, (d.row?.level ?? 0) + Math.round((x - d.startX) / INDENT))) : undefined;
    const rows = this.host.rows();
    const row = rows[pos];
    if (pos >= n || !row) {
      return { target: this.host.modCount(), line: toView(n), depth };
    }
    if (row.separator && frac > 0.25 && frac < 0.75 && !d.indices.includes(row.index)) {
      return { target: row.index, into: row.index, line: toView(pos), intoPos: pos, depth };
    }
    if (frac < 0.5) return { target: row.index, line: toView(pos), depth };
    // After this row: before the next visible one (behind a collapsed block), or right
    // behind it in a filtered list.
    const next = rows[pos + 1];
    const target = next && this.host.unfiltered() ? next.index : pos + 1 >= n ? this.host.modCount() : row.index + 1;
    return { target, line: toView(pos + 1), depth };
  }
}
