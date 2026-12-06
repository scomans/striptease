// Contract between the renderer and the backend (utility process + Rust addon).

export interface TreeStats {
  profile: string;
  mods: number;
  activeMods: number;
  filesScanned: number;
  uniquePaths: number;
  conflictedPaths: number;
  scanMs: number;
  mergeMs: number;
  totalMs: number;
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
  instanceSummary(dir: string): unknown;
  treeStats(dir: string, profile?: string): TreeStats;
  skseReport(dir: string, profile?: string): SkseReport;
  /** Synthetic slice of `rows` × 64 bytes for IPC throughput measurements. */
  benchSlice(rows: number): Uint8Array;
  mcpInfo(): McpInfo;
};
