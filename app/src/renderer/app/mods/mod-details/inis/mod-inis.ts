// INIs tab: the configuration and text files of the mod, with an editor.
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import type { ModFile } from '../../../../../shared/backend-api';
import { Backend, Trpc } from '../../../shell/services';
import { Workspace } from '../../../shell/workspace';
import { clearHighlight, highlight } from './highlight';

const EXTS = 'ini,json,toml,yaml,yml,xml,cfg,txt';
const LIMIT = 2000;

interface OpenFile {
  path: string;
  saved: string;
  text: string;
  truncated: boolean;
}

@Component({
  selector: 'st-mod-inis',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './mod-inis.html',
  styleUrls: ['../tab.css', './mod-inis.css'],
})
export class ModInis {
  private readonly backend = inject(Backend);
  private readonly ws = inject(Workspace);
  private readonly trpc = inject(Trpc).client;
  private readonly backdrop = viewChild<ElementRef<HTMLElement>>('backdrop');

  readonly handle = input.required<number>();
  readonly index = input.required<number>();
  /** Increases when the list changed (reload the files). */
  readonly version = input(0);
  readonly failed = output<string>();

  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly files = signal<ModFile[] | null>(null);
  readonly filter = signal('');
  readonly shown = computed(() => {
    const needle = this.filter().trim().toLowerCase();
    return (this.files() ?? []).filter((f) => f.path.toLowerCase().includes(needle));
  });
  readonly open = signal<OpenFile | null>(null);
  readonly dirty = computed(() => {
    const o = this.open();
    return !!o && o.text !== o.saved;
  });
  readonly lines = computed(() => {
    const count = (this.open()?.text.match(/\n/g)?.length ?? 0) + 1;
    return Array.from({ length: count }, (_, i) => i + 1).join('\n');
  });

  constructor() {
    effect(() => {
      this.index();
      untracked(() => this.open.set(null));
    });
    effect(() => {
      this.handle();
      this.index();
      this.version();
      untracked(() => void this.load());
    });
    afterRenderEffect(() => {
      const el = this.backdrop()?.nativeElement;
      const o = this.open();
      if (!el || !o) return;
      el.textContent = `${o.text}\n`;
      highlight(el, o.path);
    });
    inject(DestroyRef).onDestroy(clearHighlight);
  }

  private async load() {
    const index = this.index();
    try {
      const page = await (await this.backend.ready).modFiles(this.handle(), index, '', EXTS, false, 0, LIMIT);
      if (this.index() !== index) return;
      this.files.set(page.files);
      const first = page.files.find((f) => /\.ini$/i.test(f.path)) ?? page.files[0];
      if (first && !this.open()) await this.show(first.path);
    } catch (e) {
      this.failed.emit((e as Error).message);
    }
  }

  async show(path: string) {
    const o = this.open();
    if (o?.path === path) return;
    if (this.dirty() && !confirm(`Discard the changes of ${o?.path}?`)) return;
    const index = this.index();
    try {
      const p = await (await this.backend.ready).modFilePreview(this.handle(), index, path, 0);
      const text = p.text ?? '';
      if (this.index() === index) this.open.set({ path, saved: text, text, truncated: p.truncated });
    } catch (e) {
      this.failed.emit((e as Error).message);
    }
  }

  edit(text: string) {
    this.open.update((o) => o && { ...o, text });
  }

  revert() {
    this.open.update((o) => o && { ...o, text: o.saved });
  }

  async save(e?: Event) {
    e?.preventDefault();
    const o = this.open();
    if (!o || !this.dirty() || o.truncated || this.readOnly()) return;
    const ok = await this.ws.edit(async () => {
      await (await this.backend.ready).writeModFile(this.handle(), this.index(), o.path, o.text);
      return true;
    });
    // What was typed while saving stays a change.
    if (ok) this.open.update((now) => (now?.path === o.path ? { ...now, saved: o.text } : now));
  }

  async openExternal(path: string) {
    try {
      const abs = await (await this.backend.ready).modFilePath(this.handle(), this.index(), path);
      await this.trpc.openTextFile.mutate(abs);
    } catch (e) {
      this.failed.emit((e as Error).message);
    }
  }

  dir(path: string): string {
    return path.slice(0, Math.max(0, path.lastIndexOf('/')));
  }

  name(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
  }
}
