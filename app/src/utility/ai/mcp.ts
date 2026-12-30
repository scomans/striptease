// MCP server exposing instance analysis to AI CLIs (Claude Code etc.), PLAN 4.6.7.
//
// Streamable HTTP on 127.0.0.1 with a random bearer token. Stateless: one transport per
// request. URL and token are published in a state file (only readable by the user) for
// the stdio bridge `striptease-mcp`, which also sends the instance folder of the CLI's
// working directory in `X-Striptease-Instance`; tools default to that instance.
//
// Read tools return condensed data (filters, paging, counts) instead of raw lists to save
// the CLI's context. Changes only go through change sets (PLAN 4.6.6): the AI proposes,
// the user approves in the app (or the autonomy setting allows small ones), and every
// applied change set can be undone from its snapshot. Questions to the user wait for the
// answer in the app.
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import {
  type AnalysisSummary,
  type BackupInfo,
  type ChangeEntry,
  type ChangeSet,
  type ConfigFile,
  type LogFileInfo,
  type LootResult,
  type McpInfo,
  ModFlag,
  type ModFlagName,
  type ModDetails,
  type ModUpdate,
  type NexusFile,
  type PluginDetails,
  type ReviewEntry,
  type SearchResult,
  type SkseReport,
  type ToolRunRequest,
  type Whiteout,
} from '../../shared/backend-api';
import * as events from '../events';
import { allowAlways, isAllowed } from './allowed-runs';
import { bbcodeToText } from './bbcode';
import * as fomodSuggest from './fomod-suggest';
import * as goals from './goals';
import * as overwriteSuggest from './overwrite-suggest';
import * as changes from './changes';
import { takeModsToPlace } from './place-queue';
import * as game from '../game';
import { native } from '../native';
import { mcpStateFile, writeAtomic } from '../paths';
import { analyze, mcpSession } from '../sessions';
import * as toolRuns from '../tool-runs';
import * as toolSetup from '../tool-setup';

const flagNames = Object.keys(ModFlag) as ModFlagName[];

/** Longest mod page text `nexus_mod_info` returns (long pages are mostly changelogs and credits). */
const DESCRIPTION_MAX = 12_000;

function namesOf(flags: number): ModFlagName[] {
  return flagNames.filter((n) => flags & ModFlag[n]);
}

/** Answers to the question before a tool run or a game start. */
const RUN = { once: 'Run', always: 'Always run with exactly these parameters', no: "Don't run" };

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

  /** Mods the user marked for their own configuration files. */
  const configMods = (handle: number) =>
    native.queryMods(handle, '', ModFlag.ConfigMod, 0, 50).rows.map((r) => ({ name: r.name, priority: r.priority, state: r.state }));

  server.registerTool(
    'instance_summary',
    {
      title: 'Instance overview',
      description:
        'Overview of an instance: profile, mod counts, game and SKSE version, Address Library, ' +
        'number of mods per state (broken SKSE plugins, plugin problems, dirty plugins, ' +
        'LOOT warnings, updates available, …), plugin statistics, LOOT summary and overwrite markers, and the ' +
        "user's goals for this setup (style, focus) that suggestions should follow.",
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
        setupGoals: goals.setupGoals(s.instanceDir) || null,
        configMods: configMods(s.handle),
      });
    }),
  );

  server.registerTool(
    'list_mods',
    {
      title: 'List mods',
      description:
        'Mods in priority order, each with the innermost separator it is under (`list_separators` lists the separators ' +
        'themselves), filtered by state flags (a mod matches if it has any of them) ' +
        'and/or text (name, tags, notes, plugin names) and/or Nexus mod id (finds the installed copies of a Nexus ' +
        'mod, e.g. one a mod page links to). Returns the total and one page.',
      inputSchema: {
        instanceDir,
        profile,
        states: z.array(z.enum(flagNames as [ModFlagName, ...ModFlagName[]])).optional(),
        text: z.string().optional(),
        nexusId: z.number().int().positive().optional(),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(500).default(100),
      },
    },
    tool(async ({ instanceDir, profile, states, text: q, nexusId, offset, limit }) => {
      const s = await open(instanceDir, profile);
      const flags = (states ?? []).reduce((acc, n) => acc | ModFlag[n], 0);
      let page = native.queryMods(s.handle, q ?? '', flags, offset, limit);
      if (nexusId !== undefined) {
        // Few mods share an id: filter the whole match, then page.
        const all = native.queryMods(s.handle, q ?? '', flags, 0, page.total).rows.filter((r) => r.nexusId === nexusId);
        page = { total: all.length, rows: all.slice(offset, offset + limit) };
      }
      const separators = native.modSeparators(
        s.handle,
        page.rows.map((r) => r.name),
      );
      return text({
        total: page.total,
        offset,
        mods: page.rows.map((r, i) => ({
          priority: r.priority,
          name: r.name,
          separator: separators[i] ?? undefined,
          nexusId: r.nexusId ?? undefined,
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

  server.registerTool(
    'list_separators',
    {
      title: 'List separators',
      description:
        'All separators of the mod list in priority order: the structure the user sorts mods into. A separator holds ' +
        'the mods after it up to the next one (a mod group, `group`, can end earlier); `level` > 0 means nested in ' +
        'the closest separator before it with a lower level. `mods` and `enabled` count the whole block, nested separators included. The names work as ' +
        '`intoSeparator`.',
      inputSchema: { instanceDir, profile },
    },
    tool(async ({ instanceDir, profile }) => {
      const s = await open(instanceDir, profile);
      return text({
        separators: native.separators(s.handle).map((r) => ({
          priority: r.priority,
          name: r.name.replace(/_separator$/, ''),
          level: r.level,
          group: r.group || undefined,
          mods: r.blockMods,
          enabled: r.blockEnabled,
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
    'save_mod_summary',
    {
      title: 'Save a mod summary',
      description:
        'Stores one or two sentences on what a mod is for (shown in the mod list and details, marked as written by ' +
        'the AI). Describes, changes nothing in the setup. Write only what \`mod_details\` or \`nexus_mod_info\` ' +
        'actually tell you; if they say too little, pass the text "unclear" instead of guessing. A summary the user ' +
        'wrote is never replaced (the result says so). Replaces an earlier AI summary.',
      inputSchema: {
        instanceDir,
        profile,
        name: z.string().describe('Mod name as in the mod list'),
        text: z.string().min(1).max(400).describe('What the mod does, in plain words, at most 400 characters'),
      },
    },
    tool(async ({ instanceDir, profile, name, text: summary }) => {
      const { s, index } = await modIndex(instanceDir, profile, name);
      const written = native.setModSummary(s.handle, index, summary, 'ai');
      if (written) events.markEdited(s.instanceDir);
      return text({ saved: written, reason: written ? undefined : 'the user wrote a summary for this mod; left as it is' });
    }),
  );

  server.registerTool(
    'list_categories',
    {
      title: 'Categories and tags in use',
      description:
        'The categories of this instance (categories.dat) with their parent and the number of mods, and the tags in ' +
        'use with their number of mods. For labelMods use only these categories, and reuse an existing tag instead of ' +
        'a new one for the same thing.',
      inputSchema: { instanceDir, profile },
    },
    tool(async ({ instanceDir, profile }) => {
      const s = await open(instanceDir, profile);
      const cats = native.categoriesList(s.handle);
      const name = new Map(cats.map((c) => [c.id, c.name]));
      return text({
        categories: cats.map((c) => ({
          name: c.name,
          parent: c.parent ? name.get(c.parent) : undefined,
          mods: c.mods,
        })),
        tags: native.allTags(s.handle).map((t) => ({ tag: t.tag, mods: t.mods })),
      });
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
        '(missing/late masters, unreadable, ESL flag with records outside the light range, overrides of records a ' +
        'master does not define: a patch made before its master was compacted), loot (LOOT warnings/errors or dirty), conflicts (loses records to later ' +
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
        'ESL problems (eslOutOfRange, staleMasterRefs with example FormIDs), ' +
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

  // ----- change sets (PLAN 4.6.6) ------------------------------------------------------------

  const ACTOR = 'ai';
  const reasonField = z.string().optional().describe('Why (shown to the user next to this item)');
  const operation = z
    .discriminatedUnion('op', [
      z.object({
        op: z.literal('enableMods'),
        mods: z.array(z.string()).min(1),
        enabled: z.boolean(),
        reason: reasonField,
      }),
      z.object({
        op: z.literal('moveMods'),
        mods: z.array(z.string()).min(1).describe('Moved together, keeping their order'),
        winsOver: z.string().optional().describe('Place directly above this mod in priority (overwrites its files)'),
        losesTo: z.string().optional().describe('Place directly below this mod in priority (its files win)'),
        intoSeparator: z.string().optional().describe('Place at the end (highest priority) of this separator block'),
        reason: reasonField,
      }),
      z.object({
        op: z.literal('activatePlugins'),
        plugins: z.array(z.string()).min(1),
        active: z.boolean(),
        reason: reasonField,
      }),
      z.object({
        op: z.literal('movePlugins'),
        plugins: z.array(z.string()).min(1),
        loadAfter: z.string().optional(),
        loadBefore: z.string().optional(),
        reason: reasonField,
      }),
      z.object({
        op: z.literal('addLootRule'),
        plugin: z.string(),
        loadAfter: z.array(z.string()).default([]),
        group: z.string().optional().describe('An existing LOOT group (see loot_rules)'),
        reason: z.string().min(1).describe('Stored as a comment in the LOOT userlist'),
      }),
      z.object({ op: z.literal('removeLootRule'), plugin: z.string(), reason: reasonField }),
      z.object({ op: z.literal('lootSort'), reason: reasonField }),
      z.object({
        op: z.literal('labelMods'),
        items: z
          .array(
            z.object({
              mod: z.string().describe('Mod as in the mod list'),
              categories: z.array(z.string()).default([]).describe('Names from list_categories; none are created'),
              primary: z.string().optional().describe('One of categories; only used if the mod has no category yet'),
              tags: z.array(z.string()).default([]).describe('At most 5, lower case; reuse the tags from list_categories'),
            }),
          )
          .min(1),
        reason: z.string().min(1).describe('Why these labels, based on what the mods are (shown to the user)'),
      }),
      z.object({
        op: z.literal('editFile'),
        mod: z
          .string()
          .optional()
          .describe(
            'Mod the file is in, or "Overwrite" for the overwrite folder. Leave out for an INI file of the profile (Skyrim.ini, …)',
          ),
        path: z.string().describe('File as listed by list_config_files, e.g. "SKSE/Plugins/Foo.ini"'),
        edits: z
          .array(
            z.object({
              find: z.string().min(1).describe('Exact text from read_config_file that occurs only once; add lines around it if needed'),
              replace: z.string(),
            }),
          )
          .optional()
          .describe('Changes to an existing file, applied in order. Keep each one small'),
        content: z.string().optional().describe('Text of a new file, instead of edits. Give either mod or saveTo with it'),
        saveTo: z
          .string()
          .optional()
          .describe(
            'Put the changed copy into this mod and leave the original alone, so an update of the original does not undo it: ' +
              "one of the user's configMods (see list_config_files) if there are any. " +
              'Created (enabled, highest priority, marked as config mod) if it does not exist; an existing one must win over `mod`',
          ),
        reason: z.string().min(1).describe('What the setting does and why it should change (shown to the user)'),
      }),
      z.object({
        op: z.literal('updateMod'),
        mod: z.string().describe('Installed mod (folder name) to update in place'),
        modId: z.number().int().positive().describe('Nexus mod id'),
        fileId: z.number().int().positive().describe('Nexus file id to install (a candidate from nexus_updates)'),
        version: z.string().optional().describe('Version of that file'),
        risk: z.enum(['low', 'medium', 'high']).optional().describe('Your assessment (shown to the user)'),
        reason: reasonField,
      }),
      z.object({
        op: z.literal('installFile'),
        mod: z.string().min(1).describe('Installed mod to replace, or the name of a new mod (enabled, highest priority)'),
        file: z
          .string()
          .min(1)
          .describe(
            'Archive (zip, 7z, rar) on this computer: full path, or the file name if it is in the downloads folder. Packed like ' +
              'the Data folder (SKSE/Plugins/x.dll, x.esp) with ALL files of the mod: replacing removes what is not in it',
          ),
        version: z.string().min(1).optional().describe('Version of the build; without it the mod keeps the one it has'),
        reason: z.string().min(1).describe('What this file is, where it comes from and why to install it (shown to the user)'),
      }),
    ])
    .describe('One operation');

  /** Compact form of a change set for the CLI. */
  function brief(cs: ChangeSet) {
    const p = cs.preview;
    const head = (l: { name: string }[] | string[], n = 30) => {
      const names = l.map((x) => (typeof x === 'string' ? x : x.name));
      return names.length > n ? [...names.slice(0, n), `… ${names.length - n} more`] : names;
    };
    return {
      id: cs.id,
      status: cs.status,
      title: cs.title,
      profile: cs.profile,
      decidedBy: cs.decidedBy ?? undefined,
      error: cs.error ?? undefined,
      updatesApplied: cs.result?.updates?.map((u) => ({
        mod: u.mod,
        newMod: u.createdMod,
        pluginsActivated: u.newPlugins?.length ? u.newPlugins : undefined,
        needsChoices: u.needsChoices,
        skipped: u.skipped,
      })),
      preview: p
        ? {
            size: p.size,
            deactivates: p.deactivates,
            modsMoved: head(p.mods.moved),
            modsEnabled: head(p.mods.enabled),
            modsDisabled: head(p.mods.disabled),
            pluginsMoved: p.plugins.moved.length,
            pluginsMovedSample: head(p.plugins.moved, 15),
            pluginsActivated: head(p.plugins.enabled),
            pluginsDeactivated: head(p.plugins.disabled),
            lootRulesAdded: p.rules.added.map((r) => r.plugin),
            lootRulesRemoved: p.rules.removed,
            updates: p.updates?.map((u) => ({ mod: u.mod, from: u.from, to: u.to, downloaded: !!u.downloaded })),
            installs: p.installs?.map((i) => ({ mod: i.mod, newMod: i.newMod, path: i.path, files: i.files, from: i.from, to: i.to })),
            labels: p.labels?.map((l) => ({
              mod: l.mod,
              categories: l.categories.after.join(', '),
              tags: l.tags.after.join(', '),
            })),
            files: p.files?.map((f) => ({
              mod: f.mod ?? 'profile',
              newMod: f.newMod || undefined,
              path: f.path,
              linesAdded: f.diff.filter((l) => l.kind === 'added').length,
              linesRemoved: f.diff.filter((l) => l.kind === 'removed').length,
            })),
            warnings: p.warnings,
            error: p.error,
          }
        : undefined,
    };
  }

  function nextStep(cs: ChangeSet): string {
    switch (cs.status) {
      case 'pending':
        return (
          'Waiting for the user. Call apply_change_set to ask for approval and wait for the decision. To add or correct ' +
          'something before that, change this set with revise_change_set; do not propose a second one. If it is not needed ' +
          'any more, take it back with withdraw_change_set.'
        );
      case 'queued':
        return 'Approved, but MO2 has the instance open; it is applied as soon as MO2 is closed.';
      case 'applied':
        if (cs.result?.updates?.some((u) => u.needsChoices))
          return (
            'Applied, except the updates with needsChoices: they are downloaded but NOT installed. The app opens their ' +
            'installers for the user now. Options you know can be preselected with suggest_installer_choices; choices ' +
            'the installed version was made with are recorded with save_installer_choices.'
          );
        return 'Applied. A snapshot was taken before; the user can undo it in the app.';
      case 'rejected':
        return 'The user rejected it' + (cs.error ? `: ${cs.error}` : '.') + ' Ask why before proposing again.';
      case 'withdrawn':
        return 'You withdrew it; it cannot be applied any more. Propose a new one if it is needed after all.';
      case 'failed':
        return `Applying failed and was rolled back: ${cs.error ?? 'unknown error'}`;
      default:
        return `Status: ${cs.status}.`;
    }
  }

  function dirOf(dir: string | undefined): string {
    const d = dir ?? defaultInstance;
    if (!d) throw new Error('instanceDir is required (the CLI does not run in an instance folder)');
    return d;
  }

  async function proposeAndReport(dir: string | undefined, prof: string | undefined, title: string, reason: string, ops: unknown[]) {
    const d = dirOf(dir);
    const cs = await changes.propose(d, prof, ACTOR, title, reason, ops);
    return text({ ...brief(cs), next: nextStep(cs) });
  }

  server.registerTool(
    'propose_change_set',
    {
      title: 'Propose a change set',
      description:
        'Proposes changes to the mod list, plugin list, LOOT rules or configuration files as one change set with a reason. ' +
        'What belongs together goes into one set (enable a mod, place it and adjust its INI). Nothing changes ' +
        'until the user approves it in the app (unless the autonomy setting allows small sets); a snapshot is taken ' +
        'before applying, so it can be undone. Returns the preview (what moves, switches on/off, warnings such as ' +
        'missing masters). Mods are named as in the mod list, separators with or without "_separator". Positions are ' +
        'relative: winsOver/losesTo for mods (priority), loadAfter/loadBefore for plugins. Invalid names or rule ' +
        'cycles are reported as errors and nothing is stored. installFile installs an archive from this computer, e.g. a ' +
        'plugin you built from source; it always waits for the user. Only the contents proposed are installed: after building ' +
        'again, give the operations again with revise_change_set. Then call apply_change_set to ask for approval. To change ' +
        'a set that is still pending use revise_change_set instead of proposing another one.',
      inputSchema: {
        instanceDir,
        profile,
        title: z.string().min(1).describe('Short title, e.g. "Let USSEP patches win over USSEP"'),
        reason: z.string().min(1).describe('Why these changes, based on the facts you checked'),
        operations: z.array(operation).min(1),
      },
    },
    tool(async ({ instanceDir, profile, title, reason, operations }) => proposeAndReport(instanceDir, profile, title, reason, operations)),
  );

  server.registerTool(
    'propose_mod_order',
    {
      title: 'Propose mod priority changes',
      description:
        'Shortcut for a change set that only moves mods (file-conflict priority), each move with its own reason. ' +
        "winsOver X: the mod overwrites X's files (placed directly above X). losesTo X: X's files win. " +
        'Check file_conflicts first. Then call apply_change_set.',
      inputSchema: {
        instanceDir,
        profile,
        title: z.string().min(1),
        reason: z.string().min(1),
        moves: z
          .array(
            z.object({
              mods: z.array(z.string()).min(1),
              winsOver: z.string().optional(),
              losesTo: z.string().optional(),
              intoSeparator: z.string().optional(),
              reason: z.string().min(1),
            }),
          )
          .min(1),
      },
    },
    tool(async ({ instanceDir, profile, title, reason, moves }) =>
      proposeAndReport(
        instanceDir,
        profile,
        title,
        reason,
        moves.map((m) => ({ op: 'moveMods', ...m })),
      ),
    ),
  );

  server.registerTool(
    'propose_loot_rules',
    {
      title: 'Propose LOOT rules',
      description:
        'AI sorting of plugins (PLAN 4.6.4): proposes LOOT user rules ("load X after Y" and/or a LOOT group), each with ' +
        'a reason that is kept as a comment in the LOOT userlist, followed by a LOOT sort (sort=true) so the preview ' +
        'shows the resulting load order. Use it for plugins LOOT does not know or sorts wrongly; check plugin_details ' +
        '(record conflicts, masters) and loot_messages first. Existing rules are listed by loot_rules. Then call ' +
        'apply_change_set.',
      inputSchema: {
        instanceDir,
        profile,
        title: z.string().min(1),
        reason: z.string().min(1),
        rules: z
          .array(
            z.object({
              plugin: z.string(),
              loadAfter: z.array(z.string()).default([]),
              group: z.string().optional(),
              reason: z.string().min(1),
            }),
          )
          .min(1),
        sort: z.boolean().default(true).describe('Sort with LOOT afterwards (recommended)'),
      },
    },
    tool(async ({ instanceDir, profile, title, reason, rules, sort }) =>
      proposeAndReport(instanceDir, profile, title, reason, [
        ...rules.map((r) => ({ op: 'addLootRule', ...r })),
        ...(sort ? [{ op: 'lootSort', reason: 'Apply the new rules' }] : []),
      ]),
    ),
  );

  server.registerTool(
    'revise_change_set',
    {
      title: 'Change a pending change set',
      description:
        'Changes a change set you proposed (also with propose_mod_order or propose_loot_rules) while it is still ' +
        'pending: to add something you found later, correct it or drop a part. It keeps its id and replaces the old ' +
        'version, so the user does not get two sets for the same thing. operations is the complete new list, not only ' +
        'the additions (get_change_set returns the current one); what you leave out of title, reason and operations ' +
        'stays. Checked like a new set; on an error the old version stays. Returns the new preview. Then call ' +
        'apply_change_set. Sets already approved, applied, rejected or withdrawn cannot be changed: propose a new one.',
      inputSchema: {
        instanceDir,
        id: z.number().int(),
        title: z.string().min(1).optional(),
        reason: z.string().min(1).optional().describe('Why these changes; update it when the operations change'),
        operations: z.array(operation).min(1).optional().describe('All operations of the set, replacing the old ones'),
      },
    },
    tool(async ({ instanceDir, id, title, reason, operations }) => {
      if (title === undefined && reason === undefined && !operations) throw new Error('give a new title, reason or operations');
      const cs = await changes.revise(dirOf(instanceDir), id, ACTOR, { title, reason, ops: operations });
      return text({ ...brief(cs), next: nextStep(cs) });
    }),
  );

  server.registerTool(
    'withdraw_change_set',
    {
      title: 'Withdraw a change set',
      description:
        'Takes back a change set you proposed that is not applied yet (pending, or queued until MO2 closes), because it ' +
        'turned out wrong or is not needed any more. The user still sees it in the history with your reason, but it can ' +
        'no longer be applied; this cannot be reversed. To correct a pending set use revise_change_set instead. ' +
        'Applied sets cannot be withdrawn: the user can undo them in the app.',
      inputSchema: {
        instanceDir,
        id: z.number().int(),
        reason: z.string().trim().min(1).describe('Why you take it back, in one short sentence (shown to the user)'),
      },
    },
    tool(async ({ instanceDir, id, reason }) => {
      const cs = await changes.withdraw(dirOf(instanceDir), id, ACTOR, reason);
      return text({ ...brief(cs), next: nextStep(cs) });
    }),
  );

  server.registerTool(
    'apply_change_set',
    {
      title: 'Ask to apply a change set',
      description:
        'Asks the user to approve a proposed change set in the app and waits for the decision (up to waitSeconds). ' +
        'Changes are only applied after approval, or at once when the autonomy setting allows small change sets. ' +
        "Returns the final status: applied, rejected (with the user's note), withdrawn, queued (MO2 is open; applied later), " +
        'failed, applying (approved, still running: call again to wait for the result), or still pending when the ' +
        'wait ran out (call again to keep waiting).',
      inputSchema: {
        instanceDir,
        id: z.number().int(),
        waitSeconds: z.number().int().min(0).max(changes.MAX_WAIT_S).default(300),
      },
    },
    tool(async ({ instanceDir, id, waitSeconds }) => {
      const dir = dirOf(instanceDir);
      const cs = await changes.requestApply(dir, id, waitSeconds);
      if (cs.status === 'pending' && cs.error === changes.CANCELLED)
        return text({
          ...brief(cs),
          status: 'cancelled',
          next: 'The user stopped applying it; nothing was changed. Ask the user before requesting it again.',
        });
      if (cs.status === 'pending' && changes.isApplying(dir, id))
        return text({
          ...brief(cs),
          status: 'applying',
          next:
            'The user approved it and it is being applied right now (update downloads and installs can take minutes). ' +
            'Call apply_change_set again to wait for the result; do not propose it again.',
        });
      return text({ ...brief(cs), next: nextStep(cs) });
    }),
  );

  server.registerTool(
    'take_mods_to_place',
    {
      title: 'Mods to sort in',
      description:
        'The mods the user wants sorted into the mod list (task place-new-mods without names), collected by the app ' +
        'since the last call. Takes them off the list: call it once at the start of the task and handle all of them ' +
        'in one change set.',
      inputSchema: { instanceDir },
    },
    tool(async ({ instanceDir }) => {
      const mods = takeModsToPlace(dirOf(instanceDir));
      return text(
        mods.length ? { mods } : { mods, next: 'Nothing is waiting: an earlier run took these mods. Say so in one line and stop.' },
      );
    }),
  );

  server.registerTool(
    'get_change_set',
    {
      title: 'Change set details',
      description: 'One change set with its operations, reasons, status and preview.',
      inputSchema: { instanceDir, id: z.number().int() },
    },
    tool(async ({ instanceDir, id }) => {
      const dir = dirOf(instanceDir);
      const cs = await changes.get(dir, id);
      const running = cs.status === 'pending' && changes.isApplying(dir, id);
      return text({
        ...brief(cs),
        ...(running ? { status: 'applying' } : {}),
        reason: cs.reason,
        operations: cs.ops,
        next: running ? 'Approved and being applied right now; call apply_change_set to wait for the result.' : nextStep(cs),
      });
    }),
  );

  server.registerTool(
    'list_change_sets',
    {
      title: 'List change sets',
      description: 'Change sets of the instance, newest first: open ones (pending, queued) or all.',
      inputSchema: { instanceDir, which: z.enum(['open', 'all']).default('open'), limit: z.number().int().min(1).max(100).default(20) },
    },
    tool(async ({ instanceDir, which, limit }) => {
      const list = await changes.list(dirOf(instanceDir), which === 'open', limit);
      return text(
        list.map((cs) => ({
          id: cs.id,
          status: cs.status,
          title: cs.title,
          profile: cs.profile,
          createdAt: new Date(cs.createdAt).toISOString(),
        })),
      );
    }),
  );

  server.registerTool(
    'loot_rules',
    {
      title: 'LOOT user rules and groups',
      description:
        'The LOOT user rules of this instance (plugin, load after, group, reason, who added them) and the LOOT groups ' +
        'of the masterlist (name and the groups each loads after), which rules may assign.',
      inputSchema: { instanceDir, profile },
    },
    tool(async ({ instanceDir, profile }) => text(await changes.lootRules(dirOf(instanceDir), profile))),
  );

  server.registerTool(
    'ask_user',
    {
      title: 'Ask the user',
      description:
        'Asks the user a question in the app and waits for the answer (up to waitSeconds). Use it when a decision ' +
        "depends on the user's preferences. Offer choices when there are clear options; the user can answer in " +
        'their own words when allowText is true. Returns the answer, or status "timeout"/"dismissed".',
      inputSchema: {
        instanceDir,
        question: z.string().min(1),
        choices: z.array(z.string()).max(8).default([]),
        allowText: z.boolean().default(true),
        context: z.string().optional().describe('Background shown under the question (optional)'),
        waitSeconds: z.number().int().min(10).max(changes.MAX_WAIT_S).default(300),
      },
    },
    tool(async ({ instanceDir, question, choices, allowText, context, waitSeconds }) => {
      const q = await changes.ask(dirOf(instanceDir), question, choices, allowText, waitSeconds, context);
      return text({ status: q.status, answer: q.answer });
    }),
  );

  server.registerTool(
    'list_backups',
    {
      title: 'Named backups',
      description:
        "Backups of the profile: named backups, automatic snapshots before change sets and restores, MO2's own list " +
        'backups. Read-only: restoring is done by the user in the app.',
      inputSchema: { instanceDir, profile, limit: z.number().int().min(1).max(200).default(30) },
    },
    tool(async ({ instanceDir, profile, limit }) => {
      const s = await open(instanceDir, profile);
      const list = (native.backupsList(s.handle) as BackupInfo[]).slice(0, limit);
      return text(list.map((b) => ({ ...b, createdAt: new Date(b.createdAt).toISOString() })));
    }),
  );

  server.registerTool(
    'overwrite_files',
    {
      title: 'Files in the overwrite folder',
      description:
        'What programs wrote into the overwrite folder, and the overwrite rules that sort such files. By default only ' +
        'the files no enabled rule takes yet. `groups` sums up all of them by folder (two levels) and file extension, ' +
        'largest first; `files` is one page of paths. `rules` are the saved rules in order (the first match wins; the ' +
        'user switched off those with enabled: false).',
      inputSchema: {
        instanceDir,
        profile,
        includeCovered: z.boolean().default(false).describe('Also files a rule takes; `rule` is its index'),
        text: z.string().optional().describe('Only paths containing this'),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(500).default(200),
      },
    },
    tool(async ({ instanceDir, profile, ...query }) => text(overwriteSuggest.files((await open(instanceDir, profile)).handle, query))),
  );

  server.registerTool(
    'suggest_overwrite_rules',
    {
      title: 'Suggest overwrite rules',
      description:
        'Shows the user overwrite rules on the Overwrite page, where they add or dismiss each one. Changes no rule and ' +
        'moves no file. The rules go behind the saved ones, so each must take at least one file that no rule before it ' +
        'takes; otherwise nothing is stored and the error names the rule. A call replaces your earlier suggestions. ' +
        'Patterns ignore case and use `/`: `*` and `?` match within a name, `**` any folders; without `/` a pattern ' +
        'matches a file or folder name at any depth; a folder also covers its contents. Returns the number of files per ' +
        'rule, target mods that do not exist yet (the user can create them with one click) and the files left over.',
      inputSchema: {
        instanceDir,
        profile,
        summary: z.string().min(1).max(400).describe('One or two sentences for the user: what the files are'),
        rules: z
          .array(
            z.object({
              pattern: z.string().trim().min(1),
              action: z
                .enum(['move', 'log', 'discard'])
                .describe('move: into the target mod; log: stays, listed on the Logs page; discard: to the trash'),
              target: z.string().trim().default('').describe('For move: an installed mod (exact name) or the name of a new one'),
              reason: z.string().min(1).max(300).describe('What wrote these files and why they belong there, one sentence'),
            }),
          )
          .min(1)
          .max(50),
      },
    },
    tool(async ({ instanceDir, profile, summary, rules }) =>
      text(overwriteSuggest.suggest(await open(instanceDir, profile), { summary, rules })),
    ),
  );

  server.registerTool(
    'pending_installer_choices',
    {
      title: 'Updates waiting for installer choices',
      description:
        'Updates that applied change sets could not install because their FOMOD installer needs new choices ' +
        '(the stored ones do not fit). Per update: change set, mod, archive, why, and whether you already ' +
        'suggested choices. Use update_installer and suggest_installer_choices for each, also when nothing needs to change.',
      inputSchema: { instanceDir },
    },
    tool(async ({ instanceDir }) => text(await fomodSuggest.pending(dirOf(instanceDir)))),
  );

  server.registerTool(
    'update_installer',
    {
      title: "An archive's FOMOD installer",
      description:
        'The FOMOD installer of an archive (an update, or a mod the user installs or reinstalls; `mod` is the ' +
        'name it is installed as) as the user would see it: steps, groups (kind: choose one, any, …) ' +
        'and options with descriptions, their type for this profile (Required, Recommended, NotUsable, … from the ' +
        "installer's conditions on installed files), the installer's default and what was chosen last time " +
        '(maybe with other mods active: chosenLastTime false is no reason against an option that fits now). ' +
        'Steps can depend on earlier choices (shownByDefault is for the defaults).',
      inputSchema: { instanceDir, mod: z.string(), file: z.string().describe('archive in the downloads folder') },
    },
    tool(async ({ instanceDir, mod, file }) => text(await fomodSuggest.installer(dirOf(instanceDir), mod, file))),
  );

  server.registerTool(
    'suggest_installer_choices',
    {
      title: 'Suggest installer choices',
      description:
        "Stores your choices for an archive's FOMOD installer (an update or an install). Nothing is installed: the app preselects them when the " +
        'user opens the installer, and shows your reason in the description of each option. Give every group of the steps shown ' +
        '(step and group numbers from update_installer, option names exactly as listed) with a reason for every option: ' +
        "the picked ones in `options`, all others in `notChosen`. Base them on the installed mods and the user's setup " +
        'goals (instance_summary). One short sentence each; obvious ones too ("Lux is not installed"). When you pass ' +
        'over a Recommended option or the default, say what speaks against it in the current setup ' +
        '(not just that it was not chosen last time). Groups you leave out keep the ' +
        "installer's default. Call it also when your choices equal last time's or the defaults: only stored choices " +
        'are marked as picked by you in the app. Returns what the installer makes of the choices; on warnings, or ' +
        'when `withoutReason` lists options, complete them and call again with all groups (a call replaces the last one).',
      inputSchema: {
        instanceDir,
        mod: z.string(),
        file: z.string(),
        summary: z.string().describe('one or two sentences for the user: what you chose and why'),
        choices: z.array(
          z.object({
            step: z.number().int(),
            group: z.number().int(),
            options: z.array(z.object({ name: z.string(), reason: z.string() })).describe('picked options (none: empty)'),
            notChosen: z
              .array(z.object({ name: z.string(), reason: z.string() }))
              .default([])
              .describe('every other option of the group and why you did not pick it'),
          }),
        ),
      },
    },
    tool(async ({ instanceDir, mod, file, summary, choices }) =>
      text(await fomodSuggest.suggest(dirOf(instanceDir), mod, file, choices, summary)),
    ),
  );

  server.registerTool(
    'save_installer_choices',
    {
      title: "Save an installed mod's installer choices",
      description:
        'Records which FOMOD options an installed mod was installed with, so its next update or reinstall reuses ' +
        'them (updates without a record are left for the user: "no recorded installer choices"). Installs and ' +
        "changes nothing in the mod. Without `choices` the app works them out from the mod's download and its " +
        'files: check `confidence` and settle the `uncertain` groups. When that fails (status noArchive) or is ' +
        'uncertain, compare the installed files with the installer yourself (update_installer on any version of ' +
        'the archive, the new one too) and pass `file` and `choices`: only groups you are sure of, options exactly ' +
        'as listed (none for a group where nothing was chosen). Groups left out stay unknown, so the user is asked ' +
        'about them. Status "kept": the user made choices in an installer; replace them only when the user asks.',
      inputSchema: {
        instanceDir,
        mod: z.string().describe('Installed mod (name as in the mod list)'),
        file: z.string().optional().describe('With `choices`: archive in the downloads folder whose installer they are from'),
        choices: z
          .array(z.object({ step: z.number().int(), group: z.number().int(), options: z.array(z.string()) }))
          .min(1)
          .optional(),
        replaceUserChoices: z.boolean().default(false),
      },
    },
    tool(async ({ instanceDir, mod, file, choices, replaceUserChoices }) => {
      if (!file !== !choices) throw new Error('give `file` and `choices` together, or neither');
      const { s, index } = await modIndex(instanceDir, undefined, mod);
      const picks =
        file && choices ? { file, choices: choices.map((c) => ({ ...c, options: c.options.map((name) => ({ name })) })) } : undefined;
      return text(await fomodSuggest.saveInstalled(s, index, mod, picks, replaceUserChoices));
    }),
  );

  server.registerTool(
    'install_option_review',
    {
      title: 'Installation options to review',
      description:
        'FOMOD re-evaluation (PLAN 4.6.5): mods whose installer would now offer something else because of other ' +
        'installed mods (options now recommended/required, chosen options no longer usable, new steps), with option ' +
        'names and descriptions. `chosenInstead` set: the group takes one option and the recorded choice (its value) is ' +
        'recommended too, so nothing changed; only check that the choice fits (e.g. the game version). Judge ' +
        'which really matter (e.g. a patch for a newly installed mod); reinstalling is done by the user in the app.',
      inputSchema: { instanceDir, profile },
    },
    tool(async ({ instanceDir, profile }) => {
      const s = await open(instanceDir, profile);
      return text((await native.fomodReview(s.handle)) as ReviewEntry[]);
    }),
  );

  server.registerPrompt(
    'sort_plugins',
    { title: 'Sort plugins with LOOT rules', description: 'Find plugins LOOT sorts badly and propose LOOT rules with reasons.' },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              'Review the plugin load order of this instance. Use list_plugins (mode problems and conflicts), loot_messages, ' +
              'plugin_details and loot_rules. For plugins whose order matters and that LOOT does not handle, propose LOOT ' +
              'rules with propose_loot_rules (one reason per rule), then apply_change_set. Ask with ask_user when unsure.',
          },
        },
      ],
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
  // ----- Nexus updates (PLAN 4.6.9, Phase 6) ---------------------------------------------------

  server.registerTool(
    'check_updates',
    {
      title: 'Check Nexus for mod updates',
      description:
        "Asks Nexus which mods of the instance have new versions (uses the user's API key; one request lists all " +
        'mods changed in the last month, then only those are queried; a reserve of the rate limit is kept for the ' +
        'user). Results are cached; call nexus_updates afterwards. Only needed when the last check is old.',
      inputSchema: { instanceDir, profile, force: z.boolean().default(false).describe('Query every Nexus mod again') },
    },
    tool(async ({ instanceDir, profile, force }) => {
      const s = await open(instanceDir, profile);
      return text(await native.nexusCheckUpdates(s.handle, force));
    }),
  );

  server.registerTool(
    'nexus_updates',
    {
      title: 'Mods with updates, assessed',
      description:
        'Lists mods with a newer version on Nexus (from the last check) with a deterministic assessment: candidate ' +
        'files (how they were matched, confidence), changelog since the installed version, warning signs (new ' +
        'savegame needed, new requirements, SKSE/game version), a risk level, FOMOD installer, and whether the mod ' +
        'has broken SKSE DLLs that the update may fix. Use it to plan updates, then propose them with ' +
        'propose_change_set operations {op:"updateMod", mod, modId, fileId, version, risk, reason}. Updates always ' +
        "wait for the user's approval; FOMOD mods reuse their stored installer choices, or ask the user. `fomod` is " +
        'only known for mods with a FOMOD record: without it the file can still have an installer. `patches` go on top ' +
        'of the installed main file as their own mod: never use them in updateMod (it would replace the whole mod), ' +
        'the user installs them on the Updates page. `similarFiles` only have a similar name and are often for ' +
        'something else: propose one only when it clearly replaces the installed file.',
      inputSchema: {
        instanceDir,
        profile,
        all: z.boolean().default(false).describe('All Nexus mods, not only those with updates'),
        mod: z.string().optional().describe('Only this mod (name)'),
        includeIgnored: z.boolean().default(false).describe('Also updates the user chose to ignore'),
      },
    },
    tool(async ({ instanceDir, profile, all, mod, includeIgnored }) => {
      const s = await open(instanceDir, profile);
      const r = (await native.nexusUpdates(s.handle, all || !!mod)) as { mods: ModUpdate[] };
      const mods = r.mods
        .filter((m) => (!mod || m.name === mod) && (includeIgnored || !m.ignored))
        .map((m) => ({
          name: m.name,
          enabled: m.enabled,
          modId: m.modId,
          version: m.version,
          newestVersion: m.newestVersion,
          ignored: m.ignored || undefined,
          risk: m.risk,
          fomod: m.fomod || undefined,
          skse: m.skse.dlls ? m.skse : undefined,
          hints: m.hints,
          installedFileRemoved: m.installedFileRemoved || undefined,
          candidates: m.candidates.slice(0, 3).map((c) => ({
            fileId: c.file.fileId,
            name: c.file.name,
            version: c.file.version || c.file.modVersion,
            category: c.file.categoryName,
            via: c.via,
            confidence: Math.round(c.confidence * 100) / 100,
            downloaded: m.downloaded.some((d) => d.fileId === c.file.fileId) || undefined,
          })),
          patches: m.skipped.some((f) => f.why === 'patch')
            ? m.skipped.filter((f) => f.why === 'patch').map(({ fileId, name, version }) => ({ fileId, name, version }))
            : undefined,
          similarFiles: m.skipped.some((f) => f.why === 'similarName')
            ? m.skipped.filter((f) => f.why === 'similarName').map(({ fileId, name, version }) => ({ fileId, name, version }))
            : undefined,
          changelog: m.changelog.slice(-5),
          filesKnown: m.filesKnown,
          checkedAt: m.checkedAt ? new Date(m.checkedAt * 1000).toISOString() : null,
          url: m.url,
        }));
      return text({ count: mods.length, mods, hint: mods.length ? undefined : 'No updates known. check_updates refreshes.' });
    }),
  );

  server.registerTool(
    'nexus_mod_info',
    {
      title: 'Nexus page data of a mod',
      description:
        'Nexus data of an installed mod (name) or of any mod page (page: its link or mod id, also when the mod is not ' +
        'installed): summary, author, files with versions and categories, changelogs. Read nexusmods.com links with ' +
        'this tool: the website refuses web fetches (403). ' +
        'description=true adds the mod page text (as plain text, links kept): where authors list requirements, ' +
        'incompatible mods and what the mod replaces. Data comes from the cache (checkedAt); refresh=true fetches it ' +
        'again (three API requests). With name, cached=false means nothing is stored yet; a page is then fetched ' +
        'by itself. Comments, bug reports and articles are not available.',
      inputSchema: {
        instanceDir,
        profile,
        name: z.string().optional().describe('Installed mod; give either name or page'),
        page: z.string().optional().describe('Link to a Nexus mod page, or its mod id'),
        refresh: z.boolean().default(false),
        description: z.boolean().default(false).describe('Include the mod page text (long)'),
      },
    },
    tool(async ({ instanceDir, profile, name, page: pageRef, refresh, description }) => {
      const load = async () => {
        if (name !== undefined && pageRef === undefined) {
          const { s, index } = await modIndex(instanceDir, profile, name);
          return native.nexusMod(s.handle, index, refresh);
        }
        if (pageRef !== undefined && name === undefined)
          return native.nexusPage((await open(instanceDir, profile)).handle, pageRef, refresh);
        throw new Error('give either name or page');
      };
      const r = (await load()) as {
        modId: number;
        url: string;
        cache: {
          infoAt?: number | null;
          info?: Record<string, unknown>;
          files?: { files?: NexusFile[] };
          changelog?: Record<string, string[]>;
        } | null;
      };
      const info = r.cache?.info;
      const page = description && typeof info?.description === 'string' ? bbcodeToText(info.description, DESCRIPTION_MAX) : null;
      return text({
        modId: r.modId,
        url: r.url,
        cached: !!r.cache,
        checkedAt: r.cache?.infoAt ? new Date(r.cache.infoAt * 1000).toISOString().slice(0, 10) : undefined,
        info: info && {
          name: info.name,
          summary: info.summary,
          author: info.author,
          version: info.version,
          updated: info.updatedTimestamp,
          status: info.status,
          available: info.available,
          description: page?.text,
          descriptionTruncated: page?.truncated || undefined,
        },
        files: r.cache?.files?.files?.map((f) => ({
          fileId: f.fileId,
          name: f.name,
          version: f.version || f.modVersion,
          category: f.categoryName,
          uploaded: new Date(f.uploadedTimestamp * 1000).toISOString().slice(0, 10),
        })),
        changelog: r.cache?.changelog,
      });
    }),
  );

  /**
   * Asks the user before a run, unless they always allow exactly this one. Returns the
   * tool's answer when they do not allow it.
   */
  async function askToRun(
    s: { instanceDir: string; profile: string },
    request: ToolRunRequest,
    title: string,
    context: string,
    waitSeconds: number,
  ): Promise<ReturnType<typeof text> | undefined> {
    if (isAllowed(s.instanceDir, s.profile, request)) return undefined;
    const q = await changes.ask(
      s.instanceDir,
      `The AI wants to run ${title}`,
      [RUN.once, RUN.always, RUN.no],
      false,
      Math.min(waitSeconds || 120, changes.MAX_WAIT_S),
      `${context}\n\n` +
        `"Always" covers only this run in the profile ${s.profile}${request.binary ? ` with ${request.binary}` : ''}. ` +
        'You can take it back on the Tools page.',
    );
    if (q.status !== 'answered' || (q.answer !== RUN.once && q.answer !== RUN.always))
      return text({
        status: 'declined',
        answer: q.answer ?? q.status,
        next: 'The user did not allow the run. Ask before trying again.',
      });
    if (q.answer === RUN.always) allowAlways(s.instanceDir, s.profile, request, title);
    return undefined;
  }

  // ----- tool adapters (PLAN Phase 7) ---------------------------------------------------

  server.registerTool(
    'list_tools',
    {
      title: 'Modding tools',
      description:
        'Known modding tools (xEdit, LOOT, Synthesis, Wrye Bash, Pandora, Nemesis, DynDOLOD, TexGen, xLODGen, ' +
        'BodySlide, zEdit, Mator Smash, built-in ESL flagging and Auto BSA): their actions with parameters, how far ' +
        'each is automated (builtin/cli = unattended; assisted = window opens with prepared arguments, the user ' +
        'clicks through; gui = only started) and which are installed in this instance. Run them with run_tool.',
      inputSchema: { instanceDir, profile },
    },
    tool(async ({ instanceDir, profile }) => {
      const s = await open(instanceDir, profile);
      const info = await toolSetup.toolsInfo(s.handle);
      return text({
        tools: info.catalog.map((t) => ({
          id: t.id,
          name: t.name,
          purpose: t.purpose,
          automation: t.automation,
          notes: t.notes,
          installed: info.installed.filter((i) => i.id === t.id).map((i) => ({ binary: i.binary, exists: i.exists, source: i.source })),
          actions: t.actions.map((a) => ({
            id: a.id,
            title: a.title,
            automation: a.automation,
            description: a.description,
            params: a.params,
          })),
        })),
        recordsHelper: info.recordsHelper ? 'installed (field-level record diffs)' : 'not installed (subrecord-level diffs)',
        activeRun: toolRuns.activeRun(s.instanceDir) ?? null,
      });
    }),
  );

  server.registerTool(
    'run_tool',
    {
      title: 'Run a modding tool',
      description:
        'Runs a tool action with the deployment (virtual Data folder). The user is asked in the app first, ' +
        'unless they always allow exactly this run. Everything ' +
        "the tool writes lands in the run's own folder and is applied afterwards: changed files go back into the mod " +
        "they came from, new files to the executable's output mod or the overwrite folder, LOD output to its own mod. " +
        'lodlite/update writes straight into its output mod, takes up to half an hour the first time and blocks edits meanwhile. ' +
        'Every other run can be reverted by the user. xEdit quickAutoClean reports removed ITMs/undeleted references. ' +
        'Waits up to waitSeconds; then call tool_run_status. Built-in actions (eslflag/flag, autobsa/pack) finish at once.',
      inputSchema: {
        instanceDir,
        profile,
        tool: z.string().describe('Tool id from list_tools, e.g. "xedit"'),
        action: z.string().describe('Action id, e.g. "quickAutoClean"'),
        params: z.record(z.string(), z.unknown()).default({}).describe('Action parameters, e.g. {"plugin": "Dawnguard.esm"}'),
        binary: z.string().optional().describe('Which installation (binary path from list_tools); default: the first'),
        reason: z.string().min(1).describe('Why, shown to the user when asking'),
        waitSeconds: z.number().int().min(0).max(changes.MAX_WAIT_S).default(300),
      },
    },
    tool(async ({ instanceDir, profile, tool: id, action, params, binary, reason, waitSeconds }) => {
      const s = await open(instanceDir, profile);
      const info = await toolSetup.toolsInfo(s.handle);
      const def = info.catalog.find((t) => t.id === id);
      const act = def?.actions.find((a) => a.id === action);
      if (!def || !act) throw new Error(`unknown tool action ${id}/${action}; see list_tools`);
      const shown = Object.entries(params)
        .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join('; ');
      const title = `${def.name}: ${act.title}${shown ? ` (${shown})` : ''}`;
      // The program that is asked about is the one that starts, also when it was not named.
      const program = binary ?? info.installed.find((i) => i.id === id && i.exists)?.binary;
      const request = { tool: id, action, params, binary: program };
      const declined = await askToRun(s, request, title, `${reason}\n\n${act.description}`, waitSeconds);
      if (declined) return declined;
      const started = Date.now();
      const run = await toolRuns.startRun(s.instanceDir, s.profile, request, 'ai');
      const left = Math.max(0, waitSeconds * 1000 - (Date.now() - started));
      const r = run.status === 'running' ? await toolRuns.waitRun(s.instanceDir, run.id, left) : run;
      return text({
        ...toolRuns.brief(r),
        next:
          r.status === 'running'
            ? act.automation === 'cli'
              ? 'Still running; call tool_run_status to wait for the result.'
              : 'The window is open; the user works in it. Call tool_run_status to wait until it is closed.'
            : r.status === 'finished'
              ? 'Finished but not applied (the instance is locked, e.g. MO2 is open); the user can apply it in the app.'
              : undefined,
      });
    }),
  );

  server.registerTool(
    'tool_run_status',
    {
      title: 'Tool run result',
      description: 'Waits up to waitSeconds for a tool run to finish and returns its result (files, parsed summary, log tails).',
      inputSchema: {
        instanceDir,
        id: z.string(),
        waitSeconds: z.number().int().min(0).max(changes.MAX_WAIT_S).default(300),
      },
    },
    tool(async ({ instanceDir, id, waitSeconds }) =>
      text(toolRuns.brief(await toolRuns.waitRun(dirOf(instanceDir), id, waitSeconds * 1000))),
    ),
  );

  server.registerTool(
    'list_tool_runs',
    {
      title: 'Tool run history',
      description: 'Tool runs of the instance, newest first (status, counts, summary). Reverting is done by the user in the app.',
      inputSchema: { instanceDir, limit: z.number().int().min(1).max(30).default(10) },
    },
    tool(async ({ instanceDir, limit }) =>
      text(
        toolRuns.runs(dirOf(instanceDir), limit).map((r) => {
          const b = toolRuns.brief(r, 0);
          delete b.fileList;
          delete b.logs;
          return { ...b, startedAt: new Date(r.startedAt).toISOString() };
        }),
      ),
    ),
  );

  server.registerTool(
    'record_conflicts',
    {
      title: 'Real record conflicts of a plugin',
      description:
        'Plugins that change the same records as `plugin` with different content (identical overrides and masters ' +
        'are left out; FormIDs compared independent of master order; noisy subrecords such as model texture hashes ' +
        'ignored). With `other`: the records both change differently (FormKey, type, EditorID). Use record_diff for ' +
        'what exactly differs.',
      inputSchema: {
        instanceDir,
        profile,
        plugin: z.string(),
        other: z.string().optional(),
        limit: z.number().int().min(1).max(500).default(50),
      },
    },
    tool(async ({ instanceDir, profile, plugin, other, limit }) => {
      const s = await open(instanceDir, profile);
      return text(await native.recordConflicts(s.handle, plugin, other ?? null, limit));
    }),
  );

  server.registerTool(
    'record_diff',
    {
      title: 'What differs in a record',
      description:
        'How one record differs between plugins. formKey like "012EB7:Skyrim.esm" (object id and the file that ' +
        'defines it). plugins: which to compare (default: the defining file and the plugins that have it as master, ' +
        'up to 64). Field level ("fields") when the Mutagen helper striptease-records is installed, always subrecord ' +
        'level ("subrecords": type, size, text or hex preview per plugin).',
      inputSchema: { instanceDir, profile, formKey: z.string(), plugins: z.array(z.string()).optional() },
    },
    tool(async ({ instanceDir, profile, formKey, plugins }) => {
      const s = await open(instanceDir, profile);
      return text(await native.recordDiff(s.handle, formKey, plugins ?? null));
    }),
  );

  const configMod = z
    .string()
    .optional()
    .describe('Mod name, or "Overwrite" for the overwrite folder. Leave out for the INI files of the profile');

  server.registerTool(
    'list_config_files',
    {
      title: 'Configuration files',
      description:
        'Text files with settings (INI, JSON, TOML, YAML, XML, CFG, TXT) of a mod, of the overwrite folder or of the ' +
        'profile. usedFrom is the mod whose copy the game loads: edit that one. configMods are the mods the user keeps ' +
        'their own settings in: changed files belong there (saveTo).',
      inputSchema: {
        instanceDir,
        profile,
        mod: configMod,
        filter: z.string().default('').describe('Part of the path'),
        limit: z.number().int().min(1).max(500).default(100),
      },
    },
    tool(async ({ instanceDir, profile, mod, filter, limit }) => {
      const s = await open(instanceDir, profile);
      const needle = filter.toLowerCase();
      const files = ((await native.configFiles(s.handle, mod)) as ConfigFile[]).filter((f) => f.path.toLowerCase().includes(needle));
      return text({ total: files.length, files: files.slice(0, limit), configMods: configMods(s.handle) });
    }),
  );

  server.registerTool(
    'read_config_file',
    {
      title: 'Read a configuration file',
      description:
        'Lines of a configuration file (see list_config_files), exactly as editFile operations of propose_change_set match ' +
        'them. Long files come in parts: go on with offset.',
      inputSchema: {
        instanceDir,
        profile,
        mod: configMod,
        path: z.string(),
        offset: z.number().int().min(0).default(0).describe('Lines to skip'),
        limit: z.number().int().min(1).max(2000).default(500),
      },
    },
    tool(async ({ instanceDir, profile, mod, path, offset, limit }) => {
      const s = await open(instanceDir, profile);
      const lines = (await native.readConfigFile(s.handle, mod, path)).split('\n');
      return text({ totalLines: lines.length, offset, text: lines.slice(offset, offset + limit).join('\n') });
    }),
  );

  server.registerTool(
    'skse_logs',
    {
      title: 'SKSE plugin logs and crash logs',
      description:
        'Logs in My Games/<game>/SKSE (plugin logs, Crash Logger, Trainwreck), plugin logs in Data/SKSE/Plugins, files the user marked as logs and .NET ' +
        'Script Framework crash logs, ' +
        'newest first, with the mod each SKSE log belongs to (by DLL name or author). Read one with read_log; ' +
        'crash_log_summary explains crash logs.',
      inputSchema: {
        instanceDir,
        profile,
        kind: z.enum(['all', 'skse', 'crash']).default('all'),
        mod: z.string().optional().describe('Only logs of this mod'),
        limit: z.number().int().min(1).max(500).default(100),
      },
    },
    tool(async ({ instanceDir, profile, kind, mod, limit }) => {
      const s = await open(instanceDir, profile);
      const list = (native.skseLogs(s.handle) as LogFileInfo[])
        .filter((l) => kind === 'all' || l.kind === kind)
        .filter((l) => !mod || l.mod?.toLowerCase() === mod.toLowerCase());
      return text({
        total: list.length,
        logs: list.slice(0, limit).map((l) => ({
          name: l.name,
          kind: l.kind,
          mod: l.mod ?? undefined,
          size: l.size,
          modified: new Date(l.modified).toISOString(),
        })),
      });
    }),
  );

  server.registerTool(
    'read_log',
    {
      title: 'Read a log',
      description: 'The end of an SKSE or crash log (maxBytes), or only the lines containing grep.',
      inputSchema: {
        instanceDir,
        profile,
        name: z.string(),
        grep: z.string().optional(),
        maxBytes: z.number().int().min(1024).max(200_000).default(16_000),
      },
    },
    tool(async ({ instanceDir, profile, name, grep, maxBytes }) => {
      const s = await open(instanceDir, profile);
      return text(native.readSkseLog(s.handle, name, grep ?? null, maxBytes));
    }),
  );

  server.registerTool(
    'asset_check',
    {
      title: 'Check meshes and textures',
      description:
        'Looks for damaged .nif and .dds files (header, game version of meshes, cut-off data, mip levels, ' +
        'texture sizes not divisible by 4). scope "crash": the files a crash log names (target = log name, ' +
        'default the newest), including files that are missing; "mod": the files a mod provides (target = mod); ' +
        '"all": every loose file that wins (archives: also mod archives, slower). Reads only; repairing means ' +
        'reinstalling the mod or converting the file (Cathedral Assets Optimizer for LE meshes).',
      inputSchema: {
        instanceDir,
        profile,
        scope: z.enum(['crash', 'mod', 'all']).default('crash'),
        target: z.string().optional(),
        archives: z.boolean().default(false),
      },
    },
    tool(async ({ instanceDir, profile, scope, target, archives }) => {
      const s = await open(instanceDir, profile);
      return text(await native.assetScan(s.handle, scope, target ?? null, archives));
    }),
  );

  const gameResult = (r: game.GameReport) =>
    text({
      ...r,
      next: {
        starting: 'The game is still starting; call game_status to wait.',
        running: 'No crash so far. Call game_status to wait on, or ask the user what they see. Only the user closes the game.',
        crashed: 'Look at the crash with crash_log_summary.' + (r.gameRunning ? ' The game still hangs; ask the user to close it.' : ''),
        ended: 'The game is closed and there is no crash log. Ask the user whether they closed it; if not, see freeze_report.',
        failed: 'The game did not start; startLog has the end of the start log.',
      }[r.status],
    });

  server.registerTool(
    'launch_game',
    {
      title: 'Start the game',
      description:
        'Starts the game with the mods of the profile, to reproduce a crash or to check a fix. The user is asked in the ' +
        'app first, unless they always allow exactly this start. Waits up to waitSeconds until the game crashes ' +
        '(crashLog) or is closed; otherwise it goes on running, and game_status waits further. Shows crashes while ' +
        'loading and in the main menu; for anything later the user has to play. Never closes the game. What the game ' +
        'writes cannot be reverted like a tool run.',
      inputSchema: {
        instanceDir,
        profile,
        executable: z.string().optional().describe('Title of an executable that starts the game; default: the first one, usually SKSE'),
        reason: z.string().min(1).describe('Why, shown to the user when asking'),
        waitSeconds: z.number().int().min(0).max(changes.MAX_WAIT_S).default(180),
      },
    },
    tool(async ({ instanceDir, profile, executable, reason, waitSeconds }) => {
      const s = await open(instanceDir, profile);
      const exe = game.gameExecutable(s.instanceDir, s.profile, executable);
      game.assertCanStart(s.instanceDir);
      const request = {
        tool: 'game',
        action: 'launch',
        params: { executable: exe.title, arguments: exe.arguments },
        binary: exe.binary,
      };
      const title = `the game: ${exe.title}${exe.arguments ? ` (${exe.arguments})` : ''}`;
      const declined = await askToRun(s, request, title, reason, waitSeconds);
      if (declined) return declined;
      game.startGame(s.instanceDir, s.profile, exe);
      return gameResult(await game.waitGame(s.instanceDir, waitSeconds * 1000));
    }),
  );

  server.registerTool(
    'game_status',
    {
      title: 'How the started game is doing',
      description: 'Waits up to waitSeconds for the game started with launch_game to crash or to be closed, and says how it is.',
      inputSchema: { instanceDir, waitSeconds: z.number().int().min(0).max(changes.MAX_WAIT_S).default(180) },
    },
    tool(async ({ instanceDir, waitSeconds }) => gameResult(await game.waitGame(dirOf(instanceDir), waitSeconds * 1000))),
  );

  server.registerTool(
    'freeze_report',
    {
      title: 'Freeze report',
      description:
        'For a game that hung without a crash log: the latest game session (from the SKSE loader log), a crash ' +
        'log of that session if there is one (then it was a crash: use crash_log_summary), the SKSE plugin logs ' +
        'written last with their mod, last lines and error count, and the Papyrus log (stack dumps, overload ' +
        'warnings, errors, the scripts named most with the mod that provides each). papyrus.inSession false means ' +
        'Papyrus logging is probably off (bEnableLogging in [Papyrus] of Skyrim.ini).',
      inputSchema: { instanceDir, profile },
    },
    tool(async ({ instanceDir, profile }) => {
      const s = await open(instanceDir, profile);
      return text(native.freezeReport(s.handle));
    }),
  );

  server.registerTool(
    'crash_log_summary',
    {
      title: 'Crash log summary',
      description:
        'Summary of a crash log (default: the newest): exception, modules in the probable call stack with the mod ' +
        'that provides each DLL (game/system modules last), plugins mentioned near the crash with their mods, ' +
        'meshes and textures it names (files: the mod that wins each and the mods it overrides; missingFiles: ' +
        'named but not in the instance), and the first call stack lines.',
      inputSchema: { instanceDir, profile, name: z.string().optional() },
    },
    tool(async ({ instanceDir, profile, name }) => {
      const s = await open(instanceDir, profile);
      return text(native.crashSummary(s.handle, name ?? null));
    }),
  );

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
