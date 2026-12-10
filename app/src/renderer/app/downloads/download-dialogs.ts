// Dialogs of the downloads panel (PLAN 4.10, Phase 6): managing download tags (colors,
// keywords, protection, separator links) and confirming deletes to the trash.
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import type { DownloadTag, DownloadTagsInfo } from '../../../shared/backend-api';
import { formatSize } from './install-ui';
import { Backend } from '../shell/services';

export interface TagManagerData {
  handle: number;
  readOnly: boolean;
}

const COLORS = ['#3f7fd0', '#2a9d8f', '#4f9a52', '#c08a2e', '#c25b3a', '#8a63d2', '#c2477a', '#6b7685'];

@Component({
  selector: 'st-tag-manager',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog wide" role="dialog" aria-label="Download tags">
      <h1>Download tags</h1>
      @if (info(); as inf) {
        @if (inf.importOffer) {
          <div class="st-banner">
            MO2 Improved has download tags for this instance.
            <button class="st-button" (click)="importTags(true)">Take them over</button>
            <button class="st-button ghost" (click)="importTags(false)">No, start fresh</button>
          </div>
        }
        <div class="tags">
          @for (t of inf.tags; track t.id) {
            <div class="tag" [class.open]="open() === t.id">
              <div class="line">
                <span class="dot" [style.background]="t.color || 'var(--st-color-fg-muted)'"></span>
                <strong>{{ t.name }}</strong>
                @if (t.protected) {
                  <span class="muted small" title="Never deleted by cleanups">🔒 protected</span>
                }
                @if (t.pin) {
                  <span class="muted small">📌 pinned</span>
                }
                @if (t.link) {
                  <span class="muted small">→ {{ t.position === 'top' ? 'top of' : 'end of' }} {{ linkName(t) }}</span>
                }
                @if (t.match.length) {
                  <span class="muted small">auto: {{ t.match.join(', ') }}</span>
                }
                <span class="st-spacer"></span>
                <button class="st-button ghost" (click)="open.set(open() === t.id ? '' : t.id)">
                  {{ open() === t.id ? 'Done' : 'Edit' }}
                </button>
              </div>
              @if (open() === t.id) {
                <div class="edit">
                  <label>Name <input class="st-input" [value]="t.name" (change)="save(t, { name: $any($event.target).value })" /></label>
                  <div class="colors">
                    @for (c of colors; track c) {
                      <button
                        class="swatch"
                        [class.active]="t.color === c"
                        [style.background]="c"
                        [attr.aria-label]="c"
                        (click)="save(t, { color: c })"
                      ></button>
                    }
                    <input type="color" [value]="t.color || '#3f7fd0'" (change)="save(t, { color: $any($event.target).value })" />
                  </div>
                  <label
                    >Keywords (comma separated; new downloads whose name contains one get the tag)
                    <input
                      class="st-input"
                      [value]="t.match.join(', ')"
                      (change)="save(t, { match: splitWords($any($event.target).value) })"
                    />
                  </label>
                  <div class="checks">
                    <label
                      ><input type="checkbox" [checked]="t.protected" (change)="save(t, { protected: $any($event.target).checked })" />
                      protect from deleting</label
                    >
                    <label
                      ><input type="checkbox" [checked]="t.pin" (change)="save(t, { pin: $any($event.target).checked })" /> pin to the
                      top</label
                    >
                    <label
                      ><input type="checkbox" [checked]="t.clear" (change)="save(t, { clear: $any($event.target).checked })" /> remove after
                      installing</label
                    >
                    <label
                      ><input type="checkbox" [checked]="t.enable" (change)="save(t, { enable: $any($event.target).checked })" /> enable
                      mods installed from it</label
                    >
                    <label
                      ><input type="checkbox" [checked]="t.filter" (change)="save(t, { filter: $any($event.target).checked })" /> show as
                      filter</label
                    >
                    <label
                      ><input type="checkbox" [checked]="t.label" (change)="save(t, { label: $any($event.target).checked })" /> show on
                      rows</label
                    >
                  </div>
                  <div class="line">
                    <label
                      >Install into
                      <select class="st-input" [disabled]="data.readOnly" (change)="link(t, $any($event.target).value, t.position)">
                        <option value="" [selected]="!t.link_uid">— where I drop it —</option>
                        @for (s of inf.separators; track s.index) {
                          <option [value]="s.index" [selected]="linkIndex(t) === s.index">{{ s.name }}</option>
                        }
                      </select>
                    </label>
                    <select
                      class="st-input"
                      [disabled]="!t.link_uid || data.readOnly"
                      (change)="link(t, linkIndex(t) ?? '', $any($event.target).value)"
                    >
                      <option value="bottom" [selected]="t.position !== 'top'">at the end</option>
                      <option value="top" [selected]="t.position === 'top'">at the top</option>
                    </select>
                    <span class="st-spacer"></span>
                    <button class="st-button danger" (click)="remove(t)">Delete tag</button>
                  </div>
                </div>
              }
            </div>
          }
        </div>
        <form class="line" (submit)="$event.preventDefault(); add()">
          <input class="st-input grow" placeholder="New tag" [value]="newName()" (input)="newName.set($any($event.target).value)" />
          <button class="st-button" type="submit" [disabled]="!newName().trim()">Add</button>
        </form>
      }
      @if (error()) {
        <div class="st-banner">{{ error() }}</div>
      }
      <div class="buttons">
        <button class="st-button primary" (click)="ref.close(true)">Close</button>
      </div>
    </div>
  `,
  styles: `
    .wide {
      width: min(720px, 94vw);
    }
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    .tags {
      display: flex;
      flex-direction: column;
      gap: 4px;
      max-height: 60vh;
      overflow: auto;
    }
    .tag {
      padding: 4px var(--st-space-2);
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
    }
    .tag.open {
      border-color: var(--st-color-accent);
    }
    .line {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      flex-wrap: wrap;
    }
    .edit {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
      padding: var(--st-space-2) 0;
    }
    .edit label {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .line label {
      flex-direction: row;
      align-items: center;
      gap: var(--st-space-1);
    }
    .checks {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 2px var(--st-space-3);
    }
    .checks label {
      flex-direction: row;
      align-items: center;
      gap: var(--st-space-1);
    }
    .colors {
      display: flex;
      gap: 6px;
      align-items: center;
    }
    .swatch {
      width: 22px;
      height: 22px;
      padding: 0;
      border: 2px solid transparent;
      border-radius: 50%;
      cursor: pointer;
    }
    .swatch.active {
      outline: 2px solid var(--st-color-fg);
    }
    .dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      flex: none;
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .grow {
      flex: 1;
    }
    .danger {
      color: var(--st-color-danger);
    }
    .buttons {
      display: flex;
      justify-content: flex-end;
    }
  `,
})
export class TagManagerDialog {
  readonly ref = inject<DialogRef<boolean>>(DialogRef);
  readonly data = inject<TagManagerData>(DIALOG_DATA);
  private readonly backend = inject(Backend);
  readonly colors = COLORS;
  readonly info = signal<DownloadTagsInfo | null>(null);
  readonly open = signal('');
  readonly newName = signal('');
  readonly error = signal('');

  constructor() {
    void this.load();
  }

  private async load() {
    this.info.set(await (await this.backend.ready).downloadTags(this.data.handle));
  }

  private async run(f: () => Promise<unknown>) {
    this.error.set('');
    try {
      await f();
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : String(e));
    }
    await this.load();
  }

  splitWords(v: string): string[] {
    return v
      .split(',')
      .map((w) => w.trim())
      .filter(Boolean);
  }

  linkIndex(t: DownloadTag): number | null {
    return this.info()?.links.find((l) => l.tag === t.id)?.separator ?? null;
  }

  linkName(t: DownloadTag): string {
    return this.info()?.links.find((l) => l.tag === t.id)?.name ?? `${t.link} (missing)`;
  }

  save(t: DownloadTag, change: Partial<DownloadTag>) {
    void this.run(async () => (await this.backend.ready).downloadTagSave(this.data.handle, { ...t, ...change }));
  }

  link(t: DownloadTag, separator: string | number, position: string) {
    const idx = separator === '' ? null : Number(separator);
    void this.run(async () =>
      (await this.backend.ready).downloadTagLink(this.data.handle, t.id, idx, position === 'top' ? 'top' : 'bottom'),
    );
  }

  remove(t: DownloadTag) {
    void this.run(async () => (await this.backend.ready).downloadTagRemove(this.data.handle, t.id));
  }

  add() {
    const name = this.newName().trim();
    if (!name) return;
    const color = COLORS[(this.info()?.tags.length ?? 0) % COLORS.length]!;
    void this.run(async () => {
      const id = await (await this.backend.ready).downloadTagSave(this.data.handle, { name, color });
      this.newName.set('');
      this.open.set(id);
    });
  }

  importTags(accept: boolean) {
    void this.run(async () => (await this.backend.ready).downloadTagsImport(this.data.handle, accept));
  }
}

export interface DeleteData {
  title: string;
  files: string[];
  bytes?: number;
  kept?: { file: string; reason: string }[];
  /** Offer to include FOMOD archives (normally kept). */
  fomodCount: number;
}

/** Confirms moving downloads to the trash. Resolves with `{ includeFomod }`. */
@Component({
  selector: 'st-delete-downloads',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog" role="dialog" [attr.aria-label]="data.title">
      <h1>{{ data.title }}</h1>
      <p>
        {{ data.files.length }} download(s){{ data.bytes ? ' · ' + size(data.bytes) : '' }} go to the system trash (with their .meta files).
        You can restore them from there.
      </p>
      <ul class="files">
        @for (f of data.files.slice(0, 200); track f) {
          <li>{{ f }}</li>
        }
        @if (data.files.length > 200) {
          <li class="muted">… {{ data.files.length - 200 }} more</li>
        }
      </ul>
      @if (data.kept?.length) {
        <p class="muted">Kept: {{ data.kept!.length }} (protected by a tag or FOMOD archives, needed to review installer options).</p>
      }
      @if (data.fomodCount) {
        <label
          ><input type="checkbox" [checked]="fomod()" (change)="fomod.set($any($event.target).checked)" /> Also delete
          {{ data.fomodCount }} FOMOD archive(s) (their installer options can no longer be reviewed)</label
        >
      }
      <div class="buttons">
        <button class="st-button ghost" (click)="ref.close()">Cancel</button>
        <button class="st-button danger" [disabled]="!data.files.length && !fomod()" (click)="ref.close({ includeFomod: fomod() })">
          Move to trash
        </button>
      </div>
    </div>
  `,
  styles: `
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    .files {
      max-height: 40vh;
      overflow: auto;
      margin: 0;
      padding-left: 1.2em;
      font-size: var(--st-font-size-small);
    }
    .danger {
      color: var(--st-color-danger);
    }
    .buttons {
      display: flex;
      justify-content: flex-end;
      gap: var(--st-space-2);
    }
  `,
})
export class DeleteDownloadsDialog {
  readonly ref = inject<DialogRef<{ includeFomod: boolean }>>(DialogRef);
  readonly data = inject<DeleteData>(DIALOG_DATA);
  readonly fomod = signal(false);

  size(n: number) {
    return formatSize(n);
  }
}
