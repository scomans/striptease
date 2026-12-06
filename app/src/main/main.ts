// Main process: windows, tRPC (Electron features) and wiring of the backend port.
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BrowserWindow, MessageChannelMain, app, utilityProcess } from 'electron';
import { createIPCHandler } from 'electron-trpc/main';

import type { McpInfo } from '../shared/backend-api';
import { createRouter } from './router';

const selftest = process.argv.includes('--selftest');
const defaultInstance = process.env.STRIPTEASE_INSTANCE ?? '';

async function checkMcp(info: McpInfo, instanceDir: string) {
  const client = new Client({ name: 'striptease-selftest', version: '0.0.1' });
  const transport = new StreamableHTTPClientTransport(new URL(info.url), {
    requestInit: { headers: { Authorization: `Bearer ${info.token}` } },
  });
  const t0 = performance.now();
  await client.connect(transport);
  const tools = await client.listTools();
  const result = await client.callTool({ name: 'skse_report', arguments: { instanceDir } });
  const ms = performance.now() - t0;
  await client.close();
  const content = result.content as { type: string; text: string }[];
  return { tools: tools.tools.map((t) => t.name), ms, skseReport: JSON.parse(content[0]?.text ?? 'null') };
}

async function createWindow() {
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    show: !selftest,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  createIPCHandler({
    router: createRouter({
      selftest,
      defaultInstance,
      onSelftestReport: async (report) => {
        const r = report as { mcpInfo?: McpInfo; instance?: string };
        const mcp = r.mcpInfo && r.instance ? await checkMcp(r.mcpInfo, r.instance).catch((e) => ({ error: String(e) })) : null;
        console.log(JSON.stringify({ ...r, mcpInfo: r.mcpInfo ? { url: r.mcpInfo.url } : undefined, mcp }, null, 2));
        if (selftest) setTimeout(() => app.quit(), 100);
      },
    }),
    preload: false,
  });

  // Backend: utility process with a direct MessagePort to the renderer.
  const backend = utilityProcess.fork(join(__dirname, 'utility.js'), [], { serviceName: 'striptease-backend' });
  const { port1, port2 } = new MessageChannelMain();
  backend.postMessage(null, [port2]);
  win.webContents.once('did-finish-load', () => win.webContents.postMessage('backend-port', null, [port1]));

  await win.loadFile(join(__dirname, 'index.html'));
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
