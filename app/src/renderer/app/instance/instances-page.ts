// Instance selection: known instances, add existing, create a new portable one.
import { Dialog, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, output, signal } from '@angular/core';

import type { InstanceListItem } from '../../../shared/app-api';
import type { DetectedGame, InstanceInfo } from '../../../shared/backend-api';
import { Backend, Trpc } from '../shell/services';

interface Row extends InstanceListItem {
  info?: InstanceInfo;
  error?: string;
}

@Component({
  selector: 'st-instances-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="page">
      <header class="head">
        <h1>Instances</h1>
        <span class="st-spacer"></span>
        <button class="st-button" (click)="addExisting()">
          <span class="st-icon" style="--icon: var(--st-icon-folder)"></span>Add existing…
        </button>
        <button class="st-button primary" (click)="createNew()">
          <span class="st-icon" style="--icon: var(--st-icon-plus)"></span>New portable instance…
        </button>
      </header>
      @if (error()) {
        <div class="st-banner"><span class="st-icon" style="--icon: var(--st-icon-warning)"></span>{{ error() }}</div>
      }
      @if (rows().length === 0) {
        <div class="empty st-card">
          <h2>No instances yet</h2>
          <p class="muted">
            Add an existing MO2 instance (a folder with <span class="mono">ModOrganizer.ini</span>) or create a new portable one.
          </p>
        </div>
      }
      <ul class="list">
        @for (row of rows(); track row.path) {
          <li class="st-card item" [class.invalid]="!row.valid">
            <div class="text">
              <div class="title">{{ title(row) }}</div>
              <div class="muted mono path">{{ row.path }}</div>
              <div class="meta muted">
                @if (row.info) {
                  <span class="st-badge">{{ row.info.gameName || 'Unknown game' }}</span>
                  <span>{{ row.info.profiles.length }} profile(s)</span>
                } @else if (!row.valid) {
                  <span class="st-badge">ModOrganizer.ini missing</span>
                } @else if (row.error) {
                  <span>{{ row.error }}</span>
                }
                @if (row.lastOpened) {
                  <span>Last opened {{ formatDate(row.lastOpened) }}</span>
                }
              </div>
            </div>
            <button class="st-button danger ghost" title="Remove from list (the folder is not deleted)" (click)="remove(row)">
              <span class="st-icon" style="--icon: var(--st-icon-trash)"></span>
            </button>
            <button class="st-button primary" [disabled]="!row.valid" (click)="open.emit(row.path)">Open</button>
          </li>
        }
      </ul>
    </div>
  `,
  styles: `
    :host {
      display: block;
      height: 100%;
      overflow: auto;
    }
    .page {
      max-width: 900px;
      margin: 0 auto;
      padding: var(--st-space-4);
      display: flex;
      flex-direction: column;
      gap: var(--st-space-3);
    }
    .head {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
    }
    .item {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: var(--st-space-3);
    }
    .item.invalid {
      opacity: 0.6;
    }
    .text {
      flex: 1;
      min-width: 0;
    }
    .title {
      font-weight: 600;
    }
    .path {
      font-size: var(--st-font-size-small);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .meta {
      display: flex;
      gap: var(--st-space-2);
      align-items: center;
      margin-top: var(--st-space-1);
      font-size: var(--st-font-size-small);
    }
    .empty {
      padding: var(--st-space-4);
      text-align: center;
    }
  `,
})
export class InstancesPage {
  private readonly trpc = inject(Trpc).client;
  private readonly backend = inject(Backend);
  private readonly dialog = inject(Dialog);

  readonly open = output<string>();
  readonly rows = signal<Row[]>([]);
  readonly error = signal('');

  constructor() {
    void this.reload();
  }

  async reload(list?: InstanceListItem[]) {
    const items = list ?? (await this.trpc.instances.list.query());
    this.rows.set(items);
    const backend = await this.backend.ready;
    const rows = await Promise.all(
      items.map(async (i): Promise<Row> => {
        if (!i.valid) return i;
        try {
          return { ...i, info: await backend.instanceInfo(i.path) };
        } catch (e) {
          return { ...i, error: (e as Error).message };
        }
      }),
    );
    this.rows.set(rows);
  }

  title(row: Row): string {
    const parts = row.path.split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? row.path;
  }

  formatDate(ms: number): string {
    return new Date(ms).toLocaleString();
  }

  async addExisting() {
    this.error.set('');
    const dir = await this.trpc.pickFolder.mutate({ title: 'Select an MO2 instance folder' });
    if (!dir) return;
    try {
      await this.reload(await this.trpc.instances.add.mutate(dir));
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  async remove(row: Row) {
    if (!confirm(`Remove "${this.title(row)}" from the list?\nThe folder itself is not deleted.`)) return;
    await this.reload(await this.trpc.instances.remove.mutate(row.path));
  }

  createNew() {
    const ref = this.dialog.open<string>(CreateInstanceDialog, { hasBackdrop: true, backdropClass: 'cdk-overlay-dark-backdrop' });
    ref.closed.subscribe((dir) => {
      if (dir) void this.reload();
    });
  }
}

@Component({
  selector: 'st-create-instance-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog" role="dialog" aria-labelledby="create-title">
      <h1 id="create-title">New portable instance</h1>

      <section>
        <h2>Folder</h2>
        <p class="muted">An empty or new folder. MO2's layout is created inside: mods, profiles, downloads, overwrite.</p>
        <div class="row">
          <input class="st-input grow mono" [value]="dir()" (input)="dir.set($any($event.target).value)" placeholder="/path/to/instance" />
          <button class="st-button" (click)="pickDir()">Browse…</button>
        </div>
      </section>

      <section>
        <h2>Game</h2>
        @if (games() === null) {
          <p class="muted">Looking for Skyrim installations…</p>
        } @else {
          <div class="games">
            @for (g of games(); track g.path) {
              <label class="game" [class.selected]="gamePath() === g.path">
                <input type="radio" name="game" [checked]="gamePath() === g.path" (change)="select(g)" />
                <span class="text">
                  <span
                    >{{ g.mo2GameName }} <span class="st-badge">{{ g.store }}</span> <span class="st-badge">{{ g.source }}</span></span
                  >
                  <span class="muted mono small">{{ g.path }}</span>
                </span>
              </label>
            } @empty {
              <p class="muted">No installation found automatically.</p>
            }
          </div>
          <button class="st-button" (click)="pickGame()">Other game folder…</button>
          @if (gamePath() && !isDetected()) {
            <div class="muted mono small">{{ gamePath() }}</div>
          }
        }
      </section>

      @if (error()) {
        <div class="st-banner">{{ error() }}</div>
      }
      <div class="row end">
        <button class="st-button" (click)="ref.close()">Cancel</button>
        <button class="st-button primary" [disabled]="!dir() || !gamePath() || busy()" (click)="create()">Create</button>
      </div>
    </div>
  `,
  styles: `
    section {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
    }
    p {
      margin: 0;
    }
    .row {
      display: flex;
      gap: var(--st-space-2);
      align-items: center;
    }
    .row.end {
      justify-content: flex-end;
    }
    .grow {
      flex: 1;
    }
    .games {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-1);
    }
    .game {
      display: flex;
      gap: var(--st-space-2);
      align-items: flex-start;
      padding: var(--st-space-2);
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      cursor: pointer;
    }
    .game.selected {
      border-color: var(--st-color-accent);
      background: var(--st-color-selection);
    }
    .text {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }
    .small {
      font-size: var(--st-font-size-small);
      overflow-wrap: anywhere;
    }
  `,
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
