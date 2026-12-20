// The Nexus download queue (PLAN Phase 6): progress, pause / resume / cancel, and items
// that wait for a click on "Mod Manager Download" (free accounts). Finished items are
// only counted; their files are in the Files tab. Shown in the
// downloads panel's Queue tab; loaded on first use.
import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import type { QueueItem } from '../../../../shared/backend-api';
import { formatSize } from '../../shell/format';
import { Nexus } from '../nexus-service';
import { Backend, Trpc } from '../../shell/services';

const STATUS_TEXT: Record<QueueItem['status'], string> = {
  queued: 'queued',
  waitingForNxm: 'waiting for "Mod Manager Download"',
  downloading: 'downloading',
  paused: 'paused',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
};

@Component({
  selector: 'st-download-queue',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'st-download-queue' },
  templateUrl: './download-queue.html',
  styleUrl: './download-queue.css',
})
export class DownloadQueue {
  readonly nexus = inject(Nexus);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;

  statusText(q: QueueItem): string {
    return STATUS_TEXT[q.status];
  }

  size(n: number): string {
    return formatSize(n);
  }

  openPage(url: string) {
    if (url) void this.trpc.openExternal.mutate(url);
  }

  /** Everything not done yet (done files are in the Files tab; failed ones can be retried). */
  readonly open = computed(() => this.nexus.queue().filter((q) => q.status !== 'done' && q.status !== 'cancelled'));
  readonly finished = computed(() => this.nexus.queue().length - this.open().length);

  queueAction(kind: 'pause' | 'resume' | 'cancel', q: QueueItem) {
    return this.nexus.queueAction(kind, q.id);
  }

  async clearFinished() {
    await (await this.backend.ready).downloadClear(null);
  }
}
