// Utility process: hosts the Rust addon, the backend RPC server, the terminal backend
// and the MCP server.
import type { MessagePortMain } from 'electron';

import type {
  AssetScan,
  FreezeReport,
  GameRegistry,
  PluginPins,
  OverwriteRules,
  OverwriteRulesResult,
  ArchiveInspection,
  CrashSummary,
  BackupInfo,
  BackupPreview,
  RestoreResult,
  BackendApi,
  ChangeEntry,
  EditResult,
  Executable,
  FomodEvaluation,
  FomodImportOffer,
  FomodRecordInfo,
  FomodView,
  LayoutProposal,
  LootSortResult,
  AddPluginsResult,
  ModHover,
  NexusIdCandidates,
  PluginStatus,
  LootResult,
  McpInfo,
  ModDetails,
  PluginDetails,
  ReconstructResult,
  ReShadeOptions,
  ReviewEntry,
  SearchResult,
  SkseReport,
  Heatmap,
  TerrainLevel,
  SystemStatus,
  TreeStats,
  Whiteout,
  DownloadTagsInfo,
  ModUpdate,
  NexusAccount,
  NexusStatus,
  NxmHandlerStatus,
  QueueItem,
  GithubCheckResult,
  UpdateCheckResult,
  ToolArchive,
  ToolCandidates,
  ToolDotnet,
  ModProgram,
  ToolsInfo,
  LogFileInfo,
} from '../shared/backend-api';
import type { CollectionChanges, CollectionPreview, CollectionView } from '../shared/collections';
import { serve, type Endpoint } from '../shared/rpc';
import * as fomodSuggest from './ai/fomod-suggest';
import * as overwriteSuggest from './ai/overwrite-suggest';
import * as goals from './ai/goals';
import { askAgain } from './ai/allowed-runs';
import * as changes from './ai/changes';
import { queueModsToPlace, takeModsToPlace } from './ai/place-queue';
import * as events from './events';
import { agentLaunch, agents, setAgent } from './ai/agents';
import { masterlistFiles, masterlistStatus, updateMasterlist } from './masterlist';
import { startMcpServer } from './ai/mcp';
import { native } from './native';
import { bundledBin, installHelper, installedBin } from './paths';
import { launch, launches } from './launch';
import { initNexus, nxmCommand, nxmEvents, nxmLink, refreshNxmHandler } from './nexus';
import { addPlugins, analyze, closeSession, edited, editedInstance, isVr, lootSort, openUiSession, sessionInfo } from './sessions';
import { serveTerminal } from './terminal';
import * as toolRuns from './tool-runs';
import * as toolSetup from './tool-setup';

function endpointFor(port: MessagePortMain): Endpoint {
  port.start();
  return {
    post: (m) => port.postMessage(m),
    onMessage: (h) => port.on('message', (e) => h(e.data)),
  };
}

initNexus();
refreshNxmHandler();
toolSetup.configureTools();

let mcp: McpInfo | undefined;
const mcpReady = startMcpServer(Number(process.env.STRIPTEASE_MCP_PORT ?? 0), undefined, true).then((info) => {
  mcp = info;
  process.parentPort.postMessage({ mcp: info });
  return info;
});

// The AI CLI's .mcp.json references the bridge: give it a stable path outside the app
// bundle. (striptease-launch has its own install step for Steam launch options.)
let bridge: string | null = null;
try {
  bridge = installHelper('striptease-mcp');
} catch (e) {
  console.error('installing helper binaries failed:', e);
}

/** Wraps an editing call: stale MCP sessions of the instance are closed afterwards. */
const edit =
  <A extends unknown[]>(f: (h: number, ...a: A) => Promise<EditResult>) =>
  async (h: number, ...a: A): Promise<EditResult> =>
    edited(h, await f(h, ...a));
const byDir =
  <A extends unknown[], R>(f: (dir: string, ...a: A) => R) =>
  (dir: string, ...a: A): R => {
    const r = f(dir, ...a);
    editedInstance(dir);
    return r;
  };

const api: BackendApi = {
  version: () => native.version(),
  openSession: (dir, profile, useCache) => openUiSession(dir, profile, useCache),
  closeSession: (h) => closeSession(h),
  modRows: (h, start, count) => native.modRows(h, start, count),
  setModFilter: (h, text, flags) => native.setModFilter(h, text, flags),
  setModSort: (h, key, desc) => native.setModSort(h, key, desc),
  modConflicts: (h, index) => native.modConflicts(h, index),
  treeChildren: (h, path) => native.treeChildren(h, path),
  searchFiles: (h, q, limit) => native.searchFiles(h, q, limit),
  instanceInfo: (dir) => native.instanceInfoSync(dir),
  createInstance: (dir, gamePath, edition) => native.createInstance(dir, gamePath, edition),
  detectGames: () => native.detectGames(),

  analyze: (h, force) => analyze(h, force),
  modFlagCounts: (h) => native.modFlagCounts(h),
  modDetails: (h, index) => native.modDetails(h, index) as ModDetails,
  setModNotes: (h, index, notes) => native.setModNotes(h, index, notes),
  setModSummary: (h, index, text, by) => native.setModSummary(h, index, text, by),
  setModTags: (h, index, tags) => native.setModTags(h, index, tags),
  allTags: (h) => native.allTags(h),
  pluginRows: (h, start, count) => native.pluginRows(h, start, count),
  pluginVisiblePosition: (h, name) => native.pluginVisiblePosition(h, name) ?? null,
  setPluginFilter: (h, text, mode) => native.setPluginFilter(h, text, mode),
  setPluginSort: (h, key, desc) => native.setPluginSort(h, key, desc),
  pluginDetails: (h, index) => native.pluginDetails(h, index) as PluginDetails,
  skseReport: (h, target) => native.sessionSkseReport(h, target) as SkseReport,
  heatmap: async (h, force) => JSON.parse(await native.sessionHeatmap(h, force)) as Heatmap,
  heatmapHeights: async (h, world) => JSON.parse(await native.sessionHeatmapHeights(h, world)) as number[],
  terrainOverview: async (h, world, level, tilePx) => JSON.parse(await native.dataTerrainOverview(h, world, level, tilePx)),
  terrainLevels: async (h, world) => JSON.parse(await native.dataTerrainLevels(h, world)) as TerrainLevel[],
  terrainTiles: async (h, world, level, coords) => JSON.parse(await native.dataTerrainTiles(h, world, level, coords)),
  lootReport: (h) => native.sessionLootReport(h) as LootResult,
  whiteouts: (h) => native.sessionWhiteouts(h) as Whiteout[],
  removeWhiteouts: (h, paths) => native.removeSessionWhiteouts(h, paths),
  search: (h, q, limit) => native.searchAll(h, q, limit) as SearchResult,
  changeHistory: (h, limit) => native.changeHistory(h, limit) as ChangeEntry[],
  systemStatus: () => native.systemStatus([installedBin('striptease-launch'), bundledBin('striptease-launch')]) as SystemStatus,
  masterlistStatus: (vr) => masterlistStatus(vr),
  updateMasterlist: (vr) => updateMasterlist(vr),

  treeStats: async (dir, profile) => (await native.treeStats(dir, profile)) as TreeStats,
  agents: () => agents(),
  setAgent: (id) => setAgent(id),
  agentLaunch: (dir, task) => agentLaunch(dir, bridge, task),

  writeStatus: (h) => native.writeStatus(h),
  setModsEnabled: edit(native.setModsEnabled),
  moveMods: edit(native.moveMods),
  createSeparator: edit(native.createSeparator),
  setGroup: edit(native.setGroup),
  setSeparatorDepth: edit(native.setSeparatorDepth),
  renameMod: edit(native.renameMod),
  removeMods: edit(native.removeMods),
  orderFromProfile: edit(native.orderFromProfile),
  refreshSession: edit(native.refreshSession),
  setCollapsed: (h, i, c) => native.setCollapsed(h, i, c),
  setAllCollapsed: (h, c) => native.setAllCollapsed(h, c),
  setPinned: (h, i, p) => native.setPinned(h, i, p),
  pinnedRows: (h) => native.pinnedRows(h),
  mo2ImprovedPins: (h) => native.mo2ImprovedPins(h),
  importMo2ImprovedPins: (h, accept) => native.importMo2ImprovedPins(h, accept),
  ignoredConflicts: (h) => native.ignoredConflicts(h),
  setIgnoredConflicts: (h, patterns) => native.setIgnoredConflicts(h, patterns),
  setFocus: (h, i) => native.setFocus(h, i),
  jumpCandidates: (h, q, limit) => native.jumpCandidates(h, q, limit),
  revealMod: (h, i) => native.revealMod(h, i),
  modHover: async (h, i) => (await native.modHover(h, i)) as ModHover,
  modConflictFiles: (h, i, kind, filter, offset, limit) => native.modConflictFiles(h, i, kind, filter, offset, limit),
  layoutImportPreview: (h) => native.layoutImportPreview(h) as LayoutProposal[],
  layoutImportApply: edit(native.layoutImportApply),

  setPluginsActive: (h, names, active) => edited(h, native.setPluginsActive(h, names, active)),
  movePlugins: (h, names, target) => edited(h, native.movePlugins(h, names, target)),
  lootSortPlugins: async (h, apply) => edited(h, (await lootSort(h, apply)) as LootSortResult),
  pluginStatus: (h) => native.pluginStatus(h) as PluginStatus,
  disableMissingMasterPlugins: (h) => edited(h, native.disableMissingMasterPlugins(h)),
  pluginPins: (h) => native.pluginPins(h) as PluginPins,
  pinPlugins: (h, names, mode) => edited(h, native.pinPlugins(h, names, mode)),
  restoreMissingMasterPlugins: (h) => edited(h, native.restoreMissingMasterPlugins(h)),

  listProfiles: (dir) => native.listProfiles(dir),
  createProfile: byDir((dir, name, template, ls, lsaves) => native.createProfile(dir, name, template, ls, lsaves)),
  copyProfile: byDir((dir, from, to) => native.copyProfile(dir, from, to)),
  renameProfile: byDir((dir, from, to) => native.renameProfile(dir, from, to)),
  removeProfile: byDir((dir, name) => native.removeProfile(dir, name)),
  selectProfile: byDir((dir, name) => native.selectProfile(dir, name)),
  setProfileSettings: byDir((dir, name, ls, lsaves) => native.setProfileSettings(dir, name, ls, lsaves)),

  listExecutables: (dir, profile) => native.listExecutables(dir, profile) as Executable[],
  defaultExecutables: (dir, profile) => native.defaultExecutables(dir, profile) as Executable[],
  modPrograms: (h) => native.modPrograms(h) as ModProgram[],
  saveExecutables: (dir, profile, list) => native.saveExecutables(dir, profile, list),
  launch: (dir, profile, title) => launch(dir, profile, title),
  launches: () => launches(),

  toolsInfo: (h) => native.toolsList(h) as ToolsInfo,
  toolCandidates: async (h) => (await native.toolCandidates(h)) as ToolCandidates,
  toolArchiveInspect: (h, file) => native.toolArchiveInspect(h, file) as ToolArchive,
  toolArchiveInstall: async (h, file) =>
    (await native.toolArchiveInstall(h, file)) as Awaited<ReturnType<BackendApi['toolArchiveInstall']>>,
  toolNexusDownload: (h, modId) => native.toolNexusDownload(h, modId),
  toolDotnet: (h, tool) => native.toolDotnet(h, tool) as ToolDotnet,
  installDotnet: (dir, framework, major) => toolSetup.installDotnet(dir, framework, major),
  gameRegistry: (h) => native.gameRegistry(h) as GameRegistry,
  fixGameRegistry: (dir, h) => toolSetup.fixGameRegistry(dir, h),
  toolFolderTrash: (h, folder) => native.toolFolderTrash(h, folder),
  toolIgnoredDirty: (h) => native.toolIgnoredDirty(h),
  toolIgnoreDirty: (h, plugin, ignore) => native.toolIgnoreDirty(h, plugin, ignore),
  toolRun: (dir, profile, request) => toolRuns.startRun(dir, profile, request, 'user'),
  toolRuns: (dir, limit) => toolRuns.runs(dir, limit),
  toolRunCancel: (id) => toolRuns.cancelRun(id),
  toolRunApply: (dir, profile, id) => toolRuns.applyRun(dir, profile, id),
  toolRunRevert: (dir, profile, id) => toolRuns.revertRun(dir, profile, id),
  recordConflicts: async (h, plugin, limit) =>
    (await native.recordConflicts(h, plugin, null, limit)) as Awaited<ReturnType<BackendApi['recordConflicts']>>,
  skseLogs: (h) => native.skseLogs(h) as LogFileInfo[],
  readSkseLog: (h, name, grep, maxBytes) => native.readSkseLog(h, name, grep, maxBytes) as ReturnType<BackendApi['readSkseLog']>,

  overwriteEntries: (h, path) => native.overwriteEntries(h, path),
  overwriteToMod: edit(native.overwriteToMod),
  overwriteToNewMod: edit(native.overwriteToNewMod),
  overwriteDiscard: edit(native.overwriteDiscard),
  modNames: (h) => native.modNames(h),
  overwriteRules: (h) => native.overwriteRules(h) as OverwriteRules,
  setOverwriteRules: (h, rules) => native.setOverwriteRules(h, rules),
  overwriteCoverage: (h, rules) => overwriteSuggest.coverage(h, rules),
  overwriteSuggestions: (dir) => overwriteSuggest.suggestions(dir),
  dropOverwriteSuggestions: (dir, patterns) => overwriteSuggest.drop(dir, patterns),
  overwriteRulesCreateTargets: edit(native.overwriteRulesCreateTargets),
  overwriteRulesApply: async (h) => {
    const r = (await native.overwriteRulesApply(h)) as OverwriteRulesResult;
    return r.edit ? edited(h, r) : r;
  },

  downloadsList: (h) => native.downloadsList(h),
  detectDownloadKinds: (h, files) => native.detectDownloadKinds(h, files),
  inspectArchive: async (h, file) => (await native.inspectArchive(h, file)) as ArchiveInspection,
  archiveReadProgress: (file) => native.archiveReadProgress(file),
  fomodOpen: async (h, file, modName) => (await native.fomodOpen(h, file, modName)) as FomodView,
  fomodEvaluate: (id, choices) => native.fomodEvaluate(id, choices) as FomodEvaluation,
  fomodImages: (id, paths) => native.fomodImages(id, paths),
  fomodClose: (id) => native.fomodClose(id),
  installArchive: async (h, options) => {
    const r = await native.installArchive(h, options);
    edited(h, r.edit);
    return r;
  },
  reshadeOptions: async (file, presets) => (await native.reshadeOptions(file, presets)) as ReShadeOptions,
  reshadeBuild: (h, file, packages, presets) => native.reshadeBuild(h, file, packages, presets),
  addPlugins: async (h, names, place) => edited(h, (await addPlugins(h, names, place)) as AddPluginsResult),
  fomodRecord: (h, index) => native.fomodRecord(h, index) as FomodRecordInfo,
  setConfigMods: async (h, indices, on) => native.setConfigMods(h, indices, on),
  setFomodMarker: (h, indices, on) => native.setFomodMarker(h, indices, on),
  fomodReconstruct: async (h, indices, force) => (await native.fomodReconstruct(h, indices, force)) as ReconstructResult[],
  fomodReview: async (h) => (await native.fomodReview(h)) as ReviewEntry[],
  fomodReviewDismiss: (h, mod, keys) => native.fomodReviewDismiss(h, mod, keys),
  fomodImportOffer: async (h) => (await native.fomodImportOffer(h)) as FomodImportOffer | null,
  fomodImport: (h, accept) => native.fomodImport(h, accept),

  nexusStatus: () => native.nexusStatus() as NexusStatus,
  nexusSetKey: async (key) => (await native.nexusSetKey(key)) as NexusAccount,
  nexusClearKey: () => native.nexusClearKey(),
  nexusRefreshAccount: async () => (await native.nexusRefreshAccount()) as NexusAccount,
  nexusSetDownloadOptions: (cdn, parallel) => native.nexusSetDownloadOptions(cdn, parallel),
  nexusCheckUpdates: async (h, force) => (await native.nexusCheckUpdates(h, force)) as UpdateCheckResult,
  nexusCheckProgress: () => native.nexusCheckProgress(),
  updateApplyProgress: () => native.updateApplyProgress(),
  nexusUpdates: async (h, all) => (await native.nexusUpdates(h, all)) as { game: string; mods: ModUpdate[] },
  nexusIgnoreUpdate: (h, indices, ignore) => native.nexusIgnoreUpdate(h, indices, ignore),
  nexusSettleUpdates: (h) => native.nexusSettleUpdates(h),
  nexusIdCandidates: (h) => native.nexusIdCandidates(h) as NexusIdCandidates,
  githubModCount: (h) => native.githubModCount(h),
  githubCheckUpdates: async (h) => (await native.githubCheckUpdates(h)) as GithubCheckResult,
  setModSourceUrl: (h, index, url) => edited(h, native.setModSourceUrl(h, index, url)),
  setModVersion: (h, index, version) => edited(h, native.setModVersion(h, index, version)),
  nexusIdsFill: (h, indices) => edited(h, native.nexusIdsFill(h, indices)),
  nexusFixVersions: async (h, indices) =>
    (await native.nexusFixVersions(h, indices)) as { changed: { mod: string; from: string; to: string }[]; unknown: string[] },
  nexusEndorse: (h, index, endorse) => native.nexusEndorse(h, index, endorse),
  nexusEndorsements: (h) => native.nexusEndorsements(h),
  nexusEndorseId: (h, modId, endorse) => native.nexusEndorseId(h, modId, endorse),
  downloadQueue: () => native.downloadQueue() as { seq: number; items: QueueItem[] },
  downloadAdd: (h, modId, fileId, purpose) => native.downloadAdd(h, modId, fileId, purpose),
  downloadPause: (id) => native.downloadPause(id),
  downloadResume: (id) => native.downloadResume(id),
  downloadCancel: (id) => native.downloadCancel(id),
  downloadClear: (ids) => native.downloadClear(ids ?? undefined),
  redownload: async (h, indices) => (await native.redownload(h, indices)) as Awaited<ReturnType<BackendApi['redownload']>>,
  nxmStatus: () => native.nxmStatus(nxmCommand()) as NxmHandlerStatus,
  nxmRegister: () => native.nxmRegister(nxmCommand()),
  nxmUnregister: (previous) => native.nxmUnregister(previous ?? undefined),
  nxmEvents: (since) => nxmEvents(since),
  collectionPreview: async (h, url) => (await native.collectionPreview(h, url)) as CollectionPreview,
  collectionStart: async (h, slug, revision, profile, without) => {
    await native.collectionStart(h, slug, revision, profile, without);
    editedInstance(sessionInfo(h).instanceDir);
  },
  collectionFetchProgress: () => native.collectionFetchProgress(),
  collections: async (h) => (await native.collections(h)) as CollectionView[],
  collectionRun: (h, slug) => {
    const files = masterlistFiles(isVr(sessionInfo(h)));
    return native.collectionRun(h, slug, files.masterlist, files.prelude);
  },
  collectionStop: (h, slug, enough) => native.collectionStop(h, slug, enough),
  collectionSettle: (h, slug, entry, modName, own) => native.collectionSettle(h, slug, entry, modName ?? undefined, own),
  collectionChanges: async (h, slug) => (await native.collectionChanges(h, slug)) as CollectionChanges,
  collectionUpdate: async (h, slug, revision, declined) => edited(h, await native.collectionUpdate(h, slug, revision, declined)),
  collectionRemove: async (h, slug) => edited(h, await native.collectionRemove(h, slug)),
  downloadTags: (h) => native.downloadTags(h) as DownloadTagsInfo,
  downloadTagSave: (h, tag) => native.downloadTagSave(h, tag),
  downloadTagRemove: (h, id) => native.downloadTagRemove(h, id),
  downloadTagsSet: (h, files, tag, on) => native.downloadTagsSet(h, files, tag, on),
  downloadTagLink: (h, tag, separator, position) => native.downloadTagLink(h, tag, separator ?? undefined, position),
  downloadTagsImport: (h, accept) => native.downloadTagsImport(h, accept),
  downloadInstallTarget: (h, file) => native.downloadInstallTarget(h, file),
  downloadsHide: (h, files, hidden) => native.downloadsHide(h, files, hidden),
  downloadsDelete: async (h, files, includeFomod) =>
    (await native.downloadsDelete(h, files, includeFomod)) as { deleted: string[]; skipped: { file: string; reason: string }[] },
  downloadsCleanupPreview: async (h, removedOnly) =>
    (await native.downloadsCleanupPreview(h, removedOnly)) as { files: string[]; kept: { file: string; reason: string }[]; bytes: number },

  aiState: (dir) => changes.state(dir),
  aiWait: (since, timeoutMs) => events.waitEvents(since, timeoutMs),
  queueModsToPlace: (dir, names) => queueModsToPlace(dir, names),
  clearModsToPlace: (dir) => void takeModsToPlace(dir),
  changeSets: (dir, openOnly, limit) => changes.list(dir, openOnly, limit),
  changeSetApply: (dir, id, revision) => changes.apply(dir, id, 'user', revision),
  changeSetCancelApply: (dir, id) => changes.cancelApply(dir, id),
  changeSetUpdateByHand: (dir, id, mod) => changes.updateByHand(dir, id, mod),
  fomodSuggestions: (dir) => fomodSuggest.suggestions(dir),
  setupGoals: (dir) => goals.setupGoals(dir),
  setSetupGoals: (dir, text) => goals.setSetupGoals(dir, text),
  changeSetReject: (dir, id, note) => changes.reject(dir, id, 'user', note),
  changeSetUndo: (dir, id) => changes.undo(dir, id, 'user'),
  changeSetRefresh: (dir, id) => changes.refresh(dir, id),
  userChange: (dir, profile, title, ops) => changes.userChange(dir, profile, title, ops),
  setAutonomy: (dir, value) => changes.setAutonomy(dir, value),
  allowedRunRemove: (dir, id) => askAgain(dir, id),
  answerQuestion: (id, answer) => changes.answer(id, answer),
  lootRules: (dir, profile) => changes.lootRules(dir, profile),

  backups: (h) => native.backupsList(h) as BackupInfo[],
  backupCreate: (h, name, note) => native.backupCreate(h, name, note) as { id: string; name: string },
  backupEdit: (h, id, name, note) => void native.backupEdit(h, id, name, note),
  backupRemove: (h, id) => native.backupRemove(h, id),
  backupPreview: async (h, id) => {
    const f = masterlistFiles(isVr(sessionInfo(h)));
    return (await native.backupPreview(h, id, f.masterlist, f.prelude)) as BackupPreview;
  },
  backupRestore: async (h, id, parts) => {
    const info = sessionInfo(h);
    const f = masterlistFiles(isVr(info));
    const r = edited(h, (await native.backupRestore(h, id, parts, f.masterlist, f.prelude)) as RestoreResult);
    events.markEdited(info.instanceDir);
    return r;
  },
  mo2ImprovedSnapshotsOffer: (h) => native.mo2ImprovedSnapshotsOffer(h),
  importMo2ImprovedSnapshots: (h, accept) => native.importMo2ImprovedSnapshots(h, accept),

  dataOpen: (h) => native.dataOpen(h),
  assetScan: async (h, scope, target, archives) => (await native.assetScan(h, scope, target, archives)) as AssetScan,
  dataSetView: (h, text, conflicts, source, origin) => native.dataSetView(h, text, conflicts, source, origin),
  dataToggle: (h, path, expanded) => native.dataToggle(h, path, expanded),
  dataCollapseAll: (h) => native.dataCollapseAll(h),
  dataRows: (h, start, count) => native.dataRows(h, start, count),
  dataProviders: (h, path) => native.dataProviders(h, path),
  dataArchives: (h) => native.dataArchives(h),
  archiveFiles: (h, name, filter, limit) => native.archiveFiles(h, name, filter, limit),
  dataPreview: (h, path, origin, maxDim) => native.dataPreview(h, path, origin, maxDim),
  modFiles: (h, i, filter, exts, hidden, offset, limit) => native.modFiles(h, i, filter, exts, hidden, offset, limit),
  modFolderPath: (h, i) => native.modFolderPath(h, i),
  modFilePath: (h, i, path) => native.modFilePath(h, i, path),
  modFilePreview: (h, i, path, maxDim) => native.modFilePreview(h, i, path, maxDim),
  writeModFile: (h, i, path, text) => native.writeModFile(h, i, path, text),
  setFilesHidden: edit(native.setFilesHidden),
  savesList: (h) => native.savesList(h),
  savesDeleteOrphanedCoSaves: (h) => native.savesDeleteOrphanedCoSaves(h),
  saveDetails: (h, file) => native.saveDetails(h, file),
  categoriesList: (h) => native.categoriesList(h),
  modCategories: (h, i) => native.modCategories(h, i),
  setModCategories: edit(native.setModCategories),
  saveCategories: edit(native.saveCategories),
  setCategoryFilter: (h, id) => native.setCategoryFilter(h, id),
  modSeparators: (h, names) => native.modSeparators(h, names).map((s) => s ?? null),
  crashSummary: (h, name) => native.crashSummary(h, name) as CrashSummary,
  freezeReport: (h) => native.freezeReport(h) as FreezeReport,

  benchSlice: (rows) => new Uint8Array(native.benchSlice(rows)),
  mcpInfo: () => {
    if (!mcp) throw new Error('MCP server not ready');
    return mcp;
  },
};

process.parentPort.on('message', async (e) => {
  const msg = e.data as { kind?: string; url?: string } | null;
  // A link from the browser, forwarded by the main process (second app start).
  if (msg?.kind === 'nxm' && typeof msg.url === 'string') return nxmLink(msg.url);
  const port = e.ports[0];
  if (!port) return;
  if ((e.data as { kind?: string } | null)?.kind === 'terminal') {
    serveTerminal(endpointFor(port), (cb) => port.on('close', cb));
    return;
  }
  await mcpReady;
  serve(endpointFor(port), api);
});
