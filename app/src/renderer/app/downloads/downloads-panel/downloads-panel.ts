// Downloads panel next to the mod list (PLAN Phase 5, 4.10, Phase 6): the downloads
// folder with archive kinds (FOMOD, BAIN, simple; detected from the listing, cached by
// size and date), download tags (colors, filters, pins, protection, separator links),
// status filters, sorting, a compact view, batch install / hide / delete (to the system
// trash; protected and FOMOD archives stay), and the Nexus download queue. Drag onto the
// mod list to install at that position, double-click to install (tag link or the end).
import { NgComponentOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type Type,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';

import type { DownloadRow, DownloadTag, QueueItem } from '../../../../shared/backend-api';
import type { DeleteData } from '../delete-downloads-dialog/delete-downloads-dialog';
import type { TagManagerData } from '../tag-manager-dialog/tag-manager-dialog';
import { Dialogs } from '../../shell/dialogs';
import { formatSize } from '../../shell/format';
import { Endorsements } from '../endorse/endorse';
import { InstallerSuggestions } from '../installer-suggestions';
import { Nexus } from '../nexus-service';
import { Backend, Themes, Trpc } from '../../shell/services';
import { ContextMenu, type MenuEntry } from '../../shell/context-menu/context-menu';
import { DOWNLOAD_MENU } from '../../shell/context-menu/menu-catalogs';
import { Workspace } from '../../shell/workspace';
import { VirtualList } from '../../shell/virtual-list/virtual-list';

export interface DownloadDrag {
  files: string[];
  event: MouseEvent;
}

export interface DownloadsActions {
  closed(): void;
  /** Install at the tag link or the end. */
  install(files: string[]): void;
  /** Let the AI CLI pick the installer options before installing. */
  pickOptions(files: string[]): void;
  dragStart(d: DownloadDrag): void;
}

const WIDTH_KEY = 'striptease.downloads.width';
const VIEW_KEY = 'striptease.downloads.view';

type StatusFilter = 'all' | 'new' | 'installed' | 'fomod' | 'hidden';
type SortKey = 'date' | 'name' | 'size';

interface ViewState {
  status: StatusFilter;
  sort: SortKey;
  compact: boolean;
  tag: string;
}

function loadView(): ViewState {
  const d: ViewState = { status: 'all', sort: 'date', compact: false, tag: '' };
  try {
    return { ...d, ...(JSON.parse(localStorage.getItem(VIEW_KEY) ?? '{}') as Partial<ViewState>) };
  } catch {
    return d;
  }
}

/** File name without extension and Nexus' `-modid-version-timestamp` suffix. */
export function cleanName(file: string): string {
  const base = file.replace(/\.(7z|zip|rar|fomod|omod)$/i, '');
  const cleaned = base.replace(/-\d+(-[\dA-Za-z]+)*-\d{9,11}$/, '').replace(/[_]+/g, ' ');
  return cleaned.trim() || base;
}

const DEFAULT_WIDTH = 360;
const MIN_WIDTH = 260;

/** Archive kinds shown as a colored dot (plain archives get none). */
const KIND_BADGE: Record<string, { title: string }> = {
  fomod: { title: 'FOMOD: has an installer with options' },
  bain: { title: 'BAIN: packages in numbered folders' },
  reshade: { title: 'ReShade setup: a mod with shaders and presets is built from it' },
  unknown: { title: 'Unknown layout: no game data at the top of the archive; you choose the folder when installing' },
  broken: { title: 'Broken: the archive cannot be read' },
  empty: { title: 'Empty archive' },
};

@Component({
  selector: 'st-downloads-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList, NgComponentOutlet, ContextMenu],
  host: { '[style.width.px]': 'width()' },
  templateUrl: './downloads-panel.html',
  styleUrl: './downloads-panel.css',
})
export class DownloadsPanel {
  readonly themes = inject(Themes);
  readonly nexus = inject(Nexus);
  readonly endorse = inject(Endorsements);
  readonly ws = inject(Workspace);
  /** Installer options the AI CLI picked for downloads (preselected when installing). */
  readonly suggestions = inject(InstallerSuggestions);
  private readonly backend = inject(Backend);
  private readonly dialogs = inject(Dialogs);
  private readonly trpc = inject(Trpc).client;
  private readonly destroyRef = inject(DestroyRef);

  readonly handle = input.required<number>();
  /** Reload trigger (installs mark downloads as installed). */
  readonly version = input(0);
  readonly readOnly = input(false);
  /** Callbacks of the mod list (the panel is created dynamically, so no outputs). */
  readonly actions = input.required<DownloadsActions>();

  /** Width set by dragging the left edge; remembered across sessions. */
  readonly width = signal(loadWidth());
  readonly rows = signal<DownloadRow[]>([]);
  readonly filter = signal('');
  readonly view = signal<ViewState>(loadView());
  readonly tab = signal<'files' | 'queue'>('files');
  /** The queue view is loaded on first use (keeps the start bundle small). */
  readonly queueView = signal<Type<unknown> | null>(null);
  readonly tags = signal<DownloadTag[]>([]);
  readonly importOffer = signal(false);
  readonly menu = signal<{ x: number; y: number; row: DownloadRow; files: string[] } | null>(null);
  readonly selection = signal<ReadonlySet<string>>(new Set());
  readonly detecting = signal(0);
  private anchor = 0;
  private loadSeq = 0;
  private destroyed = false;

  readonly rowHeight = computed(() => (this.view().compact ? Math.max(18, this.themes.rowHeight() - 4) : this.themes.rowHeight()));
  readonly filterTags = computed(() => this.tags().filter((t) => t.filter));
  private readonly tagById = computed(() => new Map(this.tags().map((t) => [t.id, t])));

  readonly shown = computed(() => {
    const f = this.filter().trim().toLowerCase();
    const { status, sort, tag } = this.view();
    const rows = this.rows().filter((d) => {
      if (status === 'hidden' ? !d.removed : d.removed) return false;
      const installed = !!d.installedAs || d.installed;
      if (status === 'new' && installed) return false;
      if (status === 'installed' && !installed) return false;
      if (status === 'fomod' && d.kind !== 'fomod') return false;
      if (tag && !d.tags.includes(tag)) return false;
      return !f || d.file.toLowerCase().includes(f) || d.modName.toLowerCase().includes(f) || d.name.toLowerCase().includes(f);
    });
    const by: Record<SortKey, (a: DownloadRow, b: DownloadRow) => number> = {
      date: (a, b) => b.mtime - a.mtime,
      name: (a, b) => this.label(a).localeCompare(this.label(b)),
      size: (a, b) => b.size - a.size,
    };
    return rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || by[sort](a, b));
  });

  readonly allHidden = computed(() => {
    const sel = this.selection();
    const rows = this.rows().filter((d) => sel.has(d.file));
    return rows.length > 0 && rows.every((d) => d.removed);
  });

  constructor() {
    this.nexus.start();
    effect(() => {
      if (this.tab() === 'queue' && !untracked(this.queueView))
        void import('../download-queue/download-queue').then((m) => this.queueView.set(m.DownloadQueue));
    });
    effect(() => {
      this.handle();
      this.version();
      this.nexus.finishedSeq();
      untracked(() => void this.reload());
    });
    this.destroyRef.onDestroy(() => (this.destroyed = true));
  }

  async reload() {
    const seq = ++this.loadSeq;
    const api = await this.backend.ready;
    const [rows, tags] = await Promise.all([api.downloadsList(this.handle()), api.downloadTags(this.handle())]);
    if (seq !== this.loadSeq) return;
    this.rows.set(rows);
    this.tags.set(tags.tags);
    this.importOffer.set(tags.importOffer);
    void this.detectKinds(seq);
  }

  setView(change: Partial<ViewState>) {
    this.view.update((v) => ({ ...v, ...change }));
    localStorage.setItem(VIEW_KEY, JSON.stringify(this.view()));
  }

  rowTags(d: DownloadRow): DownloadTag[] {
    const m = this.tagById();
    return d.tags.map((id) => m.get(id)).filter((t): t is DownloadTag => !!t && t.label);
  }

  modPage(d: DownloadRow): string {
    return `https://www.nexusmods.com/skyrimspecialedition/mods/${d.modId}`;
  }

  openPage(url: string) {
    if (url) void this.trpc.openExternal.mutate(url);
  }

  openMenu(e: MouseEvent, d: DownloadRow) {
    e.preventDefault();
    const sel = this.selection();
    const files = sel.has(d.file) ? this.selectedFiles() : [d.file];
    if (!sel.has(d.file)) this.selection.set(new Set([d.file]));
    this.menu.set({ x: e.clientX, y: e.clientY, row: d, files });
  }

  /** Context menu entries (layout from the settings). */
  menuEntries(m: { row: DownloadRow; files: string[] }): MenuEntry[] {
    const n = m.files.length;
    const many = n > 1 ? ` (${n})` : '';
    const group = (id: string) => DOWNLOAD_MENU.entries.find((e) => e.id === id)?.group;
    const modId = m.row.modId;
    const ai = this.ws.agentName();
    const fomods = this.fomods(m.files);
    return [
      {
        id: 'install',
        label: `${this.allInstalled(m.files) ? 'Reinstall' : 'Install'}${many}`,
        group: group('install'),
        disabled: this.readOnly(),
        run: () => this.actions().install(m.files),
      },
      {
        id: 'aiOptions',
        label: `Let ${ai} pick the options${n > 1 ? ` (${fomods.length})` : ''}`,
        group: group('aiOptions'),
        ai: true,
        hidden: !fomods.length,
        disabled: this.readOnly() || this.ws.agent()?.found === false,
        title: `Opens the terminal: ${ai} reads the installers and picks the options that fit your setup (it installs nothing). When it is done, install as usual: its choices are preselected.`,
        run: () => this.actions().pickOptions(fomods),
      },
      {
        id: 'nexus',
        label: 'Open on Nexus',
        group: group('nexus'),
        hidden: !modId || n !== 1,
        run: () => void this.openPage(this.modPage(m.row)),
      },
      {
        id: 'endorse',
        label: modId && this.endorse.endorsed(modId) ? 'Withdraw endorsement' : 'Endorse on Nexus',
        group: group('endorse'),
        hidden: !modId || n !== 1 || !this.endorse.available(),
        disabled: !!modId && this.endorse.busy().has(modId),
        run: () => modId && void this.endorse.toggle(modId, m.row.modName || this.label(m.row)),
      },
      {
        id: 'tags',
        label: 'Tags',
        group: group('tags'),
        children: this.tags().map((t) => ({
          id: `tag:${t.id}`,
          label: `${m.row.tags.includes(t.id) ? '✓ ' : ''}${t.name}`,
          run: () => void this.toggleTag(m.files, t, !m.row.tags.includes(t.id)),
        })),
      },
      { id: 'manageTags', label: 'Manage tags…', group: group('manageTags'), run: () => void this.manageTags() },
      {
        id: 'hide',
        label: `${m.row.removed ? 'Show again' : 'Hide'}${many}`,
        group: group('hide'),
        run: () => void this.hide(m.files, !m.row.removed),
      },
      { id: 'delete', label: `Delete to trash${many}…`, group: group('delete'), danger: true, run: () => void this.remove(m.files) },
    ];
  }

  /** A mod of this profile came from each of these files (MO2's installed mark also stays on deleted mods). */
  private allInstalled(files: string[]): boolean {
    const installed = new Set(this.rows().flatMap((d) => (d.installedAs ? [d.file] : [])));
    return files.every((f) => installed.has(f));
  }

  /** Those of the files that have an installer with options. */
  private fomods(files: string[]): string[] {
    const fomod = new Set(this.rows().flatMap((d) => (d.kind === 'fomod' ? [d.file] : [])));
    return files.filter((f) => fomod.has(f));
  }

  async toggleTag(files: string[], t: DownloadTag, on: boolean) {
    await (await this.backend.ready).downloadTagsSet(this.handle(), files, t.id, on);
    await this.reload();
  }

  async manageTags() {
    const { TagManagerDialog } = await import('../tag-manager-dialog/tag-manager-dialog');
    await this.dialogs.open<boolean, TagManagerData>(TagManagerDialog, { handle: this.handle(), readOnly: this.readOnly() });
    await this.reload();
  }

  async hide(files: string[], hidden: boolean) {
    await (await this.backend.ready).downloadsHide(this.handle(), files, hidden);
    await this.reload();
  }

  /** Deletes to the trash after asking; protected and FOMOD archives are kept. */
  async remove(files: string[]) {
    const byFile = new Map(this.rows().map((d) => [d.file, d]));
    const kept = files.filter((f) => byFile.get(f)?.protected).map((file) => ({ file, reason: 'protected' }));
    const fomod = files.filter((f) => !byFile.get(f)?.protected && byFile.get(f)?.kind === 'fomod');
    const plain = files.filter((f) => !byFile.get(f)?.protected && byFile.get(f)?.kind !== 'fomod');
    const { DeleteDownloadsDialog } = await import('../delete-downloads-dialog/delete-downloads-dialog');
    const r = await this.dialogs.open<{ includeFomod: boolean }, DeleteData>(DeleteDownloadsDialog, {
      title: 'Delete downloads',
      files: plain,
      bytes: plain.reduce((n, f) => n + (byFile.get(f)?.size ?? 0), 0),
      kept,
      fomodCount: fomod.length,
    });
    if (!r) return;
    await (await this.backend.ready).downloadsDelete(this.handle(), r.includeFomod ? [...plain, ...fomod] : plain, r.includeFomod);
    this.selection.set(new Set());
    await this.reload();
  }

  /**
   * Deletes installed downloads (not protected, not FOMOD) after a preview; with
   * `removedOnly` just those whose mod was deleted.
   */
  async cleanup(removedOnly: boolean) {
    const api = await this.backend.ready;
    const p = await api.downloadsCleanupPreview(this.handle(), removedOnly);
    const { DeleteDownloadsDialog } = await import('../delete-downloads-dialog/delete-downloads-dialog');
    const r = await this.dialogs.open<{ includeFomod: boolean }, DeleteData>(DeleteDownloadsDialog, {
      title: removedOnly ? 'Clean up downloads of removed mods' : 'Clean up installed downloads',
      files: p.files,
      bytes: p.bytes,
      kept: p.kept,
      fomodCount: 0,
    });
    if (!r || !p.files.length) return;
    await api.downloadsDelete(this.handle(), p.files, false);
    await this.reload();
  }

  /** Lists unknown archives in batches, newest first, so the kind dots fill in quickly. */
  private async detectKinds(seq: number) {
    const api = await this.backend.ready;
    const todo = this.rows()
      .filter((d) => !d.kind)
      .map((d) => d.file);
    const BATCH = 48;
    for (let k = 0; k < todo.length && !this.destroyed && seq === this.loadSeq; k += BATCH) {
      this.detecting.set(todo.length - k);
      const part = todo.slice(k, k + BATCH);
      const kinds = await api.detectDownloadKinds(this.handle(), part);
      if (seq !== this.loadSeq) return;
      const byFile = new Map(part.map((f, j) => [f, kinds[j] ?? null]));
      this.rows.update((all) => all.map((d) => (byFile.has(d.file) ? { ...d, kind: byFile.get(d.file) ?? undefined } : d)));
    }
    this.detecting.set(0);
  }

  badge(kind: string | null | undefined) {
    return kind ? KIND_BADGE[kind] : undefined;
  }

  label(d: DownloadRow): string {
    if (d.modName && d.name && d.name !== d.modName && !d.isMain) return `${d.modName} – ${d.name}`;
    return d.modName || d.name || cleanName(d.file);
  }

  /** Queue items not finished yet, oldest first (failed ones stay until retried or cleared). */
  readonly incoming = computed(() => this.nexus.queue().filter((q) => q.status !== 'done' && q.status !== 'cancelled'));

  queueName(q: QueueItem): string {
    const name = q.info.modName || q.fileName || `Mod ${q.info.modId}`;
    return q.info.name && q.info.name !== q.info.modName ? `${name} – ${q.info.name}` : name;
  }

  queueState(q: QueueItem): string {
    switch (q.status) {
      case 'downloading': {
        const pct = q.total ? `${Math.floor((100 * q.bytes) / q.total)} % · ` : '';
        return `${pct}${this.size(q.bytes)}${q.total ? ' / ' + this.size(q.total) : ''} · ${this.size(q.speed)}/s`;
      }
      case 'paused':
        return `paused · ${q.total ? Math.floor((100 * q.bytes) / q.total) + ' %' : this.size(q.bytes)}`;
      case 'waitingForNxm':
        return 'waiting for "Mod Manager Download"';
      case 'failed':
        return q.error ? `failed: ${q.error}` : 'failed';
      default:
        return 'queued';
    }
  }

  size(n: number): string {
    return formatSize(n);
  }

  tooltip(d: DownloadRow): string {
    const parts = [d.file];
    if (d.version) parts.push(`Version ${d.version}`);
    parts.push(new Date(d.mtime * 1000).toLocaleString());
    if (d.installedAs) parts.push(`Installed as ${d.installedAs}`);
    else if (d.installed) parts.push('Installed (by MO2, or as a tool)');
    const tags = d.tags.map((id) => this.tagById().get(id)?.name).filter(Boolean);
    if (tags.length) parts.push(`Tags: ${tags.join(', ')}`);
    if (d.protected) parts.push('Protected from deleting');
    return parts.join('\n');
  }

  selectedFiles(): string[] {
    const sel = this.selection();
    return this.shown()
      .filter((d) => sel.has(d.file))
      .map((d) => d.file);
  }

  down(e: MouseEvent, d: DownloadRow, pos: number) {
    if (e.button !== 0) return;
    const sel = this.selection();
    if (e.shiftKey) {
      e.preventDefault();
      const [lo, hi] = this.anchor < pos ? [this.anchor, pos] : [pos, this.anchor];
      const range = this.shown()
        .slice(lo, hi + 1)
        .map((x) => x.file);
      this.selection.set(new Set(e.ctrlKey ? [...sel, ...range] : range));
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(sel);
      if (next.has(d.file)) next.delete(d.file);
      else next.add(d.file);
      this.selection.set(next);
      this.anchor = pos;
      return;
    }
    const keep = sel.has(d.file) && sel.size > 1;
    if (!keep) this.selection.set(new Set([d.file]));
    this.anchor = pos;
    if (!this.readOnly()) this.actions().dragStart({ files: keep ? this.selectedFiles() : [d.file], event: e });
  }

  startResize(down: PointerEvent) {
    if (down.button !== 0) return;
    down.preventDefault();
    const grip = down.target as HTMLElement;
    grip.setPointerCapture(down.pointerId);
    const startX = down.clientX;
    const startWidth = this.width();
    const move = (ev: PointerEvent) => this.width.set(clampWidth(startWidth + startX - ev.clientX));
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      saveWidth(this.width());
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  }

  resetWidth() {
    this.width.set(DEFAULT_WIDTH);
    saveWidth(null);
  }
}

/** Keeps at least this much room for the mod list next to the panel. */
function clampWidth(w: number): number {
  const max = Math.max(MIN_WIDTH, window.innerWidth - 420);
  return Math.round(Math.min(max, Math.max(MIN_WIDTH, w)));
}

function loadWidth(): number {
  try {
    const v = Number(localStorage.getItem(WIDTH_KEY));
    return v >= MIN_WIDTH ? clampWidth(v) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

function saveWidth(width: number | null) {
  try {
    if (width === null) localStorage.removeItem(WIDTH_KEY);
    else localStorage.setItem(WIDTH_KEY, String(width));
  } catch {
    // Storage unavailable: the width just is not remembered.
  }
}
