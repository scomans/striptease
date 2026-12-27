// Mod information (PLAN Phase 8 "Mod-Info-Dialog"): notes, tags, categories, findings,
// conflict partners, all files (hide/unhide, preview), the conflicting files (paged from
// the backend), INI files (edit), images, the Nexus data and the recorded FOMOD choices.
// Shown as the details panel under the mod list, or large in its own dialog.
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';

import {
  type CategoryRow,
  type ConflictFilePage,
  type FilePreview,
  type FomodRecordInfo,
  ModFlag,
  type ModDetails,
  type ModFile,
  type ModFilePage,
  type ModRow,
} from '../../../../shared/backend-api';
import { EndorseButton } from '../../downloads/endorse/endorse';
import { FilePreviewView } from '../../data/file-preview/file-preview';
import { formatSize } from '../../shell/format';
import { Backend, Trpc } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

type Kind = 'all' | 'winning' | 'losing';
export type DetailsTab = 'info' | 'files' | 'conflicts' | 'inis' | 'images' | 'nexus' | 'fomod';
const PAGE = 300;
const INI_EXTS = 'ini,json,toml,yaml,yml,xml,cfg,txt';
const IMAGE_EXTS = 'png,jpg,jpeg,gif,webp,bmp,dds';
const THUMBS = 60;

@Component({
  selector: 'st-mod-details',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [EndorseButton, FilePreviewView],
  host: { '[class.large]': 'large()' },
  templateUrl: './mod-details.html',
  styleUrl: './mod-details.css',
})
export class ModDetailsPanel {
  private readonly backend = inject(Backend);
  readonly ws = inject(Workspace);

  readonly handle = input.required<number>();
  readonly row = input.required<ModRow>();
  /** Increases when the list changed (reload the details). */
  readonly version = input(0);
  readonly closed = output<void>();
  /** Notes or tags changed: the list should re-apply its filter. */
  readonly annotated = output<number>();
  readonly reinstall = output<number>();
  readonly reconstruct = output<number>();
  /** Shown in its own dialog (more room, no "Window" button). */
  readonly large = input(false);
  readonly initialTab = input<DetailsTab>('info');
  readonly expand = output<void>();
  readonly editCategories = output<number>();

  private readonly trpc = inject(Trpc).client;
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly size = formatSize;
  readonly error = signal('');
  readonly categories = signal<CategoryRow[]>([]);
  readonly tab = signal<DetailsTab>('info');
  // Files tab.
  readonly modFilter = signal('');
  readonly showHidden = signal(false);
  readonly modFiles = signal<ModFilePage | null>(null);
  readonly modFileRows = signal<ModFile[]>([]);
  readonly picked = signal<ReadonlySet<string>>(new Set());
  readonly filePreview = signal<FilePreview | null>(null);
  readonly pickedVisible = computed(() => this.modFileRows().filter((f) => this.picked().has(f.path) && !f.hidden));
  readonly pickedHidden = computed(() => this.modFileRows().filter((f) => this.picked().has(f.path) && f.hidden));
  // INIs tab.
  readonly iniFiles = signal<ModFile[]>([]);
  readonly ini = signal<{ path: string; text: string; truncated: boolean; dirty: boolean } | null>(null);
  // Images tab.
  readonly thumbs = signal<{ path: string; url: string | null }[]>([]);
  readonly imageCount = signal(0);
  private modFilterTimer?: ReturnType<typeof setTimeout>;
  private previewSeq = 0;
  readonly fomod = signal<FomodRecordInfo | null>(null);
  readonly details = signal<ModDetails | null>(null);
  readonly kind = signal<Kind>('all');
  readonly fileFilter = signal('');
  readonly files = signal<ConflictFilePage | null>(null);
  readonly fileRows = signal<ConflictFilePage['files']>([]);
  private filterTimer?: ReturnType<typeof setTimeout>;

  private lastIndex = -1;

  constructor() {
    effect(() => {
      const t = this.initialTab();
      untracked(() => this.tab.set(t));
    });
    effect(() => {
      const index = this.row().index;
      const handle = this.handle();
      this.version();
      untracked(() => {
        if (index !== this.lastIndex) {
          this.lastIndex = index;
          this.picked.set(new Set());
          this.filePreview.set(null);
          this.ini.set(null);
        }
        void this.loadDetails(handle, index);
        void this.loadTab();
      });
    });
  }

  show(t: DetailsTab) {
    this.tab.set(t);
    this.filePreview.set(null);
    void this.loadTab();
  }

  private async loadTab() {
    const t = this.tab();
    const row = this.row();
    if (t === 'conflicts') void this.loadFiles(true);
    else if (t === 'fomod') {
      if (row.flags & ModFlag.Fomod) void this.loadFomod();
      else this.tab.set('info');
    } else if (this.noFolder(row) && t !== 'info' && t !== 'nexus') this.tab.set('info');
    else if (t === 'files') void this.loadModFiles(true);
    else if (t === 'inis') void this.loadInis();
    else if (t === 'images') void this.loadImages();
  }

  private async loadDetails(handle: number, index: number) {
    const client = await this.backend.ready;
    try {
      const d = await client.modDetails(handle, index);
      if (this.row().index === index) this.details.set(d);
      this.categories.set(await client.categoriesList(handle));
    } catch {
      this.details.set(null);
    }
  }

  categoryNames(d: ModDetails): string {
    const names = new Map(this.categories().map((c) => [c.id, c.name]));
    return d.meta.categories.map((id) => names.get(id) ?? `#${id}`).join(', ');
  }

  // ----- Files tab -----

  setModFilter(text: string) {
    this.modFilter.set(text);
    clearTimeout(this.modFilterTimer);
    this.modFilterTimer = setTimeout(() => void this.loadModFiles(true), 150);
  }

  setShowHidden(v: boolean) {
    this.showHidden.set(v);
    void this.loadModFiles(true);
  }

  moreModFiles() {
    void this.loadModFiles(false);
  }

  private async loadModFiles(fresh: boolean) {
    const index = this.row().index;
    const offset = fresh ? 0 : this.modFileRows().length;
    try {
      const page = await (await this.backend.ready).modFiles(this.handle(), index, this.modFilter(), '', this.showHidden(), offset, PAGE);
      if (this.row().index !== index) return;
      this.modFiles.set(page);
      this.modFileRows.set(fresh ? page.files : [...this.modFileRows(), ...page.files]);
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  pickFile(f: ModFile, e: MouseEvent) {
    const next = new Set(e.ctrlKey || e.metaKey ? this.picked() : []);
    if (next.has(f.path) && (e.ctrlKey || e.metaKey)) next.delete(f.path);
    else next.add(f.path);
    this.picked.set(next);
    if (!e.ctrlKey && !e.metaKey) void this.previewFile(f.path, 1024);
  }

  private async previewFile(path: string, maxDim: number) {
    const seq = ++this.previewSeq;
    const index = this.row().index;
    try {
      const p = await (await this.backend.ready).modFilePreview(this.handle(), index, path, maxDim);
      if (seq === this.previewSeq) this.filePreview.set(p);
    } catch (e) {
      if (seq === this.previewSeq) this.filePreview.set(null);
      this.error.set((e as Error).message);
    }
  }

  async hideFiles(hidden: boolean) {
    const files = hidden ? this.pickedVisible() : this.pickedHidden();
    if (!files.length) return;
    const index = this.row().index;
    const r = await this.ws.edit(async () =>
      (await this.backend.ready).setFilesHidden(
        this.handle(),
        index,
        files.map((f) => f.path),
        hidden,
      ),
    );
    if (r) {
      this.picked.set(new Set());
      this.ws.afterEdit(r);
    }
  }

  stateMark(f: ModFile): string {
    return f.hidden ? '·' : f.state === 'win' ? '+' : f.state === 'lose' ? '−' : '';
  }

  stateTitle(f: ModFile): string {
    if (f.hidden) return 'Hidden from the game';
    if (f.state === 'win') return 'Wins against another mod';
    if (f.state === 'lose') return `Loses against ${f.winner ?? 'another mod'}`;
    return '';
  }

  // ----- INIs tab -----

  private async loadInis() {
    const index = this.row().index;
    try {
      const page = await (await this.backend.ready).modFiles(this.handle(), index, '', INI_EXTS, false, 0, 500);
      if (this.row().index === index) this.iniFiles.set(page.files);
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  async openIni(f: ModFile) {
    if (this.ini()?.dirty && !confirm('Discard the changes of ' + this.ini()?.path + '?')) return;
    const index = this.row().index;
    try {
      const p = await (await this.backend.ready).modFilePreview(this.handle(), index, f.path, 0);
      if (this.row().index === index) this.ini.set({ path: f.path, text: p.text ?? '', truncated: p.truncated, dirty: false });
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  editIni(text: string) {
    const i = this.ini();
    if (i) this.ini.set({ ...i, text, dirty: true });
  }

  async saveIni() {
    const i = this.ini();
    if (!i) return;
    const ok = await this.ws.edit(async () => {
      await (await this.backend.ready).writeModFile(this.handle(), this.row().index, i.path, i.text);
      return true;
    });
    if (ok) this.ini.set({ ...i, dirty: false });
  }

  async openIniExternal(path: string) {
    try {
      const abs = await (await this.backend.ready).modFilePath(this.handle(), this.row().index, path);
      await this.trpc.openTextFile.mutate(abs);
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  // ----- Images tab -----

  private async loadImages() {
    const index = this.row().index;
    const b = await this.backend.ready;
    try {
      const page = await b.modFiles(this.handle(), index, '', IMAGE_EXTS, false, 0, THUMBS);
      if (this.row().index !== index) return;
      this.imageCount.set(page.total);
      this.thumbs.set(page.files.map((f) => ({ path: f.path, url: null })));
      // Thumbnails one after the other (DDS decoding is the expensive part).
      for (const f of page.files) {
        if (this.row().index !== index || this.tab() !== 'images') return;
        try {
          const p = await b.modFilePreview(this.handle(), index, f.path, 192);
          this.thumbs.update((list) => list.map((t) => (t.path === f.path ? { ...t, url: p.url ?? null } : t)));
        } catch {
          // Unreadable image: keep the name.
        }
      }
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  openImage(path: string) {
    void this.previewFile(path, 2048);
  }

  // ----- Nexus tab -----

  nexusUrl(d: ModDetails): string {
    if (d.meta.url.startsWith('https://www.nexusmods.com/')) return d.meta.url;
    return d.meta.nexusId ? `https://www.nexusmods.com/skyrimspecialedition/mods/${d.meta.nexusId}` : '';
  }

  openUrl(url: string) {
    void this.trpc.openExternal.mutate(url).catch((e: Error) => this.error.set(e.message));
  }

  /** Separators and game files (Creation Club, DLC) have no mod folder. */
  noFolder(row: ModRow): boolean {
    return row.separator || row.state === 'Unmanaged';
  }

  isFomod(row: ModRow): boolean {
    return (row.flags & ModFlag.Fomod) !== 0;
  }

  private async loadFomod() {
    const index = this.row().index;
    const f = await (await this.backend.ready).fomodRecord(this.handle(), index);
    if (this.row().index === index) this.fomod.set(f);
  }

  sourceLabel(s: string): string {
    return (
      {
        installer: 'Recorded at installation',
        reconstructed: 'Reconstructed from the download',
        fomodPlus: 'Taken over from FOMOD Plus',
        mo2Improved: 'Taken over from MO2 Improved',
        rememberChoices: 'Taken over from Remember Installation Choices',
        manual: 'Marked as FOMOD install by hand',
      }[s] ?? s
    );
  }

  pct(c: number): string {
    return `${Math.round(c * 100)} %`;
  }

  date(secs: number): string {
    return new Date(secs * 1000).toLocaleString();
  }

  setKind(k: Kind) {
    this.kind.set(k);
    void this.loadFiles(true);
  }

  setFileFilter(text: string) {
    this.fileFilter.set(text);
    clearTimeout(this.filterTimer);
    this.filterTimer = setTimeout(() => void this.loadFiles(true), 150);
  }

  moreFiles() {
    void this.loadFiles(false);
  }

  private async loadFiles(fresh: boolean) {
    const client = await this.backend.ready;
    const index = this.row().index;
    const offset = fresh ? 0 : this.fileRows().length;
    const page = await client.modConflictFiles(this.handle(), index, this.kind(), this.fileFilter(), offset, PAGE);
    if (this.row().index !== index) return;
    this.files.set(page);
    this.fileRows.set(fresh ? page.files : [...this.fileRows(), ...page.files]);
  }

  others(providers: string[], winner: string): string {
    return providers.filter((p) => p !== winner && p !== this.row().name).join(', ');
  }

  isBroken(state: string): boolean {
    return state === 'Incompatible' || state === 'MissingAddressLibrary' || state === 'Error';
  }

  async saveSourceUrl(d: ModDetails, url: string) {
    await this.ws.edit(async () => {
      await (await this.backend.ready).setModSourceUrl(this.handle(), d.index, url);
      return true;
    });
  }

  async saveVersion(d: ModDetails, input: HTMLInputElement) {
    const version = input.value.trim();
    const ok =
      version &&
      (await this.ws.edit(async () => {
        await (await this.backend.ready).setModVersion(this.handle(), d.index, version);
        return true;
      }));
    if (!ok) input.value = d.meta.version;
  }

  async saveNotes(d: ModDetails, notes: string) {
    await (await this.backend.ready).setModNotes(this.handle(), d.index, notes);
    this.annotated.emit(d.index);
  }

  async saveSummary(d: ModDetails, text: string) {
    await (await this.backend.ready).setModSummary(this.handle(), d.index, text, 'user');
    this.annotated.emit(d.index);
  }

  async saveTags(d: ModDetails, text: string) {
    const tags = text
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    await (await this.backend.ready).setModTags(this.handle(), d.index, tags);
    this.annotated.emit(d.index);
  }
}
