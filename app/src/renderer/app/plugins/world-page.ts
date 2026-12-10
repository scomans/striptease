// World tab (PLAN Phase 9): a map of the exterior cells the active plugins touch, like
// Modmapper but for this profile only. Heat = mods per cell; the landscape view shows
// where mods replace the same terrain; a single mod can be lit up. The relief behind
// the heat is drawn from the landscape heights in the plugins themselves.
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import type { HeatCell, HeatWorld, Heatmap } from '../../../shared/backend-api';
import { Workspace } from '../shell/workspace';
import { CELL_PX, boundsOf, heatColour, reliefImage } from './world-relief';
import { WorldData, type WorldViewState } from './world-data';
import type { CellRect, TerrainLayer } from './world-terrain';

type Mode = 'mods' | 'land' | 'mod';
type Background = 'map' | 'relief' | 'none';

interface View {
  /** Screen pixels per cell. */
  scale: number;
  tx: number;
  ty: number;
}

/** A mod touching more than this share of a world's cells is generated output (LOD, occlusion), not a place. */
const GENERATED_SHARE = 0.2;
const MIN_SCALE = 2;
/** Zoom limit without a map; with one, the map's own sharpness is the limit. */
const MAX_SCALE = 90;
/** Even a coarse map can be zoomed this far, to read single cells. */
const MIN_MAX_SCALE = 12;
const LEGEND = [1, 2, 3, 5, 8, 13].map((v) => heatColour(v, 13));

@Component({
  selector: 'st-world-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-toolbar">
      <select class="st-select" [value]="worldId()" (change)="worldId.set($any($event.target).value)" aria-label="Worldspace">
        @for (w of worlds(); track w.id) {
          <option [value]="w.id" [selected]="w.id === worldId()">{{ w.name }} ({{ w.cells.length.toLocaleString() }} cells)</option>
        }
      </select>
      <select class="st-select" [value]="mode()" (change)="setMode($any($event.target).value)" aria-label="What the colour shows">
        <option value="mods">Mods per cell</option>
        <option value="land">Mods replacing the landscape</option>
        <option value="mod">One mod</option>
      </select>
      @if (mode() === 'mod') {
        <select class="st-select mod-select" [value]="modId()" (change)="modId.set(+$any($event.target).value)" aria-label="Mod">
          @for (m of worldMods(); track m.id) {
            <option [value]="m.id" [selected]="m.id === modId()">{{ m.name }}</option>
          }
        </select>
      }
      <select class="st-select" [value]="background()" (change)="background.set($any($event.target).value)" aria-label="Background">
        <option value="map">Map: the profile's terrain LOD</option>
        <option value="relief">Relief from the plugins</option>
        <option value="none">No background</option>
      </select>
      <label
        class="muted"
        [title]="'Mods that touch more than 20 % of the cells, such as LOD and occlusion output: ' + (generatedNames() || 'none here')"
        ><input type="checkbox" [checked]="hideGenerated()" (change)="hideGenerated.set($any($event.target).checked)" /> Hide generated
        output</label
      >
      <label class="muted"
        ><input type="checkbox" [checked]="includeBase()" (change)="includeBase.set($any($event.target).checked)" /> Count the base
        game</label
      >
    </div>
    @if (error()) {
      <div class="st-banner error msg">{{ error() }}</div>
    }
    <div class="body">
      <div class="map" #frame>
        <canvas
          #canvas
          (pointerdown)="down($event)"
          (pointermove)="move($event)"
          (pointerup)="up($event)"
          (pointerleave)="hover.set(null)"
          (wheel)="wheel($event)"
        ></canvas>
        @if (loading()) {
          <div class="overlay muted">Reading the plugins… (the first time takes a while)</div>
        } @else if (!worlds().length) {
          <div class="overlay muted">No active plugin has exterior cells.</div>
        }
        <div class="controls st-card">
          <button class="st-button ghost" title="Zoom to the cells with heat" (click)="fit()">Fit</button>
          <button class="st-button ghost" title="Read the plugins again" [disabled]="loading()" (click)="load(true)">Refresh</button>
        </div>
        <div class="hover st-card muted" [class.shown]="hoverText()">{{ hoverText() }}</div>
        <div class="legend st-card">
          <span class="muted">{{ legendLabel() }}</span>
          <span class="swatches">
            @for (c of legend; track $index) {
              <i [style.background]="c"></i>
            }
          </span>
          <span class="muted">1 → {{ maxLabel() }}</span>
        </div>
      </div>
      @if (selectedCell(); as c) {
        <aside class="details">
          <div class="details-head">
            <h2>Cell {{ c.x }}, {{ c.y }}</h2>
            <button class="st-button ghost icon" title="Close" aria-label="Close" (click)="selected.set(null)">×</button>
          </div>
          <p class="muted">
            {{ c.plugins }} plugin{{ c.plugins === 1 ? '' : 's' }} · {{ c.refs.toLocaleString() }} placed records from mods
          </p>
          <ul class="mods">
            @for (m of cellMods(c); track m.id) {
              <li>
                @if (m.id === 0) {
                  <span class="muted">{{ m.name }}</span>
                } @else {
                  <button class="mod-link" title="Show this mod in the mod list" (click)="ws.showMod(m.name)">{{ m.name }}</button>
                }
                @if (m.land) {
                  <span class="badge" title="This mod replaces the cell's landscape">landscape</span>
                }
                @if (m.id !== 0) {
                  <button class="st-button ghost only" title="Light up the cells of this mod" (click)="showOnly(m.id)">map</button>
                }
              </li>
            }
          </ul>
        </aside>
      }
    </div>
    @if (heatmap(); as h) {
      <div class="foot muted">
        {{ h.scanned + h.cached }} plugins read ({{ h.cached }} from the cache) in {{ h.scanMs.toFixed(0) }} ms
        @if (h.failed.length) {
          · <span class="bad" [title]="h.failed.join(', ')">{{ h.failed.length }} unreadable</span>
        }
      </div>
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
    }
    .mod-select {
      max-width: 260px;
    }
    .controls,
    .hover {
      position: absolute;
      top: var(--st-space-3);
      right: var(--st-space-3);
    }
    .controls {
      display: flex;
      padding: 2px;
    }
    .hover {
      top: auto;
      bottom: var(--st-space-3);
      padding: 4px var(--st-space-2);
      font-size: var(--st-font-size-small);
      font-variant-numeric: tabular-nums;
      pointer-events: none;
      visibility: hidden;
    }
    .hover.shown {
      visibility: visible;
    }
    .msg {
      margin: var(--st-space-2) var(--st-space-3) 0;
    }
    .body {
      flex: 1;
      display: flex;
      min-height: 0;
    }
    .map {
      position: relative;
      flex: 1;
      min-width: 0;
      overflow: hidden;
      background: var(--st-color-bg);
    }
    canvas {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      cursor: default;
      touch-action: none;
    }
    .overlay {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      pointer-events: none;
    }
    .legend {
      position: absolute;
      left: var(--st-space-3);
      bottom: var(--st-space-3);
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: 4px var(--st-space-2);
      font-size: var(--st-font-size-small);
    }
    .swatches {
      display: flex;
    }
    .swatches i {
      width: 18px;
      height: 10px;
    }
    .details {
      width: min(360px, 40%);
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
      min-height: 0;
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
      font-size: 1em;
    }
    p {
      margin: 0;
    }
    .mods {
      flex: 1;
      min-height: 0;
      overflow: auto;
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .mods li {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: 2px 0;
    }
    .mod-link {
      all: unset;
      cursor: pointer;
      flex: 0 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mod-link:hover,
    .mod-link:focus-visible {
      color: var(--st-color-accent);
      text-decoration: underline;
    }
    .only {
      margin-left: auto;
    }
    .badge {
      padding: 0 4px;
      border-radius: var(--st-radius);
      background: var(--st-color-row-alt);
      font-size: var(--st-font-size-small);
    }
    .foot {
      padding: 2px var(--st-space-3);
      border-top: 1px solid var(--st-color-border);
      font-size: var(--st-font-size-small);
    }
    .bad {
      color: var(--st-color-danger);
    }
  `,
})
export class WorldPage {
  readonly ws = inject(Workspace);
  private readonly data = inject(WorldData);
  private readonly canvas = viewChild.required<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly frame = viewChild.required<ElementRef<HTMLElement>>('frame');

  readonly legend = LEGEND;
  readonly heatmap = signal<Heatmap | null>(null);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly worldId = signal('');
  readonly mode = signal<Mode>('mods');
  readonly modId = signal(0);
  readonly includeBase = signal(false);
  readonly hideGenerated = signal(true);
  readonly background = signal<Background>('map');
  /** Redraws when terrain tiles arrive. */
  private readonly terrainTick = signal(0);
  private terrain: TerrainLayer | null = null;
  /** The terrain layer of the open world has been asked for (it may turn out to have no map). */
  private readonly terrainDone = signal(false);
  /** Landscape heights for the relief, loaded only when it is shown. */
  private readonly landscape = signal<{ world: string; cells: HeatCell[] } | null>(null);
  /** Stops the updates of the layer shown. */
  private detach: () => void = () => undefined;
  private tileTimer?: ReturnType<typeof setTimeout>;
  readonly selected = signal<{ x: number; y: number } | null>(null);
  readonly hover = signal<{ x: number; y: number } | null>(null);
  private readonly view = signal<View>({ scale: 4, tx: 0, ty: 0 });
  private readonly size = signal({ w: 0, h: 0 });
  private drag: { id: number; x: number; y: number; moved: boolean } | null = null;
  private fitted = '';

  readonly worlds = computed(() => this.heatmap()?.worlds ?? []);
  readonly world = computed<HeatWorld | null>(() => this.worlds().find((w) => w.id === this.worldId()) ?? null);
  private readonly bounds = computed(() => boundsOf(this.world()?.cells ?? []));
  private readonly byPosition = computed(() => new Map((this.world()?.cells ?? []).map((c) => [c.y * 65536 + c.x, c])));

  /** Mods with cells in this world, by name. */
  readonly worldMods = computed(() => {
    const names = this.heatmap()?.mods ?? [];
    const ids = new Set<number>();
    for (const c of this.world()?.cells ?? []) for (const m of c.mods) ids.add(m);
    return [...ids]
      .filter((id) => id !== 0 || this.includeBase())
      .map((id) => ({ id, name: names[id] ?? `Mod ${id}` }))
      .sort((a, b) => a.name.localeCompare(b.name));
  });

  /** Mods that touch most of the world: generated output, which would colour every cell. */
  private readonly generated = computed(() => {
    const cells = this.world()?.cells ?? [];
    const touched = new Map<number, number>();
    for (const c of cells) for (const id of c.mods) touched.set(id, (touched.get(id) ?? 0) + 1);
    return new Set([...touched].filter(([id, n]) => id !== 0 && n > cells.length * GENERATED_SHARE).map(([id]) => id));
  });
  readonly generatedNames = computed(() => {
    const names = this.heatmap()?.mods ?? [];
    return [...this.generated()].map((id) => names[id]).join(', ');
  });

  /** What each cell counts for in the current mode. */
  private count(c: HeatCell): number {
    const base = this.includeBase();
    const generated = this.hideGenerated() ? this.generated() : null;
    const n = (ids: number[]) => ids.filter((id) => (base || id !== 0) && !generated?.has(id)).length;
    switch (this.mode()) {
      case 'mods':
        return n(c.mods);
      case 'land':
        return n(c.land);
      case 'mod':
        return c.mods.includes(this.modId()) ? 1 : 0;
    }
  }

  private readonly heat = computed(() => {
    const cells = this.world()?.cells ?? [];
    const counts = cells.map((c) => this.count(c));
    // One cell with 160 mods would wash out everything else: the scale ends at the 98th percentile.
    const positive = counts.filter((n) => n > 0).sort((a, b) => a - b);
    const top = positive.at(-1) ?? 1;
    const max = Math.max(1, positive[Math.floor(positive.length * 0.98)] ?? 1);
    const b = this.bounds();
    const rects = cells.flatMap((c, i) => {
      const n = counts[i] ?? 0;
      return n > 0 ? [{ x: c.x - b.minX, y: b.maxY - c.y, fill: heatColour(n, max) }] : [];
    });
    return { rects, max, top };
  });
  readonly maxLabel = computed(() => {
    const { max, top } = this.heat();
    return top > max ? `${max}+ (busiest: ${top})` : `${max}`;
  });
  readonly legendLabel = computed(() => (this.mode() === 'mod' ? 'Cells of the mod' : this.mode() === 'land' ? 'Landscape mods' : 'Mods'));

  private readonly relief = computed(() => {
    const w = this.world();
    const land = this.landscape();
    if (!w || land?.world !== w.id) return null;
    const img = reliefImage(land.cells, this.bounds());
    if (!img) return null;
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    c.getContext('2d')?.putImageData(img, 0, 0);
    return c;
  });

  readonly selectedCell = computed(() => {
    const s = this.selected();
    return s ? (this.byPosition().get(s.y * 65536 + s.x) ?? null) : null;
  });

  readonly hoverText = computed(() => {
    const h = this.hover();
    if (!h) return '';
    const c = this.byPosition().get(h.y * 65536 + h.x);
    const n = c ? this.count(c) : 0;
    return `Cell ${h.x}, ${h.y}` + (n ? ` · ${n}` : '');
  });

  constructor() {
    this.restore(this.data.saved);
    inject(DestroyRef).onDestroy(() => {
      this.save();
      this.detach();
    });
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      if (s) untracked(() => void this.load());
    });
    effect((onCleanup) => {
      const frame = this.frame().nativeElement;
      const observe = new ResizeObserver(() => {
        // Keep what is in the middle of the map in the middle when the frame changes (side panel).
        const before = this.size();
        const next = { w: frame.clientWidth, h: frame.clientHeight };
        if (before.w && this.fitted) {
          this.view.update((v) => ({ ...v, tx: v.tx + (next.w - before.w) / 2, ty: v.ty + (next.h - before.h) / 2 }));
        }
        this.size.set(next);
      });
      observe.observe(frame);
      onCleanup(() => observe.disconnect());
    });
    effect(() => {
      const w = this.world();
      const { w: width } = this.size();
      // Fit once per world, when the frame has a size.
      if (w && width && this.fitted !== w.id) untracked(() => this.fit());
    });
    effect(() => {
      const first = this.worldMods()[0];
      if (first && !this.worldMods().some((m) => m.id === untracked(this.modId))) this.modId.set(first.id);
    });
    effect(() => {
      const w = this.world();
      const s = this.ws.session();
      if (w && s) untracked(() => void this.loadTerrain(s.handle, w));
    });
    effect(() => {
      const w = this.world();
      const s = this.ws.session();
      const bg = this.background();
      this.terrainTick();
      // The relief needs the heights, which the overlay data leaves out; without a map it is the fallback.
      const noMap = bg === 'map' && this.terrainDone() && !this.terrain?.available;
      if (w && s && (bg === 'relief' || noMap)) untracked(() => void this.loadLandscape(s.handle, w));
    });
    effect((onCleanup) => {
      const { scale } = this.view();
      const visible = this.visibleCells();
      if (this.background() !== 'map') return;
      this.terrainTick();
      // Wait for the zoom or drag to settle before asking for tiles.
      this.tileTimer = setTimeout(() => this.terrain?.want(visible, scale * (window.devicePixelRatio || 1)), 150);
      onCleanup(() => clearTimeout(this.tileTimer));
    });
    effect(() => this.draw());
  }

  private async loadLandscape(handle: number, world: HeatWorld) {
    if (untracked(this.landscape)?.world === world.id) return;
    try {
      const flat = await this.data.landscape(handle, world);
      const at = new Map<number, number[]>();
      for (let i = 0; i + 27 <= flat.length; i += 27) at.set((flat[i + 1] ?? 0) * 65536 + (flat[i] ?? 0), flat.slice(i + 2, i + 27));
      const cells = world.cells.map((c) => ({ ...c, heights: at.get(c.y * 65536 + c.x) }));
      if (this.world()?.id === world.id) this.landscape.set({ world: world.id, cells });
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  /** Takes over what the user had set when the tab was left. */
  private restore(saved: WorldViewState | null) {
    if (!saved) return;
    this.worldId.set(saved.worldId);
    this.mode.set(saved.mode);
    this.modId.set(saved.modId);
    this.includeBase.set(saved.includeBase);
    this.hideGenerated.set(saved.hideGenerated);
    this.background.set(saved.background);
    this.selected.set(saved.selected);
    this.view.set(saved.view);
    this.fitted = saved.fitted;
  }

  private save() {
    this.data.saved = {
      worldId: this.worldId(),
      mode: this.mode(),
      modId: this.modId(),
      includeBase: this.includeBase(),
      hideGenerated: this.hideGenerated(),
      background: this.background(),
      selected: this.selected(),
      view: this.view(),
      fitted: this.fitted,
    };
  }

  /** Terrain LOD of the world: the files that win in the profile, so xLODGen output shows as it is. */
  private async loadTerrain(handle: number, world: HeatWorld) {
    // The tiles of another world must not show while this one loads.
    this.detach();
    this.terrain = null;
    this.terrainDone.set(false);
    try {
      const layer = await this.data.layer(handle, world);
      if (this.world()?.id !== world.id) return;
      this.detach();
      this.detach = layer.attach(() => this.terrainTick.update((n) => n + 1));
      this.terrain = layer;
      this.terrainDone.set(true);
      this.terrainTick.update((n) => n + 1);
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  /** Most the view may be zoomed: where the background has nothing more to show (in screen pixels per cell). */
  private maxScale(): number {
    const map = this.background() === 'map' ? this.terrain : null;
    if (!map?.available) return MAX_SCALE;
    return Math.max(MIN_MAX_SCALE, Math.min(MAX_SCALE, map.sharpest / (window.devicePixelRatio || 1)));
  }

  /** Cells on screen, for fetching the tiles the zoom needs. */
  private visibleCells(): CellRect {
    const { scale, tx, ty } = this.view();
    const { w, h } = this.size();
    const b = this.bounds();
    return {
      minX: Math.floor(-tx / scale) + b.minX,
      maxX: Math.floor((w - tx) / scale) + b.minX,
      minY: b.maxY - Math.floor((h - ty) / scale),
      maxY: b.maxY - Math.floor(-ty / scale),
    };
  }

  async load(force = false) {
    const s = this.ws.session();
    if (!s) return;
    this.loading.set(true);
    this.error.set('');
    try {
      const map = await this.data.heatmap(s.handle, untracked(this.ws.editSeq), force);
      this.heatmap.set(map);
      this.landscape.set(null);
      if (!map.worlds.some((w) => w.id === this.worldId())) this.worldId.set(map.worlds[0]?.id ?? '');
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.loading.set(false);
    }
  }

  setMode(m: Mode) {
    this.mode.set(m);
  }

  showOnly(id: number) {
    this.modId.set(id);
    this.mode.set('mod');
  }

  cellMods(c: HeatCell): { id: number; name: string; land: boolean }[] {
    const names = this.heatmap()?.mods ?? [];
    return c.mods.map((id) => ({ id, name: names[id] ?? `Mod ${id}`, land: c.land.includes(id) }));
  }

  /** Zooms to the cells that carry heat; the whole map when nothing does. */
  fit() {
    const { w, h } = this.size();
    const b = this.bounds();
    if (!w || !h) return;
    const rects = this.heat().rects;
    let [x0, y0, x1, y1] = [0, 0, b.w, b.h];
    if (rects.length) {
      x0 = Math.min(...rects.map((r) => r.x));
      y0 = Math.min(...rects.map((r) => r.y));
      x1 = Math.max(...rects.map((r) => r.x)) + 1;
      y1 = Math.max(...rects.map((r) => r.y)) + 1;
    }
    const scale = Math.max(MIN_SCALE, Math.min(this.maxScale(), Math.min(w / (x1 - x0), h / (y1 - y0)) * 0.95));
    this.view.set({ scale, tx: (w - (x1 - x0) * scale) / 2 - x0 * scale, ty: (h - (y1 - y0) * scale) / 2 - y0 * scale });
    this.fitted = this.world()?.id ?? '';
  }

  private cellAt(e: PointerEvent | WheelEvent): { x: number; y: number } {
    const r = this.canvas().nativeElement.getBoundingClientRect();
    const { scale, tx, ty } = this.view();
    const b = this.bounds();
    return {
      x: Math.floor((e.clientX - r.left - tx) / scale) + b.minX,
      y: b.maxY - Math.floor((e.clientY - r.top - ty) / scale),
    };
  }

  down(e: PointerEvent) {
    this.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    this.canvas().nativeElement.setPointerCapture(e.pointerId);
  }

  move(e: PointerEvent) {
    const d = this.drag;
    if (!d) return this.hover.set(this.cellAt(e));
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    d.x = e.clientX;
    d.y = e.clientY;
    this.view.update((v) => ({ ...v, tx: v.tx + dx, ty: v.ty + dy }));
  }

  up(e: PointerEvent) {
    const d = this.drag;
    this.drag = null;
    if (d && !d.moved) {
      const cell = this.cellAt(e);
      this.selected.set(this.byPosition().has(cell.y * 65536 + cell.x) ? cell : null);
    }
  }

  wheel(e: WheelEvent) {
    e.preventDefault();
    const r = this.canvas().nativeElement.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    this.view.update((v) => {
      const scale = Math.max(MIN_SCALE, Math.min(this.maxScale(), v.scale * Math.exp(-e.deltaY * 0.0015)));
      const f = scale / v.scale;
      return { scale, tx: mx - (mx - v.tx) * f, ty: my - (my - v.ty) * f };
    });
  }

  private draw() {
    const canvas = this.canvas().nativeElement;
    const { w, h } = this.size();
    const { scale, tx, ty } = this.view();
    const { rects } = this.heat();
    this.terrainTick();
    const layer = this.terrain;
    const tiles = this.background() === 'map' && !!layer?.available;
    const relief = this.background() === 'none' || tiles ? null : this.relief();
    const b = this.bounds();
    const sel = this.selected();
    const hov = this.hover();
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (relief) {
      ctx.setTransform((dpr * scale) / CELL_PX, 0, 0, (dpr * scale) / CELL_PX, dpr * tx, dpr * ty);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(relief, 0, 0);
    }
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * tx, dpr * ty);
    ctx.imageSmoothingEnabled = true;
    if (tiles) layer?.draw(ctx, b);
    for (const r of rects) {
      ctx.fillStyle = r.fill;
      ctx.fillRect(r.x, r.y, 1, 1);
    }
    ctx.lineWidth = 2 / scale;
    for (const [c, colour] of [
      [hov, 'rgb(255 255 255 / 0.5)'],
      [sel, '#fff'],
    ] as const) {
      if (!c) continue;
      ctx.strokeStyle = colour;
      ctx.strokeRect(c.x - b.minX, b.maxY - c.y, 1, 1);
    }
  }
}
