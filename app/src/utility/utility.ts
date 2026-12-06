// Utility process: hosts the Rust addon, the backend RPC server and the MCP server.
import type { MessagePortMain } from 'electron';

import type { BackendApi, McpInfo, SkseReport, TreeStats } from '../shared/backend-api';
import { serve, type Endpoint } from '../shared/rpc';
import { startMcpServer } from './mcp';
import { native } from './native';

function endpointFor(port: MessagePortMain): Endpoint {
  port.start();
  return {
    post: (m) => port.postMessage(m),
    onMessage: (h) => port.on('message', (e) => h(e.data)),
  };
}

let mcp: McpInfo | undefined;
const mcpReady = startMcpServer(Number(process.env.STRIPTEASE_MCP_PORT ?? 0)).then((info) => {
  mcp = info;
  process.parentPort.postMessage({ mcp: info });
  return info;
});

const api: BackendApi = {
  version: () => native.version(),
  openSession: (dir, profile, useCache) => native.openSession(dir, profile, useCache),
  closeSession: (h) => native.closeSession(h),
  modRows: (h, start, count) => native.modRows(h, start, count),
  setModFilter: (h, text) => native.setModFilter(h, text),
  modConflicts: (h, index) => native.modConflicts(h, index),
  treeChildren: (h, path) => native.treeChildren(h, path),
  searchFiles: (h, q, limit) => native.searchFiles(h, q, limit),
  instanceInfo: (dir) => native.instanceInfoSync(dir),
  createInstance: (dir, gamePath, edition) => native.createInstance(dir, gamePath, edition),
  detectGames: () => native.detectGames(),
  treeStats: async (dir, profile) => (await native.treeStats(dir, profile)) as TreeStats,
  skseReport: async (dir, profile) => (await native.skseReport(dir, profile)) as SkseReport,
  benchSlice: (rows) => new Uint8Array(native.benchSlice(rows)),
  mcpInfo: () => {
    if (!mcp) throw new Error('MCP server not ready');
    return mcp;
  },
};

process.parentPort.on('message', async (e) => {
  const port = e.ports[0];
  if (!port) return;
  await mcpReady;
  serve(endpointFor(port), api);
});
