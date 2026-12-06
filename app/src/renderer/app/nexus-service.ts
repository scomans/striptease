// Nexus state for the UI (PLAN Phase 6): account and rate limits, the download queue
// (polled while something runs), NXM link results, and the download options.
import { Injectable, computed, inject, signal } from '@angular/core';

import type { NexusStatus, NxmHandlerStatus, QueueItem } from '../../shared/backend-api';
import { Backend } from './services';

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

@Injectable({ providedIn: 'root' })
export class Nexus {
  private readonly backend = inject(Backend);

  readonly status = signal<NexusStatus | null>(null);
  readonly queue = signal<QueueItem[]>([]);
  readonly nxm = signal<NxmHandlerStatus | null>(null);
  readonly options = signal<DownloadOptions>(loadOptions());
  /** Messages about NXM links (errors such as expired links), newest last. */
  readonly notices = signal<{ at: number; text: string; error: boolean }[]>([]);
  /** Bumped when a download finished (the downloads list reloads). */
  readonly finishedSeq = signal(0);

  readonly active = computed(() => this.queue().filter((q) => q.status === 'downloading' || q.status === 'queued').length);
  readonly premium = computed(() => !!this.status()?.account?.isPremium);

  private started = false;
  private queueSeq = -1;
  private nxmSince = Date.now() - 60_000;
  private done = new Set<number>();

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
      let finished = false;
      for (const i of q.items) {
        if (i.status === 'done' && !this.done.has(i.id)) {
          if (this.queue().some((x) => x.id === i.id && x.status !== 'done')) finished = true;
          this.done.add(i.id);
        }
      }
      this.queue.set(q.items);
      if (finished) {
        this.finishedSeq.update((n) => n + 1);
        void this.refresh();
      }
    }
    const events = await api.nxmEvents(this.nxmSince);
    if (events.length) {
      this.nxmSince = Math.max(...events.map((e) => e.at));
      this.notices.update((l) =>
        [
          ...l,
          ...events.map((e) => ({
            at: e.at,
            text: e.error ? `Nexus link: ${e.error}` : 'Nexus link received: download queued',
            error: !!e.error,
          })),
        ].slice(-10),
      );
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
}
