// Data tab (PLAN Phase 8): the virtual Data folder the game sees — loose files of the
// game, the mods and overwrite plus the contents of the loaded BSAs — as a tree. The
// tree, the filters and the row slices live in the backend; the page only fetches the
// visible rows. A filter turns the tree into a flat list of matching files.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';

import type { DataProvider, DataRow, DataSummary, FilePreview } from '../../../../shared/backend-api';
import { AssetCheck } from '../asset-check/asset-check';
import { FilePreviewView } from '../file-preview/file-preview';
import { RowCache } from '../../shell/virtual-list/row-cache';
import { Backend, Themes } from '../../shell/services';
import { VirtualList } from '../../shell/virtual-list/virtual-list';
import { Workspace } from '../../shell/workspace';

const KIND_LABEL: Record<string, string> = { mod: 'mod', archive: 'archive', game: 'game', overwrite: 'overwrite' };

@Component({
  selector: 'st-data-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList, FilePreviewView, AssetCheck],
  templateUrl: './data-page.html',
  styleUrl: './data-page.css',
})
export class DataPage {
  readonly ws = inject(Workspace);
  readonly themes = inject(Themes);
  private readonly backend = inject(Backend);
  private readonly list = viewChild(VirtualList);

  readonly summary = signal<DataSummary | null>(null);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly text = signal('');
  readonly conflictsOnly = signal(false);
  readonly source = signal('');
  readonly origin = signal('');
  readonly checking = signal(false);
  /** The "provided by" filter, when it names a mod: offered as the check's scope. */
  readonly checkMod = computed(() => {
    const o = this.origin().trim();
    return o && this.modNames().includes(o) ? o : null;
  });
  readonly modNames = signal<string[]>([]);
  readonly selected = signal('');
  readonly providers = signal<DataProvider[]>([]);
  readonly preview = signal<FilePreview | null>(null);
  readonly previewOrigin = signal<number | null>(null);
  readonly previewBusy = signal(false);
  readonly filtered = computed(() => !!this.text().trim() || this.conflictsOnly() || !!this.source() || !!this.origin().trim());
  private textTimer?: ReturnType<typeof setTimeout>;
  private previewSeq = 0;

  readonly cache = new RowCache<DataRow>(async (start, count, signal) => {
    const s = this.ws.session();
    if (!s) return [];
    return (await this.backend.ready).dataRows(s.handle, start, count, { signal });
  });

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      if (s) untracked(() => void this.open());
    });
  }

  private async open() {
    const s = this.ws.session();
    if (!s) return;
    this.loading.set(true);
    try {
      const b = await this.backend.ready;
      const sum = await b.dataOpen(s.handle);
      if (this.ws.session()?.handle !== s.handle) return;
      this.summary.set(sum);
      const range = this.cache.lastRange;
      this.cache.reset(sum.count);
      this.list()?.resetRange();
      void this.cache.load(range.end === 0 ? { start: 0, end: Math.min(sum.count, 60) } : range);
      void b.modNames(s.handle).then((names) => this.modNames.set(['Data', ...names]));
      if (this.selected()) void this.select(this.selected());
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.loading.set(false);
    }
  }

  private async apply(n: Promise<number> | number, toTop: boolean) {
    const gen = this.cache.begin();
    const count = await n;
    if (!this.cache.current(gen)) return;
    const range = this.cache.lastRange;
    this.cache.reset(count);
    if (toTop) this.list()?.scrollToIndex(0);
    this.list()?.resetRange();
    void this.cache.load(toTop || range.end === 0 ? { start: 0, end: Math.min(count, 60) } : range);
  }

  private async setView() {
    const s = this.ws.session();
    if (!s || !this.summary()) return;
    const b = await this.backend.ready;
    await this.apply(b.dataSetView(s.handle, this.text(), this.conflictsOnly(), this.source(), this.origin().trim() || null), true);
  }

  setText(v: string) {
    this.text.set(v);
    clearTimeout(this.textTimer);
    this.textTimer = setTimeout(() => void this.setView(), 120);
  }

  setConflicts(v: boolean) {
    this.conflictsOnly.set(v);
    void this.setView();
  }

  setSource(v: string) {
    this.source.set(v);
    void this.setView();
  }

  setOrigin(v: string) {
    this.origin.set(v);
    void this.setView();
  }

  async collapseAll() {
    const s = this.ws.session();
    if (!s) return;
    await this.apply((await this.backend.ready).dataCollapseAll(s.handle), true);
  }

  async toggle(r: DataRow) {
    const s = this.ws.session();
    if (!s) return;
    await this.apply((await this.backend.ready).dataToggle(s.handle, r.path, !r.expanded), false);
  }

  activate(r: DataRow) {
    if (r.isDir) void this.toggle(r);
    else void this.select(r.path);
  }

  async select(path: string) {
    const s = this.ws.session();
    if (!s) return;
    this.selected.set(path);
    try {
      const providers = (await this.backend.ready).dataProviders(s.handle, path);
      this.providers.set(await providers);
      const win = (await providers).find((p) => p.wins);
      await this.loadPreview(win?.origin ?? null);
    } catch (e) {
      this.providers.set([]);
      this.preview.set(null);
      this.error.set((e as Error).message);
    }
  }

  async loadPreview(origin: number | null) {
    const s = this.ws.session();
    const path = this.selected();
    if (!s || !path) return;
    const seq = ++this.previewSeq;
    this.previewOrigin.set(origin);
    this.previewBusy.set(true);
    try {
      const p = await (await this.backend.ready).dataPreview(s.handle, path, origin, 1024);
      if (seq === this.previewSeq) this.preview.set(p);
    } catch (e) {
      if (seq === this.previewSeq) this.preview.set(null);
      this.error.set((e as Error).message);
    } finally {
      if (seq === this.previewSeq) this.previewBusy.set(false);
    }
  }

  /** A texture of a mesh preview: show it (filter to its path when it is not visible). */
  jump(path: string) {
    void this.select(path);
  }

  close() {
    this.selected.set('');
    this.preview.set(null);
    this.providers.set([]);
  }

  kindLabel(kind: string | null | undefined): string {
    return KIND_LABEL[kind ?? ''] ?? '';
  }

  winnerTitle(r: DataRow): string {
    if (!r.winner) return '';
    return r.archiveMod ? `${r.winner} (archive of ${r.archiveMod})` : r.winner;
  }
}
