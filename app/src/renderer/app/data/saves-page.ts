// Saves tab (PLAN Phase 8): the profile's save games with character, location and the
// plugins each save needs. Plugins the profile does not load are marked; plugins inside
// disabled mods can be switched back on from here.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { SaveDetails, SaveList, SavePlugin, SaveRow } from '../../../shared/backend-api';
import { formatSize } from '../mods/mod-overlays';
import { Backend, Trpc } from '../shell/services';
import { Workspace } from '../shell/workspace';

const STATUS: Record<string, string> = {
  active: 'loaded',
  inactive: 'not enabled',
  disabledMod: 'mod disabled',
  missing: 'missing',
};

interface SaveHeaderView {
  gameDate?: string;
  race?: string;
  playerLevel?: number;
  currentExp?: number;
  levelUpExp?: number;
  version?: number;
  formVersion?: number;
  compression?: number;
}

@Component({
  selector: 'st-saves-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-toolbar">
      <label class="filter">
        <span class="st-icon" style="--icon: var(--st-icon-search)"></span>
        <input
          class="st-input"
          data-st-filter
          placeholder="Filter character, location or file"
          [value]="text()"
          (input)="text.set($any($event.target).value)"
        />
      </label>
      <select class="st-select" [value]="character()" (change)="character.set($any($event.target).value)">
        <option value="">All characters</option>
        @for (c of characters(); track c) {
          <option [value]="c">{{ c }}</option>
        }
      </select>
      <label class="check"
        ><input type="checkbox" [checked]="onlyMissing()" (change)="onlyMissing.set($any($event.target).checked)" /> Missing plugins</label
      >
      <span class="st-spacer"></span>
      @if (list(); as l) {
        <span class="muted" [title]="l.dir ?? ''">
          {{ visible().length }} saves · {{ l.local ? 'profile saves' : 'shared save folder' }}
          @if (l.orphanedCoSaves) {
            · <span title="SKSE co-saves (.skse) without their save">{{ l.orphanedCoSaves }} orphaned co-saves</span>
            <button
              class="st-button ghost"
              [disabled]="readOnly()"
              title="Move the orphaned co-saves to the trash"
              (click)="deleteOrphans()"
            >
              Delete
            </button>
          }
        </span>
        @if (l.dir) {
          <button class="st-button" (click)="openFolder(l.dir)">Open folder</button>
        }
      }
      <button class="st-button" (click)="load()">Reload</button>
    </div>
    @if (error()) {
      <div class="st-banner error msg">
        {{ error() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="error.set('')">Dismiss</button>
      </div>
    }
    <div class="body">
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th class="num">#</th>
              <th>Character</th>
              <th class="num">Level</th>
              <th>Location</th>
              <th>Saved</th>
              <th class="num">Plugins</th>
              <th class="num">Missing</th>
              <th class="num">Size</th>
            </tr>
          </thead>
          <tbody>
            @for (s of visible(); track s.file) {
              <tr [class.selected]="selected() === s.file" (click)="select(s)">
                <td class="num muted">{{ s.saveNumber || '' }}</td>
                <td [title]="s.file">
                  {{ s.character || s.file }}
                  @if (s.error) {
                    <span class="badge bad" [title]="s.error">unreadable</span>
                  }
                  @if (!s.coSave) {
                    <span class="badge" title="No SKSE co-save (.skse) next to it">no co-save</span>
                  }
                </td>
                <td class="num">{{ s.level || '' }}</td>
                <td class="muted">{{ s.location }}</td>
                <td class="muted">{{ date(s.savedAt || s.modified) }}</td>
                <td class="num muted">{{ s.plugins + s.lightPlugins || '' }}</td>
                <td class="num" [class.bad]="s.missing">{{ s.missing || '' }}</td>
                <td class="num muted">{{ size(s.size) }}</td>
              </tr>
            } @empty {
              <tr>
                <td colspan="8" class="muted empty">
                  {{ loading() ? 'Reading saves…' : list()?.dir ? 'No saves in ' + list()?.dir : 'The save folder is unknown.' }}
                </td>
              </tr>
            }
          </tbody>
        </table>
      </div>
      @if (details(); as d) {
        <aside class="details">
          <div class="details-head">
            <h2>
              {{ current()?.character }} <span class="muted">level {{ current()?.level }}</span>
            </h2>
            <button class="st-button ghost icon" title="Close" aria-label="Close" (click)="close()">×</button>
          </div>
          @if (d.screenshot) {
            <img class="shot" [src]="d.screenshot" alt="Screenshot of the save" />
          }
          <dl>
            <dt>Location</dt>
            <dd>{{ current()?.location }}</dd>
            <dt>Game date</dt>
            <dd>{{ header()?.gameDate }}</dd>
            <dt>Race</dt>
            <dd>{{ header()?.race }} · {{ current()?.sex ? 'female' : 'male' }}</dd>
            <dt>Experience</dt>
            <dd>{{ (header()?.currentExp ?? 0).toFixed(0) }} / {{ (header()?.levelUpExp ?? 0).toFixed(0) }}</dd>
            <dt>File</dt>
            <dd class="mono">{{ current()?.file }}</dd>
            <dt>Format</dt>
            <dd class="muted">save v{{ header()?.version }} · form v{{ header()?.formVersion }} · {{ compression() }}</dd>
          </dl>
          <div class="plugins-head">
            <h3>Plugins ({{ d.plugins.length }})</h3>
            <span class="st-spacer"></span>
            @if (disabledMods().length) {
              <button class="st-button" [disabled]="readOnly()" [title]="'Enable ' + disabledMods().join(', ')" (click)="enableMods()">
                Enable {{ disabledMods().length }} {{ disabledMods().length === 1 ? 'mod' : 'mods' }}
              </button>
            }
            @if (inactive().length) {
              <button class="st-button" [disabled]="readOnly()" [title]="inactive().join(', ')" (click)="activatePlugins()">
                Enable {{ inactive().length }} {{ inactive().length === 1 ? 'plugin' : 'plugins' }}
              </button>
            }
          </div>
          <label class="check"
            ><input type="checkbox" [checked]="problemsOnly()" (change)="problemsOnly.set($any($event.target).checked)" /> Only
            problems</label
          >
          <ul class="plugins">
            @for (p of shownPlugins(); track p.name) {
              <li [class]="p.status">
                <span class="mono name">{{ p.name }}</span>
                @if (p.light) {
                  <span class="badge">light</span>
                }
                <span class="st-spacer"></span>
                <span class="status" [title]="p.modName ?? ''">{{ statusLabel(p) }}</span>
              </li>
            } @empty {
              <li class="muted">Every plugin of the save is loaded.</li>
            }
          </ul>
        </aside>
      } @else if (detailsBusy()) {
        <aside class="details muted">Reading the save…</aside>
      }
    </div>
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
    }
    .filter {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .filter input {
      width: 260px;
    }
    .check {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      white-space: nowrap;
    }
    .msg {
      margin: var(--st-space-2) var(--st-space-3) 0;
    }
    .body {
      flex: 1;
      display: flex;
      min-height: 0;
    }
    .table-wrap {
      flex: 1;
      min-width: 0;
      overflow: auto;
      padding: 0 var(--st-space-3);
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th {
      position: sticky;
      top: 0;
      background: var(--st-color-bg);
      color: var(--st-color-fg-muted);
      font-weight: normal;
      font-size: var(--st-font-size-small);
      text-align: left;
      padding: 4px var(--st-space-2);
      border-bottom: 1px solid var(--st-color-border);
    }
    td {
      padding: 2px var(--st-space-2);
      white-space: nowrap;
    }
    tr:hover td {
      background: var(--st-color-row-hover);
    }
    tr.selected td {
      background: var(--st-color-selection);
    }
    .num {
      text-align: right;
    }
    .bad {
      color: var(--st-color-danger);
    }
    .empty {
      padding: var(--st-space-3);
    }
    .badge {
      margin-left: 4px;
      padding: 0 4px;
      border-radius: var(--st-radius);
      background: var(--st-color-row-alt);
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .badge.bad {
      color: var(--st-color-danger);
    }
    .details {
      width: min(460px, 40%);
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
      min-height: 0;
      overflow: auto;
      padding: var(--st-space-3);
      border-left: 1px solid var(--st-color-border);
    }
    .details-head {
      display: flex;
      align-items: center;
    }
    h2 {
      flex: 1;
      margin: 0;
      font-size: 1.1em;
    }
    h3 {
      margin: 0;
      font-size: 1em;
    }
    .shot {
      width: 100%;
      border-radius: var(--st-radius);
    }
    dl {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 2px var(--st-space-3);
      margin: 0;
    }
    dt {
      color: var(--st-color-fg-muted);
    }
    dd {
      margin: 0;
      overflow-wrap: anywhere;
    }
    .plugins-head {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .plugins {
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .plugins li {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 1px 0;
    }
    .name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .status {
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
      white-space: nowrap;
    }
    li.missing .status {
      color: var(--st-color-danger);
    }
    li.inactive .status,
    li.disabledMod .status {
      color: var(--st-color-warning);
    }
  `,
})
export class SavesPage {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  readonly list = signal<SaveList | null>(null);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly text = signal('');
  readonly character = signal('');
  readonly onlyMissing = signal(false);
  readonly selected = signal('');
  readonly details = signal<SaveDetails | null>(null);
  readonly detailsBusy = signal(false);
  readonly problemsOnly = signal(true);
  readonly size = formatSize;
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);

  readonly characters = computed(() => [...new Set((this.list()?.saves ?? []).map((s) => s.character).filter(Boolean))].sort());
  readonly visible = computed(() => {
    const t = this.text().trim().toLowerCase();
    const c = this.character();
    return (this.list()?.saves ?? []).filter(
      (s) =>
        (!c || s.character === c) &&
        (!this.onlyMissing() || s.missing > 0) &&
        (!t || s.character.toLowerCase().includes(t) || s.location.toLowerCase().includes(t) || s.file.toLowerCase().includes(t)),
    );
  });
  readonly current = computed(() => this.list()?.saves.find((s) => s.file === this.selected()) ?? null);
  readonly header = computed(() => (this.details()?.header ?? null) as SaveHeaderView | null);
  readonly shownPlugins = computed(() => {
    const all = this.details()?.plugins ?? [];
    return this.problemsOnly() ? all.filter((p) => p.status !== 'active') : all;
  });
  readonly disabledMods = computed(() => [
    ...new Set((this.details()?.plugins ?? []).filter((p) => p.status === 'disabledMod' && p.modName).map((p) => p.modName!)),
  ]);
  readonly inactive = computed(() => (this.details()?.plugins ?? []).filter((p) => p.status === 'inactive').map((p) => p.name));

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      if (s) untracked(() => void this.load());
    });
  }

  async load() {
    const s = this.ws.session();
    if (!s) return;
    this.loading.set(true);
    try {
      this.list.set(await (await this.backend.ready).savesList(s.handle));
      const sel = this.current();
      if (sel) void this.loadDetails(sel.file);
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.loading.set(false);
    }
  }

  async deleteOrphans() {
    const s = this.ws.session();
    if (!s) return;
    try {
      await (await this.backend.ready).savesDeleteOrphanedCoSaves(s.handle);
      await this.load();
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  select(s: SaveRow) {
    this.selected.set(s.file);
    void this.loadDetails(s.file);
  }

  private async loadDetails(file: string) {
    const s = this.ws.session();
    if (!s) return;
    this.detailsBusy.set(true);
    try {
      const d = await (await this.backend.ready).saveDetails(s.handle, file);
      if (this.selected() === file) this.details.set(d);
    } catch (e) {
      this.details.set(null);
      this.error.set((e as Error).message);
    } finally {
      this.detailsBusy.set(false);
    }
  }

  close() {
    this.selected.set('');
    this.details.set(null);
  }

  async enableMods() {
    const s = this.ws.session();
    const indices = [
      ...new Set((this.details()?.plugins ?? []).filter((p) => p.status === 'disabledMod' && p.modIndex != null).map((p) => p.modIndex!)),
    ];
    if (!s || !indices.length) return;
    const r = await this.ws.edit(async () => (await this.backend.ready).setModsEnabled(s.handle, indices, true));
    if (r) this.ws.afterEdit(r, 300);
  }

  async activatePlugins() {
    const s = this.ws.session();
    const names = this.inactive();
    if (!s || !names.length) return;
    const ok = await this.ws.edit(async () => (await this.backend.ready).setPluginsActive(s.handle, names, true));
    if (ok !== undefined) this.ws.afterEdit(undefined, 300);
  }

  openFolder(dir: string) {
    void this.trpc.openFolder.mutate(dir).catch((e: Error) => this.error.set(e.message));
  }

  statusLabel(p: SavePlugin): string {
    const label = STATUS[p.status] ?? p.status;
    return p.status === 'disabledMod' && p.modName ? `${label}: ${p.modName}` : label;
  }

  compression(): string {
    const c = this.header()?.compression;
    return c === 2 ? 'LZ4' : c === 1 ? 'zlib' : 'uncompressed';
  }

  date(ms: number): string {
    return ms ? new Date(ms).toLocaleString() : '';
  }
}
