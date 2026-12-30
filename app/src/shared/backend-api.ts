// Contract between the renderer and the backend (utility process + Rust addon).
//
// Row and result types come from the generated `native.d.ts` (napi-rs), so Rust stays
// the single definition. Only JSON-shaped results of the MCP helpers are described here.
import type { CollectionChanges, CollectionPreview, CollectionView } from './collections';
import type * as N from './native';

export type {
  ConflictFile,
  ConflictFilePage,
  DetectedGame,
  DownloadRow,
  EditResult,
  GroupChoice,
  InstallOptions,
  InstallResult,
  InstanceInfo,
  ModConflicts,
  ModRow,
  ModState,
  OpenResult,
  OpenStats,
  OverwriteEntry,
  PluginRow,
  ProfileInfo,
  PtyEvent,
  RestoreParts,
  TagCount,
  TreeEntry,
  WriteStatus,
  ArchiveRow,
  CategoryInput,
  CategoryRow,
  DataProvider,
  DataRow,
  DataSummary,
  FilePreview,
  ModFile,
  ModFilePage,
  SaveDetails,
  SaveList,
  SavePlugin,
  SaveRow,
} from './native';

/** Mod list columns the backend can sort by (`priority` = MO2 order, keeps separators). */
export type ModSortKey = 'priority' | 'name' | 'conflicts' | 'state' | 'category' | 'version' | 'nexus';
/** Plugin list columns the backend can sort by (`index` = load order). */
export type PluginSortKey = 'index' | 'name' | 'type' | 'records' | 'conflicts' | 'state' | 'mod';

/** Per-mod state flags (bit values match `analysis::flag` in bins/striptease-napi). */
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
  Fomod: 1 << 12,
  NoSummary: 1 << 13,
  SummaryStale: 1 << 14,
  NoCategory: 1 << 15,
  NoTags: 1 << 16,
  /** The user keeps their own configuration files in this mod. */
  ConfigMod: 1 << 17,
  /** Some of its files are hidden from the game (`.mohidden`; active mods only). */
  HasHidden: 1 << 18,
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

/** One exterior cell of the world heatmap (PLAN Phase 9). */
export interface HeatCell {
  x: number;
  y: number;
  /** Mods with a plugin touching the cell, indices into `Heatmap.mods` (0 = base game). */
  mods: number[];
  /** Of those: mods that replace the cell's landscape. */
  land: number[];
  plugins: number;
  /** Reference and navmesh records the mods (not the base game) place in the cell. */
  refs: number;
  /** 5×5 landscape heights in steps of 8 game units, row by row from the south. */
  heights?: number[];
}

export interface HeatWorld {
  id: string;
  name: string;
  /** Sorted by `(y, x)`. */
  cells: HeatCell[];
}

export interface Heatmap {
  /** Mod names; index 0 is the base game. */
  mods: string[];
  /** Worldspaces, the one with most cells first. */
  worlds: HeatWorld[];
  scanMs: number;
  scanned: number;
  cached: number;
  /** Active plugins that could not be read. */
  failed: string[];
}

/** A terrain LOD level: cells per tile side and the pixels of a tile (its sharpness is `px / level` per cell). */
export interface TerrainLevel {
  level: number;
  px: number;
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
  /** ESL-flagged with own records outside the light range. */
  eslOutOfRange: boolean;
  /** Overrides of records a master does not define (patch older than a compacted master). */
  staleMasterRefs: { master: string; records: number; examples: string[] }[];
}

/** Mods without a Nexus ID (PLAN Phase 9, AutoMeta). */
export interface NexusIdCandidates {
  missing: number;
  candidates: { index: number; mod: string; file: string; modId: number; version: string }[];
}

/** The game's registry entries tools look for (PLAN Phase 9). */
export interface GameRegistry {
  ok: boolean;
  /** Wine prefix (Linux); null on Windows. */
  prefix: string | null;
  entries: { key: string; value: string; expected: string; current: string | null; ok: boolean }[];
}

/** Plugins held in place (PLAN Phase 9), per profile. */
export interface PluginPins {
  /** Always at the end of their group (masters or the rest), in this order. */
  last: string[];
  /** Plugins kept at a load-order index (also against LOOT). */
  locked: { name: string; index: number }[];
}

/** Overwrite rule (PLAN Phase 9): file pattern → move into a mod or discard. */
export interface OverwriteRule {
  /** Case-insensitive; `*`, `?`, `**`; without `/` it matches a name at any depth. */
  pattern: string;
  /** `log`: the files stay, but are listed on the Logs page instead of the Overwrite page. */
  action: 'move' | 'log' | 'discard';
  /** Target mod for `move`. */
  target: string;
  enabled: boolean;
}

export interface OverwriteRules {
  rules: OverwriteRule[];
  /** Files of the overwrite folder the rules would take now (`rule` = index). */
  matches: { path: string; rule: number }[];
  /** Targets of enabled move rules that are not in the profile. */
  missingTargets: string[];
}

/** What a list of rules (saved or not) does with the files in the overwrite folder now. */
export interface OverwriteCoverage {
  /** Files each rule takes, by its index. */
  counts: number[];
  /** Files no rule takes. */
  uncovered: number;
}

/** Overwrite rules the AI suggested; the user adds or dismisses them on the Overwrite page. */
export interface OverwriteSuggestions {
  summary: string;
  rules: (Omit<OverwriteRule, 'enabled'> & { reason: string })[];
}

export interface OverwriteRulesResult {
  moved: number;
  discarded: number;
  /** Files of rules whose target mod is missing. */
  skipped: number;
  /** Files that could not be moved; the others were. */
  failed: number;
  /** Why the first of the failed files stayed. */
  error?: string | null;
  edit?: N.EditResult;
}

export interface PluginDetails {
  info: PluginInfo;
  overrides: { plugin: string; records: number }[];
  overriddenBy: { plugin: string; records: number }[];
  loot: LootPlugin | null;
  /** Plugins that list this one as a direct master, in load order. */
  dependents: string[];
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
    /** MO2's own notes and comments (plain text). */
    mo2Notes: string;
    endorsed: number | null;
    tracked: number | null;
    categories: number[];
  };
  path: string;
  notes: string;
  tags: string[];
  /** What the mod is for; null if nobody wrote one. */
  summary: { text: string; by: 'user' | 'ai'; forVersion: string; at: number } | null;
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
  mods: { index: number; name: string; match: 'name' | 'tags' | 'notes' | 'summary' }[];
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

/** AI CLIs the app can start in its terminal panel (PLAN 4.6.8). */
export type AgentId = 'claude' | 'codex' | 'gemini' | 'opencode';

/** Is an AI CLI installed? The app never installs, updates or configures it. */
export interface AgentStatus {
  id: AgentId;
  /** 'Claude Code' */
  displayName: string;
  /** 'Claude', for button labels */
  shortName: string;
  /** Who makes it: 'Anthropic', 'OpenAI', … */
  vendor: string;
  found: boolean;
  path: string | null;
  installUrl: string;
}

/** The AI CLIs and the one the user picked. */
export interface Agents {
  selected: AgentId;
  all: AgentStatus[];
}

/** Ready-made jobs for the AI CLI (the task catalogue in `utility/ai/tasks.ts`). */
export type TaskId =
  | 'check-after-update'
  | 'check-load-order'
  | 'sort-plugins'
  | 'sort-mods'
  | 'place-new-mods'
  | 'review-install-options'
  | 'pick-installer-options'
  | 'update-mods'
  | 'explain-mod'
  | 'summarize-mods'
  | 'clean-plugins'
  | 'analyze-crash'
  | 'analyze-freeze'
  | 'label-mods'
  | 'explain-log'
  | 'suggest-overwrite-rules';

/** A task with its arguments (names, a version, a log name, free text). */
export interface TaskCall {
  task: TaskId;
  args?: string[];
}

/** How to start the selected AI CLI in the terminal. */
export interface AgentLaunch {
  /** Shell command line that starts the CLI, with the task if there is one. */
  command: string;
  /** Null without a task. */
  task: AgentTaskInfo | null;
}

/** A task handed to the AI CLI, as the terminal shows and schedules it. */
export interface AgentTaskInfo {
  /** What to type into a CLI that already runs. */
  prompt: string;
  /** 'Explain mod: SkyUI' */
  title: string;
  /** Proposes changes to the setup: not at the same time as another such task. */
  changes: boolean;
}

export interface McpInfo {
  url: string;
  token: string;
}

/** A program of the instance (`[customExecutables]`) with the profile's output mod. */
export interface Executable {
  title: string;
  binary: string;
  arguments: string;
  workingDirectory: string | null;
  steamAppId: string;
  hide: boolean;
  toolbar: boolean;
  /** Mod that receives the program's new files instead of overwrite (per profile). */
  outputMod: string | null;
  /** CPUs the program runs on (`taskset -c` format, e.g. `0-3,6`; empty = all). */
  cpuAffinity: string;
  /** Read-only, from the backend. */
  exists?: boolean;
  outputModPath?: string | null;
  insideGame?: boolean;
  /** Starts the game (the game itself or its SKSE loader). */
  isGame?: boolean;
}

/** A tool that a mod brings along, ready to be added to the executables. */
export interface ModProgram {
  title: string;
  /** The file in the mod's folder; it is started inside the virtual `Data` folder. */
  binary: string;
  arguments: string;
  mod: string;
}

// ----- tool adapters (PLAN Phase 7) -----------------------------------------------------

export type ToolAutomation = 'builtin' | 'cli' | 'assisted' | 'gui';

export interface ToolParamDef {
  id: string;
  kind: 'plugin' | 'plugins' | 'mod' | 'text' | 'flag';
  required: boolean;
  description: string;
}

export interface ToolActionDef {
  id: string;
  title: string;
  automation: ToolAutomation;
  description: string;
  params: ToolParamDef[];
  output: 'data' | 'outputFolder' | 'outputMod' | 'none';
  outputMod: string | null;
  modifiesTargets: boolean;
}

export interface ToolDef {
  id: string;
  name: string;
  purpose: string;
  automation: ToolAutomation;
  actions: ToolActionDef[];
  notes: string;
  /** Where to get it (empty for built-in actions). */
  url: string;
}

/** What the built-in actions could be used on. */
export interface ToolCandidates {
  /** Active plugins that could get the ESL flag. */
  esl: { plugin: string; mod: string; records: number }[];
  /** Enabled mods whose loose files could go into BSAs. */
  bsa: { mod: string; plugin: string; files: number; textures: number }[];
  /** An analysis exists (the ESL list needs one). */
  analyzed: boolean;
}

export interface InstalledTool {
  id: string;
  name: string;
  automation: ToolAutomation;
  source: { kind: 'executable'; title: string } | { kind: 'mod'; mod: string; path: string };
  binary: string;
  exists: boolean;
  arguments: string;
  workingDirectory: string | null;
  steamAppId: string;
  outputModPath: string | null;
  /** Provided by another tool's program (xLODGen by SSEEdit in its LODGen mode). */
  via?: string;
}

/** The .NET runtimes a tool needs and the game's Wine prefix (Linux; `prefix` null otherwise). */
export interface ToolDotnet {
  prefix: string | null;
  needs: { framework: string; version: string; major: number; installed: boolean }[];
  installed: Record<string, string[]>;
}

/** A Nexus mod a tool needs next to it, and the mod of the list that comes from it. */
export interface ToolResource {
  def: { tool: string; name: string; modId: number; required: boolean; hint: string };
  mod: string | null;
}

/** What a downloaded tool archive holds (`toolArchiveInspect`). */
export interface ToolArchive {
  programs: { id: string; name: string; path: string }[];
  /** Distributed as a mod (BodySlide, Pandora, Nemesis): install it like a mod. */
  asMod: boolean;
  root: string;
  folder: string;
  target: string;
  /** Already installed there: installing updates it. */
  exists: boolean;
}

export interface ToolsInfo {
  catalog: ToolDef[];
  installed: InstalledTool[];
  resources: ToolResource[];
  /** Tools whose archive can come from Nexus (tool id → mod id). */
  nexusTools: { tool: string; modId: number }[];
  /** Where tools installed from archives go (`<instance>/tools`). */
  toolsDir: string;
  /** Path of the Mutagen helper `striptease-records`, if found. */
  recordsHelper: string | null;
}

export type ToolRunStatus = 'prepared' | 'running' | 'finished' | 'applied' | 'reverted' | 'failed';

export interface ToolRunFile {
  path: string;
  change: 'new' | 'modified' | 'deleted';
  size: number;
  origin: string | null;
  destination: string | null;
}

export interface ToolRun {
  id: string;
  tool: string;
  action: string;
  title: string;
  profile: string;
  params: Record<string, unknown>;
  status: ToolRunStatus;
  by: string;
  startedAt: number;
  finishedAt: number | null;
  exitCode: number | null;
  invocation: { program: string; args: string[]; cwd: string | null; steamAppId: number | null; deployed: boolean } | null;
  outputMod: string | null;
  files: ToolRunFile[];
  logs: { name: string; path: string; lines: number; tail: string[] }[];
  summary: Record<string, unknown> | null;
  notes: string[];
  error: string | null;
}

/** `summary` of a lodlite run, also while it runs. */
export interface LodBuildReport {
  /** Worlds with LOD in the load order (0 = not known yet). */
  worlds: number;
  /** Worlds built, including the current one. */
  built: number;
  upToDate: number;
  current: string | null;
  /** Tree models no LOD could be made for. */
  failedModels: string[];
}

export interface ToolRunRequest {
  tool: string;
  action: string;
  params: Record<string, unknown>;
  /** Which installation (binary path); default: the first one found. */
  binary?: string;
}

/** Short analysis of a crash log (`crashSummary`). */
export interface CrashSummary {
  name: string;
  path: string;
  modified: number;
  header: string[];
  exception: string | null;
  modules: { module: string; frames: number; firstFrame: number; mod: string | null }[];
  plugins: { plugin: string; mentions: number; mod: string | null }[];
  callStack: string[];
}

/** Damaged meshes and textures (`assetScan`, PLAN Phase 9). */
export interface AssetScan {
  checked: number;
  errors: number;
  warnings: number;
  files: {
    path: string;
    /** Mod, archive name or `Data`. */
    source: string;
    mod: string | null;
    issues: { severity: 'error' | 'warning'; message: string }[];
  }[];
  /** Paths a crash log names that no source provides. */
  missing: string[];
  truncated: boolean;
}

/** Freeze without a crash log (`freezeReport`, PLAN Phase 9). */
export interface FreezeReport {
  sessionStart: number | null;
  /** `loader`: from the SKSE loader log; `window`: guessed from the newest log. */
  sessionBasis: 'loader' | 'window' | null;
  sessionEnd: number | null;
  /** A crash log of the same session: it was a crash after all. */
  crashLog: string | null;
  /** SKSE plugin logs of the session, the last written first. */
  lastLogs: { name: string; mod: string | null; modified: number; tail: string[]; errors: number }[];
  papyrus: {
    path: string;
    modified: number;
    inSession: boolean;
    tail: string[];
    stackDumps: number;
    overstressed: number;
    errors: number;
    scripts: { script: string; count: number; mod: string | null }[];
  } | null;
  papyrusLog: string | null;
}

export interface LogFileInfo {
  name: string;
  path: string;
  kind: 'skse' | 'crash';
  size: number;
  modified: number;
  mod: string | null;
  matchedBy: 'dll' | 'prefix' | 'author' | null;
}

/** A program started by the app. */
export interface GithubCheckResult {
  repos: number;
  checked: number;
  updates: { mod: string; version: string; newest: string; url: string }[];
  errors: { mod: string; error: string }[];
}

export interface LaunchInfo {
  pid: number;
  title: string;
  profile: string;
  log: string;
  startedAt: number;
  /** `null` while it runs. */
  exitCode: number | null;
  error?: string;
  /** Files the overwrite rules sorted out after the program exited. */
  overwriteRules?: { moved: number; discarded: number };
  /** Plugins that were enabled at the start and are not in `plugins.txt` any more. */
  pluginsSwitchedOff?: { plugin: string; mod: string }[];
}

/** Data for the hover card of a mod. */
export interface ModHover {
  name: string;
  files: number;
  size: number;
  textures: { dds: number; k8: number; k4: number; k2: number; k1: number; smaller: number; sampled: number };
  plugins: { name: string; master: boolean; light: boolean }[];
  bsas: { name: string; size: number }[];
  winning: number;
  losing: number;
  overwrites: number;
  overwrittenBy: number;
  version: string;
  updateAvailable: boolean;
  /** What the mod is for (empty if there is no summary). */
  summary: string;
}

export interface PluginStatus {
  activeRegular: number;
  activeLight: number;
  maxRegular: number;
  maxLight: number;
  vr: boolean;
  vrEslSupport: boolean;
  warnings: string[];
  /** Active plugins with a master that is not loaded (and those that depend on them). */
  missingMasterPlugins: string[];
  /** Plugins switched off for missing masters, remembered per profile. */
  switchedOff: string[];
  /** Which of `switchedOff` have all masters loaded again. */
  restorable: string[];
}

/** Result of activating (and placing) the plugins of an installed mod. */
export interface AddPluginsResult {
  activated: number;
  /** Moved where LOOT sorts them. */
  placed: boolean;
  /** Why LOOT could not place them (they are active at the end then). */
  error: string | null;
  /** Plugins in the load order afterwards. */
  total: number;
  /** Where each activated plugin ended up (load-order index) and its neighbours. */
  plugins: { name: string; index: number; after: string | null; before: string | null }[];
}

export interface LootSortResult {
  moved: number;
  order: string[];
}

export interface LayoutProposal {
  separator: string;
  source: string;
  depth: number;
  last: string | null;
  collapsed: boolean;
  currentDepth: number;
  currentLast: string | null;
}

export type PluginFilterMode = 'all' | 'active' | 'problems' | 'loot' | 'conflicts' | 'eslEligible';

/** Terminal API, served on its own MessagePort (the terminal stream never goes over tRPC). */
export type TerminalApi = {
  /** Starts the user's shell in `cwd`; `command` (if any) is typed into it. */
  open(cwd: string, cols: number, rows: number, command?: string): number;
  write(id: number, data: string): void;
  resize(id: number, cols: number, rows: number): void;
  kill(id: number): void;
  /** Whether the selected AI CLI runs in the foreground of the terminal (false where unknown). */
  agentRunning(id: number): boolean;
};

/** Events on the terminal port: `{ t: 'pty', id, event }`. */
export interface TerminalMessage {
  t: 'pty';
  id: number;
  event: N.PtyEvent;
}

// ----- installing (PLAN Phase 5) ------------------------------------------------------

export type ArchiveKind = 'simple' | 'game' | 'reshade' | 'fomod' | 'bain' | 'unknown' | 'empty' | 'broken';
export type InstallMode = 'new' | 'replace' | 'merge';

export interface ModRef {
  index: number;
  name: string;
}

/** A shader package of ReShade's own list. */
export interface ReShadePackage {
  name: string;
  description: string;
  repository: string;
  required: boolean;
  /** ReShade's setup program preselects it. */
  preselected: boolean;
  /** A chosen preset uses its effects. */
  needed: boolean;
}

/** Result of `reshadeOptions`: what a ReShade mod can be built from. */
export interface ReShadeOptions {
  version: string | null;
  packages: ReShadePackage[];
  /** File names of the presets found; the first one becomes active. */
  presets: string[];
  /** Effects of the presets that no package has. */
  missing: string[];
}

/** Result of `inspectArchive`: what the install dialog needs. */
export interface ArchiveInspection {
  file: string;
  path: string;
  inDownloads: boolean;
  format: 'Zip' | 'SevenZip' | 'Rar';
  kind: ArchiveKind;
  /** Detected mod root inside the archive (`""` = archive root); kind `game`: the folder laid out like the game folder. */
  root: string | null;
  /** All folders of the archive (for choosing another root). */
  folders: string[];
  topFolders: string[];
  /** BAIN packages (numbered folders). */
  packages: string[];
  fomodName: string | null;
  fomodVersion: string | null;
  /** Suggested mod name: main files → mod name, optional files → file title. */
  suggested: string;
  candidates: string[];
  /** The installed mod this download is a copy or another version of. */
  installed: ModRef | null;
  files: number;
  size: number;
  meta: { modName: string; name: string; version: string; modId: number; isMain: boolean } | null;
}

export type FomodGroupKind = 'SelectExactlyOne' | 'SelectAtMostOne' | 'SelectAtLeastOne' | 'SelectAll' | 'SelectAny';
export type FomodPluginType = 'Required' | 'Recommended' | 'Optional' | 'CouldBeUsable' | 'NotUsable';
export type FomodRecordSource = 'installer' | 'reconstructed' | 'fomodPlus' | 'mo2Improved' | 'rememberChoices' | 'manual' | 'collection';

export interface FomodView {
  id: number;
  module: string;
  version: string;
  author: string;
  website: string;
  description: string;
  image: string | null;
  steps: {
    name: string;
    groups: { name: string; kind: FomodGroupKind; plugins: { name: string; description: string; image: string | null }[] }[];
  }[];
  /** The mod's recorded choices (reinstall). `marks`: [step, group, plugin, chosen 0/1]. */
  previous: {
    source: FomodRecordSource;
    confidence: number | null;
    sameInstaller: boolean;
    /** Every step, group and option is offered as it was then: the choices can be installed again as they are. */
    repeatable: boolean;
    hasChoices: boolean;
    marks: [number, number, number, number][];
    /** Groups where nothing was chosen: [step, group]. */
    none: [number, number][];
    choices: N.GroupChoice[];
  } | null;
}

/** Installer choices the AI suggested for an update (preselected in the wizard). */
export interface FomodSuggestion {
  /** The archive the choices are for. */
  file: string;
  choices: N.GroupChoice[];
  /** Why the AI picked an option or did not, by `step:group:option`. */
  notes: Record<string, string>;
  summary: string;
  at: number;
}

/** An update a change set left for installer choices. */
export interface PendingChoice {
  changeSet: number;
  mod: string;
  file: string;
  reason: string;
  suggested: boolean;
}

export interface FomodEvaluation {
  steps: { visible: boolean; groups: { types: FomodPluginType[]; selected: number[]; defaults: number[]; defaulted: boolean }[] }[];
  flags: Record<string, string>;
  dependenciesMet: boolean;
  files: number;
  missing: string[];
}

export interface FomodRecord {
  source: FomodRecordSource;
  module: string;
  version: string;
  configHash: string;
  /** Hash of what the installer offered (empty: unknown). */
  offer: string;
  archive: string;
  confidence: number | null;
  steps: { name: string; groups: { name: string; chosen: string[] }[] }[];
  flags: Record<string, string>;
  files: string[];
  uncertain: string[];
}

export interface FomodRecordInfo {
  record: FomodRecord | null;
  recordedAt: number | null;
  hasConfig: boolean;
  fomodPlus: boolean;
  archive: string | null;
  archiveExists: boolean;
}

export type ReviewKind = 'recommended' | 'required' | 'notUsable' | 'newStep';

export interface ReviewItem {
  kind: ReviewKind;
  step: string;
  group: string;
  option: string;
  description: string;
  /** The user's choice, when it is recommended too and the group takes only one option. */
  chosenInstead: string | null;
  key: string;
}

export interface ReviewEntry {
  mod: string;
  index: number;
  archive: string;
  items: ReviewItem[];
}

export interface ReconstructResult {
  mod: string;
  status: 'saved' | 'kept' | 'noArchive' | 'notFomod' | 'error';
  confidence?: number;
  uncertain?: string[];
  archive?: string;
  error?: string;
}

export interface FomodImportOffer {
  total: number;
  bySource: Partial<Record<FomodRecordSource, number>>;
}

// ----- Nexus (PLAN Phase 6) ---------------------------------------------------------------------

export type UpdateRisk = 'low' | 'medium' | 'high';

export interface NexusAccount {
  userId: number;
  name: string;
  isPremium: boolean;
  isSupporter: boolean;
  profileUrl: string;
}

export interface RateSnapshot {
  dailyLimit: number | null;
  dailyRemaining: number | null;
  dailyReset: string | null;
  hourlyLimit: number | null;
  hourlyRemaining: number | null;
  hourlyReset: string | null;
  requests: number;
  blockedUntil: number | null;
}

export interface NexusStatus {
  hasKey: boolean;
  account: NexusAccount | null;
  accountError: string | null;
  rate: RateSnapshot;
  keystore: 'keyring' | 'memory';
  baseUrl: string;
  userAgent: string;
  cdn: string;
  parallel: number;
}

export interface NxmHandlerStatus {
  /** The current handler: desktop file name (Linux) or command line (Windows). */
  current: string | null;
  /** The current handler is this app. */
  isOurs: boolean;
  /** What registering writes. */
  ours: string;
}

export type QueueStatus = 'queued' | 'waitingForNxm' | 'downloading' | 'paused' | 'done' | 'failed' | 'cancelled';

export interface QueueItem {
  id: number;
  dir: string;
  game: string;
  info: { modId: number; fileId: number; modName: string; name: string; version: string; category: number };
  fileName: string;
  status: QueueStatus;
  bytes: number;
  total: number;
  error: string | null;
  md5: string | null;
  addedAt: number;
  finishedAt: number | null;
  purpose: string;
  pageUrl: string;
  /** Bytes per second while downloading. */
  speed: number;
}

export interface UpdateCheckResult {
  nexusMods: number;
  checked: number;
  skipped: number;
  deferred: number;
  updates: number;
  updatedMods: string[];
  missing: string[];
  errors: { modId: number; error: string }[];
  rateLimited: string | null;
  rate: RateSnapshot;
  seconds: number;
}

export interface NexusFile {
  fileId: number;
  name: string;
  version: string;
  categoryId: number;
  categoryName: string;
  isPrimary: boolean;
  fileName: string;
  sizeInBytes: number | null;
  sizeKb: number | null;
  uploadedTimestamp: number;
  modVersion: string;
  description: string;
}

export interface UpdateCandidate {
  file: NexusFile;
  via: 'chain' | 'nameMatch' | 'singleMain';
  confidence: number;
}

/**
 * A file of the mod page that was not matched, with the reason; the user can still pick it.
 * `patch`: a newer update file that goes on top of the installed main file.
 */
export interface SkippedFile {
  fileId: number;
  name: string;
  version: string;
  why: 'installedUnknown' | 'otherLinked' | 'otherKind' | 'otherName' | 'notNewer' | 'similarName' | 'patch';
}

export interface UpdateHints {
  savegame: boolean;
  requirements: boolean;
  skse: boolean;
  gameVersions: string[];
  /** The changelog lines behind the flags. */
  lines: string[];
}

export interface ModUpdate {
  index: number;
  name: string;
  enabled: boolean;
  modId: number;
  version: string;
  newestVersion: string;
  updateAvailable: boolean;
  ignored: boolean;
  installedFiles: number[];
  installedFile: NexusFile | null;
  installedFileRemoved: boolean;
  /** Files that match the installed one, best first. */
  candidates: UpdateCandidate[];
  /** The other current files of the mod page (without the installed ones), newest first. */
  skipped: SkippedFile[];
  /** Changelog since the installed version, oldest first: [version, lines]. */
  changelog: [string, string[]][];
  hints: UpdateHints;
  risk: UpdateRisk;
  fomod: boolean;
  skse: { dlls: number; broken: number; updateMayFix: boolean; gameRuntime: string };
  downloaded: { fileId: number; file: string }[];
  nexus: { name: string; summary: string; author: string; updatedTimestamp: number; available: boolean; status: string } | null;
  checkedAt: number | null;
  filesKnown: boolean;
  url: string;
}

export interface DownloadTag {
  id: string;
  name: string;
  color: string;
  link: string;
  link_uid: string;
  position: 'top' | 'bottom';
  /** Keywords: downloads whose name matches get the tag automatically. */
  match: string[];
  protected: boolean;
  filter: boolean;
  label: boolean;
  pin: boolean;
  /** Removed from a download once it is installed. */
  clear: boolean;
  /** Installs from tagged downloads are enabled. */
  enable: boolean;
}

export interface DownloadTagsInfo {
  tags: DownloadTag[];
  importOffer: boolean;
  links: { tag: string; separator: number | null; name: string | null }[];
  /** Separators of the profile (list index, title) to link tags to. */
  separators: { index: number; name: string }[];
}

// ----- change sets, backups, questions (PLAN 4.6.6, 4.6.7, 4.10) ------------------------------

/** One operation of a change set (see crates/actions/striptease-changes/src/ops.rs). */
export type ChangeOp =
  | { op: 'enableMods'; mods: string[]; enabled: boolean; reason?: string }
  | { op: 'moveMods'; mods: string[]; winsOver?: string; losesTo?: string; intoSeparator?: string; reason?: string }
  | { op: 'activatePlugins'; plugins: string[]; active: boolean; reason?: string }
  | { op: 'movePlugins'; plugins: string[]; loadAfter?: string; loadBefore?: string; reason?: string }
  | { op: 'addLootRule'; plugin: string; loadAfter: string[]; group?: string; reason: string }
  | { op: 'removeLootRule'; plugin: string; reason?: string }
  | { op: 'lootSort'; reason?: string }
  | {
      op: 'labelMods';
      items: { mod: string; categories?: string[]; primary?: string; tags?: string[] }[];
      reason: string;
    }
  | {
      op: 'editFile';
      /** Mod the file is in; without it (and `saveTo`) an INI file of the profile. */
      mod?: string;
      path: string;
      edits?: { find: string; replace: string }[];
      /** Text of a new file (instead of `edits`). */
      content?: string;
      /** Mod that gets the changed copy (created if needed); the original stays. */
      saveTo?: string;
      reason: string;
    }
  | { op: 'updateMod'; mod: string; modId: number; fileId: number; version?: string; risk?: UpdateRisk; reason?: string }
  | {
      op: 'installFile';
      /** Mod to install over, or the name of a new one. */
      mod: string;
      /** Full path of the archive, or the name of a file in the downloads folder. */
      file: string;
      /** What the archive contained when it was proposed; anything else is not installed. */
      sha256?: string;
      version?: string;
      reason: string;
    };

/** A row of the new list near a moved entry. */
export interface ListRow {
  name: string;
  /** Index in the new list; both lists show it as the entry's number. */
  index: number;
  active: boolean;
  /** Enclosing separators, like `toPath`. */
  path?: string[];
}

export interface ListMove {
  name: string;
  from: number;
  to: number;
  /**
   * The new list around `to`: the entry itself and up to two rows on each side. Missing in
   * previews stored by older versions.
   */
  around?: ListRow[];
  /** Enclosing separators at the old position, outermost first (empty = top level); mods only. */
  fromPath?: string[];
  /** Enclosing separators at the new position, like `fromPath`. */
  toPath?: string[];
}

export interface ListDiff {
  moved: ListMove[];
  enabled: string[];
  disabled: string[];
  added: string[];
  removed: string[];
}

export interface LootRule {
  plugin: string;
  loadAfter: string[];
  group: string | null;
  reason: string;
  source: string;
  changeSet: number | null;
  addedAt: number;
}

export interface ChangePreview {
  mods: ListDiff;
  plugins: ListDiff;
  rules: { added: LootRule[]; removed: string[] };
  layoutChanges: string[];
  warnings: string[];
  /** Entries touched (mods + plugins + rules); the autonomy limit compares against it. */
  size: number;
  /** Disables mods or deactivates plugins (never applied without asking). */
  deactivates: boolean;
  lootSorted: boolean;
  /** `updateMod` operations: what gets installed (`downloaded` = archive already there). */
  updates?: PreviewUpdate[];
  /** `installFile` operations: archives from this computer. */
  installs?: PreviewInstall[];
  /** `labelMods` operations: categories and tags each mod gets (only changed mods). */
  labels?: PreviewLabel[];
  /** `editFile` operations: the files and what changes in them. */
  files?: PreviewFile[];
  computedAt: number;
  /** Set when a refresh could not compute the preview (e.g. a mod is gone). */
  error?: string;
}

export type ChangeStatus = 'pending' | 'queued' | 'applied' | 'rejected' | 'withdrawn' | 'undone' | 'failed';

export interface ChangeSet {
  id: number;
  createdAt: number;
  actor: string;
  profile: string;
  title: string;
  reason: string;
  ops: ChangeOp[];
  preview: ChangePreview | null;
  status: ChangeStatus;
  snapshotId: string | null;
  decidedAt: number | null;
  decidedBy: string | null;
  error: string | null;
  /** Only on undo results. */
  restore?: { missingMods: string[]; missingPlugins: string[]; filesLeft?: string[] };
  /** What applying did beyond the list (installed updates). */
  result?: { updates?: AppliedUpdate[]; labels?: { mod: string; categories: number[]; tags: string[] }[] } | null;
  /** Counts up when the AI changes the pending set (1: as first proposed). */
  revision: number;
}

export interface DiffLine {
  /** `gap`: unchanged lines that are left out. */
  kind: 'same' | 'removed' | 'added' | 'gap';
  line: number;
  text: string;
}

export interface PreviewFile {
  /** Mod the file is written to; null for the profile. */
  mod: string | null;
  /** The mod does not exist yet. */
  newMod: boolean;
  path: string;
  newFile: boolean;
  /** Mod whose file the result is based on, when it is written to another one. */
  copiedFrom: string | null;
  /** Every changed line, with a few unchanged ones around. */
  diff: DiffLine[];
}

/** A configuration file as `configFiles` lists it. */
export interface ConfigFile {
  path: string;
  size: number;
  /** Mod whose copy the game loads. */
  usedFrom: string | null;
}

export interface PreviewLabel {
  mod: string;
  categories: { before: string[]; after: string[] };
  tags: { before: string[]; after: string[] };
}

export interface PreviewUpdate {
  mod: string;
  modId: number;
  fileId: number;
  from: string;
  to: string | null;
  risk: UpdateRisk | null;
  reason: string | null;
  downloaded: string | null;
  enabled: boolean;
}

export interface PreviewInstall {
  mod: string;
  /** The mod does not exist yet. */
  newMod: boolean;
  path: string;
  size: number;
  /** Number of files; null when an installer decides. */
  files: number | null;
  from: string | null;
  to: string | null;
  enabled: boolean;
  /** Plugins the mod did not have; they are activated. */
  newPlugins: string[];
  reason: string;
}

/** An installed update, or an archive installed by `installFile` (without Nexus ids). */
export interface AppliedUpdate {
  mod: string;
  modId?: number;
  fileId?: number;
  /** The install made this mod (undo moves it to the trash folder). */
  createdMod?: boolean;
  newPlugins?: string[];
  file?: string;
  /** Installer choices were needed; nothing was installed for this mod. */
  needsChoices?: string;
  /** Installed afterwards with the installer dialogs (it needed choices). */
  byHand?: boolean;
  /** Left by this change set, but installed by now some other way (this file or a newer one). */
  installedSince?: boolean;
  skipped?: string;
  trashed?: string | null;
  files?: number;
  plugins?: string[];
}

export interface Autonomy {
  /** `propose`: every change set waits for approval; `small`: small ones apply at once. */
  level: 'propose' | 'small';
  /** Largest change set (entries touched) applied without asking at level `small`. */
  maxSize: number;
}

/** A tool run or game start the AI may do without asking, exactly as it is here. */
export interface AllowedRun {
  id: string;
  /** What runs, in words. */
  title: string;
  scope: {
    tool: string;
    action: string;
    params: Record<string, unknown>;
    /** The program file (null: built into the app). */
    binary: string | null;
    profile: string;
  };
}

export interface Question {
  id: number;
  instanceDir: string;
  question: string;
  choices: string[];
  allowText: boolean;
  context: string | null;
  askedAt: number;
  status: 'open' | 'answered' | 'dismissed' | 'timeout';
  answer: string | null;
}

export interface AiState {
  seq: number;
  /** Increases when a change set, undo or restore changed the instance's lists. */
  editSeq: number;
  open: ChangeSet[];
  /** Open change sets the AI asked to apply (waiting for a decision now). */
  requested: number[];
  /** Open change sets being applied right now, with their update downloads (queue ids). */
  applying: { id: number; downloads: number[] }[];
  questions: Question[];
  /** Mods waiting for the AI CLI to sort them in (it has not started on them yet). */
  modsToPlace: string[];
  autonomy: Autonomy;
  allowedRuns: AllowedRun[];
}

export interface LootGroup {
  name: string;
  after: string[];
  description: string | null;
}

export interface LootRules {
  rules: LootRule[];
  groups: LootGroup[];
  groupsError: string | null;
}

export type SnapshotKind = 'backup' | 'auto' | 'beforeRestore' | 'imported';
export type BackupSource = 'snapshot' | 'mo2' | 'session' | 'mo2Improved';

export interface BackupInfo {
  id: string;
  source: BackupSource;
  kind: SnapshotKind | null;
  name: string;
  note: string;
  createdAt: number;
  changeSet: number | null;
  mods: number | null;
  modsActive: number | null;
  plugins: number | null;
  pluginsActive: number | null;
  hasLayout: boolean;
  hasRules: boolean;
  hasInis: boolean;
  editable: boolean;
}

export interface BackupPreview {
  id: string;
  name: string;
  note: string;
  createdAt: number;
  mods: ListDiff | null;
  plugins: ListDiff | null;
  missingMods: string[];
  newMods: string[];
  missingPlugins: string[];
  newPlugins: string[];
  layoutChanges: string[];
  inis: string[];
  rules: { restored: string[]; removed: string[] } | null;
}

export interface RestoreResult {
  missingMods: string[];
  missingPlugins: string[];
  before: string;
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
  /** Sets or clears (empty text) the summary; `by` is `user` or `ai`. False if the AI was refused over a user text. */
  setModSummary(handle: number, index: number, text: string, by: 'user' | 'ai'): boolean;
  setModTags(handle: number, index: number, tags: string[]): void;
  allTags(handle: number): N.TagCount[];
  pluginRows(handle: number, start: number, count: number): N.PluginRow[];
  /** Position of a plugin in the filtered list, `null` when the filter hides it. */
  pluginVisiblePosition(handle: number, name: string): number | null;
  setPluginFilter(handle: number, text: string, mode?: PluginFilterMode): number;
  setPluginSort(handle: number, key: PluginSortKey, desc: boolean): number;
  pluginDetails(handle: number, index: number): PluginDetails;
  skseReport(handle: number, target?: string): SkseReport;
  /** Exterior cells the active plugins touch; reads every active plugin on first use. */
  heatmap(handle: number, force?: boolean): Promise<Heatmap>;
  /** Landscape heights of one world (its `id`) as flat records `x, y, h0 … h24`: 5×5 samples per cell. */
  heatmapHeights(handle: number, world: string): Promise<number[]>;
  /** Terrain LOD levels of a worldspace, coarsest first, with the tile size the map gets from each; needs `dataOpen`. */
  terrainLevels(handle: number, world: string): Promise<TerrainLevel[]>;
  /** The world at one level as a single image; `x`, `y`, `w`, `h` in cells. */
  terrainOverview(
    handle: number,
    world: string,
    level: number,
    tilePx: number,
  ): Promise<{ x: number; y: number; w: number; h: number; url: string } | null>;
  /** Terrain LOD tiles of one level at the given south-west cells (x, y pairs), as PNG data URLs. */
  terrainTiles(handle: number, world: string, level: number, coords: number[]): Promise<{ x: number; y: number; url: string }[]>;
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
  agents(): Agents;
  setAgent(id: AgentId): Agents;
  /**
   * Writes the project files of the selected AI CLI into the instance folder and returns
   * how to start it with `task`; null when the CLI is not installed.
   */
  agentLaunch(instanceDir: string, task: TaskCall | null): AgentLaunch | null;

  // Editing the mod list (PLAN Phase 4, 4.10). Indices are full-list indices (ModRow.index).
  writeStatus(handle: number): N.WriteStatus;
  setModsEnabled(handle: number, indices: number[], enabled: boolean): Promise<N.EditResult>;
  moveMods(handle: number, indices: number[], target: number, into?: number, depth?: number): Promise<N.EditResult>;
  createSeparator(handle: number, name: string, before: number, members: number[], group: boolean): Promise<N.EditResult>;
  setGroup(handle: number, index: number, group: boolean): Promise<N.EditResult>;
  setSeparatorDepth(handle: number, index: number, depth: number): Promise<N.EditResult>;
  renameMod(handle: number, index: number, newName: string): Promise<N.EditResult>;
  removeMods(handle: number, indices: number[]): Promise<N.EditResult>;
  orderFromProfile(handle: number, from: string): Promise<N.EditResult>;
  refreshSession(handle: number): Promise<N.EditResult>;
  setCollapsed(handle: number, indices: number[], collapsed: boolean): number;
  setAllCollapsed(handle: number, collapsed: boolean): number;
  setPinned(handle: number, indices: number[], pinned: boolean): N.ModRow[];
  pinnedRows(handle: number): N.ModRow[];
  /** Pins MO2 Improved stored for this profile, offered once (empty afterwards). */
  mo2ImprovedPins(handle: number): string[];
  importMo2ImprovedPins(handle: number, accept: boolean): N.ModRow[];
  /** Glob patterns of files whose conflicts do not count (per instance). */
  ignoredConflicts(handle: number): string[];
  setIgnoredConflicts(handle: number, patterns: string[]): Promise<N.EditResult>;
  setFocus(handle: number, indices: number[]): number;
  jumpCandidates(handle: number, query: string, limit: number): N.ModRow[];
  revealMod(handle: number, index: number): number | null;
  modHover(handle: number, index: number): Promise<ModHover>;
  modConflictFiles(
    handle: number,
    index: number,
    kind: 'all' | 'winning' | 'losing',
    filter: string,
    offset: number,
    limit: number,
  ): N.ConflictFilePage;
  layoutImportPreview(handle: number): LayoutProposal[];
  layoutImportApply(handle: number): Promise<N.EditResult>;

  // Plugins.
  setPluginsActive(handle: number, names: string[], active: boolean): number;
  movePlugins(handle: number, names: string[], target: number): void;
  lootSortPlugins(handle: number, apply: boolean): Promise<LootSortResult>;
  pluginStatus(handle: number): PluginStatus;
  /** Switches off the plugins with missing masters; returns how many. */
  disableMissingMasterPlugins(handle: number): number;
  pluginPins(handle: number): PluginPins;
  /** `last`, `lock` or `none`; returns how many plugins moved. */
  pinPlugins(handle: number, names: string[], mode: 'last' | 'lock' | 'none'): number;
  /** Switches the remembered plugins back on whose masters are loaded again. */
  restoreMissingMasterPlugins(handle: number): number;

  // Profiles (by instance folder; the UI reopens its session afterwards).
  listProfiles(dir: string): N.ProfileInfo[];
  createProfile(dir: string, name: string, template: string | null, localSettings: boolean, localSaves: boolean): void;
  copyProfile(dir: string, from: string, to: string): void;
  renameProfile(dir: string, from: string, to: string): void;
  removeProfile(dir: string, name: string): string;
  selectProfile(dir: string, name: string): void;
  setProfileSettings(dir: string, name: string, localSettings: boolean, localSaves: boolean): void;

  // Executables and launching.
  listExecutables(dir: string, profile: string): Executable[];
  defaultExecutables(dir: string, profile: string): Executable[];
  /** Tools inside enabled mods (BodySlide, Pandora, Nemesis, …) that are not in the list yet. */
  modPrograms(handle: number): ModProgram[];
  saveExecutables(dir: string, profile: string, list: Executable[]): void;
  launch(dir: string, profile: string, title: string): LaunchInfo;
  launches(): LaunchInfo[];

  // Tool adapters (PLAN Phase 7).
  toolsInfo(handle: number): ToolsInfo;
  toolCandidates(handle: number): Promise<ToolCandidates>;
  toolArchiveInspect(handle: number, file: string): ToolArchive;
  /** Extracts a tool into the tools folder; returns its programs (for the Run page). */
  toolArchiveInstall(
    handle: number,
    file: string,
  ): Promise<{ folder: string; programs: { id: string; name: string; binary: string; arguments: string }[] }>;
  toolDotnet(handle: number, tool: string): ToolDotnet;
  /** Downloads Microsoft's .NET runtime installer and runs it in the game's Wine prefix (Linux). */
  installDotnet(dir: string, framework: string, major: number): Promise<void>;
  /** Whether xEdit, BodySlide & Co. find the game through the registry. */
  gameRegistry(handle: number): GameRegistry;
  /**
   * Writes the missing entries: Linux imports them into the Wine prefix; Windows opens
   * regedit (administrator prompt). Returns the new state.
   */
  fixGameRegistry(dir: string, handle: number): Promise<GameRegistry>;
  /** Moves a tool folder below `<instance>/tools` to the trash. */
  toolFolderTrash(handle: number, folder: string): void;
  toolIgnoredDirty(handle: number): string[];
  toolIgnoreDirty(handle: number, plugin: string, ignore: boolean): string[];
  /** Queues the newest main file of a Nexus tool or tool resource; returns the queue id. */
  toolNexusDownload(handle: number, modId: number): Promise<number>;
  /** Starts a tool action (built-in ones run at once); resolves when it was started. */
  toolRun(dir: string, profile: string, request: ToolRunRequest): Promise<ToolRun>;
  toolRuns(dir: string, limit: number): ToolRun[];
  /** Stops a run that has no window of its own to close. */
  toolRunCancel(id: string): void;
  toolRunApply(dir: string, profile: string, id: string): Promise<ToolRun>;
  toolRunRevert(dir: string, profile: string, id: string): Promise<ToolRun>;
  /** Plugins that change the same records as `plugin` with different content. */
  recordConflicts(
    handle: number,
    plugin: string,
    limit: number,
  ): Promise<{
    plugin: string;
    candidates: number;
    total: number;
    conflicts: { plugin: string; differing: number; identical: number; loadsAfter: boolean }[];
    ms: number;
  }>;
  skseLogs(handle: number): LogFileInfo[];
  readSkseLog(
    handle: number,
    /** Name, or path as listed (several logs can have the same name). */
    name: string,
    grep: string | null,
    maxBytes: number,
  ): { name: string; path: string; size: number; truncated: boolean; text: string };

  // Overwrite folder.
  overwriteEntries(handle: number, path: string): N.OverwriteEntry[];
  overwriteToMod(handle: number, paths: string[], modName: string): Promise<N.EditResult>;
  overwriteToNewMod(handle: number, paths: string[], name: string): Promise<N.EditResult>;
  overwriteDiscard(handle: number, paths: string[]): Promise<N.EditResult>;
  modNames(handle: number): string[];
  overwriteRules(handle: number): OverwriteRules;
  setOverwriteRules(handle: number, rules: OverwriteRule[]): void;
  overwriteCoverage(handle: number, rules: OverwriteRule[]): OverwriteCoverage;
  overwriteSuggestions(dir: string): OverwriteSuggestions;
  /** Forgets the suggestions with these patterns (added to the rules or not wanted). */
  dropOverwriteSuggestions(dir: string, patterns: string[]): void;
  /** Creates the missing target mods of the saved rules (empty, enabled). */
  overwriteRulesCreateTargets(handle: number): Promise<N.EditResult>;
  overwriteRulesApply(handle: number): Promise<OverwriteRulesResult>;

  // Installing (PLAN Phase 5).
  downloadsList(handle: number): Promise<N.DownloadRow[]>;
  detectDownloadKinds(handle: number, files: string[]): Promise<string[]>;
  inspectArchive(handle: number, file: string): Promise<ArchiveInspection>;
  /** Reading the installer of `file` for `inspectArchive` or `fomodOpen` (unpacked bytes). */
  archiveReadProgress(file: string): { done: number; total: number } | null;
  fomodOpen(handle: number, file: string, modName?: string): Promise<FomodView>;
  fomodEvaluate(id: number, choices: N.GroupChoice[]): FomodEvaluation;
  fomodImages(id: number, paths: string[]): Promise<Record<string, string | null>>;
  fomodClose(id: number): void;
  installArchive(handle: number, options: N.InstallOptions): Promise<N.InstallResult>;
  /** Shader packages for a ReShade mod and which of them the preset files need (asks the web). */
  reshadeOptions(file: string, presets: string[]): Promise<ReShadeOptions>;
  /** Downloads the packages and builds the mod as an archive in the downloads folder; returns its file name. */
  reshadeBuild(handle: number, file: string, packages: string[], presets: string[]): Promise<string>;
  /** Activates plugins of an installed mod; `place`: where LOOT sorts them (others stay). */
  addPlugins(handle: number, names: string[], place: boolean): Promise<AddPluginsResult>;
  fomodRecord(handle: number, index: number): FomodRecordInfo;
  /** Marks mods as config mods or removes the mark; returns the number of visible rows. */
  setConfigMods(handle: number, indices: number[], on: boolean): Promise<number>;
  setFomodMarker(handle: number, indices: number[], on: boolean): Promise<number>;
  fomodReconstruct(handle: number, indices: number[], force: boolean): Promise<ReconstructResult[]>;
  fomodReview(handle: number): Promise<ReviewEntry[]>;
  fomodReviewDismiss(handle: number, modName: string, keys: string[]): void;
  fomodImportOffer(handle: number): Promise<FomodImportOffer | null>;
  fomodImport(handle: number, accept: boolean): Promise<number>;

  // Nexus (PLAN Phase 6). The key goes to the OS keyring and is never read back.
  nexusStatus(): NexusStatus;
  nexusSetKey(key: string): Promise<NexusAccount>;
  nexusClearKey(): void;
  nexusRefreshAccount(): Promise<NexusAccount>;
  nexusSetDownloadOptions(cdn: string, parallel: number): void;
  nexusCheckUpdates(handle: number, force: boolean): Promise<UpdateCheckResult>;
  nexusCheckProgress(): { running: boolean; done: number; total: number };
  /** Installing the `updateMod` and `installFile` operations of the change set being applied. */
  updateApplyProgress(): { running: boolean; done: number; total: number; current: string };
  nexusUpdates(handle: number, all: boolean): Promise<{ game: string; mods: ModUpdate[] }>;
  nexusIgnoreUpdate(handle: number, indices: number[], ignore: boolean): Promise<number>;
  /** Looks again which mods are up to date (after installing a patch), without a request. */
  nexusSettleUpdates(handle: number): Promise<void>;
  /** Mods without a Nexus ID and those whose archive name gives one. */
  nexusIdCandidates(handle: number): NexusIdCandidates;
  /** Writes the Nexus ID read from the archive name into the mods' meta.ini; returns how many. */
  /** How many mods have a GitHub repository as their web page (no request). */
  githubModCount(handle: number): number;
  /** Newest GitHub release of the mods whose web page is a GitHub repository. */
  githubCheckUpdates(handle: number): Promise<GithubCheckResult>;
  /** Sets the web page of a mod from outside Nexus (`url` in `meta.ini`); empty clears it. */
  setModSourceUrl(handle: number, index: number, url: string): Promise<void>;
  /** Sets the installed version of a mod by hand (`version` in `meta.ini`); it must not be empty. */
  setModVersion(handle: number, index: number, version: string): Promise<void>;
  nexusIdsFill(handle: number, indices: number[]): Promise<number>;
  nexusFixVersions(handle: number, indices: number[]): Promise<{ changed: { mod: string; from: string; to: string }[]; unknown: string[] }>;
  nexusEndorse(handle: number, index: number, endorse: boolean): Promise<string>;
  /** The user's endorsements for the instance's game: mod id → `Endorsed` / `Abstained`. */
  nexusEndorsements(handle: number): Promise<Record<number, string>>;
  /** Endorses or abstains by Nexus mod id (also for downloads and tools). */
  nexusEndorseId(handle: number, modId: number, endorse: boolean): Promise<string>;
  downloadQueue(): { seq: number; items: QueueItem[] };
  downloadAdd(handle: number, modId: number, fileId: number, purpose: string): number;
  downloadPause(id: number): void;
  downloadResume(id: number): void;
  downloadCancel(id: number): void;
  downloadClear(ids: number[] | null): void;
  redownload(
    handle: number,
    indices: number[],
  ): Promise<{
    queued: { mod: string; fileId: number; file: string; id: number }[];
    skipped: { mod: string; fileId?: number; reason: string }[];
    premium: boolean;
  }>;
  nxmStatus(): NxmHandlerStatus;
  /** Returns the previous handler (kept to restore it). */
  nxmRegister(): string | null;
  nxmUnregister(previous: string | null): void;
  /** `collection`: a link to a collection, for the UI to open. */
  nxmEvents(since: number): { url: string; at: number; id?: number; error?: string; collection?: boolean }[];
  collectionPreview(handle: number, url: string): Promise<CollectionPreview>;
  /** Prepares a collection in a new profile; `without`: file ids of optional mods to leave out. */
  collectionStart(handle: number, slug: string, revision: number, profile: string, without: number[]): Promise<void>;
  /** Download of a collection's own archive (`collectionStart`, `collectionChanges`). */
  collectionFetchProgress(): { done: number; total: number } | null;
  collections(handle: number): Promise<CollectionView[]>;
  /** Installs what is missing in the background; the profile must be the collection's. */
  collectionRun(handle: number, slug: string): Promise<void>;
  /** `enough`: finish without the files that are not downloaded yet. */
  collectionStop(handle: number, slug: string, enough: boolean): void;
  /**
   * The user installed an open mod as `modName`, or (null) leaves it out. `own`: the mod was there before, so it stays
   * when the collection is removed.
   */
  collectionSettle(handle: number, slug: string, entry: number, modName: string | null, own: boolean): Promise<void>;
  collectionChanges(handle: number, slug: string): Promise<CollectionChanges>;
  /** Goes on to `revision` without the changes in `declined`; `collectionRun` installs it. */
  collectionUpdate(handle: number, slug: string, revision: number, declined: string[]): Promise<void>;
  /** Moves its mods to the trash; returns its profile. */
  collectionRemove(handle: number, slug: string): Promise<string>;
  downloadTags(handle: number): DownloadTagsInfo;
  downloadTagSave(handle: number, tag: Partial<DownloadTag> & { name: string }): string;
  downloadTagRemove(handle: number, id: string): void;
  downloadTagsSet(handle: number, files: string[], tag: string, on: boolean): void;
  downloadTagLink(handle: number, tag: string, separator: number | null, position: 'top' | 'bottom'): void;
  downloadTagsImport(handle: number, accept: boolean): number;
  downloadInstallTarget(handle: number, file: string): { into?: number; target?: number; enable: boolean; tag?: string };
  downloadsHide(handle: number, files: string[], hidden: boolean): number;
  downloadsDelete(
    handle: number,
    files: string[],
    includeFomod: boolean,
  ): Promise<{ deleted: string[]; skipped: { file: string; reason: string }[] }>;
  downloadsCleanupPreview(
    handle: number,
    removedOnly: boolean,
  ): Promise<{ files: string[]; kept: { file: string; reason: string }[]; bytes: number }>;

  // Change sets, AI questions, autonomy (PLAN 4.6.6, 4.6.7). By instance folder: change
  // sets belong to the instance and name their profile.
  aiState(dir: string): Promise<AiState>;
  /** Long poll: resolves with the event counter once it exceeds `since` (or on timeout). */
  aiWait(since: number, timeoutMs: number): Promise<number>;
  /**
   * Adds mods the AI CLI should sort in. Returns whether the task place-new-mods must be
   * handed to it; false when it already waits there and will take these mods too.
   */
  queueModsToPlace(dir: string, names: string[]): boolean;
  /** Forgets the mods waiting to be sorted in. */
  clearModsToPlace(dir: string): void;
  changeSets(dir: string, openOnly: boolean, limit: number): Promise<ChangeSet[]>;
  /** `revision`: the one the user saw; fails when the AI changed the set since. */
  changeSetApply(dir: string, id: number, revision: number): Promise<ChangeSet>;
  /** Stops a running apply (downloads cancelled, installs rolled back; the set stays pending). */
  changeSetCancelApply(dir: string, id: number): boolean;
  /** Records that an update which needed installer choices was installed by hand. */
  changeSetUpdateByHand(dir: string, id: number, mod: string): Promise<ChangeSet>;
  /** Installer choices the AI suggested, by mod name. */
  fomodSuggestions(dir: string): Record<string, FomodSuggestion>;
  /** What this instance's mod setup should achieve (style, focus); read by the AI. */
  setupGoals(dir: string): string;
  setSetupGoals(dir: string, text: string): void;
  changeSetReject(dir: string, id: number, note?: string): Promise<ChangeSet>;
  changeSetUndo(dir: string, id: number): Promise<ChangeSet>;
  changeSetRefresh(dir: string, id: number): Promise<ChangeSet>;
  /** A change by the user, as a change set applied at once (undoable). */
  userChange(dir: string, profile: string, title: string, ops: ChangeOp[]): Promise<ChangeSet>;
  setAutonomy(dir: string, value: Autonomy): Autonomy;
  /** Takes back the permission for a run (`AiState.allowedRuns`): the AI has to ask again. */
  allowedRunRemove(dir: string, id: string): void;
  answerQuestion(id: number, answer: string | null): void;
  lootRules(dir: string, profile: string): Promise<LootRules>;

  // Named backups (PLAN 4.10).
  backups(handle: number): BackupInfo[];
  backupCreate(handle: number, name: string, note: string): { id: string; name: string };
  backupEdit(handle: number, id: string, name: string, note: string): void;
  backupRemove(handle: number, id: string): void;
  backupPreview(handle: number, id: string): Promise<BackupPreview>;
  backupRestore(handle: number, id: string, parts: N.RestoreParts): Promise<RestoreResult>;
  mo2ImprovedSnapshotsOffer(handle: number): number;
  importMo2ImprovedSnapshots(handle: number, accept: boolean): number;

  /** Synthetic slice of `rows` × 64 bytes for IPC throughput measurements. */
  // Phase 8: Data tab, archives, file previews, mod files, saves, categories.
  dataOpen(handle: number): Promise<N.DataSummary>;
  dataSetView(handle: number, text: string, conflictsOnly: boolean, source: string, origin: string | null): number;
  dataToggle(handle: number, path: string, expanded: boolean): number;
  dataCollapseAll(handle: number): number;
  dataRows(handle: number, start: number, count: number): N.DataRow[];
  dataProviders(handle: number, path: string): N.DataProvider[];
  dataArchives(handle: number): N.ArchiveRow[];
  archiveFiles(handle: number, name: string, filter: string, limit: number): string[];
  dataPreview(handle: number, path: string, origin: number | null, maxDim: number): Promise<N.FilePreview>;
  /** `all` (loose; with `archives` also mod archives), `mod` (target = mod), `crash` (target = log, null = newest). */
  assetScan(handle: number, scope: 'all' | 'mod' | 'crash', target: string | null, archives: boolean): Promise<AssetScan>;
  modFiles(
    handle: number,
    index: number,
    filter: string,
    exts: string,
    showHidden: boolean,
    offset: number,
    limit: number,
  ): Promise<N.ModFilePage>;
  modFolderPath(handle: number, index: number): string;
  modFilePath(handle: number, index: number, path: string): string;
  modFilePreview(handle: number, index: number, path: string, maxDim: number): Promise<N.FilePreview>;
  writeModFile(handle: number, index: number, path: string, text: string): Promise<void>;
  setFilesHidden(handle: number, index: number, paths: string[], hidden: boolean): Promise<N.EditResult>;
  savesList(handle: number): Promise<N.SaveList>;
  /** Moves the profile's orphaned SKSE co-saves to the trash; returns how many. */
  savesDeleteOrphanedCoSaves(handle: number): Promise<number>;
  saveDetails(handle: number, file: string): Promise<N.SaveDetails>;
  categoriesList(handle: number): N.CategoryRow[];
  modCategories(handle: number, index: number): number[];
  setModCategories(
    handle: number,
    indices: number[],
    ids: number[],
    mode: 'set' | 'add' | 'remove',
    primary: number | null,
  ): Promise<N.EditResult>;
  saveCategories(handle: number, categories: N.CategoryInput[]): Promise<N.EditResult>;
  /** `null` = all, `0` = without category; returns the filtered row count. */
  setCategoryFilter(handle: number, id: number | null): number;
  /** Separator above each named mod (`null` if none). */
  modSeparators(handle: number, names: string[]): (string | null)[];
  crashSummary(handle: number, name: string | null): CrashSummary;
  freezeReport(handle: number): FreezeReport;

  benchSlice(rows: number): Uint8Array;
  mcpInfo(): McpInfo;
};
