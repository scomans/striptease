// Nexus state for the UI (PLAN Phase 6): account and rate limits, the download queue
// (polled while something runs), NXM link results, and the download options.
import { Injectable, computed, inject, signal } from '@angular/core';

import type { NexusStatus, NxmHandlerStatus, QueueItem } from '../../../shared/backend-api';
import { Backend } from '../shell/services';

const OPTIONS_KEY = 'striptease.nexus.downloads';
const NXM_PREVIOUS_KEY = 'striptease.nexus.nxmPrevious';

export interface DownloadOptions {
  parallel: number;
  cdn: string;
}

function loadOptions(): DownloadOptions {
  try {
    const v = JSON.parse(localStorage.getItem(OPTIONS_KEY) ?? '{}') as Partial<DownloadOptions>;
    return { parallel: Math.min(Math.max(Number(v.parallel) || 2, 1), 4), cdn: typeof v.cdn === 'string' ? v.cdn : '' };
  } catch {
    return { parallel: 2, cdn: '' };
  }
}

export interface NexusNotice {
  at: number;
  text: string;
  error: boolean;
  /** Offers a button that opens the downloads panel. */
  showDownloads?: boolean;
}

@Injectable({ providedIn: 'root' })
export class Nexus {
  private readonly backend = inject(Backend);

  readonly status = signal<NexusStatus | null>(null);
  readonly queue = signal<QueueItem[]>([]);
  readonly nxm = signal<NxmHandlerStatus | null>(null);
  readonly options = signal<DownloadOptions>(loadOptions());
  /** Messages about NXM links (errors such as expired links), newest last. */
  readonly notices = signal<NexusNotice[]>([]);
  /** Set when a link queued a download: the mod list opens its downloads panel and
   *  clears it (and the matching notice, which only shows while the list is not open). */
  readonly revealDownloads = signal(false);
  /** A link to a collection from the browser ('' = none); whoever opens it clears it. */
  readonly collectionLink = signal('');
  /** Bumped when a download finished (the downloads list reloads). */
  readonly finishedSeq = signal(0);

  readonly active = computed(() => this.queue().filter((q) => q.status === 'downloading' || q.status === 'queued').length);
  readonly premium = computed(() => !!this.status()?.account?.isPremium);

  private started = false;
  private queueSeq = -1;
  private nxmSince = Date.now() - 60_000;
  /** Ids of finished items at the last poll; null before the first one (the files are listed already). */
  private done: Set<number> | null = null;

  /** Starts polling once (cheap: a small JSON from memory; fast while downloads run). */
  start(): void {
    if (this.started) return;
    this.started = true;
    void this.init();
  }

  private async init() {
    const api = await this.backend.ready;
    const o = this.options();
    api.nexusSetDownloadOptions(o.cdn, o.parallel);
    await this.refresh();
    for (;;) {
      try {
        await this.poll();
      } catch {
        // backend restarting: try again later
      }
      await new Promise((r) => setTimeout(r, this.active() ? 700 : 2500));
    }
  }

  private async poll() {
    const api = await this.backend.ready;
    const q = await api.downloadQueue();
    if (q.seq !== this.queueSeq || this.active()) {
      this.queueSeq = q.seq;
      // Any item done since the last poll counts, also one this poll never saw running:
      // small files finish within a poll interval.
      const done = q.items.filter((i) => i.status === 'done').map((i) => i.id);
      const finished = this.done !== null && done.some((id) => !this.done!.has(id));
      this.done = new Set(done);
      this.queue.set(q.items);
      if (finished) {
        this.finishedSeq.update((n) => n + 1);
        void this.refresh();
      }
    }
    const events = await api.nxmEvents(this.nxmSince);
    if (events.length) {
      this.nxmSince = Math.max(...events.map((e) => e.at));
      const collection = events.findLast((e) => e.collection);
      if (collection) this.collectionLink.set(collection.url);
      const queued = events.filter((e) => !e.error && !e.collection);
      // One notice for the queued ones (shown only until the downloads panel is open).
      const notices: NexusNotice[] = events.filter((e) => e.error).map((e) => ({ at: e.at, text: `Nexus link: ${e.error}`, error: true }));
      if (queued.length) {
        notices.push({
          at: Math.max(...queued.map((e) => e.at)),
          text: queued.length === 1 ? 'Nexus download started.' : `${queued.length} Nexus downloads started.`,
          error: false,
          showDownloads: true,
        });
      }
      this.notices.update((l) => [...l.filter((n) => !(n.showDownloads && queued.length)), ...notices].slice(-10));
      if (queued.length) this.revealDownloads.set(true);
    }
  }

  /** Resolves to the file name in the downloads folder once the queue item `id` is done. */
  async downloaded(id: number): Promise<string> {
    const api = await this.backend.ready;
    for (;;) {
      const item = (await api.downloadQueue()).items.find((q) => q.id === id);
      if (item?.status === 'done') return item.fileName;
      if (item?.status === 'waitingForNxm') {
        throw new Error(`Without Nexus Premium, click "Mod Manager Download" on ${item.pageUrl} first, then install again.`);
      }
      if (!item || item.status === 'failed' || item.status === 'cancelled') {
        throw new Error(`The download ${item?.status === 'cancelled' ? 'was cancelled' : `failed: ${item?.error ?? 'not found'}`}`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  async refresh(): Promise<void> {
    const api = await this.backend.ready;
    this.status.set(await api.nexusStatus());
  }

  async refreshNxm(): Promise<void> {
    const api = await this.backend.ready;
    try {
      this.nxm.set(await api.nxmStatus());
    } catch {
      this.nxm.set(null);
    }
  }

  async setKey(key: string): Promise<void> {
    const api = await this.backend.ready;
    await api.nexusSetKey(key);
    await this.refresh();
  }

  async clearKey(): Promise<void> {
    const api = await this.backend.ready;
    await api.nexusClearKey();
    await this.refresh();
  }

  async setOptions(o: DownloadOptions): Promise<void> {
    const clean = { parallel: Math.min(Math.max(Math.round(o.parallel) || 2, 1), 4), cdn: o.cdn.trim() };
    this.options.set(clean);
    localStorage.setItem(OPTIONS_KEY, JSON.stringify(clean));
    const api = await this.backend.ready;
    await api.nexusSetDownloadOptions(clean.cdn, clean.parallel);
    await this.refresh();
  }

  /** Makes this app open nxm:// links; remembers the previous handler to restore it. */
  async registerNxm(): Promise<void> {
    const api = await this.backend.ready;
    const prev = await api.nxmRegister();
    if (prev && localStorage.getItem(NXM_PREVIOUS_KEY) === null) localStorage.setItem(NXM_PREVIOUS_KEY, prev);
    await this.refreshNxm();
  }

  async unregisterNxm(): Promise<void> {
    const api = await this.backend.ready;
    await api.nxmUnregister(localStorage.getItem(NXM_PREVIOUS_KEY));
    localStorage.removeItem(NXM_PREVIOUS_KEY);
    await this.refreshNxm();
  }

  previousNxm(): string | null {
    return localStorage.getItem(NXM_PREVIOUS_KEY);
  }

  dismissNotice(at: number): void {
    this.notices.update((l) => l.filter((n) => n.at !== at));
  }

  /** Pause, resume (also retry) or cancel a queued download; the next poll shows it. */
  async queueAction(kind: 'pause' | 'resume' | 'cancel', id: number): Promise<void> {
    const api = await this.backend.ready;
    if (kind === 'pause') await api.downloadPause(id);
    else if (kind === 'resume') await api.downloadResume(id);
    else await api.downloadCancel(id);
  }

  /** Called by the downloads panel's host once it shows the queued downloads. */
  downloadsRevealed(): void {
    this.revealDownloads.set(false);
    this.notices.update((l) => l.filter((n) => !n.showDownloads));
  }
}
