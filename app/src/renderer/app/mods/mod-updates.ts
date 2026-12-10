// Updating mods from Nexus as one change set by the user: the app downloads the files
// (Premium; free accounts get queue items that wait for "Mod Manager Download"), replaces
// the mod folders (old ones to the trash) and keeps it undoable. Shared by the Updates
// page (selection, one click per row) and the mod list's context menu; the run and its
// results live here so they survive switching pages.
import { Injectable, inject, signal } from '@angular/core';

import type { AppliedUpdate, ChangeOp, ModUpdate } from '../../../shared/backend-api';
import { Installer } from '../downloads/install-ui';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';

export interface UpdateRunMod {
  modId: number;
  fileId: number;
  from: string;
  to: string;
}

@Injectable({ providedIn: 'root' })
export class ModUpdates {
  private readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly installer = inject(Installer);

  readonly busy = signal(false);
  readonly error = signal('');
  readonly results = signal<AppliedUpdate[]>([]);
  /** The running or last update run: the mods with their versions (from → to). */
  readonly run = signal<{ mods: Map<string, UpdateRunMod> } | null>(null);
  /** The mod being installed by hand (installer dialogs, then the install). */
  readonly installing = signal('');
  /** Increases after a run (the Updates page reloads its list). */
  readonly seq = signal(0);

  /**
   * Updates the given mods, each to the given file (default: the best candidate). Mods
   * without a file to install are left out. Returns the results (empty: nothing ran).
   */
  async update(mods: { mod: ModUpdate; fileId?: number | null }[]): Promise<AppliedUpdate[]> {
    const s = this.ws.session();
    if (!s || this.busy()) return [];
    const ops: ChangeOp[] = [];
    const run = new Map<string, UpdateRunMod>();
    for (const { mod: m, fileId: chosen } of mods) {
      const fileId = chosen ?? m.candidates[0]?.file.fileId ?? null;
      if (fileId === null) continue;
      const c = m.candidates.find((x) => x.file.fileId === fileId);
      const version = c ? c.file.version || c.file.modVersion : m.newestVersion;
      ops.push({ op: 'updateMod', mod: m.name, modId: m.modId, fileId, version, risk: m.risk });
      run.set(m.name, { modId: m.modId, fileId, from: m.version, to: version });
    }
    if (!ops.length) return [];
    this.error.set('');
    this.results.set([]);
    this.run.set({ mods: run });
    this.busy.set(true);
    try {
      const title = ops.length === 1 ? `Update ${mods.find((x) => run.has(x.mod.name))!.mod.name}` : `Update ${ops.length} mods`;
      const cs = await this.ws.aiAction(async () => (await this.backend.ready).userChange(s.instanceDir, s.profile, title, ops));
      if (cs?.status === 'failed') this.error.set(cs.error ?? 'The update failed and was rolled back.');
      this.results.set(cs?.result?.updates ?? []);
      this.installer.downloadsSeq.update((n) => n + 1);
      await this.ws.refreshCounts();
      return this.results();
    } finally {
      this.busy.set(false);
      if (!this.results().length) this.run.set(null);
      this.seq.update((n) => n + 1);
    }
  }

  /** Updates mods of the mod list (by index) to their best candidate file. */
  async updateIndices(handle: number, indices: number[]): Promise<{ results: AppliedUpdate[]; notUpdatable: string[] }> {
    const r = await (await this.backend.ready).nexusUpdates(handle, false);
    const want = new Set(indices);
    const mods = r.mods.filter((m) => want.has(m.index));
    const notUpdatable = mods.filter((m) => !m.candidates.length).map((m) => m.name);
    const results = await this.update(mods.filter((m) => m.candidates.length).map((mod) => ({ mod })));
    return { results, notUpdatable };
  }

  dismiss() {
    this.results.set([]);
    this.run.set(null);
  }

  /** An update whose FOMOD installer needs new choices: the normal install dialog. */
  async installByHand(r: AppliedUpdate) {
    if (!r.file) return;
    this.installing.set(r.mod);
    try {
      const done = await this.installer.installUpdate(r.file, r.mod);
      if (done) this.results.update((l) => l.map((x) => (x === r ? { ...x, needsChoices: undefined } : x)));
    } finally {
      this.installing.set('');
      this.seq.update((n) => n + 1);
    }
  }
}
