// Managing download tags (PLAN 4.10, Phase 6): colors, keywords, protection, separator links.
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import type { DownloadTag, DownloadTagsInfo } from '../../../../shared/backend-api';
import { Backend } from '../../shell/services';

export interface TagManagerData {
  handle: number;
  readOnly: boolean;
}

const COLORS = ['#3f7fd0', '#2a9d8f', '#4f9a52', '#c08a2e', '#c25b3a', '#8a63d2', '#c2477a', '#6b7685'];

@Component({
  selector: 'st-tag-manager',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './tag-manager-dialog.html',
  styleUrl: './tag-manager-dialog.css',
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
