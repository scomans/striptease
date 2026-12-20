// Progress of a change set being applied (Updates page, change set cards): the update
// downloads from the queue (overall and per file, files waiting for "Mod Manager
// Download"), then the native install of the updates; without updates an indeterminate
// bar. Polls the backend only while it is shown. Pause/Resume holds the downloads,
// Cancel stops the apply (nothing is changed; the change set stays pending).
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, signal } from '@angular/core';

import type { QueueItem } from '../../../../shared/backend-api';
import { formatSize } from '../../shell/format';
import { Nexus } from '../../downloads/nexus-service';
import { Backend, Trpc } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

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
  templateUrl: './apply-progress.html',
  styleUrl: './apply-progress.css',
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
