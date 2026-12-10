// Mod list of an opened profile (PLAN Phase 4, 4.6.10, 4.10, Phase 5): editing, nested
// separators, groups, pins, focus mode, jump to mod, hover card, filters, and installing
// from the downloads panel or files dropped from the desktop.
//
// The backend holds the list; this page keeps a sparse cache of fetched rows and asks
// for the chunks the VirtualList shows. Stale requests (fast scrolling, new filter)
// are cancelled or ignored. Every edit returns the new row count; the page then drops
// its cache and reloads the visible chunks.
import { NgComponentOutlet } from '@angular/common';
import {
  type Type,
  type AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  HostListener,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import type { ColumnPref } from '../../../shared/app-api';
import {
  type BackendApi,
  type CategoryRow,
  type EditResult,
  type ReviewEntry,
  ModFlag,
  type ModHover,
  type ModRow,
  type ModSortKey,
  type OpenResult,
  flagCount,
} from '../../../shared/backend-api';
import type { Client } from '../../../shared/rpc';
import type { CategoriesData } from './categories-dialog';
import { ContextMenu, type MenuEntry } from '../shell/context-menu';
import { Dialogs, IgnoredConflictsDialog, validateModName } from '../shell/dialogs';
import type { DownloadDrag, DownloadsActions } from '../downloads/downloads-panel';
import { FomodReviewDialog, Installer, type Placement, ReconstructResultDialog } from '../downloads/install-ui';
import { type DetailsTab, ModDetailsPanel } from './mod-details';
import type { ModInfoData, ModInfoResult } from './mod-info-dialog';
import { ModUpdates } from './mod-updates';
import { JumpDialog, LayoutImportDialog, ModHoverCard, MoveDialog, type MoveTarget, separatorTitle } from './mod-overlays';
import { MOD_MENU } from '../shell/menu-catalogs';
import { Nexus } from '../downloads/nexus-service';
import { Prefs } from '../shell/prefs';
import { Backend, Themes, Trpc } from '../shell/services';
import { Shortcuts } from '../shell/shortcuts';
import { type Range, VirtualList } from '../shell/virtual-list';
import { Workspace } from '../shell/workspace';

interface ModColumn {
  id: string;
  key: ModSortKey | null;
  label: string;
  /** Name in the column menu (the header of some columns is short or empty). */
  menuLabel: string;
  cls: string;
  /** CSS display of the cell. */
  display: string;
  /** Cannot be hidden or moved. */
  fixed?: boolean;
}

/**
 * Columns of the mod list (PLAN Phase 8 "Spaltenkonfiguration"): the user can hide,
 * reorder and resize them (header context menu, drag the right edge of a header). The
 * sortable ones sort in the backend.
 */
const MOD_COLUMNS: ModColumn[] = [
  { id: 'check', key: null, label: '', menuLabel: 'Enabled', cls: 'c-check', display: 'flex', fixed: true },
  { id: 'prio', key: 'priority', label: '#', menuLabel: 'Priority', cls: 'c-prio', display: 'block' },
  { id: 'name', key: 'name', label: 'Mod', menuLabel: 'Mod', cls: 'c-name', display: 'block', fixed: true },
  { id: 'conf', key: 'conflicts', label: 'Conflicts', menuLabel: 'Conflicts', cls: 'c-conf', display: 'flex' },
  { id: 'state', key: 'state', label: 'State', menuLabel: 'State', cls: 'c-state', display: 'block' },
  { id: 'cat', key: 'category', label: 'Category / tags', menuLabel: 'Category / tags', cls: 'c-cat', display: 'block' },
  { id: 'files', key: null, label: 'Files', menuLabel: 'Files', cls: 'c-files', display: 'block' },
  { id: 'ver', key: 'version', label: 'Version', menuLabel: 'Version', cls: 'c-ver', display: 'block' },
  { id: 'id', key: 'nexus', label: 'Nexus ID', menuLabel: 'Nexus ID', cls: 'c-id', display: 'block' },
];

/** The mod list scrolls sideways below this width instead of squeezing its columns. */
const MOD_LIST_MIN_WIDTH = 980;

/** Default layout: widths in px (the Mod column's is its minimum; it takes the rest). */
export const MOD_COLUMN_DEFAULTS: ColumnPref[] = [
  { id: 'check', visible: true, width: 24 },
  { id: 'prio', visible: true, width: 48 },
  { id: 'name', visible: true, width: 240 },
  { id: 'conf', visible: true, width: 64 },
  { id: 'state', visible: true, width: 140 },
  { id: 'cat', visible: true, width: 180 },
  { id: 'files', visible: false, width: 72 },
  { id: 'ver', visible: true, width: 110 },
  { id: 'id', visible: true, width: 72 },
];

/** Quick filters above the list (a mod matches if it has any selected flag). */
const CHIPS: { flag: number; label: string }[] = [
  { flag: ModFlag.SkseBroken, label: 'SKSE broken' },
  { flag: ModFlag.PluginProblem, label: 'Plugin problems' },
  { flag: ModFlag.Dirty, label: 'Dirty' },
  { flag: ModFlag.LootWarning, label: 'LOOT' },
  { flag: ModFlag.UpdateAvailable, label: 'Updates' },
  { flag: ModFlag.Disabled, label: 'Disabled' },
  { flag: ModFlag.Unused, label: 'Unused' },
  { flag: ModFlag.HasNotes, label: 'Notes' },
  { flag: ModFlag.HasTags, label: 'Tagged' },
  { flag: ModFlag.Fomod, label: 'FOMOD' },
];

const ARCHIVE = /\.(7z|zip|rar)$/i;
const DOWNLOADS_KEY = 'striptease.downloads.open';

/** Paths of files dropped from the desktop (exposed by the preload). */
function droppedPath(f: File): string | undefined {
  const bridge = (window as unknown as { stripteaseFiles?: { pathFor(f: File): string } }).stripteaseFiles;
  return bridge?.pathFor(f) || undefined;
}

const CHUNK = 100;
/** Drop computations for things that are not list entries (downloads, files). */
const NO_ENTRIES = { indices: [] as number[], separators: false, startX: 0 };
const INDENT = 14;
const CONFLICT_CLASS = ['', 'win', 'lose', 'both'];
const CONFLICT_TITLE = ['', 'Mostly overwrites others', 'Mostly overwritten', 'Overwrites and is overwritten'];

/** Where a drag would drop. `line` is the y of the insert line (or of the target row). */
interface DropTarget {
  target: number;
  into?: number;
  depth?: number;
  line: number;
  intoPos?: number;
}

interface DragState {
  startX: number;
  startY: number;
  pos: number;
  row: ModRow;
  active: boolean;
  indices: number[];
  separators: boolean;
  drop: DropTarget | null;
  x: number;
  y: number;
}

/** Downloads dragged from the panel. */
interface FileDrag {
  files: string[];
  startX: number;
  startY: number;
  active: boolean;
  drop: DropTarget | null;
  x: number;
  y: number;
}

interface MenuState {
  x: number;
  y: number;
  row: ModRow;
  indices: number[];
}

@Component({
  selector: 'st-mod-list-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList, ModDetailsPanel, ModHoverCard, NgComponentOutlet, ContextMenu],
  host: { '[style]': 'columnVars()' },
  template: `
    <div class="st-toolbar">
      <button class="st-button ghost icon" title="Collapse all separators" aria-label="Collapse all" (click)="collapseAll(true)">
        <span class="st-icon" style="--icon: var(--st-icon-collapse)"></span>
      </button>
      <button class="st-button ghost icon" title="Expand all separators" aria-label="Expand all" (click)="collapseAll(false)">
        <span class="st-icon" style="--icon: var(--st-icon-expand)"></span>
      </button>
      <button
        class="st-button ghost icon"
        [title]="'Jump to mod (' + shortcuts.key('jump') + ')'"
        aria-label="Jump to mod"
        (click)="openJump()"
      >
        <span class="st-icon" style="--icon: var(--st-icon-jump)"></span>
      </button>
      <span class="muted count">{{ visibleLabel() }}</span>
      <span class="st-spacer"></span>
      <button
        class="st-button ghost st-claude"
        title="Opens the terminal: Claude Code proposes a better mod priority as a change set (/sort-mods). You approve it on the Changes page."
        (click)="ws.runInTerminal('/sort-mods')"
      >
        Sort with Claude
      </button>
      <button
        class="st-button"
        [class.primary]="downloadsOpen()"
        title="Downloads: drag archives onto the list to install"
        (click)="toggleDownloads()"
      >
        Downloads
      </button>
    </div>
    @if (installer.busy(); as b) {
      <div class="st-banner info">{{ b }}</div>
    }
    @if (installer.importOffer(); as offer) {
      <div class="st-banner offer">
        Found recorded FOMOD choices for {{ offer.total }} mod(s) ({{ importSources(offer.bySource) }}). Take them over, so reinstalls start
        with those choices?
        <span class="st-spacer"></span>
        <button class="st-button primary" (click)="answerImport(true)">Take over</button>
        <button class="st-button ghost" (click)="answerImport(false)">No</button>
      </div>
    }
    @if (installer.review().length) {
      <div class="st-banner offer">
        Review installation options: {{ installer.review().length }} installer(s) would offer something else with the current mod list.
        <span class="st-spacer"></span>
        <button class="st-button primary" (click)="openReview()">Review…</button>
      </div>
    }
    @if (pinOffer().length) {
      <div class="st-banner offer">
        MO2 Improved has {{ pinOffer().length }} pinned mod(s) for this profile. Pin them here too?
        <span class="st-spacer"></span>
        <button class="st-button primary" (click)="answerPinOffer(true)">Take over</button>
        <button class="st-button ghost" (click)="answerPinOffer(false)">No</button>
      </div>
    }
    @if (pins().length) {
      <div class="pins" role="toolbar" aria-label="Pinned mods">
        <span class="muted small">Pinned</span>
        @for (p of pins(); track p.index) {
          <button
            class="pin"
            [class.disabled]="p.state === 'Disabled'"
            [title]="'Jump to ' + p.name + ' (middle click unpins)'"
            (click)="jumpTo(p.index)"
            (auxclick)="$event.button === 1 && togglePin(p)"
          >
            {{ p.separator ? title(p.name) : p.name }}
          </button>
        }
      </div>
    }
    @if (focusCount()) {
      <div class="focus-bar">
        Focus mode: {{ focusCount() }} selected mod(s) and the mods they conflict with.
        <button class="st-button ghost" (click)="endFocus()">Show all (Ctrl+Shift+Space)</button>
      </div>
    }
    <div class="main" [class.file-dragging]="!!fileDrag()?.active">
      <div class="left" (dragover)="osDragOver($event)" (dragleave)="osDragLeave($event)" (drop)="osDrop($event)">
        <div class="header-clip">
          <div
            class="header cols"
            role="row"
            [style.transform]="'translateX(' + -scrollLeft() + 'px)'"
            (contextmenu)="openColumnMenu($event)"
            title="Right click: show, hide or move columns"
          >
            @for (c of columns; track c.cls) {
              @if (c.key; as key) {
                <button
                  type="button"
                  [class]="'sort ' + c.cls"
                  [attr.aria-sort]="sort().key === key ? (sort().desc ? 'descending' : 'ascending') : null"
                  [title]="
                    key === 'priority'
                      ? 'MO2 order (with separators; drag and drop works here)'
                      : 'Sort by ' + c.label + ' (hides separators)'
                  "
                  (click)="sortBy(key)"
                >
                  {{ c.label }}<span class="arrow">{{ sort().key === key ? (sort().desc ? '▼' : '▲') : '' }}</span>
                  @if (!c.fixed || c.id === 'name') {
                    <span class="grip" title="Drag to resize" (mousedown)="resizeStart($event, c.id)"></span>
                  }
                </button>
              } @else {
                <span [class]="'head-cell ' + c.cls">
                  {{ c.label }}
                  @if (!c.fixed) {
                    <span class="grip" title="Drag to resize" (mousedown)="resizeStart($event, c.id)"></span>
                  }
                </span>
              }
            }
          </div>
        </div>
        <div class="list-wrap" (wheel)="wheel($event)">
          <st-virtual-list class="list" [count]="count()" [rowHeight]="themes.rowHeight()" (rangeChange)="load($event)">
            <ng-template let-i>
              @let row = rows()[i];
              @if (row) {
                <div
                  class="cols"
                  [class.mod]="!row.separator"
                  [class.sep]="row.separator && !row.group"
                  [class.group]="row.group"
                  [class.disabled]="!row.separator && row.state === 'Disabled'"
                  [class.unmanaged]="row.state === 'Unmanaged'"
                  [class.selected]="isSelected(row.index)"
                  [class.focused]="row.focused"
                  [class.drop-into]="dropTarget()?.into === row.index"
                  tabindex="-1"
                  (mousedown)="down($event, row, i)"
                  (contextmenu)="openMenu($event, row, i)"
                  (auxclick)="aux($event, row)"
                  (dblclick)="row.separator ? toggleCollapse(row) : openInfo(row)"
                >
                  <span class="c-check">
                    @if (row.separator && row.blockMods > 0) {
                      <input
                        type="checkbox"
                        [checked]="row.blockMods > 0 && row.blockEnabled === row.blockMods"
                        [indeterminate]="row.blockEnabled > 0 && row.blockEnabled < row.blockMods"
                        [disabled]="readOnly()"
                        [title]="'Enable or disable all ' + row.blockMods + ' mods of this ' + (row.group ? 'group' : 'separator')"
                        (mousedown)="$event.stopPropagation()"
                        (click)="$event.preventDefault(); toggleEnabled(row)"
                      />
                    } @else if (!row.separator && row.state !== 'Unmanaged') {
                      <input
                        type="checkbox"
                        [checked]="row.state === 'Enabled'"
                        [disabled]="readOnly()"
                        (mousedown)="$event.stopPropagation()"
                        (click)="$event.preventDefault(); toggleEnabled(row)"
                      />
                    }
                  </span>
                  <span class="c-prio muted">{{ row.separator ? '' : row.priority }}</span>
                  @if (row.separator) {
                    <span class="c-name sep-name" [style.padding-left.px]="row.level * indent">
                      <button
                        class="twisty"
                        [attr.aria-expanded]="!row.collapsed"
                        [title]="row.collapsed ? 'Expand' : 'Collapse'"
                        (mousedown)="$event.stopPropagation()"
                        (click)="toggleCollapse(row)"
                      >
                        {{ row.collapsed ? '▸' : '▾' }}
                      </button>
                      @if (row.pinned) {
                        <span class="pin-mark" title="Pinned">●</span>
                      }
                      <span class="sep-title">{{ title(row.name) }}</span>
                      @if (row.group) {
                        <span class="badge">group</span>
                      }
                      @if (row.blockMods) {
                        <span class="agg muted">{{ row.blockEnabled }}/{{ row.blockMods }}</span>
                      }
                      @if (row.collapsed && row.blockConflict) {
                        <span [class]="'dot ' + conflictClass[row.blockConflict]" [title]="conflictTitles[row.blockConflict]"></span>
                      }
                      @if (row.collapsed && row.blockUpdates) {
                        <span class="badge update" [title]="row.blockUpdates + ' update(s) in this block'">{{ row.blockUpdates }} ↑</span>
                      }
                    </span>
                    <span class="c-conf"></span>
                    <span class="c-state"></span>
                    <span class="c-cat"></span>
                    <span class="c-files"></span>
                    <span class="c-ver"></span>
                    <span class="c-id"></span>
                  } @else {
                    <span
                      class="c-name"
                      [style.padding-left.px]="row.level * indent"
                      (mouseenter)="hoverStart($event, row)"
                      (mouseleave)="hoverEnd()"
                    >
                      @if (row.pinned) {
                        <span class="pin-mark" title="Pinned">●</span>
                      }
                      {{ row.name }}
                    </span>
                    <span class="c-conf" [title]="conflictTitle(row)">
                      @if (row.winning) {
                        <span class="st-icon win" style="--icon: var(--st-icon-win)"></span>
                      }
                      @if (row.losing) {
                        <span class="st-icon lose" style="--icon: var(--st-icon-lose)"></span>
                      }
                    </span>
                    <span class="c-state">
                      @if (has(row.flags, F.SkseBroken)) {
                        <span
                          class="badge bad"
                          title="An SKSE plugin of this mod does not load on the installed game. Select the mod for the reason."
                          >SKSE</span
                        >
                      }
                      @if (has(row.flags, F.PluginProblem)) {
                        <span class="badge bad" title="Plugin with missing or late masters">plugin</span>
                      }
                      @if (has(row.flags, F.Dirty)) {
                        <span class="badge warn" title="LOOT: dirty plugin">dirty</span>
                      } @else if (has(row.flags, F.LootWarning)) {
                        <span class="badge warn" title="LOOT warning or error">LOOT</span>
                      }
                      @if (row.hasNotes) {
                        <span class="badge" title="Has notes">note</span>
                      }
                      @if (has(row.flags, F.Fomod)) {
                        <span class="badge fomod" title="Installed with a FOMOD installer (see the details for the choices)">FOMOD</span>
                      }
                    </span>
                    <span class="c-cat muted">
                      @for (t of row.tags; track t) {
                        <span class="tag">{{ t }}</span>
                      }
                      {{ row.category ?? '' }}</span
                    >
                    <span class="c-files muted">{{ row.files }}</span>
                    <span
                      class="c-ver"
                      [class.update]="row.updateAvailable"
                      [title]="row.updateAvailable ? 'Newer version: ' + row.newestVersion : ''"
                      >{{ row.version }}</span
                    >
                    <span class="c-id muted">{{ row.nexusId ?? '' }}</span>
                  }
                </div>
              } @else {
                <div class="placeholder"></div>
              }
            </ng-template>
          </st-virtual-list>
          @if (dropTarget(); as d) {
            @if (d.into === undefined) {
              <div class="drop-line" [style.top.px]="d.line" [style.left.px]="dropIndent(d)"></div>
            }
          }
        </div>
        <div class="filterbar">
          <label class="filter">
            <span class="st-icon" style="--icon: var(--st-icon-search)"></span>
            <input
              class="st-input"
              data-st-filter
              placeholder="Filter: name, tag, note, plugin"
              [value]="filter()"
              (input)="setFilter($any($event.target).value)"
            />
          </label>
          <select
            class="st-select category"
            title="Show only mods of a category"
            [class.active]="categoryFilter() !== null"
            (change)="setCategory($any($event.target).value)"
          >
            <option value="" [selected]="categoryFilter() === null">All categories</option>
            <option value="0" [selected]="categoryFilter() === 0">Without category</option>
            @for (c of categoryOptions(); track c.row.id) {
              <option [value]="c.row.id" [selected]="categoryFilter() === c.row.id">
                {{ c.prefix }}{{ c.row.name }} ({{ c.row.mods }})
              </option>
            }
          </select>
          <button
            class="st-button filter-button"
            [class.primary]="activeChips().length"
            title="Quick filters: show mods with any of the selected properties"
            aria-label="Filters"
            aria-haspopup="menu"
            [attr.aria-expanded]="!!filterMenu()"
            (click)="openFilterMenu($event)"
          >
            <span class="st-icon" style="--icon: var(--st-icon-filter)"></span>
            @if (activeChips().length) {
              <span class="filter-count">{{ activeChips().length }}</span>
            }
          </button>
          <div class="chips">
            @for (c of activeChips(); track c.flag) {
              <button class="chip on" [title]="'Remove filter: ' + c.label" (click)="toggleFlag(c.flag)">{{ c.label }} ✕</button>
            }
          </div>
        </div>
      </div>
      @if (downloadsOpen() && downloadsPanel(); as c) {
        <ng-container *ngComponentOutlet="c; inputs: downloadsInputs()" />
      }
    </div>
    @if (fileDrag(); as fd) {
      @if (fd.active) {
        <div class="drag-label" [style.left.px]="fd.x + 14" [style.top.px]="fd.y + 10">
          Install {{ fd.files.length === 1 ? fd.files[0] : fd.files.length + ' archives' }}
        </div>
      }
    }
    @if (drag(); as d) {
      @if (d.active) {
        <div class="drag-label" [style.left.px]="d.x + 14" [style.top.px]="d.y + 10">
          {{ d.indices.length === 1 ? (d.row.separator ? title(d.row.name) : d.row.name) : d.indices.length + ' entries' }}
          @if (d.drop?.depth !== undefined) {
            <span class="muted">· level {{ d.drop?.depth }}</span>
          }
        </div>
      }
    }
    @if (selected(); as sel) {
      @defer {
        <st-mod-details
          class="details"
          [handle]="session().handle"
          [row]="sel"
          [version]="ws.editSeq()"
          (closed)="selected.set(null)"
          (annotated)="afterAnnotationChange()"
          (reinstall)="reinstall({ index: $event, name: sel.name })"
          (reconstruct)="reconstruct([$event])"
          (expand)="openInfo(sel)"
          (editCategories)="openCategories([$event])"
        />
      }
    }
    @if (hover(); as h) {
      <st-mod-hover-card [data]="h.data" [style.left.px]="h.x" [style.top.px]="h.y" />
    }
    @if (filterMenu(); as fm) {
      <div class="menu-backdrop" (mousedown)="filterMenu.set(null)"></div>
      <div class="menu filter-menu" role="menu" aria-label="Quick filters" [style.left.px]="fm.x" [style.bottom.px]="fm.bottom">
        <div class="menu-head muted">Show mods with any of</div>
        @for (c of chips; track c.flag) {
          @let n = chipCount(c.flag);
          @let on = has(flags(), c.flag);
          <button role="menuitemcheckbox" [attr.aria-checked]="on" [disabled]="!n && !on" (click)="toggleFlag(c.flag)">
            <span class="check" [class.on]="on">{{ on ? '✓' : '' }}</span>
            <span class="st-spacer">{{ c.label }}</span>
            <span class="muted">{{ n }}</span>
          </button>
        }
        @if (flags()) {
          <hr />
          <button (click)="clearFlags()">Clear filters</button>
        }
      </div>
    }
    @if (menu(); as m) {
      <st-context-menu menuId="mods" [entries]="menuEntries(m)" [at]="m" (closed)="menu.set(null)" />
    }
    @if (columnMenu(); as cm) {
      <st-context-menu menuId="modColumns" [entries]="columnEntries()" [at]="cm" (closed)="columnMenu.set(null)" />
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
      position: relative;
    }
    .filter {
      display: flex;
      align-items: center;
      gap: var(--st-space-1);
      color: var(--st-color-fg-muted);
    }
    /* Search and quick filters, below the list. */
    .filterbar {
      display: flex;
      flex: none;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--st-space-2);
      padding: var(--st-space-2) var(--st-space-3);
      border-top: 1px solid var(--st-color-border);
      background: var(--st-color-surface);
    }
    .filter {
      flex: 0 1 290px;
      min-width: 180px;
    }
    .filter .st-input {
      flex: 1;
      min-width: 0;
    }

    .cols {
      display: grid;
      grid-template-columns: var(--mod-cols);
      align-items: center;
      gap: var(--st-space-2);
      padding: 0 var(--st-space-3) 0 var(--st-space-2);
      height: 100%;
      min-width: var(--mod-min-width);
      box-sizing: border-box;
    }
    .cols > .c-check {
      order: var(--o-check);
      display: var(--d-check);
    }
    .cols > .c-prio {
      order: var(--o-prio);
      display: var(--d-prio);
    }
    .cols > .c-name {
      order: var(--o-name);
    }
    .cols > .c-conf {
      order: var(--o-conf);
      display: var(--d-conf);
    }
    .cols > .c-state {
      order: var(--o-state);
      display: var(--d-state);
    }
    .cols > .c-cat {
      order: var(--o-cat);
      display: var(--d-cat);
    }
    .cols > .c-files {
      order: var(--o-files);
      display: var(--d-files);
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .cols > .c-ver {
      order: var(--o-ver);
      display: var(--d-ver);
    }
    .cols > .c-id {
      order: var(--o-id);
      display: var(--d-id);
    }
    .header .sort,
    .header .head-cell {
      position: relative;
    }
    .grip {
      position: absolute;
      top: 0;
      right: -6px;
      bottom: 0;
      width: 8px;
      cursor: col-resize;
      z-index: 1;
    }
    .grip:hover {
      background: color-mix(in srgb, var(--st-color-accent) 40%, transparent);
    }
    .category {
      max-width: 220px;
    }
    .category.active {
      border-color: var(--st-color-accent);
    }
    .header-clip {
      overflow: hidden;
      flex: none;
      border-bottom: 1px solid var(--st-color-border);
      background: var(--st-color-surface);
    }
    .header {
      height: 26px;
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .header .sort {
      all: unset;
      cursor: pointer;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      user-select: none;
    }
    .header .sort:hover,
    .header .sort:focus-visible {
      color: var(--st-color-fg);
    }
    .arrow {
      display: inline-block;
      width: 1.2em;
      font-size: 0.8em;
      padding-left: 2px;
    }
    .cols > span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .list-wrap {
      flex: 1;
      min-height: 0;
      position: relative;
      display: flex;
      flex-direction: column;
    }
    .list {
      flex: 1;
      --vl-min-width: var(--mod-min-width);
    }
    .cols {
      cursor: default;
      user-select: none;
    }
    .mod.disabled {
      color: var(--st-color-fg-disabled);
    }
    .unmanaged {
      font-style: italic;
      color: var(--st-color-fg-muted);
    }
    .sep,
    .group {
      background: var(--st-color-separator-bg);
      color: var(--st-color-separator-fg);
    }
    .group {
      background: color-mix(in srgb, var(--st-color-separator-bg) 55%, var(--st-color-accent) 12%);
    }
    .selected,
    .sep.selected,
    .group.selected {
      background: var(--st-color-selection);
    }
    .focused .c-name {
      font-weight: 600;
    }
    .drop-into {
      outline: 2px solid var(--st-color-accent);
      outline-offset: -2px;
    }
    .sep-name {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .sep-title {
      font-weight: 600;
      letter-spacing: 0.02em;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .twisty {
      all: unset;
      width: 14px;
      text-align: center;
      cursor: pointer;
      color: inherit;
    }
    .agg {
      font-size: var(--st-font-size-small);
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex: none;
    }
    .dot.win {
      background: var(--st-color-conflict-win);
    }
    .dot.lose {
      background: var(--st-color-conflict-lose);
    }
    .dot.both {
      background: var(--st-color-conflict-both);
    }
    .pin-mark {
      color: var(--st-color-accent);
      font-size: 0.7em;
      margin-right: 3px;
    }
    .c-check {
      display: flex;
      justify-content: center;
    }
    .c-check input {
      margin: 0;
    }
    .c-prio,
    .c-id {
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .c-conf {
      display: flex;
      gap: 2px;
    }
    .win {
      color: var(--st-color-conflict-win);
    }
    .lose {
      color: var(--st-color-conflict-lose);
    }
    .update {
      color: var(--st-color-update);
    }
    .placeholder {
      height: 100%;
    }
    .details {
      flex: none;
      max-height: 42%;
    }
    .main {
      position: relative;
      flex: 1;
      min-height: 0;
      display: flex;
    }
    .left {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      container: modlist / inline-size;
    }
    .downloads {
      flex: none;
    }
    .badge.fomod {
      color: var(--st-color-info);
    }
    .st-banner.info {
      background: color-mix(in srgb, var(--st-color-info) 16%, transparent);
      border-radius: 0;
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }
    .icon {
      padding: 0 var(--st-space-2);
    }
    .icon .st-icon {
      width: 16px;
      height: 16px;
    }
    .count {
      margin-left: var(--st-space-2);
      white-space: nowrap;
    }
    .filter-button {
      padding: 0 var(--st-space-2);
    }
    .filter-count {
      min-width: 16px;
      padding: 0 4px;
      border-radius: 8px;
      background: rgb(0 0 0 / 0.25);
      font-size: var(--st-font-size-small);
      text-align: center;
    }
    .filter-menu {
      min-width: 220px;
    }
    .filter-menu button {
      justify-content: flex-start;
      gap: var(--st-space-2);
    }
    .check {
      width: 14px;
      height: 14px;
      border: 1px solid var(--st-color-border);
      border-radius: 3px;
      font-size: 11px;
      line-height: 12px;
      text-align: center;
    }
    .check.on {
      border-color: var(--st-color-accent);
      background: var(--st-color-accent);
      color: var(--st-color-accent-fg);
    }
    .chip {
      height: 22px;
      padding: 0 var(--st-space-2);
      border: 1px solid var(--st-color-border);
      border-radius: 11px;
      background: transparent;
      color: var(--st-color-fg);
      font: inherit;
      font-size: var(--st-font-size-small);
      white-space: nowrap;
      cursor: pointer;
    }
    .chip.on {
      border-color: var(--st-color-accent);
      background: color-mix(in srgb, var(--st-color-accent) 25%, transparent);
    }
    .chip:disabled {
      color: var(--st-color-fg-disabled);
      cursor: default;
    }
    .c-state {
      display: flex;
      gap: 3px;
    }
    .badge,
    .tag {
      padding: 0 5px;
      border-radius: 8px;
      background: var(--st-color-surface-2);
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
      font-weight: normal;
    }
    .tag {
      margin-right: 3px;
      color: var(--st-color-fg);
    }
    .badge.bad {
      background: color-mix(in srgb, var(--st-color-danger) 25%, transparent);
      color: var(--st-color-fg);
    }
    .badge.warn {
      background: color-mix(in srgb, var(--st-color-warning) 25%, transparent);
      color: var(--st-color-fg);
    }
    .badge.update {
      color: var(--st-color-update);
    }
    .pins,
    .focus-bar {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 4px;
      padding: 3px var(--st-space-3);
      border-bottom: 1px solid var(--st-color-border);
      background: var(--st-color-surface);
      flex: none;
    }
    .focus-bar {
      background: color-mix(in srgb, var(--st-color-accent) 15%, var(--st-color-surface));
    }
    .pin {
      height: 22px;
      max-width: 240px;
      padding: 0 var(--st-space-2);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      background: var(--st-color-surface-2);
      color: var(--st-color-fg);
      font: inherit;
      font-size: var(--st-font-size-small);
      cursor: pointer;
    }
    .pin.disabled {
      color: var(--st-color-fg-disabled);
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .drop-line {
      position: absolute;
      right: 0;
      height: 2px;
      margin-top: -1px;
      background: var(--st-color-accent);
      pointer-events: none;
    }
    .drag-label {
      position: fixed;
      z-index: 1000;
      padding: 2px var(--st-space-2);
      border-radius: var(--st-radius);
      background: var(--st-color-surface-2);
      border: 1px solid var(--st-color-border);
      font-size: var(--st-font-size-small);
      pointer-events: none;
    }
    .menu-backdrop {
      position: fixed;
      inset: 0;
      z-index: 999;
    }
    .menu {
      position: fixed;
      z-index: 1000;
      display: flex;
      flex-direction: column;
      min-width: 260px;
      padding: 4px;
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius-large);
      background: var(--st-color-surface);
      box-shadow: 0 8px 28px rgb(0 0 0 / 0.45);
    }
    .menu button {
      all: unset;
      display: flex;
      justify-content: space-between;
      gap: var(--st-space-3);
      padding: 3px var(--st-space-2);
      border-radius: var(--st-radius);
      cursor: pointer;
    }
    .menu button:hover:not(:disabled),
    .menu button:focus-visible {
      background: var(--st-color-selection);
    }
    .menu button:disabled {
      color: var(--st-color-fg-disabled);
      cursor: default;
    }
    .menu button.danger:not(:disabled) {
      color: var(--st-color-danger);
    }
    .menu hr {
      width: 100%;
      margin: 3px 0;
      border: none;
      border-top: 1px solid var(--st-color-border);
    }
    .menu-head {
      padding: 3px var(--st-space-2);
      font-size: var(--st-font-size-small);
    }
    kbd {
      color: var(--st-color-fg-muted);
      font: inherit;
      font-size: var(--st-font-size-small);
    }
  `,
})
export class ModListPage implements AfterViewInit {
  readonly themes = inject(Themes);
  private readonly backend = inject(Backend);
  private readonly dialogs = inject(Dialogs);
  private readonly trpcClient = inject(Trpc).client;
  private readonly destroyRef = inject(DestroyRef);
  readonly ws = inject(Workspace);
  readonly installer = inject(Installer);
  readonly updater = inject(ModUpdates);
  private readonly nexus = inject(Nexus);
  readonly F = ModFlag;
  readonly chips = CHIPS;
  readonly prefs = inject(Prefs);
  readonly shortcuts = inject(Shortcuts);
  /** Column layout in effect (saved order, visibility, widths). */
  readonly columnPrefs = computed(() => this.prefs.columns(MOD_COLUMN_DEFAULTS));
  /** Visible columns in their order (the header). */
  readonly columnsShown = computed(() => {
    const byId = new Map(MOD_COLUMNS.map((c) => [c.id, c]));
    return this.columnPrefs()
      .filter((p) => p.visible || byId.get(p.id)?.fixed)
      .map((p) => byId.get(p.id)!)
      .filter(Boolean);
  });
  private resized = false;
  /** Live width while a column edge is dragged. */
  private readonly resizing = signal<{ id: string; width: number } | null>(null);
  /** CSS variables of the layout: grid template, order and display of every cell. */
  readonly columnVars = computed(() => {
    const byId = new Map(MOD_COLUMNS.map((c) => [c.id, c]));
    const live = this.resizing();
    const vars: string[] = [];
    const tracks: string[] = [];
    let min = 0;
    let order = 0;
    for (const p of this.columnPrefs()) {
      const c = byId.get(p.id);
      if (!c) continue;
      const shown = p.visible || c.fixed;
      const width = live?.id === p.id ? live.width : (p.width ?? 80);
      vars.push(`--o-${p.id}: ${order++}`, `--d-${p.id}: ${shown ? c.display : 'none'}`);
      if (!shown) continue;
      tracks.push(p.id === 'name' ? `minmax(${width}px, 1fr)` : `${width}px`);
      min += width + 8;
    }
    // Never narrower than 980px: below that the list scrolls sideways (the Mod column
    // takes the extra room when columns are hidden).
    vars.push(`--mod-cols: ${tracks.join(' ')}`, `--mod-min-width: ${Math.max(min + 32, MOD_LIST_MIN_WIDTH)}px`);
    return vars.join('; ');
  });
  readonly columnMenu = signal<{ x: number; y: number } | null>(null);
  readonly categories = signal<CategoryRow[]>([]);
  readonly categoryFilter = signal<number | null>(null);
  /** Categories as an indented list for the filter dropdown. */
  readonly categoryOptions = computed(() => {
    const rows = this.categories();
    const ids = new Set(rows.map((r) => r.id));
    const out: { row: CategoryRow; prefix: string }[] = [];
    const walk = (parent: number, prefix: string, seen: Set<number>) => {
      for (const r of rows.filter((x) => (ids.has(x.parent) ? x.parent : 0) === parent).sort((a, b) => a.name.localeCompare(b.name))) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        out.push({ row: r, prefix });
        walk(r.id, prefix + '  ', seen);
      }
    };
    walk(0, '', new Set());
    return out;
  });
  get columns() {
    return this.columnsShown();
  }
  readonly indent = INDENT;
  readonly conflictClass = CONFLICT_CLASS;
  readonly conflictTitles = CONFLICT_TITLE;
  readonly title = separatorTitle;

  readonly session = input.required<OpenResult>();
  /** Fires once the first rows are in the DOM (used for measurements). */
  readonly firstRows = output<void>();

  private readonly list = viewChild.required(VirtualList);
  readonly count = signal(0);
  readonly rows = signal<(ModRow | undefined)[]>([]);
  readonly filter = signal('');
  readonly flags = signal(0);
  /** Quick filter popup, opened above its button (the filter bar is at the bottom). */
  readonly filterMenu = signal<{ x: number; bottom: number } | null>(null);
  readonly activeChips = computed(() => CHIPS.filter((c) => (this.flags() & c.flag) !== 0));
  readonly sort = signal<{ key: ModSortKey; desc: boolean }>({ key: 'priority', desc: false });
  /** Row shown in the details panel. */
  readonly selected = signal<ModRow | null>(null);
  /** Selected full-list indices. */
  readonly selection = signal<ReadonlySet<number>>(new Set());
  private anchor = 0;
  readonly pins = signal<ModRow[]>([]);
  /** MO2 Improved's pins for this profile, offered once. */
  readonly pinOffer = signal<string[]>([]);
  readonly focusCount = signal(0);
  readonly drag = signal<DragState | null>(null);
  readonly fileDrag = signal<FileDrag | null>(null);
  /** Drop position of files dragged in from the desktop. */
  readonly osDrop_ = signal<DropTarget | null>(null);
  readonly dropTarget = computed(() => this.drag()?.drop ?? this.fileDrag()?.drop ?? this.osDrop_());
  readonly downloadsOpen = signal(localStorage.getItem(DOWNLOADS_KEY) === '1');
  /** The downloads panel is loaded when first opened (keeps the start bundle small). */
  readonly downloadsPanel = signal<Type<unknown> | null>(null);
  private readonly downloadsActions: DownloadsActions = {
    closed: () => this.toggleDownloads(),
    install: (files) => void this.installFiles(files, null),
    dragStart: (d) => this.startFileDrag(d),
  };
  readonly downloadsInputs = computed(() => ({
    handle: this.session().handle,
    version: this.installer.downloadsSeq(),
    readOnly: this.readOnly(),
    actions: this.downloadsActions,
  }));
  /** A Nexus link queued a download: show it in the downloads panel. */
  private readonly revealDownloads = effect(() => {
    if (!this.nexus.revealDownloads()) return;
    untracked(() => {
      if (!this.downloadsOpen()) this.toggleDownloads();
      this.nexus.downloadsRevealed();
    });
  });
  private readonly loadDownloadsPanel = effect(() => {
    if (this.downloadsOpen() && !untracked(this.downloadsPanel))
      void import('../downloads/downloads-panel').then((m) => this.downloadsPanel.set(m.DownloadsPanel));
  });
  readonly menu = signal<MenuState | null>(null);
  readonly hover = signal<{ data: ModHover; x: number; y: number } | null>(null);
  readonly scrollLeft = signal(0);
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly otherProfiles = computed(() => this.session().profiles.filter((p) => p !== this.session().profile));
  readonly visibleLabel = computed(() => {
    const total = this.session().modCount;
    return this.count() === total ? `${total} entries` : `${this.count()} of ${total} entries`;
  });
  /** Drag and drop needs the MO2 order. */
  private readonly canDrag = computed(() => !this.readOnly() && this.sort().key === 'priority' && !this.sort().desc);

  private generation = 0;
  private readonly inflight = new Map<number, AbortController>();
  private lastRange: Range = { start: 0, end: 0 };
  private firstRowsSent = false;
  private client?: Client<BackendApi>;
  private hoverTimer?: ReturnType<typeof setTimeout>;
  private hoverSeq = 0;
  private autoScroll?: ReturnType<typeof setInterval>;

  constructor() {
    void this.backend.ready.then((c) => {
      this.client = c;
      // Collapsed separators hide rows: ask the backend for the visible count.
      void this.applyFilter(false);
      void this.loadPins();
      void this.installer.loadImportOffer();
      void this.installer.refreshReview();
    });
    // Filter requests from the dashboard, and fresh flags after an analysis.
    effect(() => {
      const req = this.ws.modFlagRequest();
      if (!req) return;
      untracked(() => {
        this.ws.modFlagRequest.set(null);
        this.flags.set(req.flags);
        void this.applyFilter();
      });
    });
    // Jump requests from other pages (e.g. the SKSE report).
    effect(() => {
      const req = this.ws.modFocus();
      if (!req) return;
      untracked(() => {
        this.ws.modFocus.set(null);
        void this.jumpToName(req.name);
      });
    });
    effect(() => {
      if (this.ws.analysis()) untracked(() => void this.applyFilter(false));
    });
    effect(() => {
      this.ws.editSeq();
      untracked(() => void this.loadCategories());
    });
    this.destroyRef.onDestroy(() => {
      clearTimeout(this.hoverTimer);
      clearInterval(this.autoScroll);
      window.removeEventListener('mousemove', this.onMove);
      window.removeEventListener('mouseup', this.onUp);
      window.removeEventListener('mousemove', this.onFileMove);
      window.removeEventListener('mouseup', this.onFileUp);
    });
  }

  ngAfterViewInit() {
    const el = this.list().scrollElement;
    const onScroll = () => {
      if (el.scrollLeft !== this.scrollLeft()) this.scrollLeft.set(el.scrollLeft);
      this.hoverEnd();
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    this.destroyRef.onDestroy(() => el.removeEventListener('scroll', onScroll));
  }

  // ----- loading ---------------------------------------------------------------------

  has(flags: number, flag: number): boolean {
    return (flags & flag) !== 0;
  }

  chipCount(flag: number): number {
    return flagCount(this.ws.analysis()?.flagCounts ?? [], flag);
  }

  openFilterMenu(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    this.filterMenu.set(this.filterMenu() ? null : { x: r.left, bottom: window.innerHeight - r.top + 4 });
  }

  clearFlags() {
    this.filterMenu.set(null);
    this.flags.set(0);
    void this.applyFilter();
  }

  toggleFlag(flag: number) {
    this.flags.update((f) => f ^ flag);
    void this.applyFilter();
  }

  private async api(): Promise<Client<BackendApi>> {
    return this.client ?? (await this.backend.ready);
  }

  private reset(count: number) {
    this.generation++;
    for (const ac of this.inflight.values()) ac.abort();
    this.inflight.clear();
    this.rows.set(new Array<ModRow | undefined>(count));
    this.count.set(count);
    this.list().resetRange();
    void this.load(this.lastRange.end > 0 ? this.lastRange : { start: 0, end: Math.min(count, 60) });
  }

  /** Header click: sort by the column, a second click reverses it (in the backend). */
  async sortBy(key: ModSortKey) {
    if (this.resized) return;
    this.sort.update((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: false }));
    const client = await this.api();
    const gen = ++this.generation;
    const { desc } = this.sort();
    const n = await client.setModSort(this.session().handle, key, desc);
    if (gen !== this.generation) return;
    this.lastRange = { start: 0, end: 0 };
    this.list().scrollToIndex(0);
    this.reset(n);
  }

  setFilter(text: string) {
    this.filter.set(text);
    void this.applyFilter();
  }

  /** Applies text and flags in the backend; `toTop` scrolls back to the first row. */
  private async applyFilter(toTop = true) {
    const client = await this.api();
    const gen = ++this.generation;
    const n = await client.setModFilter(this.session().handle, this.filter(), this.flags());
    if (gen !== this.generation) return;
    if (toTop) {
      this.lastRange = { start: 0, end: 0 };
      this.list().scrollToIndex(0);
    }
    this.reset(n);
  }

  async load(range: Range) {
    this.lastRange = range;
    const client = this.client;
    if (!client) return;
    const first = Math.floor(range.start / CHUNK);
    const last = Math.floor(Math.max(range.start, range.end - 1) / CHUNK);
    // Cancel chunks that scrolled far out of view.
    for (const [chunk, ac] of this.inflight) {
      if (chunk < first - 1 || chunk > last + 1) {
        ac.abort();
        this.inflight.delete(chunk);
      }
    }
    const gen = this.generation;
    const handle = this.session().handle;
    await Promise.all(
      Array.from({ length: last - first + 1 }, (_, k) => first + k)
        .filter((chunk) => !this.inflight.has(chunk) && this.rows()[chunk * CHUNK] === undefined && chunk * CHUNK < this.count())
        .map(async (chunk) => {
          const ac = new AbortController();
          this.inflight.set(chunk, ac);
          try {
            const rows = await client.modRows(handle, chunk * CHUNK, CHUNK, { signal: ac.signal });
            if (gen !== this.generation) return;
            this.rows.update((all) => {
              const next = all.slice();
              rows.forEach((r, k) => (next[chunk * CHUNK + k] = r));
              return next;
            });
            // Keep the details row current (its counts change with edits).
            const sel = this.selected();
            const fresh = sel && rows.find((r) => r.name === sel.name);
            if (fresh) this.selected.set(fresh);
          } catch (e) {
            if ((e as Error).name !== 'AbortError') throw e;
          } finally {
            if (this.inflight.get(chunk) === ac) this.inflight.delete(chunk);
          }
        }),
    );
    if (!this.firstRowsSent && this.rows()[range.start] !== undefined) {
      this.firstRowsSent = true;
      requestAnimationFrame(() => requestAnimationFrame(() => this.firstRows.emit()));
    }
  }

  /** Resolves when the rows of the current range are loaded (for measurements). */
  async scrollToEndAndWait(): Promise<void> {
    this.list().scrollToIndex(this.count());
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => requestAnimationFrame(r));
      if (this.rows()[this.count() - 1] !== undefined) return;
    }
    throw new Error('rows at the end were not loaded');
  }

  private async loadPins() {
    const api = await this.api();
    const handle = this.session().handle;
    this.pins.set(await api.pinnedRows(handle));
    this.pinOffer.set(await api.mo2ImprovedPins(handle));
  }

  async answerPinOffer(accept: boolean) {
    this.pinOffer.set([]);
    this.pins.set(await (await this.api()).importMo2ImprovedPins(this.session().handle, accept));
  }

  async editIgnoredConflicts() {
    const api = await this.api();
    const patterns = await api.ignoredConflicts(this.session().handle);
    const next = await this.dialogs.open<string[]>(IgnoredConflictsDialog, { patterns });
    if (next) await this.edited((c, h) => c.setIgnoredConflicts(h, next), false);
  }

  conflictTitle(row: ModRow): string {
    const parts: string[] = [];
    if (row.winning) parts.push(`Wins ${row.winning} conflicting file(s)`);
    if (row.losing) parts.push(`Loses ${row.losing} file(s)`);
    return parts.join('\n');
  }

  /** After notes or tags changed: the backend re-applies the filter. */
  async afterAnnotationChange() {
    const n = await (await this.api()).setModFilter(this.session().handle, this.filter(), this.flags());
    this.reset(n);
    void this.ws.refreshCounts();
  }

  // ----- editing ---------------------------------------------------------------------

  /**
   * Runs an edit, then reloads rows, pins and counts. Edits that change the order
   * (`reorders`) invalidate the selection, because it holds full-list indices; `select`
   * gives the new indices if they are known.
   */
  private async edited(
    f: (c: Client<BackendApi>, h: number) => Promise<EditResult | number | undefined | void>,
    reorders = false,
    select?: number[],
  ) {
    const client = await this.api();
    const h = this.session().handle;
    const r = await this.ws.edit(() => f(client, h));
    if (r === undefined && this.ws.editError()) return;
    if (reorders) this.selection.set(new Set(select ?? []));
    if (typeof r === 'object' && r) {
      this.ws.afterEdit(r);
      this.reset(r.count);
    } else if (typeof r === 'number') {
      this.reset(r);
    }
    void this.loadPins();
  }

  // ----- tools (PLAN Phase 7) ----------------------------------------------------------

  /** Opens the mod's plugins in xEdit (optionally with the plugins conflicting with them). */
  async openInXedit(row: ModRow, withConflicts: boolean) {
    const plugins = (await (await this.api()).modHover(this.session().handle, row.index)).plugins.map((p) => p.name);
    if (!plugins.length) {
      this.ws.editError.set(`${row.name} has no plugins`);
      return;
    }
    await this.ws.runTool({ tool: 'xedit', action: 'open', params: { plugins, withConflicts } });
  }

  async packBsa(row: ModRow) {
    if (
      !confirm(
        `Pack the loose files of ${row.name} into BSA archives?\n\nThe loose files are kept in the run's backup; the Tools page can revert it.`,
      )
    )
      return;
    await this.ws.runTool({ tool: 'autobsa', action: 'pack', params: { mod: row.name } });
  }

  /** Moving needs the MO2 order (like drag and drop). */
  canMove(): boolean {
    return this.canDrag();
  }

  /** Context menu "Move to…": into a separator or group, before a priority, or to the end. */
  async moveTo(indices: number[]) {
    const rows = indices.map((i) => this.rowByIndex(i));
    const first = rows[0];
    const label = indices.length === 1 && first ? (first.separator ? separatorTitle(first.name) : first.name) : `${indices.length} entries`;
    const dest = await this.dialogs.open<MoveTarget>(MoveDialog, {
      handle: this.session().handle,
      label,
      modCount: this.session().modCount,
      exclude: indices,
    });
    if (!dest) return;
    const names = rows.map((r) => r?.name).filter((n): n is string => !!n);
    await this.edited((c, h) => c.moveMods(h, indices, dest.target, dest.into), true);
    await this.reselect(names);
    // Show where they went (jumpTo selects one row: keep the whole selection).
    const moved = [...this.selection()].sort((a, b) => a - b);
    if (moved.length) {
      await this.jumpTo(moved[0]!);
      this.selection.set(new Set(moved));
    }
  }

  /** Selects mods by name again after their indices changed (names are unique). */
  private async reselect(names: string[]) {
    if (!names.length || names.length > 200) return;
    const client = await this.api();
    const h = this.session().handle;
    const found = await Promise.all(names.map(async (n) => (await client.jumpCandidates(h, n, 300)).find((r) => r.name === n)?.index));
    this.selection.set(new Set(found.filter((i): i is number => i !== undefined)));
  }

  setEnabled(indices: number[], enabled: boolean) {
    return this.edited((c, h) => c.setModsEnabled(h, indices, enabled));
  }

  toggleEnabled(row: ModRow) {
    if (this.readOnly()) return;
    const indices = this.selection().has(row.index) && this.selection().size > 1 ? [...this.selection()] : [row.index];
    const enable = row.separator ? row.blockEnabled < row.blockMods : row.state !== 'Enabled';
    return this.setEnabled(indices, enable);
  }

  toggleCollapse(row: ModRow) {
    return this.edited(async (c, h) => c.setCollapsed(h, [row.index], !row.collapsed));
  }

  collapseAll(collapsed: boolean) {
    return this.edited(async (c, h) => c.setAllCollapsed(h, collapsed));
  }

  async togglePin(row: ModRow) {
    const client = await this.api();
    this.pins.set(await client.setPinned(this.session().handle, [row.index], !row.pinned));
    const n = await client.setModFilter(this.session().handle, this.filter(), this.flags());
    this.reset(n);
  }

  async focusOn(indices: number[]) {
    const n = await (await this.api()).setFocus(this.session().handle, indices);
    this.focusCount.set(indices.length);
    this.lastRange = { start: 0, end: 0 };
    this.list().scrollToIndex(0);
    this.reset(n);
  }

  endFocus() {
    return this.focusOn([]);
  }

  async newSeparator(m: MenuState, withMembers: boolean, group: boolean) {
    const name = await this.dialogs.prompt({
      title: group ? 'New mod group' : 'New separator',
      label: group ? 'A group behaves like one mod: its members move and toggle together.' : 'Title of the separator',
      ok: 'Create',
      validate: validateModName,
    });
    if (!name) return;
    const members = withMembers ? [...m.indices].sort((a, b) => a - b) : [];
    const before = members[0] ?? m.row.index;
    await this.edited((c, h) => c.createSeparator(h, name, before, members, group), true);
  }

  setGroup(row: ModRow, group: boolean) {
    return this.edited((c, h) => c.setGroup(h, row.index, group));
  }

  setDepth(row: ModRow, depth: number) {
    return this.edited((c, h) => c.setSeparatorDepth(h, row.index, Math.max(0, depth)));
  }

  async rename(row: ModRow) {
    const name = await this.dialogs.prompt({
      title: row.separator ? 'Rename separator' : 'Rename mod',
      label: row.separator ? undefined : 'Renames the mod folder and updates every profile.',
      value: row.separator ? separatorTitle(row.name) : row.name,
      ok: 'Rename',
      validate: validateModName,
    });
    if (!name || name === (row.separator ? separatorTitle(row.name) : row.name)) return;
    await this.edited((c, h) => c.renameMod(h, row.index, name), true);
  }

  /** Names of the managed mods among the rows (no separators, no unmanaged entries). */
  private placeable(indices: number[]): string[] {
    return indices
      .map((i) => this.rowByIndex(i))
      .filter((r): r is ModRow => !!r && !r.separator && r.state !== 'Unmanaged')
      .map((r) => r.name);
  }

  /** Lets Claude Code sort the selected mods into the list (one change set). */
  claudePlace(indices: number[]) {
    const names = this.placeable(indices);
    if (names.length) void this.ws.runInTerminal('/place-new-mods ' + names.map((n) => `"${n}"`).join(' '));
  }

  async remove(indices: number[]) {
    await this.removeMods(indices);
    void this.installer.refreshReview();
  }

  private async removeMods(indices: number[]) {
    const rows = indices.map((i) => this.rowByIndex(i)).filter((r): r is ModRow => !!r);
    const what =
      rows.length === 1 && rows[0] ? `"${rows[0].separator ? separatorTitle(rows[0].name) : rows[0].name}"` : `${indices.length} entries`;
    if (
      !confirm(`Remove ${what}?\n\nThe folders move to the instance's trash (.striptease/trash/mods) and the entries leave every profile.`)
    )
      return;
    this.selection.set(new Set());
    if (this.selected() && indices.includes(this.selected()!.index)) this.selected.set(null);
    await this.edited((c, h) => c.removeMods(h, indices), true);
  }

  async orderFrom(profile: string) {
    this.menu.set(null);
    if (!confirm(`Take the mod order of "${profile}"?\n\nWhich mods are enabled stays as it is. A backup of modlist.txt is kept.`)) return;
    await this.edited((c, h) => c.orderFromProfile(h, profile), true);
  }

  async importLayout() {
    const items = await (await this.api()).layoutImportPreview(this.session().handle);
    const ok = await this.dialogs.open<boolean>(LayoutImportDialog, { items });
    if (ok) await this.edited((c, h) => c.layoutImportApply(h), true);
  }

  reloadFromDisk() {
    return this.edited((c, h) => c.refreshSession(h), true);
  }

  // ----- jump to mod -----------------------------------------------------------------

  async openJump() {
    const index = await this.dialogs.open<number>(JumpDialog, { handle: this.session().handle });
    if (index !== undefined) await this.jumpTo(index);
  }

  private async jumpToName(name: string) {
    const client = await this.api();
    const rows = await client.jumpCandidates(this.session().handle, name, 50);
    const row = rows.find((r) => r.name === name);
    if (row) await this.jumpTo(row.index);
  }

  /** Scrolls to a mod (expanding its separators; a filter that hides it is cleared). */
  async jumpTo(index: number) {
    const client = await this.api();
    const h = this.session().handle;
    let pos = await client.revealMod(h, index);
    if (pos === null) {
      if (this.focusCount()) {
        await client.setFocus(h, []);
        this.focusCount.set(0);
      }
      this.filter.set('');
      this.flags.set(0);
      await client.setModFilter(h, '', 0);
      pos = await client.revealMod(h, index);
    }
    const n = await client.setModFilter(h, this.filter(), this.flags());
    const target = pos ?? 0;
    const visible = Math.max(10, Math.floor(this.list().scrollElement.clientHeight / this.themes.rowHeight()));
    this.lastRange = { start: Math.max(0, target - 5), end: Math.min(n, target + visible) };
    this.reset(n);
    this.list().scrollToIndex(Math.max(0, target - Math.floor(visible / 3)));
    this.selection.set(new Set([index]));
    this.anchor = target;
  }

  // ----- selection, drag and drop ----------------------------------------------------

  isSelected(index: number): boolean {
    return this.selection().has(index);
  }

  private rowByIndex(index: number): ModRow | undefined {
    return this.rows().find((r) => r?.index === index) ?? this.pins().find((r) => r.index === index);
  }

  /** Full-list indices of the visible rows `a..=b` (fetched if not cached). */
  private async indicesBetween(a: number, b: number): Promise<number[]> {
    const [lo, hi] = a < b ? [a, b] : [b, a];
    const cached = this.rows().slice(lo, hi + 1);
    if (cached.every((r) => r)) return cached.map((r) => r!.index);
    const rows = await (await this.api()).modRows(this.session().handle, lo, hi - lo + 1);
    return rows.map((r) => r.index);
  }

  down(e: MouseEvent, row: ModRow, pos: number) {
    if (e.button === 1) {
      e.preventDefault(); // no autoscroll; auxclick pins
      return;
    }
    if (e.button !== 0) return;
    this.hoverEnd();
    const sel = this.selection();
    if (e.shiftKey) {
      e.preventDefault();
      void this.indicesBetween(this.anchor, pos).then((ix) => this.selection.set(new Set(e.ctrlKey ? [...sel, ...ix] : ix)));
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(sel);
      if (next.has(row.index)) next.delete(row.index);
      else next.add(row.index);
      this.selection.set(next);
      this.anchor = pos;
      return;
    }
    // Plain click: a row of a multi-selection keeps the selection for dragging.
    const keep = sel.has(row.index) && sel.size > 1;
    if (!keep) this.selection.set(new Set([row.index]));
    this.anchor = pos;
    const indices = keep ? [...sel].sort((a, b) => a - b) : [row.index];
    this.drag.set({
      startX: e.clientX,
      startY: e.clientY,
      pos,
      row,
      active: false,
      indices,
      separators: indices.some((i) => (i === row.index ? row.separator : this.rowByIndex(i)?.separator)),
      drop: null,
      x: e.clientX,
      y: e.clientY,
    });
    window.addEventListener('mousemove', this.onMove);
    window.addEventListener('mouseup', this.onUp);
  }

  private readonly onMove = (e: MouseEvent) => {
    const d = this.drag();
    if (!d) return;
    if (!d.active) {
      if (Math.abs(e.clientX - d.startX) + Math.abs(e.clientY - d.startY) < 5 || !this.canDrag()) return;
      d.active = true;
      this.startAutoScroll();
    }
    this.drag.set({ ...d, x: e.clientX, y: e.clientY, drop: this.dropAt(e.clientX, e.clientY, e.altKey, d) });
  };

  private readonly onUp = (e: MouseEvent) => {
    window.removeEventListener('mousemove', this.onMove);
    window.removeEventListener('mouseup', this.onUp);
    clearInterval(this.autoScroll);
    const d = this.drag();
    this.drag.set(null);
    if (!d) return;
    if (!d.active) {
      // A click: the clicked row alone, and its details for mods.
      this.selection.set(new Set([d.row.index]));
      if (!d.row.separator) this.selected.set(d.row);
      return;
    }
    const drop = this.dropAt(e.clientX, e.clientY, e.altKey, d);
    if (!drop) return;
    const names = d.indices.map((i) => (i === d.row.index ? d.row.name : this.rowByIndex(i)?.name)).filter((n): n is string => !!n);
    void this.edited((c, h) => c.moveMods(h, d.indices, drop.target, drop.into, drop.depth), true).then(() => this.reselect(names));
  };

  /** Scrolls while the pointer is near the top or bottom edge during a drag. */
  private startAutoScroll() {
    clearInterval(this.autoScroll);
    this.autoScroll = setInterval(() => {
      const d = this.drag() ?? this.fileDrag();
      if (!d?.active) return;
      const el = this.list().scrollElement;
      const r = el.getBoundingClientRect();
      const edge = 32;
      let dy = 0;
      if (d.y < r.top + edge) dy = -Math.ceil((r.top + edge - d.y) / 2);
      else if (d.y > r.bottom - edge) dy = Math.ceil((d.y - (r.bottom - edge)) / 2);
      if (dy) {
        el.scrollTop += dy;
        const drag = this.drag();
        const files = this.fileDrag();
        if (drag) this.drag.set({ ...drag, drop: this.dropAt(drag.x, drag.y, false, drag) });
        else if (files) this.fileDrag.set({ ...files, drop: this.dropAt(files.x, files.y, false, NO_ENTRIES) });
      }
    }, 30);
  }

  /**
   * Drop position under the pointer. Upper half of a row: before it; lower half: after
   * it; middle half of a separator row: into its block. With Alt, a dragged separator
   * changes its level by the sideways pointer movement.
   */
  private dropAt(
    x: number,
    y: number,
    alt: boolean,
    d: { indices: number[]; separators: boolean; startX: number; row?: ModRow },
  ): DropTarget | null {
    const el = this.list().scrollElement;
    const r = el.getBoundingClientRect();
    if (y < r.top - 8 || y > r.bottom + 8) return null;
    const h = this.themes.rowHeight();
    const offset = Math.max(0, y - r.top + el.scrollTop);
    const n = this.count();
    const pos = Math.min(n, Math.floor(offset / h));
    const frac = (offset - pos * h) / h;
    const toView = (p: number) => p * h - el.scrollTop;
    // Alt: one level per indent step the pointer moved sideways since the drag started.
    const depth = alt && d.separators ? Math.max(0, Math.min(8, (d.row?.level ?? 0) + Math.round((x - d.startX) / INDENT))) : undefined;
    const row = this.rows()[pos];
    if (pos >= n || !row) {
      const total = this.session().modCount;
      return { target: total, line: toView(n), depth };
    }
    if (row.separator && frac > 0.25 && frac < 0.75 && !d.indices.includes(row.index)) {
      return { target: row.index, into: row.index, line: toView(pos), intoPos: pos, depth };
    }
    if (frac < 0.5) return { target: row.index, line: toView(pos), depth };
    // After this row: before the next visible one (behind a collapsed block), or right
    // behind it in a filtered list.
    const next = this.rows()[pos + 1];
    const unfiltered = !this.filter() && !this.flags() && !this.focusCount();
    const target = next && unfiltered ? next.index : pos + 1 >= n ? this.session().modCount : row.index + 1;
    return { target, line: toView(pos + 1), depth };
  }

  // ----- installing ------------------------------------------------------------------

  toggleDownloads() {
    this.downloadsOpen.update((o) => !o);
    localStorage.setItem(DOWNLOADS_KEY, this.downloadsOpen() ? '1' : '0');
  }

  importSources(by: Partial<Record<string, number>>): string {
    const names: Record<string, string> = {
      fomodPlus: 'FOMOD Plus',
      mo2Improved: 'MO2 Improved',
      rememberChoices: 'Remember Installation Choices',
    };
    return Object.entries(by)
      .map(([k, n]) => `${names[k] ?? k}: ${n}`)
      .join(', ');
  }

  async answerImport(accept: boolean) {
    await this.installer.answerImport(accept);
    if (accept) await this.afterAnnotationChange();
  }

  async openReview() {
    const handle = this.session().handle;
    const entry = await this.dialogs.open<ReviewEntry>(FomodReviewDialog, {
      entries: this.installer.review(),
      dismiss: async (e: ReviewEntry) => {
        (await this.api()).fomodReviewDismiss(
          handle,
          e.mod,
          e.items.map((i) => i.key),
        );
        this.installer.review.update((l) => l.filter((x) => x.mod !== e.mod));
      },
    });
    if (entry) await this.reinstall({ index: entry.index, name: entry.mod });
  }

  /** Installs archives (downloads or dropped files) at a drop position or the end. */
  async installFiles(files: string[], drop: DropTarget | null) {
    if (this.readOnly() || !files.length) return;
    const place: Placement = drop ? { target: drop.target, into: drop.into } : {};
    const r = await this.installer.install(files, place);
    if (!r) return;
    this.reset(r.edit.count);
    void this.loadPins();
    if (r.index !== null && r.index !== undefined) await this.jumpTo(r.index);
  }

  /** Queues the mods' installed Nexus files again (Premium; free: waits for the website). */
  async redownload(indices: number[]) {
    const api = await this.api();
    const r = await this.ws.edit(() => api.redownload(this.session().handle, indices));
    if (!r) return;
    const notes: string[] = [];
    if (r.queued.length) notes.push(`${r.queued.length} file(s) queued in the downloads panel.`);
    if (!r.premium && r.queued.length) notes.push('Free account: click "Mod Manager Download" on each file page (Queue tab).');
    for (const k of r.skipped) notes.push(`${k.mod}: ${k.reason}`);
    if (notes.length) this.ws.editError.set(notes.join(' '));
    if (r.queued.length && !this.downloadsOpen()) this.toggleDownloads();
  }

  /** How many of the mods have an update (0: none). */
  updatable(indices: number[]): number {
    return indices.filter((i) => this.rowByIndex(i)?.updateAvailable).length;
  }

  /**
   * Updates the mods from the context menu to their best candidate file. Progress shows
   * here; when something needs attention (installer choices, no matching file, failure),
   * the Updates page lists the results.
   */
  async updateMods(indices: number[]) {
    const want = indices.filter((i) => this.rowByIndex(i)?.updateAvailable);
    if (!want.length) return;
    const names = want.map((i) => this.rowByIndex(i)?.name ?? '');
    this.installer.busy.set(want.length === 1 ? `Updating ${names[0]}…` : `Updating ${want.length} mods…`);
    let r: Awaited<ReturnType<ModUpdates['updateIndices']>> | undefined;
    try {
      r = await this.ws.edit(() => this.updater.updateIndices(this.session().handle, want));
    } finally {
      this.installer.busy.set('');
    }
    if (!r) return;
    const problems = this.updater.error() || r.results.some((u) => u.skipped || u.needsChoices);
    if (r.notUpdatable.length)
      this.ws.editError.set(`No file on Nexus matches the installed one, update by hand on the Updates page: ${r.notUpdatable.join(', ')}`);
    if (problems) this.ws.page.set('updates');
  }

  async openNexus(modId: number) {
    await this.trpcClient.openExternal.mutate(`https://www.nexusmods.com/skyrimspecialedition/mods/${modId}`);
  }

  async reinstall(row: Pick<ModRow, 'index' | 'name'>) {
    const r = await this.installer.reinstall(row);
    if (!r) return;
    this.reset(r.edit.count);
    if (r.index !== null && r.index !== undefined) await this.jumpTo(r.index);
  }

  async reconstruct(indices: number[]) {
    const api = await this.api();
    this.installer.busy.set(`Reconstructing FOMOD choices of ${indices.length} mod(s) from the downloads…`);
    try {
      const res = await this.ws.edit(() => api.fomodReconstruct(this.session().handle, indices, true));
      if (!res) return;
      await this.dialogs.open(ReconstructResultDialog, res);
      await this.afterAnnotationChange();
      void this.installer.refreshReview();
    } finally {
      this.installer.busy.set('');
    }
  }

  async setFomodMarker(indices: number[], on: boolean) {
    const n = await this.ws.edit(async () => (await this.api()).setFomodMarker(this.session().handle, indices, on));
    if (typeof n === 'number') {
      this.reset(n);
      void this.ws.refreshCounts();
    }
  }

  /** A drag from the downloads panel. */
  startFileDrag(d: DownloadDrag) {
    this.fileDrag.set({
      files: d.files,
      startX: d.event.clientX,
      startY: d.event.clientY,
      active: false,
      drop: null,
      x: d.event.clientX,
      y: d.event.clientY,
    });
    window.addEventListener('mousemove', this.onFileMove);
    window.addEventListener('mouseup', this.onFileUp);
  }

  private readonly onFileMove = (e: MouseEvent) => {
    const d = this.fileDrag();
    if (!d) return;
    if (!d.active) {
      if (Math.abs(e.clientX - d.startX) + Math.abs(e.clientY - d.startY) < 5 || this.readOnly()) return;
      d.active = true;
      this.startAutoScroll();
    }
    this.fileDrag.set({ ...d, x: e.clientX, y: e.clientY, drop: this.dropOnList(e.clientX, e.clientY) });
  };

  private readonly onFileUp = (e: MouseEvent) => {
    window.removeEventListener('mousemove', this.onFileMove);
    window.removeEventListener('mouseup', this.onFileUp);
    clearInterval(this.autoScroll);
    const d = this.fileDrag();
    this.fileDrag.set(null);
    if (!d?.active) return;
    const drop = this.dropOnList(e.clientX, e.clientY);
    if (drop) void this.installFiles(d.files, drop);
  };

  /** Drop position for installs: only over the list, and only in MO2 order. */
  private dropOnList(x: number, y: number): DropTarget | null {
    const r = this.list().scrollElement.getBoundingClientRect();
    if (x < r.left || x > r.right || !this.canDrag()) return null;
    return this.dropAt(x, y, false, NO_ENTRIES);
  }

  osDragOver(e: DragEvent) {
    if (!e.dataTransfer?.types.includes('Files') || this.readOnly()) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    this.osDrop_.set(this.dropOnList(e.clientX, e.clientY));
  }

  osDragLeave(e: DragEvent) {
    const to = e.relatedTarget as Node | null;
    if (!to || !(e.currentTarget as HTMLElement).contains(to)) this.osDrop_.set(null);
  }

  osDrop(e: DragEvent) {
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    const drop = this.dropOnList(e.clientX, e.clientY);
    this.osDrop_.set(null);
    const paths = [...e.dataTransfer.files].map(droppedPath).filter((p): p is string => !!p && ARCHIVE.test(p));
    if (!paths.length) {
      this.ws.editError.set('Only .7z, .zip and .rar archives can be installed.');
      return;
    }
    void this.installFiles(paths, drop);
  }

  dropIndent(d: DropTarget): number {
    const row = this.rows()[Math.round((d.line + this.list().scrollElement.scrollTop) / this.themes.rowHeight())];
    const level = d.depth ?? row?.level ?? 0;
    return 80 + level * INDENT - this.scrollLeft();
  }

  aux(e: MouseEvent, row: ModRow) {
    if (e.button === 1) {
      e.preventDefault();
      void this.togglePin(row);
    }
  }

  // ----- context menu ----------------------------------------------------------------

  /** The entries of the context menu for the clicked row (layout from the settings). */
  menuEntries(m: MenuState): MenuEntry[] {
    const n = m.indices.length;
    const many = n > 1 ? ` (${n})` : '';
    const ro = this.readOnly();
    const row = m.row;
    const mod = !row.separator && row.state !== 'Unmanaged';
    const u = this.updatable(m.indices);
    const k = (id: string) => this.shortcuts.key(id);
    const e = (id: string, label: string, run: () => unknown, opts: Partial<MenuEntry> = {}): MenuEntry => ({
      id,
      label,
      group: MOD_MENU.entries.find((x) => x.id === id)?.group,
      run: () => void run(),
      ...opts,
    });
    return [
      e('enable', `Enable${many}`, () => this.setEnabled(m.indices, true), { disabled: ro }),
      e('disable', `Disable${many}`, () => this.setEnabled(m.indices, false), { disabled: ro }),
      e('info', 'Information…', () => this.openInfo(row), { kbd: k('info'), hidden: row.separator || n !== 1 }),
      e('categories', `Categories…${many}`, () => this.openCategories(m.indices), { disabled: ro, hidden: !mod && n === 1 }),
      e('move', 'Move to…', () => this.moveTo(m.indices), { disabled: ro || !this.canMove(), kbd: 'separator, group, priority' }),
      e('claudePlace', `Sort in with Claude${many}`, () => this.claudePlace(m.indices), {
        claude: true,
        disabled: ro || this.ws.cli()?.found === false,
        hidden: !this.placeable(m.indices).length,
        title:
          'Opens the terminal: Claude Code proposes the separator and priority for these mods (by their file conflicts) as a change set (/place-new-mods). You approve it on the Changes page.',
      }),
      e('pin', row.pinned ? 'Unpin' : 'Pin', () => this.togglePin(row), { kbd: k('pin') }),
      e('focus', 'Focus on selection', () => this.focusOn(m.indices), { kbd: k('focus') }),
      e('sepAbove', 'New separator above…', () => this.newSeparator(m, false, false), { disabled: ro }),
      e('sepAround', 'New separator around selection…', () => this.newSeparator(m, true, false), { disabled: ro }),
      e('group', 'New group from selection…', () => this.newSeparator(m, true, true), { disabled: ro, kbd: k('group') }),
      e('groupToggle', row.group ? 'Turn into separator' : 'Turn into mod group', () => this.setGroup(row, !row.group), {
        disabled: ro,
        hidden: !row.separator,
      }),
      e('indent', 'Indent (nest)', () => this.setDepth(row, row.level + 1), { disabled: ro, hidden: !row.separator }),
      e('outdent', 'Outdent', () => this.setDepth(row, row.level - 1), { disabled: ro || row.level === 0, hidden: !row.separator }),
      e('rename', 'Rename…', () => this.rename(row), { disabled: ro || n !== 1, kbd: k('rename') }),
      e('reinstall', 'Reinstall…', () => this.reinstall(row), { disabled: ro || n !== 1, hidden: !mod }),
      e('update', `Update${u > 1 ? ` (${u})` : n === 1 ? ` to ${row.newestVersion}` : ''}`, () => this.updateMods(m.indices), {
        disabled: ro || this.updater.busy(),
        hidden: !mod || !u,
        title: 'Download the newest file from Nexus and replace the mod (undoable)',
      }),
      e('redownload', `Download again${many}`, () => this.redownload(m.indices), {
        hidden: !mod || !row.nexusId,
        title: 'Download the installed Nexus files again (Nexus Premium)',
      }),
      e('nexus', 'Open on Nexus', () => row.nexusId && this.openNexus(row.nexusId), { hidden: !mod || !row.nexusId || n !== 1 }),
      e('reconstruct', `Reconstruct FOMOD choices${many}`, () => this.reconstruct(m.indices), {
        disabled: ro,
        hidden: !mod,
        title: 'Work out the FOMOD choices from the download and the installed files',
      }),
      e(
        'fomodMark',
        `${this.has(row.flags, ModFlag.Fomod) ? 'Remove FOMOD mark and choices' : 'Mark as FOMOD install'}${many}`,
        () => this.setFomodMarker(m.indices, !this.has(row.flags, ModFlag.Fomod)),
        { disabled: ro, hidden: !mod },
      ),
      e('xedit', 'Open plugins in xEdit', () => this.openInXedit(row, false), { hidden: row.separator || n !== 1 }),
      e('xeditConflicts', '…with conflicting plugins', () => this.openInXedit(row, true), { hidden: row.separator || n !== 1 }),
      e('bsa', 'Pack into BSA…', () => this.packBsa(row), {
        disabled: ro,
        hidden: row.separator || n !== 1,
        title: "Pack the mod's loose files into BSAs named after its plugin (revertible on the Tools page)",
      }),
      e('remove', `Remove${many}…`, () => this.remove(m.indices), { disabled: ro, danger: true, kbd: k('remove') }),
      e('collapseAll', 'Collapse all', () => this.collapseAll(true)),
      e('expandAll', 'Expand all', () => this.collapseAll(false)),
      {
        id: 'orderFrom',
        label: 'Take the order of profile',
        group: 'list',
        disabled: ro,
        children: this.otherProfiles().map((p) => ({ id: `profile:${p}`, label: p, run: () => void this.orderFrom(p) })),
      },
      e('importLayout', 'Import separator layout…', () => this.importLayout(), { disabled: ro }),
      e('ignored', 'Ignored conflicts…', () => this.editIgnoredConflicts()),
      e('reload', 'Reload from disk', () => this.reloadFromDisk()),
    ];
  }

  /** Header menu: show, hide and move columns. */
  openColumnMenu(e: MouseEvent) {
    e.preventDefault();
    this.columnMenu.set({ x: e.clientX, y: e.clientY });
  }

  columnEntries(): MenuEntry[] {
    const prefs = this.columnPrefs();
    const byId = new Map(MOD_COLUMNS.map((c) => [c.id, c]));
    const shown = prefs.filter((p) => !byId.get(p.id)?.fixed);
    const entries: MenuEntry[] = shown.map((p) => ({
      id: `show:${p.id}`,
      label: `${p.visible ? '✓' : '  '} ${byId.get(p.id)?.menuLabel ?? p.id}`,
      group: 'show',
      run: () => this.setColumn(p.id, { visible: !p.visible }),
    }));
    const move = (dir: -1 | 1): MenuEntry[] =>
      shown.map((p) => ({ id: `${dir}:${p.id}`, label: byId.get(p.id)?.menuLabel ?? p.id, run: () => this.moveColumn(p.id, dir) }));
    entries.push(
      { id: 'left', label: 'Move left', group: 'move', children: move(-1) },
      { id: 'right', label: 'Move right', group: 'move', children: move(1) },
      { id: 'reset', label: 'Reset columns', group: 'reset', run: () => this.prefs.update({ modColumns: undefined }) },
    );
    return entries;
  }

  private setColumn(id: string, patch: Partial<ColumnPref>) {
    this.prefs.update({ modColumns: this.columnPrefs().map((c) => (c.id === id ? { ...c, ...patch } : c)) });
  }

  private moveColumn(id: string, dir: -1 | 1) {
    const cols = this.columnPrefs();
    const fixed = new Set(MOD_COLUMNS.filter((c) => c.id === 'check').map((c) => c.id));
    const i = cols.findIndex((c) => c.id === id);
    let j = i + dir;
    // Skip hidden columns (moving past them would look like nothing happened).
    while (j > 0 && j < cols.length - 1 && !cols[j]!.visible) j += dir;
    if (i < 0 || j < 0 || j >= cols.length || fixed.has(cols[j]!.id)) return;
    const next = cols.slice();
    [next[i], next[j]] = [next[j]!, next[i]!];
    this.prefs.update({ modColumns: next });
  }

  /** Drags the right edge of a header cell. */
  resizeStart(e: MouseEvent, id: string) {
    e.preventDefault();
    e.stopPropagation();
    const start = e.clientX;
    const width = this.columnPrefs().find((c) => c.id === id)?.width ?? 80;
    const move = (ev: MouseEvent) => this.resizing.set({ id, width: Math.max(28, Math.round(width + ev.clientX - start)) });
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      const r = this.resizing();
      this.resizing.set(null);
      if (r) this.setColumn(id, { width: r.width });
      // The mouseup ends on the header button: do not sort.
      this.resized = true;
      setTimeout(() => (this.resized = false));
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  }

  // ----- categories and mod information (PLAN Phase 8) --------------------------------

  private async loadCategories() {
    try {
      this.categories.set(await (await this.api()).categoriesList(this.session().handle));
    } catch {
      this.categories.set([]);
    }
  }

  async setCategory(value: string) {
    const id = value === '' ? null : Number(value);
    this.categoryFilter.set(id);
    const client = await this.api();
    const gen = ++this.generation;
    const n = await client.setCategoryFilter(this.session().handle, id);
    if (gen !== this.generation) return;
    this.lastRange = { start: 0, end: 0 };
    this.list().scrollToIndex(0);
    this.reset(n);
  }

  async openCategories(indices: number[]) {
    const rows = indices.map((i) => this.rowByIndex(i)).filter((r): r is ModRow => !!r && !r.separator && r.state !== 'Unmanaged');
    const client = await this.api();
    const h = this.session().handle;
    const current = rows.length === 1 ? await client.modCategories(h, rows[0]!.index) : [];
    const { CategoriesDialog } = await import('./categories-dialog');
    const changed = await this.dialogs.open<boolean, CategoriesData>(CategoriesDialog, {
      handle: h,
      indices: rows.map((r) => r.index),
      names: rows.map((r) => r.name),
      current,
    });
    if (changed) {
      void this.loadCategories();
      await this.applyFilter(false);
    }
  }

  /** The mod information in a large dialog. */
  async openInfo(row: ModRow, tab?: DetailsTab) {
    if (row.separator) return;
    const { ModInfoDialog } = await import('./mod-info-dialog');
    const r = await this.dialogs.open<ModInfoResult, ModInfoData>(ModInfoDialog, { handle: this.session().handle, row, tab });
    if (!r) return;
    if (r.action === 'annotated') await this.afterAnnotationChange();
    else if (r.action === 'reinstall') await this.reinstall({ index: r.index, name: row.name });
    else if (r.action === 'reconstruct') await this.reconstruct([r.index]);
    else if (r.action === 'categories') await this.openCategories([r.index]);
  }

  openMenu(e: MouseEvent, row: ModRow, pos: number) {
    e.preventDefault();
    this.hoverEnd();
    let sel = this.selection();
    if (!sel.has(row.index)) {
      sel = new Set([row.index]);
      this.selection.set(sel);
      this.anchor = pos;
    }
    this.menu.set({ x: e.clientX, y: e.clientY, row, indices: [...sel].sort((a, b) => a - b) });
  }

  // ----- hover card ------------------------------------------------------------------

  hoverStart(e: MouseEvent, row: ModRow) {
    if (this.drag() || this.menu()) return;
    clearTimeout(this.hoverTimer);
    const seq = ++this.hoverSeq;
    const x = Math.min(e.clientX + 16, window.innerWidth - 360);
    const y = Math.min(e.clientY + 14, window.innerHeight - 240);
    this.hoverTimer = setTimeout(async () => {
      try {
        const data = await (await this.api()).modHover(this.session().handle, row.index);
        if (seq === this.hoverSeq && !this.drag()) this.hover.set({ data, x, y });
      } catch {
        // mod vanished
      }
    }, 600);
  }

  hoverEnd() {
    this.hoverSeq++;
    clearTimeout(this.hoverTimer);
    if (this.hover()) this.hover.set(null);
  }

  // ----- keyboard and wheel ----------------------------------------------------------

  /** Shift + wheel scrolls horizontally (PLAN 4.10). */
  wheel(e: WheelEvent) {
    if (!e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    e.preventDefault();
    this.list().scrollElement.scrollLeft += e.deltaY;
  }

  @HostListener('document:keydown', ['$event'])
  key(e: KeyboardEvent) {
    if (document.querySelector('.cdk-overlay-container .st-dialog')) return;
    const sc = this.shortcuts;
    const sel = [...this.selection()].sort((a, b) => a - b);
    const first = sel[0] !== undefined ? this.rowByIndex(sel[0]) : undefined;
    if (sc.matches('group', e)) {
      e.preventDefault();
      if (first && sel.length && !this.readOnly()) void this.newSeparator({ x: 0, y: 0, row: first, indices: sel }, true, true);
    } else if (sc.matches('jump', e)) {
      e.preventDefault();
      void this.openJump();
    } else if (sc.matches('focus', e)) {
      e.preventDefault();
      void (this.focusCount() ? this.endFocus() : sel.length ? this.focusOn(sel) : undefined);
    } else if (sc.matches('info', e)) {
      e.preventDefault();
      const row = this.selected() ?? first;
      if (row) void this.openInfo(row);
    } else if (sc.matches('pin', e)) {
      e.preventDefault();
      if (first) void this.togglePin(first);
    } else if (e.key === 'Escape') {
      if (this.filterMenu()) this.filterMenu.set(null);
      else if (this.menu()) this.menu.set(null);
      else if (this.columnMenu()) this.columnMenu.set(null);
      else this.selection.set(new Set());
    } else if (!sel.length || this.readOnly()) {
      return;
    } else if (sc.matches('toggle', e)) {
      e.preventDefault();
      if (first) void this.setEnabled(sel, first.separator ? first.blockEnabled < first.blockMods : first.state !== 'Enabled');
    } else if (sc.matches('remove', e)) {
      e.preventDefault();
      void this.remove(sel);
    } else if (sc.matches('rename', e) && sel.length === 1) {
      e.preventDefault();
      if (first) void this.rename(first);
    }
  }
}
