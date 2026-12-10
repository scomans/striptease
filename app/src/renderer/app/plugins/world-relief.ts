// Drawing helpers for the world page: the relief behind the heat and the heat colours.
// Pure functions (no DOM beyond `ImageData`), so the page only has to place them.
import type { HeatCell } from '../../../shared/backend-api';

/** Pixels of one cell in the relief image. */
export const CELL_PX = 8;
/** Height samples per cell and axis (see `HeatCell.heights`): four intervals. */
const STEPS = 4;
const GRID = STEPS + 1;
/** A pixel covers 4096 / CELL_PX game units; a height step is 8 units. */
const SLOPE_PER_STEP = 8 / (4096 / CELL_PX);

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** Cells per axis. */
  w: number;
  h: number;
}

/**
 * Map area: the cells that have landscape, or all cells if none has. The base game defines
 * large empty grids (Solstheim: 190 × 190 cells for a small island) that would zoom the map out.
 */
export function boundsOf(cells: readonly HeatCell[]): Bounds {
  const land = cells.filter((c) => c.land.length);
  const use = land.length ? land : cells;
  if (!use.length) return { minX: 0, minY: 0, maxX: 0, maxY: 0, w: 1, h: 1 };
  const xs = use.map((c) => c.x);
  const ys = use.map((c) => c.y);
  const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  return { minX, minY, maxX, maxY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

type Rgb = readonly [number, number, number];

/** `a[i]` for typed arrays and arrays (`NaN` outside), which strict indexing types as optional. */
const get = (a: ArrayLike<number>, i: number): number => a[i] ?? NaN;

/** Colour along `stops` at `t` (0–1), interpolated linearly. */
function ramp(stops: readonly Rgb[], t: number): Rgb {
  const x = Math.min(1, Math.max(0, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  const a = stops[i] ?? [0, 0, 0];
  const b = stops[i + 1] ?? a;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

/** Elevation colours, low to high: a muted slate-green ramp that lets the heat stand out. */
const ELEVATION: readonly Rgb[] = [
  [40, 52, 62],
  [62, 80, 74],
  [100, 110, 90],
  [150, 146, 126],
  [214, 214, 208],
];

/** Bilinear height at a fractional position of the field; `NaN` where data is missing. */
function sample(field: Float32Array, fw: number, fh: number, fx: number, fy: number): number {
  const x0 = Math.min(fw - 1, Math.max(0, Math.floor(fx)));
  const y0 = Math.min(fh - 1, Math.max(0, Math.floor(fy)));
  const x1 = Math.min(fw - 1, x0 + 1);
  const y1 = Math.min(fh - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const top = get(field, y0 * fw + x0) * (1 - tx) + get(field, y0 * fw + x1) * tx;
  const bottom = get(field, y1 * fw + x0) * (1 - tx) + get(field, y1 * fw + x1) * tx;
  return top * (1 - ty) + bottom * ty;
}

/**
 * Shaded relief of the landscape, north up, `CELL_PX` pixels per cell; pixels without
 * landscape stay transparent. `null` when no cell has heights.
 */
export function reliefImage(cells: readonly HeatCell[], b: Bounds): ImageData | null {
  const fw = b.w * STEPS + 1;
  const fh = b.h * STEPS + 1;
  const field = new Float32Array(fw * fh).fill(NaN);
  const values: number[] = [];
  for (const c of cells) {
    if (c.heights?.length !== GRID * GRID) continue;
    for (let r = 0; r < GRID; r++) {
      for (let k = 0; k < GRID; k++) {
        const v = get(c.heights, r * GRID + k);
        field[((c.y - b.minY) * STEPS + r) * fw + (c.x - b.minX) * STEPS + k] = v;
        values.push(v);
      }
    }
  }
  if (!values.length) return null;
  // The sea floor and the highest peaks would flatten everything else: clip to 2 %–98 %.
  values.sort((a, c) => a - c);
  const lo = get(values, Math.floor(values.length * 0.02));
  const hi = Math.max(lo + 1, get(values, Math.floor(values.length * 0.98)));

  const W = b.w * CELL_PX;
  const H = b.h * CELL_PX;
  const height = new Float32Array(W * H);
  for (let py = 0; py < H; py++) {
    // Image rows run north to south, the field south to north.
    const fy = ((H - 1 - py + 0.5) / CELL_PX) * STEPS;
    for (let px = 0; px < W; px++) {
      height[py * W + px] = sample(field, fw, fh, ((px + 0.5) / CELL_PX) * STEPS, fy);
    }
  }
  const img = new ImageData(W, H);
  const at = (x: number, y: number, fallback: number) => {
    const v = get(height, Math.min(H - 1, Math.max(0, y)) * W + Math.min(W - 1, Math.max(0, x)));
    return Number.isNaN(v) ? fallback : v;
  };
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      const z = get(height, py * W + px);
      if (Number.isNaN(z)) continue;
      // Light from the north-west: ground rising to the east and south faces it.
      const dx = at(px + 1, py, z) - at(px - 1, py, z);
      const dy = at(px, py + 1, z) - at(px, py - 1, z);
      const lit = Math.min(1.35, Math.max(0.55, 1 + 3 * SLOPE_PER_STEP * (dx + dy) * 2));
      const [r, g, bl] = ramp(ELEVATION, (z - lo) / (hi - lo));
      const o = (py * W + px) * 4;
      img.data[o] = Math.min(255, r * lit);
      img.data[o + 1] = Math.min(255, g * lit);
      img.data[o + 2] = Math.min(255, bl * lit);
      img.data[o + 3] = 255;
    }
  }
  return img;
}

/** Heat colours, few to many: yellow through orange to a dark red (one hue family). */
const HEAT: readonly Rgb[] = [
  [255, 224, 138],
  [255, 179, 71],
  [240, 106, 43],
  [192, 38, 45],
  [122, 16, 48],
];

/** CSS colour for `value` of `max` (both ≥ 1); the scale is square-root, so a few busy cells do not hide the rest. */
export function heatColour(value: number, max: number): string {
  const t = max <= 1 ? 1 : Math.sqrt((value - 1) / (max - 1));
  const [r, g, b] = ramp(HEAT, t).map(Math.round);
  return `rgb(${r} ${g} ${b} / 0.5)`;
}
