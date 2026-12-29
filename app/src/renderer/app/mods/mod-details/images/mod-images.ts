// Images tab: thumbnails of the pictures and textures of the mod, with a large preview.
import { ChangeDetectionStrategy, Component, DestroyRef, effect, inject, input, output, signal, untracked } from '@angular/core';

import type { FilePreview } from '../../../../../shared/backend-api';
import { FilePreviewView } from '../../../data/file-preview/file-preview';
import { Backend } from '../../../shell/services';

const EXTS = 'png,jpg,jpeg,gif,webp,bmp,dds';
const PAGE = 60;

@Component({
  selector: 'st-mod-images',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FilePreviewView],
  templateUrl: './mod-images.html',
  styleUrls: ['../tab.css', './mod-images.css'],
})
export class ModImages {
  private readonly backend = inject(Backend);

  readonly handle = input.required<number>();
  readonly index = input.required<number>();
  readonly failed = output<string>();

  readonly thumbs = signal<{ path: string; url: string | null; broken: boolean }[]>([]);
  readonly total = signal<number | null>(null);
  readonly selected = signal('');
  readonly preview = signal<FilePreview | null>(null);
  /** Increases when another mod is shown or the tab closes: running loads stop. */
  private generation = 0;
  private previewSeq = 0;

  constructor() {
    effect(() => {
      this.handle();
      this.index();
      untracked(() => {
        this.generation++;
        this.thumbs.set([]);
        this.total.set(null);
        this.close();
        void this.more();
      });
    });
    inject(DestroyRef).onDestroy(() => this.generation++);
  }

  async more() {
    const gen = this.generation;
    const [handle, index] = [this.handle(), this.index()];
    try {
      const b = await this.backend.ready;
      const page = await b.modFiles(handle, index, '', EXTS, false, this.thumbs().length, PAGE);
      if (gen !== this.generation) return;
      this.total.set(page.total);
      this.thumbs.update((list) => [...list, ...page.files.map((f) => ({ path: f.path, url: null, broken: false }))]);
      // One after the other: decoding DDS files is the expensive part.
      for (const { path } of page.files) {
        const url = await b.modFilePreview(handle, index, path, 256).then(
          (p) => p.url ?? null,
          () => null,
        );
        if (gen !== this.generation) return;
        this.thumbs.update((list) => list.map((t) => (t.path === path ? { ...t, url, broken: !url } : t)));
      }
    } catch (e) {
      if (gen === this.generation) this.failed.emit((e as Error).message);
    }
  }

  async show(path: string) {
    const seq = ++this.previewSeq;
    this.selected.set(path);
    try {
      const p = await (await this.backend.ready).modFilePreview(this.handle(), this.index(), path, 2048);
      if (seq === this.previewSeq) this.preview.set(p);
    } catch (e) {
      if (seq === this.previewSeq) this.failed.emit((e as Error).message);
    }
  }

  close() {
    this.previewSeq++;
    this.selected.set('');
    this.preview.set(null);
  }

  name(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
  }
}
