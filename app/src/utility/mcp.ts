// MCP server exposing instance analysis to AI CLIs (Claude Code etc.), PLAN 4.6.7.
//
// Streamable HTTP on 127.0.0.1 with a random bearer token. Stateless: one transport per
// request. URL and token are published in a state file (only readable by the user) for
// the stdio bridge `striptease-mcp`, which also sends the instance folder of the CLI's
// working directory in `X-Striptease-Instance`; tools default to that instance.
//
// Read-only tools in this phase. They return condensed data (filters, paging, counts)
// instead of raw lists to save the CLI's context.
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import {
  type AnalysisSummary,
  type ChangeEntry,
  type LootResult,
  type McpInfo,
  ModFlag,
  type ModFlagName,
  type ModDetails,
  type PluginDetails,
  type SearchResult,
  type SkseReport,
  type Whiteout,
} from '../shared/backend-api';
import { native } from './native';
import { mcpStateFile, writeAtomic } from './paths';
import { analyze, mcpSession } from './sessions';

const flagNames = Object.keys(ModFlag) as ModFlagName[];

function namesOf(flags: number): ModFlagName[] {
  return flagNames.filter((n) => flags & ModFlag[n]);
}

const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
const fail = (message: string) => ({ content: [{ type: 'text' as const, text: message }], isError: true });

function buildServer(defaultInstance: string | undefined): McpServer {
  const server = new McpServer({ name: 'striptease', version: native.version() });
  const instanceDir = z
    .string()
    .optional()
    .describe('MO2 instance folder (contains ModOrganizer.ini). Defaults to the folder the CLI runs in.');
  const profile = z.string().optional().describe('Profile name; defaults to the selected profile');

  async function open(dir: string | undefined, prof: string | undefined) {
    const d = dir ?? defaultInstance;
    if (!d) throw new Error('instanceDir is required (the CLI does not run in an instance folder)');
    return mcpSession(d, prof);
  }

  /** Wraps a tool body: errors become tool errors instead of protocol errors. */
  function tool<A>(fn: (args: A) => Promise<ReturnType<typeof text>>) {
    return async (args: A) => {
      try {
        return await fn(args);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    };
  }

  server.registerTool(
    'instance_summary',
    {
      title: 'Instance overview',
      description:
        'Overview of an instance: profile, mod counts, game and SKSE version, Address Library, ' +
        'number of mods per state (broken SKSE plugins, plugin problems, dirty plugins, ' +
        'LOOT warnings, updates available, …), plugin statistics, LOOT summary and overwrite markers.',
      inputSchema: { instanceDir, profile },
    },
    tool(async ({ instanceDir, profile }) => {
      const s = await open(instanceDir, profile);
      const a: AnalysisSummary = await analyze(s.handle);
      const modsByState = Object.fromEntries(flagNames.map((n) => [n, a.flagCounts[Math.log2(ModFlag[n])] ?? 0]));
      return text({
        instanceDir: s.instanceDir,
        game: s.gameName,
        profile: s.profile,
        profiles: s.profiles,
        mods: s.modCount,
        activeMods: s.activeCount,
        files: s.stats.files,
        conflictedFiles: s.stats.conflictedFiles,
        modsByState,
        plugins: a.plugins,
        skse: a.skse,
        loot: a.loot,
        overwriteMarkers: a.whiteouts,
      });
    }),
  );

  server.registerTool(
    'list_mods',
    {
      title: 'List mods',
      description:
        'Mods in priority order (separators left out), filtered by state flags (a mod matches if it has any of them) ' +
        'and/or text (name, tags, notes, plugin names). Returns the total and one page.',
      inputSchema: {
        instanceDir,
        profile,
        states: z.array(z.enum(flagNames as [ModFlagName, ...ModFlagName[]])).optional(),
        text: z.string().optional(),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(500).default(100),
      },
    },
    tool(async ({ instanceDir, profile, states, text: q, offset, limit }) => {
      const s = await open(instanceDir, profile);
      const flags = (states ?? []).reduce((acc, n) => acc | ModFlag[n], 0);
      const page = native.queryMods(s.handle, q ?? '', flags, offset, limit);
      return text({
        total: page.total,
        offset,
        mods: page.rows.map((r) => ({
          priority: r.priority,
          name: r.name,
          state: r.state,
          version: r.version || undefined,
          newestVersion: r.updateAvailable ? r.newestVersion : undefined,
          states: namesOf(r.flags),
          tags: r.tags.length ? r.tags : undefined,
          files: r.files,
          winning: r.winning || undefined,
          losing: r.losing || undefined,
        })),
      });
    }),
  );

  async function modIndex(dir: string | undefined, prof: string | undefined, name: string) {
    const s = await open(dir, prof);
    const index = native.modIndex(s.handle, name);
    if (index === null) throw new Error(`no mod named "${name}"`);
    return { s, index };
  }

  server.registerTool(
    'mod_details',
    {
      title: 'Mod details',
      description:
        'Everything known about one mod: version and Nexus data, notes and tags, file conflicts (which mods it ' +
        'overwrites and is overwritten by), its plugins with problems and LOOT entries, its SKSE plugins, and ' +
        'dependencies through plugin masters (requires / required by).',
      inputSchema: { instanceDir, profile, name: z.string().describe('Mod name as in the mod list') },
    },
    tool(async ({ instanceDir, profile, name }) => {
      const { s, index } = await modIndex(instanceDir, profile, name);
      const d = native.modDetails(s.handle, index) as ModDetails;
      return text({ ...d, states: namesOf(d.flags) });
    }),
  );

  server.registerTool(
    'file_conflicts',
    {
      title: 'File conflicts of a mod',
      description: 'Which mods a mod overwrites and is overwritten by, with the number of shared files.',
      inputSchema: { instanceDir, profile, name: z.string() },
    },
    tool(async ({ instanceDir, profile, name }) => {
      const { s, index } = await modIndex(instanceDir, profile, name);
      return text(native.modConflicts(s.handle, index));
    }),
  );

  server.registerTool(
    'list_plugins',
    {
      title: 'List plugins',
      description:
        'Plugins in load order with flags (master, light), record counts and conflicts. mode: all, active, problems ' +
        '(missing/late masters, unreadable), loot (LOOT warnings/errors or dirty), conflicts (loses records to later ' +
        'plugins), eslEligible (could be ESL-flagged).',
      inputSchema: {
        instanceDir,
        profile,
        mode: z.enum(['all', 'active', 'problems', 'loot', 'conflicts', 'eslEligible']).default('active'),
        text: z.string().optional().describe('Filter by plugin or mod name'),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(500).default(100),
      },
    },
    tool(async ({ instanceDir, profile, mode, text: q, offset, limit }) => {
      const s = await open(instanceDir, profile);
      const page = native.queryPlugins(s.handle, q ?? '', mode, offset, limit);
      return text({ total: page.total, offset, plugins: page.rows });
    }),
  );

  server.registerTool(
    'plugin_details',
    {
      title: 'Plugin details and record conflicts',
      description:
        'One plugin: header (masters, flags, author, description), missing/late masters, record counts, ' +
        'which plugins it overrides and which override it (shared records), and its LOOT entry.',
      inputSchema: { instanceDir, profile, name: z.string().describe('Plugin file name, e.g. "Skyrim.esm"') },
    },
    tool(async ({ instanceDir, profile, name }) => {
      const s = await open(instanceDir, profile);
      const index = native.pluginIndex(s.handle, name);
      if (index === null) throw new Error(`no plugin named "${name}"`);
      return text(native.pluginDetails(s.handle, index) as PluginDetails);
    }),
  );

  server.registerTool(
    'skse_report',
    {
      title: 'SKSE plugin compatibility',
      description:
        'Checks every SKSE plugin DLL against the installed game version and a what-if target: "next" (the next, ' +
        'still unknown game update; default — its target.runtime is a placeholder, not a real version), a version like "1.6.1170", or "none". Returns game/SKSE versions, ' +
        'Address Library, counts per state, mods broken now, mods that break on the target, and with ' +
        'includeAll=true every DLL.',
      inputSchema: {
        instanceDir,
        profile,
        target: z.string().optional(),
        includeAll: z.boolean().default(false),
      },
    },
    tool(async ({ instanceDir, profile, target, includeAll }) => {
      const s = await open(instanceDir, profile);
      const r = native.sessionSkseReport(s.handle, target) as SkseReport;
      const states = new Map(r.dlls.map((d) => [`${d.mod}\u0000${d.name}`, d]));
      const detail = (mods: SkseReport['brokenMods'], target: boolean) =>
        mods.map((m) => ({
          mod: m.mod,
          dlls: m.dlls.map((name) => {
            const d = states.get(`${m.mod}\u0000${name}`);
            return {
              name,
              state: target ? d?.targetState : d?.state,
              reason: (target ? d?.targetReason : d?.reason) ?? undefined,
              compatibleVersions: d?.compatibleVersions.length ? d.compatibleVersions : undefined,
              usesAddressLibrary: d?.usesAddressLibrary,
            };
          }),
        }));
      const { dlls, brokenMods, breakingMods, ...rest } = r;
      return text({
        ...rest,
        brokenMods: detail(brokenMods, false),
        breakingMods: detail(breakingMods, true),
        dlls: includeAll ? dlls : undefined,
      });
    }),
  );

  server.registerTool(
    'loot_messages',
    {
      title: 'LOOT messages',
      description:
        'LOOT masterlist results for the active plugins: general messages, per-plugin messages, dirty plugins ' +
        '(with cleaning info), missing requirements and incompatibilities.',
      inputSchema: {
        instanceDir,
        profile,
        minSeverity: z.enum(['info', 'warning', 'error']).default('warning'),
      },
    },
    tool(async ({ instanceDir, profile, minSeverity }) => {
      const s = await open(instanceDir, profile);
      const r = native.sessionLootReport(s.handle) as LootResult;
      if (!r.ok) throw new Error(`LOOT not available: ${r.error}`);
      const rank = { Say: 0, Warn: 1, Error: 2 } as const;
      const min = { info: 0, warning: 1, error: 2 }[minSeverity];
      const plugins = r.report.plugins
        .map((p) => ({ ...p, messages: p.messages.filter((m) => rank[m.severity] >= min) }))
        .filter((p) => p.messages.length || (min <= 1 && (p.dirty.length || p.missingRequirements.length)) || p.incompatibilities.length);
      return text({
        masterlist: r.report.masterlist,
        general: r.report.general.filter((m) => rank[m.severity] >= min),
        plugins,
      });
    }),
  );

  server.registerTool(
    'search',
    {
      title: 'Search',
      description: 'Full-text search over mods (name, tags, notes), plugins and files of the virtual Data folder.',
      inputSchema: { instanceDir, profile, query: z.string(), limit: z.number().int().min(1).max(200).default(30) },
    },
    tool(async ({ instanceDir, profile, query, limit }) => {
      const s = await open(instanceDir, profile);
      return text(native.searchAll(s.handle, query, limit) as SearchResult);
    }),
  );

  server.registerTool(
    'overwrite_markers',
    {
      title: 'Overlay deletion markers',
      description:
        'Files deleted inside the Linux overlay are recorded as markers in the overwrite folder; they hide the ' +
        'file from its mod. Lists them (the user can remove them in the app).',
      inputSchema: { instanceDir, profile },
    },
    tool(async ({ instanceDir, profile }) => {
      const s = await open(instanceDir, profile);
      return text(native.sessionWhiteouts(s.handle) as Whiteout[]);
    }),
  );

  server.registerTool(
    'change_history',
    {
      title: 'Change history',
      description: 'Recent changes recorded in the instance knowledge base (newest first).',
      inputSchema: { instanceDir, profile, limit: z.number().int().min(1).max(200).default(20) },
    },
    tool(async ({ instanceDir, profile, limit }) => {
      const s = await open(instanceDir, profile);
      return text(native.changeHistory(s.handle, limit) as ChangeEntry[]);
    }),
  );

  server.registerTool(
    'tree_stats',
    {
      title: 'File conflict statistics',
      description: 'Scans all active mods of a profile and reports file and conflict counts.',
      inputSchema: { instanceDir, profile },
    },
    tool(async ({ instanceDir, profile }) => {
      const d = instanceDir ?? defaultInstance;
      if (!d) throw new Error('instanceDir is required');
      return text(await native.treeStats(d, profile));
    }),
  );

  server.registerPrompt(
    'check_after_update',
    {
      title: 'Check after Skyrim update',
      description: 'Which mods break after the next (or a given) Skyrim update?',
      argsSchema: { target: z.string().optional() },
    },
    ({ target }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `Check this instance for a Skyrim update (target: ${target ?? 'the next update'}). ` +
              'Use instance_summary and skse_report; list what is broken now, what breaks after the update, ' +
              'and what should survive, grouped by mod.',
          },
        },
      ],
    }),
  );

  server.registerPrompt('check_load_order', { title: 'Check load order', description: 'Find plugin and load-order problems.' }, () => ({
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text:
            'Check the plugins of this instance: list_plugins (mode problems), loot_messages, and plugin_details for ' +
            'the important findings. Explain each problem and suggest a fix; do not change anything.',
        },
      },
    ],
  }));
  return server;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks).toString('utf8');
  return body ? JSON.parse(body) : undefined;
}

/** Starts the server; with `publish`, writes URL and token to the state file for the bridge. */
export async function startMcpServer(port = 0, token = randomBytes(24).toString('hex'), publish = false): Promise<McpInfo> {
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
      const header = req.headers['x-striptease-instance'];
      const server = buildServer(typeof header === 'string' && header ? header : undefined);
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
  const info = { url: `http://127.0.0.1:${actual}/mcp`, token };
  if (publish) {
    const file = mcpStateFile();
    writeAtomic(file, JSON.stringify({ ...info, pid: process.pid }), 0o600);
    process.on('exit', () => {
      // Only remove our own entry; a second app instance may have replaced it.
      try {
        if ((JSON.parse(readFileSync(file, 'utf8')) as { pid?: number }).pid === process.pid) rmSync(file, { force: true });
      } catch {
        // already gone
      }
    });
    // 'exit' handlers do not run on signals; a stale file is harmless (the bridge then
    // reports "not running"), but clean up when we can.
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => process.exit(0));
  }
  return info;
}
