// Utility process: hosts the Rust addon, the backend RPC server, the terminal backend
// and the MCP server.
import type { MessagePortMain } from 'electron';

import type {
  BackendApi,
  ChangeEntry,
  LootResult,
  McpInfo,
  ModDetails,
  PluginDetails,
  SearchResult,
  SkseReport,
  SystemStatus,
  TreeStats,
  Whiteout,
} from '../shared/backend-api';
import { serve, type Endpoint } from '../shared/rpc';
import { findClaude } from './cli';
import { masterlistStatus, updateMasterlist } from './masterlist';
import { startMcpServer } from './mcp';
import { native } from './native';
import { bundledBin, installHelper, installedBin } from './paths';
import { writeProjectFiles } from './project-files';
import { analyze, closeSession, openUiSession } from './sessions';
import { serveTerminal } from './terminal';

function endpointFor(port: MessagePortMain): Endpoint {
  port.start();
  return {
    post: (m) => port.postMessage(m),
    onMessage: (h) => port.on('message', (e) => h(e.data)),
  };
}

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
  setModTags: (h, index, tags) => native.setModTags(h, index, tags),
  allTags: (h) => native.allTags(h),
  pluginRows: (h, start, count) => native.pluginRows(h, start, count),
  setPluginFilter: (h, text, mode) => native.setPluginFilter(h, text, mode),
  setPluginSort: (h, key, desc) => native.setPluginSort(h, key, desc),
  pluginDetails: (h, index) => native.pluginDetails(h, index) as PluginDetails,
  skseReport: (h, target) => native.sessionSkseReport(h, target) as SkseReport,
  lootReport: (h) => native.sessionLootReport(h) as LootResult,
  whiteouts: (h) => native.sessionWhiteouts(h) as Whiteout[],
  removeWhiteouts: (h, paths) => native.removeSessionWhiteouts(h, paths),
  search: (h, q, limit) => native.searchAll(h, q, limit) as SearchResult,
  changeHistory: (h, limit) => native.changeHistory(h, limit) as ChangeEntry[],
  systemStatus: () => native.systemStatus([installedBin('striptease-launch'), bundledBin('striptease-launch')]) as SystemStatus,
  masterlistStatus: (vr) => masterlistStatus(vr),
  updateMasterlist: (vr) => updateMasterlist(vr),

  treeStats: async (dir, profile) => (await native.treeStats(dir, profile)) as TreeStats,
  cliStatus: () => findClaude(),
  writeProjectFiles: (dir) => writeProjectFiles(dir, bridge),

  benchSlice: (rows) => new Uint8Array(native.benchSlice(rows)),
  mcpInfo: () => {
    if (!mcp) throw new Error('MCP server not ready');
    return mcp;
  },
};

process.parentPort.on('message', async (e) => {
  const port = e.ports[0];
  if (!port) return;
  if ((e.data as { kind?: string } | null)?.kind === 'terminal') {
    serveTerminal(endpointFor(port), (cb) => port.on('close', cb));
    return;
  }
  await mcpReady;
  serve(endpointFor(port), api);
});
