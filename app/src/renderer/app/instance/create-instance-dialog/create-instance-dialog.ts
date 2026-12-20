// Creates a new portable MO2 instance for a detected (or picked) game folder.
import { DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import type { DetectedGame } from '../../../../shared/backend-api';
import { Backend, Trpc } from '../../shell/services';

@Component({
  selector: 'st-create-instance-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './create-instance-dialog.html',
  styleUrl: './create-instance-dialog.css',
})
export class CreateInstanceDialog {
  readonly ref = inject<DialogRef<string>>(DialogRef);
  private readonly trpc = inject(Trpc).client;
  private readonly backend = inject(Backend);

  readonly dir = signal('');
  readonly games = signal<DetectedGame[] | null>(null);
  readonly gamePath = signal('');
  readonly edition = signal<string | undefined>(undefined);
  readonly error = signal('');
  readonly busy = signal(false);

  constructor() {
    void this.backend.ready
      .then((b) => b.detectGames())
      .then((games) => {
        this.games.set(games);
        if (games[0]) this.select(games[0]);
      })
      .catch((e: Error) => {
        this.games.set([]);
        this.error.set(e.message);
      });
  }

  isDetected(): boolean {
    return this.games()?.some((g) => g.path === this.gamePath()) ?? false;
  }

  select(g: DetectedGame) {
    this.gamePath.set(g.path);
    this.edition.set(g.edition);
  }

  async pickDir() {
    const d = await this.trpc.pickFolder.mutate({ title: 'Folder for the new instance' });
    if (d) this.dir.set(d);
  }

  async pickGame() {
    const d = await this.trpc.pickFolder.mutate({ title: 'Skyrim game folder (contains SkyrimSE.exe or SkyrimVR.exe)' });
    if (!d) return;
    this.gamePath.set(d);
    this.edition.set(undefined);
  }

  async create() {
    this.busy.set(true);
    this.error.set('');
    try {
      const backend = await this.backend.ready;
      const info = await backend.createInstance(this.dir(), this.gamePath(), this.edition());
      await this.trpc.instances.add.mutate(info.dir);
      this.ref.close(info.dir);
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }
}
