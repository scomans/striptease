// Contract between the renderer and the backend (utility process + Rust addon).
//
// Row and result types come from the generated `native.d.ts` (napi-rs), so Rust stays
// the single definition. Only JSON-shaped results of the MCP helpers are described here.
import type * as N from './native';

export type { DetectedGame, InstanceInfo, ModConflicts, ModRow, ModState, OpenResult, OpenStats, TreeEntry } from './native';

export interface TreeStats {
  profile: string;
  mods: number;
  activeMods: number;
  files: number;
  conflictedFiles: number;
  stats: N.OpenStats;
}

export interface SksePlugin {
  name: string;
  mod: string;
  file: string;
  state: 'Compatible' | 'VersionIndependent' | 'MissingAddressLibrary' | 'Incompatible' | 'NotAPlugin' | 'Error';
}

export interface SkseReport {
  gameRuntime: string;
  skseRuntimes: string[];
  skseMatchesGame: boolean;
  addressLibraryFile: string;
  addressLibraryPresent: boolean;
  counts: Record<string, number>;
  plugins: SksePlugin[];
}

export interface McpInfo {
  url: string;
  token: string;
}

export type BackendApi = {
  version(): string;

  // Sessions: an opened profile lives in the backend; the UI fetches slices.
  openSession(instanceDir: string, profile?: string, useCache?: boolean): Promise<N.OpenResult>;
  closeSession(handle: number): void;
  modRows(handle: number, start: number, count: number): N.ModRow[];
  setModFilter(handle: number, text: string): number;
  modConflicts(handle: number, index: number): N.ModConflicts;
  treeChildren(handle: number, path: string): N.TreeEntry[];
  searchFiles(handle: number, query: string, limit: number): N.TreeEntry[];

  // Instances and games.
  instanceInfo(dir: string): N.InstanceInfo;
  createInstance(dir: string, gamePath: string, edition?: string): N.InstanceInfo;
  detectGames(): Promise<N.DetectedGame[]>;

  // Analysis (also used by the MCP server).
  treeStats(dir: string, profile?: string): Promise<TreeStats>;
  skseReport(dir: string, profile?: string): Promise<SkseReport>;

  /** Synthetic slice of `rows` × 64 bytes for IPC throughput measurements. */
  benchSlice(rows: number): Uint8Array;
  mcpInfo(): McpInfo;
};
