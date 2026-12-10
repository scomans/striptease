// The Nexus download queue (PLAN Phase 6): progress, pause / resume / cancel, and items
// that wait for a click on "Mod Manager Download" (free accounts). Finished items are
// only counted; their files are in the Files tab. Shown in the
// downloads panel's Queue tab; loaded on first use.
import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import type { QueueItem } from '../../../shared/backend-api';
import { formatSize } from './install-ui';
import { Nexus } from './nexus-service';
import { Backend, Trpc } from '../shell/services';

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
  template: `
    <div class="queue">
      @for (q of open(); track q.id) {
        <div class="qitem" [class]="q.status">
          <div class="qline">
            <span class="name" [title]="q.fileName || q.pageUrl"
              >{{ q.info.modName || q.fileName || 'Mod ' + q.info.modId
              }}{{ q.info.name && q.info.name !== q.info.modName ? ' – ' + q.info.name : '' }}</span
            >
            @if (q.info.version) {
              <span class="muted small">{{ q.info.version }}</span>
            }
          </div>
          @if (q.status === 'downloading' || q.status === 'paused') {
            <div class="bar"><div [style.width.%]="q.total ? (100 * q.bytes) / q.total : 0"></div></div>
          }
          <div class="qline small">
            <span [class.muted]="q.status !== 'failed'" [class.err]="q.status === 'failed'">
              {{ statusText(q) }}
              @if (q.status === 'downloading') {
                · {{ size(q.bytes) }}{{ q.total ? ' / ' + size(q.total) : '' }} · {{ size(q.speed) }}/s
              }
              @if (q.error && q.status !== 'waitingForNxm') {
                · {{ q.error }}
              }
            </span>
            <span class="st-spacer"></span>
            @if (q.status === 'waitingForNxm') {
              <button class="st-button" title="Open the file page; click Mod Manager Download there" (click)="openPage(q.pageUrl)">
                Open on Nexus
              </button>
            }
            @if (q.status === 'downloading' || q.status === 'queued') {
              <button class="st-button ghost" (click)="queueAction('pause', q)">Pause</button>
            }
            @if (q.status === 'paused' || q.status === 'failed' || (q.status === 'waitingForNxm' && nexus.premium())) {
              <button class="st-button ghost" (click)="queueAction('resume', q)">{{ q.status === 'paused' ? 'Resume' : 'Retry' }}</button>
            }
            @if (q.status !== 'done' && q.status !== 'cancelled') {
              <button class="st-button ghost" (click)="queueAction('cancel', q)">Cancel</button>
            }
          </div>
        </div>
      } @empty {
        <div class="muted empty">
          Nothing in progress. Downloads start from "Mod Manager Download" links on nexusmods.com, from updates and from "Download again" in
          the mod list.
        </div>
      }
    </div>
    @if (finished(); as n) {
      <div class="foot">
        <span class="muted small">{{ n }} finished (listed under Files)</span>
        <span class="st-spacer"></span>
        <button class="st-button" (click)="clearFinished()">Clear finished</button>
      </div>
    }
  `,
  styles: `
    :host {
      display: flex;
      flex: 1;
      flex-direction: column;
      min-height: 0;
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .name {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .foot {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: var(--st-space-1) var(--st-space-2);
      border-top: 1px solid var(--st-color-border);
    }
    .err {
      color: var(--st-color-danger);
    }
    .queue {
      flex: 1;
      overflow: auto;
      display: flex;
      flex-direction: column;
      gap: 2px;
      padding: 0 var(--st-space-2);
    }
    .qitem {
      display: flex;
      flex-direction: column;
      gap: 2px;
      padding: 4px 0;
      border-bottom: 1px solid var(--st-color-border);
    }
    .qline {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      white-space: nowrap;
    }
    .qitem.done .name,
    .qitem.cancelled .name {
      color: var(--st-color-fg-muted);
    }
    .bar {
      height: 4px;
      border-radius: 2px;
      background: var(--st-color-surface-2);
      overflow: hidden;
    }
    .bar div {
      height: 100%;
      background: var(--st-color-accent);
    }
    .empty {
      padding: var(--st-space-3) 0;
      white-space: normal;
    }
  `,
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
