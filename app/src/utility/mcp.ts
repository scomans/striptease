// MCP server exposing instance analysis to AI CLIs (Claude Code etc.).
//
// Streamable HTTP on 127.0.0.1 with a random bearer token. Stateless: one transport per
// request. Tools return condensed data instead of raw lists to save context.
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import type { McpInfo, SkseReport } from '../shared/backend-api';
import { native } from './native';

function buildServer(): McpServer {
  const server = new McpServer({ name: 'striptease', version: native.version() });
  const instanceDir = z.string().describe('Path to the MO2 instance folder (contains ModOrganizer.ini)');
  const profile = z.string().optional().describe('Profile name; defaults to the selected profile');

  server.registerTool(
    'tree_stats',
    {
      title: 'File conflict statistics',
      description: 'Scans all active mods of a profile and reports file and conflict counts.',
      inputSchema: { instanceDir, profile },
    },
    async ({ instanceDir, profile }) => ({
      content: [{ type: 'text', text: JSON.stringify(await native.treeStats(instanceDir, profile)) }],
    }),
  );

  server.registerTool(
    'skse_report',
    {
      title: 'SKSE plugin compatibility',
      description:
        'Checks every SKSE plugin DLL of the active mods against the installed game version: ' +
        'game/SKSE runtime, Address Library presence, counts per state, and the list of incompatible plugins.',
      inputSchema: { instanceDir, profile },
    },
    async ({ instanceDir, profile }) => {
      const r = (await native.skseReport(instanceDir, profile)) as SkseReport;
      const condensed = {
        gameRuntime: r.gameRuntime,
        skseRuntimes: r.skseRuntimes,
        skseMatchesGame: r.skseMatchesGame,
        addressLibraryFile: r.addressLibraryFile,
        addressLibraryPresent: r.addressLibraryPresent,
        counts: r.counts,
        incompatible: r.plugins.filter((p) => p.state === 'Incompatible').map((p) => ({ name: p.name, mod: p.mod })),
      };
      return { content: [{ type: 'text', text: JSON.stringify(condensed) }] };
    },
  );
  return server;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

export async function startMcpServer(port = 0, token = randomBytes(24).toString('hex')): Promise<McpInfo> {
  const http = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    if (!req.url?.startsWith('/mcp')) {
      res.writeHead(404).end();
      return;
    }
    try {
      const server = buildServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.method === 'POST' ? await readBody(req) : undefined);
    } catch (e) {
      if (!res.headersSent) res.writeHead(500).end(String(e));
    }
  });
  await new Promise<void>((resolve) => http.listen(port, '127.0.0.1', resolve));
  const { port: actual } = http.address() as AddressInfo;
  return { url: `http://127.0.0.1:${actual}/mcp`, token };
}
