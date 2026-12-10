// The map behind the heat: the terrain LOD textures the profile loads, at the detail the
// zoom needs. The whole world comes as one overview image; finer tiles are fetched for the
// part of the map on screen only, since level 4 alone is a thousand tiles.
import type { TerrainLevel } from '../../../shared/backend-api';
import type { Bounds } from './world-relief';

/** Where the tiles come from (the backend, or a test double). */
export interface TerrainSource {
  /** The levels with their tile sizes, coarsest first. */
  levels(): Promise<TerrainLevel[]>;
  /** The whole world at one level as a single image, `x`, `y`, `w` and `h` in cells; `null` without tiles. */
  overview(level: number, pxPerCell: number): Promise<{ x: number; y: number; w: number; h: number; url: string } | null>;
  /** Tiles of one level at the given south-west cells (x, y pairs); missing ones are left out. */
  tiles(level: number, coords: number[]): Promise<{ x: number; y: number; url: string }[]>;
}

/** An area of cells, inclusive. */
export interface CellRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Level the overview is made from, and its resolution: sharp enough for the whole world on screen. */
const OVERVIEW_LEVEL = 16;
const OVERVIEW_PX = 8;
/** Tiles per request. */
const BATCH = 48;
/** Detail tiles kept; tiles off screen are dropped above this. */
const KEEP = 500;

interface Tile {
  level: number;
  x: number;
  y: number;
  img: HTMLImageElement;
}

/** Pixels per cell a level gives. */
const sharpness = (l: TerrainLevel) => l.px / l.level;

const floorTo = (v: number, step: number) => Math.floor(v / step) * step;

export class TerrainLayer {
  private levels: TerrainLevel[] = [];
  private overview: { img: HTMLImageElement; x: number; y: number; w: number; h: number } | null = null;
  private readonly tiles = new Map<string, Tile>();
  /** Tiles asked for, including the ones the profile does not have. */
  private readonly asked = new Set<string>();
  private readonly listeners = new Set<() => void>();

  private constructor(private readonly source: TerrainSource) {}

  /** Fetches the overview of the world; rejects when the profile's files cannot be read. */
  static async open(source: TerrainSource): Promise<TerrainLayer> {
    const layer = new TerrainLayer(source);
    await layer.load();
    return layer;
  }

  get available(): boolean {
    return this.overview !== null || this.levels.length > 0;
  }

  /** `listener` is called whenever tiles arrive. Returns the function that stops it. */
  attach(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private async load(): Promise<void> {
    this.levels = await this.source.levels();
    const level = this.levels.find((l) => l.level <= OVERVIEW_LEVEL) ?? this.levels.at(-1);
    const found = level ? await this.source.overview(level.level, OVERVIEW_PX) : null;
    if (!found) return;
    const img = new Image();
    img.onload = () => this.changed();
    img.src = found.url;
    this.overview = { ...found, img };
    this.changed();
  }

  /** The sharpest the map gets, in pixels per cell: where zooming further shows nothing new. */
  get sharpest(): number {
    return Math.max(OVERVIEW_PX, ...this.levels.map(sharpness));
  }

  /** Fetches the finer tiles the view needs: `rect` is what is on screen, `pxPerCell` the zoom. */
  want(rect: CellRect, pxPerCell: number): void {
    // The overview is sharp enough until the zoom passes its resolution.
    if (!this.available || pxPerCell <= OVERVIEW_PX) return;
    // The coarsest level that is still sharp enough, else the sharpest there is (the smaller level on a tie).
    const level =
      [...this.levels].reverse().find((l) => sharpness(l) >= pxPerCell) ??
      this.levels.reduce<TerrainLevel | undefined>((best, l) => (!best || sharpness(l) >= sharpness(best) ? l : best), undefined);
    if (!level) return;
    this.trim(rect);
    void this.request(level.level, rect);
  }

  /** Draws the tiles, coarse levels first so finer ones cover them. */
  draw(ctx: CanvasRenderingContext2D, b: Bounds): void {
    const o = this.overview;
    if (o?.img.complete && o.img.naturalWidth) ctx.drawImage(o.img, o.x - b.minX, b.maxY - (o.y + o.h - 1), o.w, o.h);
    const ordered = [...this.tiles.values()].sort((a, c) => c.level - a.level);
    for (const t of ordered) {
      if (t.img.complete && t.img.naturalWidth) ctx.drawImage(t.img, t.x - b.minX, b.maxY - (t.y + t.level - 1), t.level, t.level);
    }
  }

  private async request(level: number, rect: CellRect): Promise<void> {
    // One tile of margin, so panning shows no gaps.
    const x1 = floorTo(rect.maxX, level) + level;
    const y1 = floorTo(rect.maxY, level) + level;
    const coords: number[] = [];
    for (let x = floorTo(rect.minX, level) - level; x <= x1; x += level) {
      for (let y = floorTo(rect.minY, level) - level; y <= y1; y += level) {
        const key = `${level}.${x}.${y}`;
        if (this.asked.has(key)) continue;
        this.asked.add(key);
        coords.push(x, y);
      }
    }
    for (let i = 0; i < coords.length; i += BATCH * 2) {
      const found = await this.source.tiles(level, coords.slice(i, i + BATCH * 2)).catch(() => []);
      for (const t of found) {
        const img = new Image();
        img.onload = () => this.changed();
        img.src = t.url;
        this.tiles.set(`${level}.${t.x}.${t.y}`, { level, x: t.x, y: t.y, img });
      }
      this.changed();
    }
  }

  private changed(): void {
    this.listeners.forEach((l) => l());
  }

  /** Drops detail tiles far from the view once there are many; they are fetched again when needed. */
  private trim(rect: CellRect): void {
    if (this.tiles.size <= KEEP) return;
    for (const [key, t] of this.tiles) {
      const near =
        t.x + t.level >= rect.minX - t.level &&
        t.x <= rect.maxX + t.level &&
        t.y + t.level >= rect.minY - t.level &&
        t.y <= rect.maxY + t.level;
      if (!near) {
        this.tiles.delete(key);
        this.asked.delete(key);
      }
    }
  }
}
