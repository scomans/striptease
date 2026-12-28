// Executables editor and launcher (PLAN Phase 4): MO2's `[customExecutables]` with the
// profile's output mods, SKSE/SKSEVR as the default, and a Run button that starts the
// program through `striptease-launch` with the profile's mods.
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';

import type { Executable, LaunchInfo, ModProgram } from '../../../../shared/backend-api';
import { Backend, Trpc } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

/** Program paths compare without case and with either slash (MO2 stores both). */
const samePath = (a: string, b: string) => a.toLowerCase().replaceAll('\\', '/') === b.toLowerCase().replaceAll('\\', '/');

const EMPTY: Executable = {
  title: '',
  binary: '',
  arguments: '',
  workingDirectory: null,
  steamAppId: '',
  hide: false,
  toolbar: false,
  outputMod: null,
  cpuAffinity: '',
};

@Component({
  selector: 'st-executables-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './executables-page.html',
  styleUrl: './executables-page.css',
})
export class ExecutablesPage {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  readonly list = signal<Executable[]>([]);
  private readonly modPrograms = signal<ModProgram[]>([]);
  /** Tools of the mods that are not in the list (nor in its unsaved changes). */
  readonly found = computed(() => this.modPrograms().filter((p) => !this.list().some((e) => samePath(e.binary, p.binary))));
  readonly current = signal(0);
  readonly dirty = signal(false);
  readonly error = signal('');
  readonly info = signal('');
  readonly modNames = signal<string[]>([]);
  readonly launches = signal<LaunchInfo[]>([]);
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly selectedExe = computed(() => this.list()[this.current()] ?? null);
  private timer?: ReturnType<typeof setInterval>;

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      if (s) untracked(() => void this.load());
    });
    this.timer = setInterval(() => void this.refreshLaunches(), 2000);
    inject(DestroyRef).onDestroy(() => clearInterval(this.timer));
  }

  private async load() {
    const s = this.ws.session();
    if (!s) return;
    const b = await this.backend.ready;
    try {
      this.modPrograms.set(await b.modPrograms(s.handle));
      if (this.dirty()) return;
      this.list.set(await b.listExecutables(s.instanceDir, s.profile));
      this.modNames.set(await b.modNames(s.handle));
    } catch (e) {
      this.error.set((e as Error).message);
    }
    void this.refreshLaunches();
  }

  private async refreshLaunches() {
    this.launches.set(await (await this.backend.ready).launches());
  }

  switchedOffText(off: NonNullable<LaunchInfo['pluginsSwitchedOff']>): string {
    return off.map((o) => (o.mod ? `${o.plugin} (${o.mod})` : o.plugin)).join('\n');
  }

  patch(p: Partial<Executable>) {
    const k = this.current();
    this.list.update((l) => l.map((e, i) => (i === k ? { ...e, ...p } : e)));
    this.dirty.set(true);
  }

  add() {
    this.list.update((l) => [...l, { ...EMPTY, title: 'New program' }]);
    this.current.set(this.list().length - 1);
    this.dirty.set(true);
  }

  /** Puts a mod's tool into the list and opens it in the editor (output mod, arguments). */
  addFound(p: ModProgram) {
    const titles = new Set(this.list().map((e) => e.title.trim().toLowerCase()));
    let title = p.title;
    for (let n = 2; titles.has(title.toLowerCase()); n++) title = `${p.title} ${n}`;
    this.list.update((l) => [...l, { ...EMPTY, title, binary: p.binary, arguments: p.arguments }]);
    this.current.set(this.list().length - 1);
    this.dirty.set(true);
  }

  async addDefaults() {
    const s = this.ws.session();
    if (!s) return;
    const defaults = await (await this.backend.ready).defaultExecutables(s.instanceDir);
    const missing = defaults.filter((d) => !this.list().some((e) => samePath(e.binary, d.binary)));
    if (!missing.length) {
      this.info.set('All defaults are already in the list.');
      setTimeout(() => this.info.set(''), 3000);
      return;
    }
    // SKSE goes first (the default), the rest to the end.
    const skse = missing.filter((d) => /skse/i.test(d.title));
    const rest = missing.filter((d) => !/skse/i.test(d.title));
    this.list.update((l) => [...skse, ...l, ...rest]);
    this.dirty.set(true);
  }

  moveUp() {
    const k = this.current();
    if (k === 0) return;
    this.list.update((l) => {
      const next = l.slice();
      [next[k - 1], next[k]] = [next[k]!, next[k - 1]!];
      return next;
    });
    this.current.set(k - 1);
    this.dirty.set(true);
  }

  removeCurrent() {
    const k = this.current();
    this.list.update((l) => l.filter((_, i) => i !== k));
    this.current.set(Math.max(0, k - 1));
    this.dirty.set(true);
  }

  async pickBinary() {
    const d = await this.trpc.pickFile.mutate({
      title: 'Program (.exe)',
      filters: [{ name: 'Programs', extensions: ['exe', 'bat', 'cmd', 'jar'] }],
    });
    if (d) this.patch({ binary: d });
  }

  async pickCwd() {
    const d = await this.trpc.pickFolder.mutate({ title: 'Working folder' });
    if (d) this.patch({ workingDirectory: d });
  }

  async save() {
    const s = this.ws.session();
    if (!s) return;
    const titles = this.list().map((e) => e.title.trim());
    if (titles.some((t) => !t)) return this.error.set('Every executable needs a title.');
    if (new Set(titles).size !== titles.length) return this.error.set('Titles must be unique.');
    this.error.set('');
    try {
      await (await this.backend.ready).saveExecutables(s.instanceDir, s.profile, this.list());
      this.dirty.set(false);
      this.ws.executablesSeq.update((n) => n + 1);
      this.info.set('Saved.');
      setTimeout(() => this.info.set(''), 2000);
      await this.load();
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    }
  }

  async run(e: Executable) {
    const s = this.ws.session();
    if (!s) return;
    this.error.set('');
    try {
      await (await this.backend.ready).launch(s.instanceDir, s.profile, e.title);
      await this.refreshLaunches();
    } catch (err) {
      this.error.set((err as Error).message);
    }
  }
}
