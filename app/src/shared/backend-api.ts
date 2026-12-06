// Contract between the renderer and the backend (utility process + Rust addon).
//
// Row and result types come from the generated `native.d.ts` (napi-rs), so Rust stays
// the single definition. Only JSON-shaped results of the MCP helpers are described here.
import type * as N from './native';

export type {
  DetectedGame,
  InstanceInfo,
  ModConflicts,
  ModRow,
  ModState,
  OpenResult,
  OpenStats,
  PluginRow,
  PtyEvent,
  TagCount,
  TreeEntry,
} from './native';

/** Mod list columns the backend can sort by (`priority` = MO2 order, keeps separators). */
export type ModSortKey = 'priority' | 'name' | 'conflicts' | 'state' | 'category' | 'version' | 'nexus';
/** Plugin list columns the backend can sort by (`index` = load order). */
export type PluginSortKey = 'index' | 'name' | 'type' | 'records' | 'conflicts' | 'state' | 'mod';

/** Per-mod state flags (bit values match `analysis::flag` in crates/striptease-napi). */
export const ModFlag = {
  SkseBroken: 1 << 0,
  PluginProblem: 1 << 2,
  Dirty: 1 << 3,
  LootWarning: 1 << 4,
  UpdateAvailable: 1 << 5,
  Disabled: 1 << 6,
  Unused: 1 << 7,
  HasNotes: 1 << 8,
  HasTags: 1 << 9,
  HasSkse: 1 << 10,
  HasPlugins: 1 << 11,
} as const;
export type ModFlagName = keyof typeof ModFlag;

/** Bit position → count of mods with that flag (index = log2 of the flag value). */
export function flagCount(counts: readonly number[], flag: number): number {
  return counts[Math.log2(flag)] ?? 0;
}

export interface TreeStats {
  profile: string;
  mods: number;
  activeMods: number;
  files: number;
  conflictedFiles: number;
  stats: N.OpenStats;
}

export type SkseState = 'Incompatible' | 'MissingAddressLibrary' | 'Error' | 'Unknown' | 'VersionIndependent' | 'Compatible' | 'NotAPlugin';
export type LootSeverity = 'Say' | 'Warn' | 'Error';

export interface SkseDll {
  name: string;
  mod: string;
  file: string;
  state: SkseState;
  targetState: SkseState | null;
  kind: 'versioned' | 'legacy' | 'helper';
  author: string;
  pluginVersion: string | null;
  usesAddressLibrary: boolean;
  signatureScanning: boolean;
  compatibleVersions: string[];
  error: string | null;
  /** Why it does not load (or might not) on the installed game. */
  reason: string | null;
  /** The same for the what-if target. */
  targetReason: string | null;
}

export interface BreakingMod {
  mod: string;
  dlls: string[];
}

export interface SkseReport {
  vr: boolean;
  gameRuntime: string | null;
  skseRuntimes: string[];
  skseMatchesGame: boolean;
  addressLibraryFile: string | null;
  addressLibraryPresent: boolean;
  counts: Partial<Record<SkseState, number>>;
  brokenMods: BreakingMod[];
  target: {
    runtime: string;
    unknownFuture: boolean;
    addressLibraryFile: string;
    addressLibraryPresent: boolean;
    skseInstalled: boolean;
  } | null;
  targetCounts: Partial<Record<SkseState, number>>;
  breakingMods: BreakingMod[];
  candidateTargets: string[];
  /** Address Library files for other game versions (hint: the game was updated). */
  otherAddressLibraries: string[];
  /** Plain-language findings about the setup, most important first. */
  notes: string[];
  dlls: SkseDll[];
}

export interface LootMessage {
  severity: LootSeverity;
  text: string;
}

export interface LootPlugin {
  name: string;
  messages: LootMessage[];
  dirty: { crc: string; utility: string; itm: number; deletedReferences: number; deletedNavmeshes: number; detail: string }[];
  verifiedClean: boolean;
  missingRequirements: string[];
  incompatibilities: string[];
  group: string | null;
  tags: string[];
}

export interface LootReport {
  masterlist: string;
  general: LootMessage[];
  plugins: LootPlugin[];
  elapsedMs: number;
}

export type LootResult = { ok: true; report: LootReport } | { ok: false; error: string };

export interface AnalysisSummary {
  flagCounts: number[];
  timings: { pluginsMs: number; skseMs: number; lootMs: number; whiteoutsMs: number; totalMs: number };
  plugins: {
    total: number;
    withProblems: number;
    eslEligible: number;
    stats: { active: number; activeLight: number; activeRegular: number; conflictedRecords: number; scanned: number; cached: number };
  };
  skse: {
    vr: boolean;
    gameRuntime: string | null;
    skseRuntimes: string[];
    skseMatchesGame: boolean;
    addressLibraryFile: string | null;
    addressLibraryPresent: boolean;
    counts: Partial<Record<SkseState, number>>;
    brokenMods: number;
    notes: string[];
    /** Steam has a game update waiting (`null`: not a Steam install). */
    updatePending: boolean | null;
  };
  loot:
    | { ok: true; masterlist: string; general: number; pluginsWithEntries: number; dirty: number; warnings: number; errors: number }
    | { ok: false; error: string };
  whiteouts: number;
}

export interface PluginInfo {
  index: number;
  name: string;
  active: boolean;
  implicit: boolean;
  origin: string | null;
  missingFile: boolean;
  isMaster: boolean;
  isLight: boolean;
  headerVersion: number;
  author: string;
  description: string;
  masters: string[];
  missingMasters: string[];
  lateMasters: string[];
  records: number;
  newRecords: number;
  overrides: number;
  eslEligible: boolean;
  conflicts: number;
  wins: number;
  loses: number;
  error: string | null;
}

export interface PluginDetails {
  info: PluginInfo;
  overrides: { plugin: string; records: number }[];
  overriddenBy: { plugin: string; records: number }[];
  loot: LootPlugin | null;
}

export interface ModDetails {
  index: number;
  name: string;
  priority: number;
  state: 'Enabled' | 'Disabled' | 'Unmanaged';
  separator: boolean;
  flags: number;
  files: number;
  winning: number;
  losing: number;
  meta: {
    version: string;
    newestVersion: string;
    nexusId: number | null;
    url: string;
    installationFile: string;
    repository: string;
    hasMo2Notes: boolean;
  };
  path: string;
  notes: string;
  tags: string[];
  overwrites: { name: string; files: number }[];
  overwrittenBy: { name: string; files: number }[];
  findings: {
    skse: SkseState | null;
    plugins: {
      index: number;
      name: string;
      active: boolean;
      light: boolean;
      master: boolean;
      missingMasters: string[];
      lateMasters: string[];
      conflicts: number;
      error: string | null;
      loot: LootPlugin | null;
    }[];
    dlls: SkseDll[];
    requires: string[];
    requiredBy: string[];
  } | null;
}

export interface Whiteout {
  path: string;
  kind: 'deleted' | 'opaque';
}

export interface SearchResult {
  mods: { index: number; name: string; match: 'name' | 'tags' | 'notes' }[];
  plugins: { index: number; name: string; origin: string | null; active: boolean }[];
  files: { path: string; origin: string | null }[];
}

export interface ChangeEntry {
  id: number;
  at: number;
  actor: string;
  reason: string;
  changes: unknown;
}

export interface SystemStatus {
  platform: string;
  userns?: { kernelAllows: boolean; apparmorRestricted: boolean; profileInstalled: boolean; problem: string | null };
  apparmorProfile?: string | null;
  apparmorProfileFile?: string;
  installCommands?: string | null;
}

/** State of the LOOT masterlist files in the app's config folder. */
export interface MasterlistStatus {
  dir: string;
  present: boolean;
  /** Last successful download (ms since epoch). */
  updatedAt: number | null;
  source: string;
}

/** Is an AI CLI installed (PLAN 4.6.8)? The app never installs or configures it. */
export interface CliStatus {
  found: boolean;
  path: string | null;
  installUrl: string;
}

/** Result of writing `.mcp.json` and `.claude/` into an instance folder. */
export interface ProjectFilesResult {
  written: string[];
  unchanged: string[];
  /** Files the user changed; they are left alone. */
  skipped: string[];
}

export interface McpInfo {
  url: string;
  token: string;
}

export type PluginFilterMode = 'all' | 'active' | 'problems' | 'loot' | 'conflicts' | 'eslEligible';

/** Terminal API, served on its own MessagePort (the terminal stream never goes over tRPC). */
export type TerminalApi = {
  /** Starts the user's shell in `cwd`; `command` (if any) is typed into it. */
  open(cwd: string, cols: number, rows: number, command?: string): number;
  write(id: number, data: string): void;
  resize(id: number, cols: number, rows: number): void;
  kill(id: number): void;
};

/** Events on the terminal port: `{ t: 'pty', id, event }`. */
export interface TerminalMessage {
  t: 'pty';
  id: number;
  event: N.PtyEvent;
}

export type BackendApi = {
  version(): string;

  // Sessions: an opened profile lives in the backend; the UI fetches slices.
  openSession(instanceDir: string, profile?: string, useCache?: boolean): Promise<N.OpenResult>;
  closeSession(handle: number): void;
  modRows(handle: number, start: number, count: number): N.ModRow[];
  setModFilter(handle: number, text: string, flags?: number): number;
  setModSort(handle: number, key: ModSortKey, desc: boolean): number;
  modConflicts(handle: number, index: number): N.ModConflicts;
  treeChildren(handle: number, path: string): N.TreeEntry[];
  searchFiles(handle: number, query: string, limit: number): N.TreeEntry[];

  // Instances and games.
  instanceInfo(dir: string): N.InstanceInfo;
  createInstance(dir: string, gamePath: string, edition?: string): N.InstanceInfo;
  detectGames(): Promise<N.DetectedGame[]>;

  // Analysis of a session (PLAN 4.6.2–4.6.4, 4.6.10).
  analyze(handle: number, force?: boolean): Promise<AnalysisSummary>;
  modFlagCounts(handle: number): number[];
  modDetails(handle: number, index: number): ModDetails;
  setModNotes(handle: number, index: number, notes: string): void;
  setModTags(handle: number, index: number, tags: string[]): void;
  allTags(handle: number): N.TagCount[];
  pluginRows(handle: number, start: number, count: number): N.PluginRow[];
  setPluginFilter(handle: number, text: string, mode?: PluginFilterMode): number;
  setPluginSort(handle: number, key: PluginSortKey, desc: boolean): number;
  pluginDetails(handle: number, index: number): PluginDetails;
  skseReport(handle: number, target?: string): SkseReport;
  lootReport(handle: number): LootResult;
  whiteouts(handle: number): Whiteout[];
  removeWhiteouts(handle: number, paths: string[]): number;
  search(handle: number, query: string, limit: number): SearchResult;
  changeHistory(handle: number, limit: number): ChangeEntry[];
  systemStatus(): SystemStatus;
  masterlistStatus(vr: boolean): MasterlistStatus;
  updateMasterlist(vr: boolean): Promise<MasterlistStatus>;

  // AI CLI integration (PLAN 4.6.8).
  treeStats(dir: string, profile?: string): Promise<TreeStats>;
  cliStatus(): CliStatus;
  writeProjectFiles(instanceDir: string): ProjectFilesResult;

  /** Synthetic slice of `rows` × 64 bytes for IPC throughput measurements. */
  benchSlice(rows: number): Uint8Array;
  mcpInfo(): McpInfo;
};
