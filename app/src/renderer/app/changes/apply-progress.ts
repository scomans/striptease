// Progress of a change set being applied (Updates page, change set cards): the update
// downloads from the queue (overall and per file, files waiting for "Mod Manager
// Download"), then the native install of the updates; without updates an indeterminate
// bar. Polls the backend only while it is shown. Pause/Resume holds the downloads,
// Cancel stops the apply (nothing is changed; the change set stays pending).
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, signal } from '@angular/core';

import type { QueueItem } from '../../../shared/backend-api';
import { formatSize } from '../downloads/install-ui';
import { Nexus } from '../downloads/nexus-service';
import { Backend, Trpc } from '../shell/services';
import { Workspace } from '../shell/workspace';

/** Queued files listed before "… n more queued". */
const QUEUED_SHOWN = 5;

export interface ProgressFile {
  modId: number;
  fileId: number;
  /** The mod's name in the list (queue items only know it once the download started). */
  name?: string;
}

@Component({
  selector: 'st-apply-progress',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="head">
      <strong>{{ title() }}</strong>
      <span class="muted small">{{ phaseText() }}</span>
      <span class="st-spacer"></span>
      @if (run(); as r) {
        @if (!install() && downloads(); as d) {
          @if (d.paused.length && !d.running) {
            <button class="st-button ghost" title="Continue the downloads" (click)="resume()">Resume</button>
          } @else if (d.running) {
            <button class="st-button ghost" title="Hold the downloads; applying waits until you resume" (click)="pause()">Pause</button>
          }
        }
        <button
          class="st-button ghost danger"
          [disabled]="cancelling()"
          title="Stop applying: downloads are cancelled, installed updates are rolled back; the change set stays waiting"
          (click)="cancel(r.id)"
        >
          {{ cancelling() ? 'Cancelling…' : 'Cancel' }}
        </button>
      }
    </div>
    @if (install(); as ap) {
      <div class="bar"><div [style.width.%]="ap.total ? (100 * ap.done) / ap.total : 0"></div></div>
      @if (ap.current) {
        <div class="muted small">Installing {{ ap.current }}…</div>
      }
    } @else if (downloads(); as d) {
      <div class="bar"><div [style.width.%]="d.size ? (100 * d.bytes) / d.size : (100 * d.done) / d.total"></div></div>
      @if (d.active.length || d.waiting.length) {
        <div class="files small">
          @for (q of d.shown; track q.id) {
            <span class="name" [title]="label(q)">{{ label(q) }}</span>
            <div class="bar thin"><div [style.width.%]="q.total ? (100 * q.bytes) / q.total : 0"></div></div>
            <span class="muted num">{{
              q.status === 'queued'
                ? 'queued'
                : q.status === 'paused'
                  ? 'paused' + (q.total ? ' · ' + size(q.bytes) + ' / ' + size(q.total) : '')
                  : q.total
                    ? size(q.bytes) + ' / ' + size(q.total)
                    : 'starting…'
            }}</span>
          }
          @for (q of d.waiting; track q.id) {
            <span class="name" [title]="label(q)">{{ label(q) }}</span>
            <span class="warn">needs "Mod Manager Download" on Nexus</span>
            <button class="st-button ghost num" (click)="openPage(q.pageUrl)">Open page ↗</button>
          }
          @if (d.moreQueued) {
            <span class="muted more">… {{ d.moreQueued }} more queued</span>
          }
        </div>
      }
    } @else {
      <div class="bar busy"><div></div></div>
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .head {
      display: flex;
      align-items: baseline;
      gap: var(--st-space-2);
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .warn {
      color: var(--st-color-warning);
    }
    .bar {
      height: 6px;
      border-radius: 3px;
      background: var(--st-color-surface-2);
      overflow: hidden;
    }
    .bar div {
      height: 100%;
      background: var(--st-color-accent);
      transition: width 0.3s;
    }
    .bar.busy div {
      width: 30%;
      animation: slide 1.2s ease-in-out infinite;
    }
    @keyframes slide {
      from {
        transform: translateX(-100%);
      }
      to {
        transform: translateX(340%);
      }
    }
    /* One grid for all rows: the columns line up whatever the names and sizes are. */
    .files {
      display: grid;
      grid-template-columns: minmax(0, 2fr) minmax(0, 3fr) 11em;
      align-items: center;
      column-gap: var(--st-space-3);
      row-gap: 4px;
    }
    .more {
      grid-column: 1 / -1;
    }
    .bar.thin {
      height: 4px;
    }
    .num {
      justify-self: end;
      text-align: right;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .warn {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    .name {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
  `,
})
export class ApplyProgress {
  private readonly nexus = inject(Nexus);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  private readonly ws = inject(Workspace);

  readonly title = input('Applying…');
  /** Update files of the change set (empty: no downloads or installs to follow). */
  readonly files = input<ProgressFile[]>([]);
  /** What is shown without updates (or before they start). */
  readonly idleText = input('working…');
  /** The change set being applied (null: the instance's running apply, if any). */
  readonly changeSet = input<number | null>(null);

  /** The running apply this card controls (from the backend: survives page switches). */
  readonly run = computed(() => {
    const all = this.ws.ai()?.applying ?? [];
    const id = this.changeSet();
    return (id === null ? all[0] : all.find((a) => a.id === id)) ?? null;
  });
  readonly cancelling = signal(false);

  /** Native install progress of the updates; null until that step runs. */
  readonly install = signal<{ done: number; total: number; current: string } | null>(null);

  /** The queue items of these files (newest per file); null when there are none. */
  readonly downloads = computed(() => {
    const want = new Set(this.files().map((m) => `${m.modId}:${m.fileId}`));
    if (!want.size) return null;
    const byFile = new Map<string, QueueItem>();
    for (const q of this.nexus.queue()) {
      const k = `${q.info.modId}:${q.info.fileId}`;
      if (q.purpose === 'update' && want.has(k) && (byFile.get(k)?.id ?? -1) < q.id) byFile.set(k, q);
    }
    const items = [...byFile.values()];
    if (!items.length) return null;
    return {
      total: items.length,
      done: items.filter((q) => q.status === 'done').length,
      bytes: items.reduce((n, q) => n + (q.status === 'done' ? q.total || q.bytes : q.bytes), 0),
      size: items.every((q) => q.total > 0) ? items.reduce((n, q) => n + q.total, 0) : 0,
      speed: items.reduce((n, q) => n + (q.status === 'downloading' ? q.speed : 0), 0),
      active: items.filter((q) => q.status === 'downloading' || q.status === 'queued' || q.status === 'paused'),
      // Running and paused files, then the first few queued ones (no list in a list).
      shown: [
        ...items.filter((q) => q.status === 'downloading' || q.status === 'paused'),
        ...items.filter((q) => q.status === 'queued').slice(0, QUEUED_SHOWN),
      ],
      moreQueued: Math.max(0, items.filter((q) => q.status === 'queued').length - QUEUED_SHOWN),
      paused: items.filter((q) => q.status === 'paused'),
      running: items.some((q) => q.status === 'downloading' || q.status === 'queued'),
      waiting: items.filter((q) => q.status === 'waitingForNxm'),
    };
  });

  readonly phaseText = computed(() => {
    const ap = this.install();
    if (ap) return `installing ${Math.min(ap.done + 1, ap.total)} of ${ap.total}`;
    const d = this.downloads();
    if (!d) return this.idleText();
    const speed = d.speed ? ` · ${this.size(d.speed)}/s` : '';
    if (d.paused.length && !d.running) return `paused · ${d.done} of ${d.total} files done`;
    return d.done < d.total ? `downloading ${d.done} of ${d.total} files${speed}` : 'downloads complete, preparing install…';
  });

  constructor() {
    this.nexus.start();
    let alive = true;
    inject(DestroyRef).onDestroy(() => (alive = false));
    void (async () => {
      const api = await this.backend.ready;
      while (alive) {
        try {
          const p = await api.updateApplyProgress();
          if (alive) this.install.set(p.running && p.total ? { done: p.done, total: p.total, current: p.current } : null);
        } catch {
          // backend restarting: try again
        }
        await new Promise((r) => setTimeout(r, 400));
      }
    })();
  }

  /** Name of the mod a queue item belongs to. */
  label(q: QueueItem): string {
    return this.names().get(`${q.info.modId}:${q.info.fileId}`) || q.info.modName || q.fileName || `file ${q.info.fileId}`;
  }

  private readonly names = computed(() => new Map(this.files().map((f) => [`${f.modId}:${f.fileId}`, f.name ?? ''])));

  size(bytes: number) {
    return formatSize(bytes);
  }

  async pause() {
    const api = await this.backend.ready;
    for (const q of this.downloads()?.active ?? []) if (q.status !== 'paused') api.downloadPause(q.id);
    void this.nexus.refresh();
  }

  async resume() {
    const api = await this.backend.ready;
    for (const q of this.downloads()?.paused ?? []) api.downloadResume(q.id);
    void this.nexus.refresh();
  }

  async cancel(id: number) {
    const dir = this.ws.session()?.instanceDir;
    if (!dir) return;
    this.cancelling.set(true);
    try {
      (await this.backend.ready).changeSetCancelApply(dir, id);
      void this.nexus.refresh();
    } catch (e) {
      this.cancelling.set(false);
      this.ws.editError.set((e as Error).message);
    }
  }

  openPage(url: string) {
    void this.trpc.openExternal.mutate(url);
  }
}
