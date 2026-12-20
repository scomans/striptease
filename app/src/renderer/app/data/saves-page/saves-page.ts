// Saves tab (PLAN Phase 8): the profile's save games with character, location and the
// plugins each save needs. Plugins the profile does not load are marked; plugins inside
// disabled mods can be switched back on from here.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { SaveDetails, SaveList, SavePlugin, SaveRow } from '../../../../shared/backend-api';
import { formatSize } from '../../shell/format';
import { Backend, Trpc } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

const STATUS: Record<string, string> = {
  active: 'loaded',
  inactive: 'not enabled',
  disabledMod: 'mod disabled',
  missing: 'missing',
};

interface SaveHeaderView {
  gameDate?: string;
  race?: string;
  playerLevel?: number;
  currentExp?: number;
  levelUpExp?: number;
  version?: number;
  formVersion?: number;
  compression?: number;
}

@Component({
  selector: 'st-saves-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './saves-page.html',
  styleUrl: './saves-page.css',
})
export class SavesPage {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  readonly list = signal<SaveList | null>(null);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly text = signal('');
  readonly character = signal('');
  readonly onlyMissing = signal(false);
  readonly selected = signal('');
  readonly details = signal<SaveDetails | null>(null);
  readonly detailsBusy = signal(false);
  readonly problemsOnly = signal(true);
  readonly size = formatSize;
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);

  readonly characters = computed(() => [...new Set((this.list()?.saves ?? []).map((s) => s.character).filter(Boolean))].sort());
  readonly visible = computed(() => {
    const t = this.text().trim().toLowerCase();
    const c = this.character();
    return (this.list()?.saves ?? []).filter(
      (s) =>
        (!c || s.character === c) &&
        (!this.onlyMissing() || s.missing > 0) &&
        (!t || s.character.toLowerCase().includes(t) || s.location.toLowerCase().includes(t) || s.file.toLowerCase().includes(t)),
    );
  });
  readonly current = computed(() => this.list()?.saves.find((s) => s.file === this.selected()) ?? null);
  readonly header = computed(() => (this.details()?.header ?? null) as SaveHeaderView | null);
  readonly shownPlugins = computed(() => {
    const all = this.details()?.plugins ?? [];
    return this.problemsOnly() ? all.filter((p) => p.status !== 'active') : all;
  });
  readonly disabledMods = computed(() => [
    ...new Set((this.details()?.plugins ?? []).filter((p) => p.status === 'disabledMod' && p.modName).map((p) => p.modName!)),
  ]);
  readonly inactive = computed(() => (this.details()?.plugins ?? []).filter((p) => p.status === 'inactive').map((p) => p.name));

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      if (s) untracked(() => void this.load());
    });
  }

  async load() {
    const s = this.ws.session();
    if (!s) return;
    this.loading.set(true);
    try {
      this.list.set(await (await this.backend.ready).savesList(s.handle));
      const sel = this.current();
      if (sel) void this.loadDetails(sel.file);
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.loading.set(false);
    }
  }

  async deleteOrphans() {
    const s = this.ws.session();
    if (!s) return;
    try {
      await (await this.backend.ready).savesDeleteOrphanedCoSaves(s.handle);
      await this.load();
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  select(s: SaveRow) {
    this.selected.set(s.file);
    void this.loadDetails(s.file);
  }

  private async loadDetails(file: string) {
    const s = this.ws.session();
    if (!s) return;
    this.detailsBusy.set(true);
    try {
      const d = await (await this.backend.ready).saveDetails(s.handle, file);
      if (this.selected() === file) this.details.set(d);
    } catch (e) {
      this.details.set(null);
      this.error.set((e as Error).message);
    } finally {
      this.detailsBusy.set(false);
    }
  }

  close() {
    this.selected.set('');
    this.details.set(null);
  }

  async enableMods() {
    const s = this.ws.session();
    const indices = [
      ...new Set((this.details()?.plugins ?? []).filter((p) => p.status === 'disabledMod' && p.modIndex != null).map((p) => p.modIndex!)),
    ];
    if (!s || !indices.length) return;
    const r = await this.ws.edit(async () => (await this.backend.ready).setModsEnabled(s.handle, indices, true));
    if (r) this.ws.afterEdit(r, 300);
  }

  async activatePlugins() {
    const s = this.ws.session();
    const names = this.inactive();
    if (!s || !names.length) return;
    const ok = await this.ws.edit(async () => (await this.backend.ready).setPluginsActive(s.handle, names, true));
    if (ok !== undefined) this.ws.afterEdit(undefined, 300);
  }

  openFolder(dir: string) {
    void this.trpc.openFolder.mutate(dir).catch((e: Error) => this.error.set(e.message));
  }

  statusLabel(p: SavePlugin): string {
    const label = STATUS[p.status] ?? p.status;
    return p.status === 'disabledMod' && p.modName ? `${label}: ${p.modName}` : label;
  }

  compression(): string {
    const c = this.header()?.compression;
    return c === 2 ? 'LZ4' : c === 1 ? 'zlib' : 'uncompressed';
  }

  date(ms: number): string {
    return ms ? new Date(ms).toLocaleString() : '';
  }
}
