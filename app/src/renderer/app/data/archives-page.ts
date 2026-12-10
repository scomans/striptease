// Archives tab (PLAN Phase 8 / 4.10): every BSA of the profile with its load state —
// listed in the game INI, loaded by a plugin of the same name, or not loaded — and how
// many of its files win. The contents of one archive are searchable on the right.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { ArchiveRow } from '../../../shared/backend-api';
import { formatSize } from '../mods/mod-overlays';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';

type Show = 'all' | 'loaded' | 'unloaded' | 'losing';
const FILE_LIMIT = 2000;

@Component({
  selector: 'st-archives-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-toolbar">
      <label class="filter">
        <span class="st-icon" style="--icon: var(--st-icon-search)"></span>
        <input
          class="st-input"
          data-st-filter
          placeholder="Filter archives or mods"
          [value]="text()"
          (input)="text.set($any($event.target).value)"
        />
      </label>
      <select class="st-select" [value]="show()" (change)="show.set($any($event.target).value)">
        <option value="all">All archives</option>
        <option value="loaded">Loaded</option>
        <option value="unloaded">Not loaded</option>
        <option value="losing">With overridden files</option>
      </select>
      <span class="st-spacer"></span>
      <span class="muted">{{ loadedCount() }} of {{ rows().length }} loaded</span>
    </div>
    @if (error()) {
      <div class="st-banner error msg">
        {{ error() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="error.set('')">Dismiss</button>
      </div>
    }
    <div class="body">
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th class="num" title="Load position (later wins)">#</th>
              <th>Archive</th>
              <th>Mod</th>
              <th>Loaded by</th>
              <th class="num">Files</th>
              <th class="num" title="Files that win">Wins</th>
              <th class="num" title="Files a later archive or a loose file overrides">Loses</th>
              <th class="num">Size</th>
            </tr>
          </thead>
          <tbody>
            @for (a of visible(); track a.path) {
              <tr [class.off]="!a.loaded" [class.selected]="selected()?.path === a.path" (click)="select(a)">
                <td class="num muted">{{ a.order ?? '' }}</td>
                <td class="mono" [title]="a.path">
                  {{ a.name }}
                  @if (a.error) {
                    <span class="badge bad" [title]="a.error">unreadable</span>
                  } @else if (a.overridden) {
                    <span class="badge" title="An archive of the same name with higher priority replaces it">replaced</span>
                  }
                </td>
                <td class="muted">{{ a.modName ?? 'Data' }}</td>
                <td class="muted">{{ loadedBy(a) }}</td>
                <td class="num">{{ a.files.toLocaleString() }}</td>
                <td class="num win">{{ a.loaded ? a.winning.toLocaleString() : '' }}</td>
                <td class="num lose">{{ a.loaded && a.losing ? a.losing.toLocaleString() : '' }}</td>
                <td class="num muted">{{ size(a.size) }}</td>
              </tr>
            } @empty {
              <tr>
                <td colspan="8" class="muted empty">{{ loading() ? 'Reading archives…' : 'No archives.' }}</td>
              </tr>
            }
          </tbody>
        </table>
      </div>
      @if (selected(); as a) {
        <aside class="details">
          <div class="details-head">
            <h2 class="mono">{{ a.name }}</h2>
            <button class="st-button ghost icon" title="Close" aria-label="Close" (click)="selected.set(null)">×</button>
          </div>
          <p class="muted">
            BSA v{{ a.version }}{{ a.compressed ? ', compressed' : '' }} · {{ a.files.toLocaleString() }} files ·
            {{ size(a.size) }}
          </p>
          <input
            class="st-input"
            placeholder="Search in the archive"
            [value]="fileFilter()"
            (input)="setFileFilter($any($event.target).value)"
          />
          <ul class="files mono">
            @for (f of files(); track f) {
              <li [title]="f">{{ f }}</li>
            }
          </ul>
          @if (files().length >= limit) {
            <p class="muted">Showing the first {{ limit }} matches.</p>
          }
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
      width: 260px;
    }
    .msg {
      margin: var(--st-space-2) var(--st-space-3) 0;
    }
    .body {
      flex: 1;
      display: flex;
      min-height: 0;
    }
    .table-wrap {
      flex: 1;
      min-width: 0;
      overflow: auto;
      padding: 0 var(--st-space-3);
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th {
      position: sticky;
      top: 0;
      background: var(--st-color-bg);
      color: var(--st-color-fg-muted);
      font-weight: normal;
      font-size: var(--st-font-size-small);
      text-align: left;
      padding: 4px var(--st-space-2);
      border-bottom: 1px solid var(--st-color-border);
    }
    td {
      padding: 2px var(--st-space-2);
      white-space: nowrap;
    }
    tr:hover td {
      background: var(--st-color-row-hover);
    }
    tr.selected td {
      background: var(--st-color-selection);
    }
    tr.off td {
      color: var(--st-color-fg-disabled);
    }
    .num {
      text-align: right;
    }
    .win {
      color: var(--st-color-conflict-win);
    }
    .lose {
      color: var(--st-color-conflict-lose);
    }
    .empty {
      padding: var(--st-space-3);
    }
    .badge {
      margin-left: 4px;
      padding: 0 4px;
      border-radius: var(--st-radius);
      background: var(--st-color-row-alt);
      font-size: var(--st-font-size-small);
    }
    .badge.bad {
      color: var(--st-color-danger);
    }
    .details {
      width: min(480px, 40%);
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
      min-height: 0;
      padding: var(--st-space-3);
      border-left: 1px solid var(--st-color-border);
    }
    .details-head {
      display: flex;
      align-items: center;
    }
    h2 {
      flex: 1;
      margin: 0;
      font-size: 1em;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    p {
      margin: 0;
    }
    .files {
      flex: 1;
      min-height: 0;
      overflow: auto;
      margin: 0;
      padding: 0;
      list-style: none;
      font-size: var(--st-font-size-small);
    }
    .files li {
      white-space: nowrap;
    }
  `,
})
export class ArchivesPage {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  readonly rows = signal<ArchiveRow[]>([]);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly text = signal('');
  readonly show = signal<Show>('all');
  readonly selected = signal<ArchiveRow | null>(null);
  readonly files = signal<string[]>([]);
  readonly fileFilter = signal('');
  readonly limit = FILE_LIMIT;
  readonly size = formatSize;
  private fileTimer?: ReturnType<typeof setTimeout>;

  readonly loadedCount = computed(() => this.rows().filter((a) => a.loaded).length);
  readonly visible = computed(() => {
    const t = this.text().trim().toLowerCase();
    const show = this.show();
    return this.rows().filter((a) => {
      if (show === 'loaded' && !a.loaded) return false;
      if (show === 'unloaded' && a.loaded) return false;
      if (show === 'losing' && !(a.loaded && a.losing)) return false;
      return !t || a.name.toLowerCase().includes(t) || (a.modName ?? 'data').toLowerCase().includes(t);
    });
  });

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      if (s) untracked(() => void this.load());
    });
  }

  private async load() {
    const s = this.ws.session();
    if (!s) return;
    this.loading.set(true);
    try {
      const b = await this.backend.ready;
      // The archive list comes from the Data view (built on first use).
      await b.dataOpen(s.handle);
      const rows = await b.dataArchives(s.handle);
      this.rows.set(rows);
      const sel = this.selected();
      if (sel) {
        const again = rows.find((r) => r.path === sel.path) ?? null;
        this.selected.set(again);
        if (again) void this.loadFiles();
      }
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.loading.set(false);
    }
  }

  select(a: ArchiveRow) {
    this.selected.set(a);
    void this.loadFiles();
  }

  setFileFilter(v: string) {
    this.fileFilter.set(v);
    clearTimeout(this.fileTimer);
    this.fileTimer = setTimeout(() => void this.loadFiles(), 120);
  }

  private async loadFiles() {
    const s = this.ws.session();
    const a = this.selected();
    if (!s || !a) return;
    try {
      const files = await (await this.backend.ready).archiveFiles(s.handle, a.path, this.fileFilter(), FILE_LIMIT);
      if (this.selected()?.path === a.path) this.files.set(files);
    } catch (e) {
      this.files.set([]);
      this.error.set((e as Error).message);
    }
  }

  loadedBy(a: ArchiveRow): string {
    if (!a.loaded) return a.error ? '' : a.overridden ? 'replaced' : 'not loaded';
    return a.plugin ?? 'game INI';
  }
}
