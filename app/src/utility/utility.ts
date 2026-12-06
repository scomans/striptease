// Utility process: hosts the Rust addon, the backend RPC server and the MCP server.
import type { MessagePortMain } from 'electron';

import type { BackendApi, McpInfo } from '../shared/backend-api';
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
  return info;
});

const api: BackendApi = {
  version: () => native.version(),
  instanceSummary: (dir) => native.instanceSummary(dir),
  treeStats: (dir, profile) => native.treeStats(dir, profile ?? null),
  skseReport: (dir, profile) => native.skseReport(dir, profile ?? null),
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
