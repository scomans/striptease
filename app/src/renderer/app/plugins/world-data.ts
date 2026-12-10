// What the World tab keeps while another tab is open: the heatmap, the terrain tiles and where
// the user was looking. The page itself is destroyed when the tab changes; reading 1400 plugins
// and decoding the map again would take seconds each time.
import { Injectable, inject } from '@angular/core';

import type { HeatWorld, Heatmap } from '../../../shared/backend-api';
import { Backend } from '../shell/services';
import { TerrainLayer } from './world-terrain';

/** The page's own state, restored when it is opened again. */
export interface WorldViewState {
  worldId: string;
  mode: 'mods' | 'land' | 'mod';
  modId: number;
  includeBase: boolean;
  hideGenerated: boolean;
  background: 'map' | 'relief' | 'none';
  selected: { x: number; y: number } | null;
  view: { scale: number; tx: number; ty: number };
  /** The world the view was fitted for. */
  fitted: string;
}

@Injectable({ providedIn: 'root' })
export class WorldData {
  private readonly backend = inject(Backend);
  private cached: { handle: number; seq: number; map: Promise<Heatmap> } | null = null;
  private layers = new Map<string, Promise<TerrainLayer>>();
  private heights = new Map<string, Promise<number[]>>();
  /** Page state saved when the tab was left. */
  saved: WorldViewState | null = null;

  /** The heatmap of a session; read again after an edit (`seq`) or when `force`d. */
  heatmap(handle: number, seq: number, force = false): Promise<Heatmap> {
    const hit = this.cached;
    if (!force && hit?.handle === handle && hit.seq === seq) return hit.map;
    this.layers.clear();
    this.heights.clear();
    const map = this.backend.ready.then((b) => b.heatmap(handle, force));
    const entry = { handle, seq, map };
    this.cached = entry;
    // A failure is not kept: the next visit tries again.
    map.catch(() => {
      if (this.cached === entry) this.cached = null;
    });
    return map;
  }

  /** Landscape heights of a world as flat records `x, y, h0 … h24`; only the relief view needs them. */
  landscape(handle: number, world: HeatWorld): Promise<number[]> {
    let found = this.heights.get(world.id);
    if (!found) {
      found = this.backend.ready.then((b) => b.heatmapHeights(handle, world.id));
      this.heights.set(world.id, found);
    }
    return found;
  }

  /** The terrain layer of a world, opened on first use and kept until the heatmap is read again. */
  layer(handle: number, world: HeatWorld): Promise<TerrainLayer> {
    const found = this.layers.get(world.id);
    if (found) return found;
    const ready = this.backend.ready;
    const layer = TerrainLayer.open({
      levels: async () => {
        const b = await ready;
        await b.dataOpen(handle);
        return b.terrainLevels(handle, world.name);
      },
      overview: async (level, pxPerCell) => (await ready).terrainOverview(handle, world.name, level, pxPerCell * level),
      tiles: async (level, coords) => (await ready).terrainTiles(handle, world.name, level, coords),
    });
    this.layers.set(world.id, layer);
    layer.catch(() => this.layers.delete(world.id));
    return layer;
  }
}
