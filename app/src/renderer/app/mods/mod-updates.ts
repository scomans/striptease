// Updating mods from Nexus as one change set by the user: the app downloads the files
// (Premium; free accounts get queue items that wait for "Mod Manager Download"), replaces
// the mod folders (old ones to the trash) and keeps it undoable. Shared by the Updates
// page (selection, one click per row) and the mod list's context menu; the run and its
// results live here so they survive switching pages. More mods can be added while one is
// being updated: they wait in a queue, with their downloads already running.
import { Injectable, computed, inject, signal } from '@angular/core';

import type { AppliedUpdate, ChangeOp, ModUpdate, SkippedFile } from '../../../shared/backend-api';
import { Installer } from '../downloads/installer';
import { Nexus } from '../downloads/nexus-service';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';
import { JobQueue } from './job-queue';

export interface UpdateRunMod {
  modId: number;
  fileId: number;
  from: string;
  to: string;
}

/** True for files that do not replace the mod: patches and other kinds become their own mod. */
export function isAddition(f: SkippedFile): boolean {
  return f.why === 'patch' || f.why === 'otherKind';
}

/** A mod to update, or a file of its page to install as its own mod (`addition`). */
interface UpdateJob {
  name: string;
  /** The session it was asked for in. */
  handle: number;
  op: ChangeOp & { op: 'updateMod' };
  from: string;
  addition: SkippedFile | null;
  /** The download started while the job waits. */
  download?: number;
  /** Taken out of the queue. */
  cancelled?: boolean;
}

@Injectable({ providedIn: 'root' })
export class ModUpdates {
  private readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly installer = inject(Installer);
  private readonly nexus = inject(Nexus);

  /**
   * One at a time: a change set that fails rolls the mod list back, which must not hit
   * another install. All updates that wait become one change set (parallel downloads);
   * an addition opens a dialog and runs alone.
   */
  private readonly queue = new JobQueue<UpdateJob>(
    (waiting) => (waiting[0]!.addition ? waiting.slice(0, 1) : waiting.filter((j) => !j.addition)),
    (batch) => this.work(batch),
  );
  readonly busy = this.queue.busy;
  readonly waiting = this.queue.waiting;
  readonly running = this.queue.running;
  /** One line about the queue ('' when it is empty). */
  readonly status = computed(() => {
    const [r, w] = [this.running(), this.waiting().length];
    if (!r.length) return '';
    return `Updating ${r.length === 1 ? r[0]!.name : `${r.length} mods`}…${w ? ` (${w} waiting)` : ''}`;
  });
  readonly error = signal('');
  readonly results = signal<AppliedUpdate[]>([]);
  /** The mods updated since the queue was last empty, with their versions (from → to). */
  readonly run = signal<{ mods: ReadonlyMap<string, UpdateRunMod> } | null>(null);
  /** Increases after each step of the queue (the Updates page reloads its list). */
  readonly seq = signal(0);

  /**
   * Where the update of the mod is: in the queue, or among the results the user has not
   * dismissed yet (`choices`: not installed, its installer has questions). Null: nothing
   * is going on, or it failed and can be tried again.
   */
  state(name: string): 'waiting' | 'running' | 'choices' | 'installing' | 'done' | null {
    const queued = this.queue.state(name);
    if (queued) return queued;
    if (this.installer.updates().has(name)) return 'installing';
    const r = this.results().find((u) => u.mod === name);
    if (!r || r.skipped) return null;
    return r.needsChoices ? 'choices' : 'done';
  }

  /**
   * Updates the given mods, each to the given file (default: the best candidate), after
   * the ones that are being updated already. Mods without a file to install are left out.
   * Returns the results (empty: nothing ran).
   */
  async update(mods: { mod: ModUpdate; fileId?: number | null }[]): Promise<AppliedUpdate[]> {
    const jobs: UpdateJob[] = [];
    const handle = this.ws.session()?.handle;
    if (handle === undefined) return [];
    for (const { mod: m, fileId: chosen } of mods) {
      const fileId = chosen ?? m.candidates[0]?.file.fileId ?? null;
      if (fileId === null) continue;
      const c = m.candidates.find((x) => x.file.fileId === fileId);
      const other = m.skipped.find((x) => x.fileId === fileId);
      const version = c ? c.file.version || c.file.modVersion : other ? other.version : m.newestVersion;
      // The assessment is about the matched file; one picked by hand is never "low risk".
      const risk = other && m.risk === 'low' ? 'medium' : m.risk;
      jobs.push({
        name: m.name,
        handle,
        op: { op: 'updateMod', mod: m.name, modId: m.modId, fileId, version, risk },
        from: m.version,
        addition: null,
      });
    }
    const names = new Set((await this.enqueue(mods, jobs)).map((j) => j.name));
    return this.results().filter((r) => names.has(r.mod));
  }

  /**
   * Installs a file of the mod's page (a patch, an optional file) as its own mod directly
   * behind it, through the install dialog. A patch settles the update of its main mod.
   */
  async installAddition(m: ModUpdate, file: SkippedFile): Promise<void> {
    const handle = this.ws.session()?.handle;
    if (handle === undefined) return;
    const op = { op: 'updateMod' as const, mod: m.name, modId: m.modId, fileId: file.fileId, version: file.version };
    await this.enqueue([{ mod: m }], [{ name: m.name, handle, op, from: m.version, addition: file }]);
  }

  /** Takes waiting mods out of the queue and stops their downloads. */
  async unqueue(names: Iterable<string>): Promise<void> {
    const removed = this.queue.remove(new Set(names));
    const api = await this.backend.ready;
    for (const j of removed) {
      j.cancelled = true;
      if (j.download !== undefined) api.downloadCancel(j.download);
    }
  }

  /** Queues the jobs and resolves with the ones that were new, once they are done. */
  private async enqueue(mods: { mod: ModUpdate }[], jobs: UpdateJob[]): Promise<readonly UpdateJob[]> {
    if (!this.busy()) {
      this.error.set('');
      // Updates that wait for installer choices are not finished: they stay listed.
      this.results.update((l) => l.filter((r) => r.needsChoices));
      if (!this.results().length) this.run.set(null);
    }
    const { added, done } = this.queue.add(jobs);
    const have = new Set(mods.flatMap(({ mod }) => mod.downloaded.map((d) => `${mod.modId}:${d.fileId}`)));
    void this.fetchAhead(added.filter((j) => !have.has(`${j.op.modId}:${j.op.fileId}`)));
    await done;
    return added;
  }

  /** Starts the downloads of waiting jobs, so that their files are there when it is their turn. */
  private async fetchAhead(jobs: readonly UpdateJob[]): Promise<void> {
    const api = await this.backend.ready;
    for (const j of jobs) {
      if (this.state(j.name) !== 'waiting') continue;
      try {
        const id = await api.downloadAdd(j.handle, j.op.modId, j.op.fileId, 'update');
        j.download = id;
        if (j.cancelled) api.downloadCancel(id);
      } catch {
        // tried again, with its error shown, when it is the job's turn
      }
    }
  }

  private async work(batch: readonly UpdateJob[]): Promise<void> {
    const s = this.ws.session();
    const jobs = batch.filter((j) => j.handle === s?.handle);
    if (jobs.length < batch.length) {
      const names = batch.filter((j) => !jobs.includes(j)).map((j) => j.name);
      this.fail(`Not updated, another profile or instance was opened meanwhile: ${names.join(', ')}`);
    }
    if (!s || !jobs.length) return;
    try {
      const file = jobs[0]!.addition;
      if (file) await this.add(jobs[0]!, file);
      else await this.apply(s, jobs);
    } catch (e) {
      this.fail(`${jobs.map((j) => j.name).join(', ')}: ${e instanceof Error ? e.message : String(e)}`);
    }
    await this.ws.refreshCounts();
    this.seq.update((n) => n + 1);
  }

  private fail(text: string) {
    this.error.update((e) => (e ? `${e} · ${text}` : text));
  }

  /** Updates the mods as one change set. */
  private async apply(s: { instanceDir: string; profile: string }, jobs: readonly UpdateJob[]): Promise<void> {
    const mods = new Map(this.run()?.mods);
    for (const { name, from, op } of jobs) mods.set(name, { modId: op.modId, fileId: op.fileId, from, to: op.version ?? '' });
    this.run.set({ mods });
    const title = jobs.length === 1 ? `Update ${jobs[0]!.name}` : `Update ${jobs.length} mods`;
    const ops = jobs.map((j) => j.op);
    const cs = await this.ws.aiAction(async () => (await this.backend.ready).userChange(s.instanceDir, s.profile, title, ops));
    if (!cs) {
      // The next step of the queue would clear this message.
      this.fail(this.ws.editError() || 'The update did not run.');
      this.ws.editError.set('');
    } else if (cs.status === 'failed') this.fail(cs.error ?? 'The update failed and was rolled back.');
    const updates = cs?.result?.updates ?? [];
    const again = new Set(updates.map((u) => u.mod));
    this.results.update((l) => [...l.filter((r) => !again.has(r.mod)), ...updates]);
    if (!this.results().length) this.run.set(null);
    this.installer.downloadsSeq.update((n) => n + 1);
  }

  private async add({ name, handle, op }: UpdateJob, file: SkippedFile): Promise<void> {
    const api = await this.backend.ready;
    const find = async () => (await api.nexusUpdates(handle, true)).mods.find((x) => x.name === name);
    let archive = (await find())?.downloaded.find((d) => d.fileId === file.fileId)?.file;
    if (!archive) {
      this.installer.busy.set(`Downloading ${file.name}…`);
      try {
        archive = await this.nexus.downloaded(await api.downloadAdd(handle, op.modId, op.fileId, 'update'));
      } finally {
        this.installer.busy.set('');
      }
    }
    // The list may have changed during the download.
    const main = await find();
    if (await this.installer.install([archive], main ? { target: main.index + 1 } : {})) {
      await this.ws.edit(() => api.nexusSettleUpdates(handle));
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
    await this.installer.installUpdate(r.file, r.mod, async () => {
      this.results.update((l) => l.map((x) => (x === r ? { ...x, needsChoices: undefined } : x)));
      this.seq.update((n) => n + 1);
    });
  }
}
