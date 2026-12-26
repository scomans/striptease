// What the Changes page lists: change sets, tool runs, LOOT rules and backups of the open
// profile. Kept while the page is closed, so it shows the last known state at once when it
// is opened again. Every list loads on its own: one the backend is slow with (LOOT is busy
// while a change set is applied) does not hold up the others.
import { Injectable, type WritableSignal, inject, signal } from '@angular/core';

import type { BackupInfo, ChangeSet, LootRules, ToolRun } from '../../../shared/backend-api';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';

/** A list of the open session; `null` until it was loaded once. */
class Part<T> {
  private readonly data: WritableSignal<T | null> = signal(null);
  readonly value = this.data.asReadonly();
  private started = 0;
  private shown = 0;

  /** Forgets the value; loads still running are ignored. */
  clear(): void {
    this.shown = ++this.started;
    this.data.set(null);
  }

  /** Loads the value; an answer older than the one shown is dropped. */
  async load(fetch: () => Promise<T>): Promise<void> {
    const n = ++this.started;
    const value = await fetch();
    if (n <= this.shown) return;
    this.shown = n;
    this.data.set(value);
  }
}

@Injectable({ providedIn: 'root' })
export class ChangesData {
  private readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);

  private readonly setsPart = new Part<ChangeSet[]>();
  private readonly runsPart = new Part<ToolRun[]>();
  private readonly rulesPart = new Part<LootRules>();
  private readonly backupsPart = new Part<BackupInfo[]>();
  /** The session the lists belong to. */
  private handle: number | null = null;

  readonly sets = this.setsPart.value;
  readonly runs = this.runsPart.value;
  readonly rules = this.rulesPart.value;
  readonly backups = this.backupsPart.value;

  /** Brings all lists up to date with the open session. */
  async reload(): Promise<void> {
    const s = this.ws.session();
    if (!s) return;
    if (this.handle !== s.handle) {
      this.handle = s.handle;
      for (const p of [this.setsPart, this.runsPart, this.rulesPart, this.backupsPart]) p.clear();
    }
    const backend = await this.backend.ready;
    if (this.handle !== s.handle) return;
    const results = await Promise.allSettled([
      this.setsPart.load(() => backend.changeSets(s.instanceDir, false, 50)),
      this.runsPart.load(() => backend.toolRuns(s.instanceDir, 200)),
      this.rulesPart.load(() => backend.lootRules(s.instanceDir, s.profile)),
      this.backupsPart.load(() => backend.backups(s.handle)),
    ]);
    const failed = results.find((r) => r.status === 'rejected');
    if (failed && this.ws.session()?.handle === s.handle) this.ws.editError.set((failed.reason as Error).message);
  }
}
