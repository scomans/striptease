// Data tab (PLAN Phase 8): the virtual Data folder the game sees — loose files of the
// game, the mods and overwrite plus the contents of the loaded BSAs — as a tree. The
// tree, the filters and the row slices live in the backend; the page only fetches the
// visible rows. A filter turns the tree into a flat list of matching files.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';

import type { DataProvider, DataRow, DataSummary, FilePreview } from '../../../shared/backend-api';
import { AssetCheck } from './asset-check';
import { FilePreviewView } from './file-preview';
import { RowCache } from '../shell/row-cache';
import { Backend, Themes } from '../shell/services';
import { VirtualList } from '../shell/virtual-list';
import { Workspace } from '../shell/workspace';

const KIND_LABEL: Record<string, string> = { mod: 'mod', archive: 'archive', game: 'game', overwrite: 'overwrite' };

@Component({
  selector: 'st-data-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList, FilePreviewView, AssetCheck],
  template: `
    <div class="st-toolbar">
      <label class="filter">
        <span class="st-icon" style="--icon: var(--st-icon-search)"></span>
        <input
          class="st-input"
          data-st-filter
          placeholder="Filter files (name, or path with /)"
          [value]="text()"
          (input)="setText($any($event.target).value)"
        />
      </label>
      <label class="check" title="Only files more than one source provides">
        <input type="checkbox" [checked]="conflictsOnly()" (change)="setConflicts($any($event.target).checked)" /> Conflicts
      </label>
      <select class="st-select" title="What provides the winning file" [value]="source()" (change)="setSource($any($event.target).value)">
        <option value="">Loose and archives</option>
        <option value="loose">Loose files win</option>
        <option value="archive">Archive files win</option>
      </select>
      <input
        class="st-input origin"
        list="st-data-origins"
        placeholder="Provided by (mod, archive, Data)"
        [value]="origin()"
        (change)="setOrigin($any($event.target).value)"
      />
      <datalist id="st-data-origins">
        @for (m of modNames(); track m) {
          <option [value]="m"></option>
        }
      </datalist>
      <button class="st-button" [disabled]="filtered()" title="Collapse every folder" (click)="collapseAll()">Collapse all</button>
      <button
        class="st-button"
        [class.active]="checking()"
        title="Look for damaged meshes and textures (.nif, .dds)"
        (click)="checking.set(!checking())"
      >
        Check assets
      </button>
      <span class="st-spacer"></span>
      @if (summary(); as s) {
        <span
          class="muted"
          [title]="
            s.loadedArchives +
            ' of ' +
            s.archives +
            ' archives loaded (' +
            s.archiveFiles.toLocaleString() +
            ' files); built in ' +
            s.buildMs.toFixed(0) +
            ' ms'
          "
        >
          {{ filtered() ? cache.count().toLocaleString() + ' matches · ' : '' }}{{ s.files.toLocaleString() }} files ·
          {{ s.loadedArchives }} archives
        </span>
      }
    </div>
    @if (error()) {
      <div class="st-banner error msg">
        {{ error() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="error.set('')">Dismiss</button>
      </div>
    }
    @if (checking()) {
      <st-asset-check class="assets" [mod]="checkMod()" [closable]="true" (openPath)="jump($event)" (closed)="checking.set(false)" />
    }
    <div class="body">
      <div class="tree">
        <div class="cols head">
          <span class="c-name">Name</span>
          <span class="c-win">Winner</span>
          <span class="c-prov">Sources</span>
        </div>
        @if (summary()) {
          <st-virtual-list class="list" [count]="cache.count()" [rowHeight]="themes.rowHeight()" (rangeChange)="cache.load($event)">
            <ng-template let-i>
              @let r = cache.rows()[i];
              @if (r) {
                <div
                  class="cols row"
                  [class.selected]="r.path === selected()"
                  [class.conflict]="r.providers > 1"
                  tabindex="0"
                  (click)="activate(r)"
                  (keydown.enter)="activate(r)"
                  (keydown.arrowRight)="r.isDir && !r.expanded && toggle(r)"
                  (keydown.arrowLeft)="r.isDir && r.expanded && toggle(r)"
                >
                  <span class="c-name" [style.padding-left.px]="8 + r.depth * 16" [title]="r.path">
                    @if (r.isDir) {
                      <span class="twisty">{{ r.expanded ? '▾' : '▸' }}</span>
                      <span class="st-icon" style="--icon: var(--st-icon-folder)"></span>
                      {{ r.name }} <span class="muted">({{ r.children }})</span>
                    } @else {
                      <span class="twisty"></span>
                      <span class="mono">{{ filtered() ? r.path : r.name }}</span>
                    }
                  </span>
                  <span class="c-win" [title]="winnerTitle(r)">
                    @if (r.winner) {
                      <span class="kind" [class]="'kind ' + r.winnerKind">{{ kindLabel(r.winnerKind) }}</span>
                      {{ r.winner }}
                    }
                  </span>
                  <span class="c-prov muted">{{ r.isDir ? '' : r.providers }}</span>
                </div>
              } @else {
                <div class="placeholder"></div>
              }
            </ng-template>
          </st-virtual-list>
        } @else {
          <div class="list center muted">{{ loading() ? 'Building the Data view…' : '' }}</div>
        }
      </div>
      @if (selected()) {
        <aside class="details">
          <div class="details-head">
            <h2 class="mono" [title]="selected()">{{ selected() }}</h2>
            <button class="st-button ghost icon" title="Close" aria-label="Close" (click)="close()">×</button>
          </div>
          <h3>Sources <span class="muted">(lowest priority first; the last one wins)</span></h3>
          <ul class="providers">
            @for (p of providers(); track p.origin) {
              <li [class.wins]="p.wins">
                <button class="link" [class.active]="p.origin === previewOrigin()" (click)="loadPreview(p.origin)">
                  <span [class]="'kind ' + p.kind">{{ kindLabel(p.kind) }}</span>
                  {{ p.name }}
                  @if (p.archiveMod) {
                    <span class="muted">in {{ p.archiveMod }}</span>
                  }
                  @if (p.wins) {
                    <strong class="win">wins</strong>
                  }
                </button>
              </li>
            }
          </ul>
          <div class="preview">
            @if (previewBusy()) {
              <p class="muted">Loading preview…</p>
            } @else if (preview(); as p) {
              <st-file-preview [preview]="p" (openPath)="jump($event)" />
            }
          </div>
        </aside>
      }
    </div>
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
    }
    .filter {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .filter input {
      width: 280px;
    }
    .check {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      white-space: nowrap;
    }
    .origin {
      width: 220px;
    }
    .msg {
      margin: var(--st-space-2) var(--st-space-3) 0;
    }
    .assets {
      padding: var(--st-space-2) var(--st-space-3);
      border-bottom: 1px solid var(--st-color-border);
    }
    .st-button.active {
      background: var(--st-color-selection);
    }
    .body {
      flex: 1;
      display: flex;
      min-height: 0;
    }
    .tree {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .list {
      flex: 1;
    }
    .center {
      display: grid;
      place-items: center;
    }
    .cols {
      display: grid;
      grid-template-columns: minmax(240px, 1fr) minmax(160px, 30%) 70px;
      align-items: center;
      height: 100%;
    }
    .cols > span {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
      padding: 0 var(--st-space-2);
    }
    .head {
      height: auto;
      padding: 4px 0;
      border-bottom: 1px solid var(--st-color-border);
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .row {
      cursor: default;
    }
    .row.selected {
      background: var(--st-color-selection);
    }
    .c-name {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .twisty {
      display: inline-block;
      width: 12px;
      color: var(--st-color-fg-muted);
    }
    .c-prov {
      text-align: right;
    }
    .row.conflict .c-prov {
      color: var(--st-color-warning);
    }
    .kind {
      display: inline-block;
      min-width: 52px;
      margin-right: 4px;
      padding: 0 4px;
      border-radius: var(--st-radius);
      font-size: var(--st-font-size-small);
      text-align: center;
      background: var(--st-color-row-alt);
      color: var(--st-color-fg-muted);
    }
    .kind.archive {
      color: var(--st-color-accent);
    }
    .kind.overwrite {
      color: var(--st-color-warning);
    }
    .details {
      width: min(520px, 45%);
      display: flex;
      flex-direction: column;
      min-height: 0;
      overflow: auto;
      padding: var(--st-space-3);
      border-left: 1px solid var(--st-color-border);
    }
    .details-head {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    h2 {
      flex: 1;
      margin: 0;
      font-size: 1em;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    h3 {
      margin: var(--st-space-3) 0 var(--st-space-1);
      font-size: var(--st-font-size-small);
      font-weight: normal;
    }
    .providers {
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .link {
      all: unset;
      display: flex;
      align-items: center;
      gap: 4px;
      width: 100%;
      padding: 2px 4px;
      border-radius: var(--st-radius);
      cursor: pointer;
    }
    .link:hover,
    .link.active {
      background: var(--st-color-row-hover);
    }
    .win {
      margin-left: auto;
      color: var(--st-color-success);
      font-weight: normal;
    }
    li:not(.wins) .link {
      color: var(--st-color-fg-muted);
    }
    .preview {
      margin-top: var(--st-space-3);
    }
  `,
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
