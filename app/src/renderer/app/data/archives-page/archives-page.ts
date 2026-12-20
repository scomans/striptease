// Archives tab (PLAN Phase 8 / 4.10): every BSA of the profile with its load state —
// listed in the game INI, loaded by a plugin of the same name, or not loaded — and how
// many of its files win. The contents of one archive are searchable on the right.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { ArchiveRow } from '../../../../shared/backend-api';
import { formatSize } from '../../shell/format';
import { Backend } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

type Show = 'all' | 'loaded' | 'unloaded' | 'losing';
const FILE_LIMIT = 2000;

@Component({
  selector: 'st-archives-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './archives-page.html',
  styleUrl: './archives-page.css',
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
