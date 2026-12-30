// End-to-end test of the tool adapters (PLAN Phase 7) on a synthetic instance built here:
// a QuickAutoClean run through a fake launcher (no real xEdit, no overlay), the result
// applied to the providing mod and reverted, the built-in ESL flag and Auto BSA with
// revert, real record conflicts, and the MCP tools (list_tools, record_conflicts,
// run_tool and launch_game with the user's approval, list_tool_runs).
//
// Never touches a real instance. Needs STRIPTEASE_CONFIG_DIR and STRIPTEASE_TEST_ROOT (an
// empty scratch folder); scripts/tools-e2e.mjs sets both.
//
//   pnpm test:tools
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import type {
  AssetScan,
  Executable,
  ModDetails,
  NexusIdCandidates,
  LogFileInfo,
  OverwriteRules,
  OverwriteRulesResult,
  PluginDetails,
  PluginPins,
  PluginStatus,
  ToolArchive,
  ToolDotnet,
  ToolRun,
  ModProgram,
  ToolsInfo,
} from '../../shared/backend-api';
import { askAgain } from '../ai/allowed-runs';
import * as changes from '../ai/changes';
import { startMcpServer } from '../ai/mcp';
import * as overwriteSuggest from '../ai/overwrite-suggest';
import { native } from '../native';
import { analyze, openUiSession } from '../sessions';
import { zip } from './test-zip';
import * as tools from '../tool-runs';
import * as toolSetup from '../tool-setup';

const root = process.env.STRIPTEASE_TEST_ROOT ?? '';
if (!root || !process.env.STRIPTEASE_CONFIG_DIR) {
  console.error('set STRIPTEASE_TEST_ROOT (scratch folder) and STRIPTEASE_CONFIG_DIR');
  process.exit(2);
}

const checks: { name: string; ok: boolean }[] = [];
function check(name: string, ok: boolean, detail?: unknown) {
  checks.push({ name, ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ' ' + JSON.stringify(detail)}`);
}

function write(path: string, bytes: Uint8Array | string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

// ----- synthetic plugins ---------------------------------------------------------------

function sub(kind: string, body: Buffer): Buffer {
  const h = Buffer.alloc(6);
  h.write(kind, 0, 'latin1');
  h.writeUInt16LE(body.length, 4);
  return Buffer.concat([h, body]);
}

function header(kind: string, size: number, flags: number, id: number): Buffer {
  const h = Buffer.alloc(24);
  h.write(kind, 0, 'latin1');
  h.writeUInt32LE(size, 4);
  h.writeUInt32LE(flags, 8);
  h.writeUInt32LE(id, 12);
  h.writeUInt16LE(44, 20);
  return h;
}

/** A plugin with WEAP records `[formId, editorId, damage]`. */
function plugin(masters: string[], flags: number, records: [number, string, number][]): Buffer {
  const hedr = Buffer.alloc(12);
  hedr.writeFloatLE(1.71, 0);
  hedr.writeInt32LE(records.length, 4);
  hedr.writeUInt32LE(0x900, 8);
  const tes4 = Buffer.concat([
    sub('HEDR', hedr),
    sub('CNAM', Buffer.from('e2e\0')),
    ...masters.flatMap((m) => [sub('MAST', Buffer.from(m + '\0')), sub('DATA', Buffer.alloc(8))]),
  ]);
  const recs = records.map(([id, edid, damage]) => {
    const data = Buffer.alloc(10);
    data.writeUInt32LE(25, 0);
    data.writeFloatLE(9, 4);
    data.writeUInt16LE(damage, 8);
    const body = Buffer.concat([sub('EDID', Buffer.from(edid + '\0')), sub('DATA', data)]);
    return Buffer.concat([header('WEAP', body.length, 0, id), body]);
  });
  const groupBody = Buffer.concat(recs);
  const grup = Buffer.alloc(24);
  grup.write('GRUP', 0, 'latin1');
  grup.writeUInt32LE(24 + groupBody.length, 4);
  grup.write('WEAP', 8, 'latin1');
  return Buffer.concat([header('TES4', tes4.length, flags, 0), tes4, records.length ? Buffer.concat([grup, groupBody]) : Buffer.alloc(0)]);
}

// ----- the instance --------------------------------------------------------------------

const game = join(root, 'game');
const dir = join(root, 'instance');
const mods = join(dir, 'mods');
write(join(game, 'SkyrimSE.exe'), '');
write(join(game, 'Data', 'Skyrim.esm'), plugin([], 1, [[0x000800, 'Iron', 7]]));
write(
  join(dir, 'ModOrganizer.ini'),
  `[General]\ngameName=Skyrim Special Edition\ngamePath=@ByteArray(${game})\nselected_profile=@ByteArray(Default)\n`,
);
write(join(dir, 'profiles', 'Default', 'modlist.txt'), '+SKSE\n+Orphan\n+SSEEdit\n+Loose\n+Patch\n+Base\n');
write(join(dir, 'profiles', 'Default', 'plugins.txt'), '# test\n*Base.esp\n*Patch.esp\n*Loose.esp\n*Orphan.esp\n*Child.esp\n');
write(join(dir, 'profiles', 'Default', 'loadorder.txt'), 'Skyrim.esm\nBase.esp\nPatch.esp\nLoose.esp\nOrphan.esp\nChild.esp\n');
mkdirSync(join(dir, 'overwrite'), { recursive: true });
// SKSE installed as a mod: the launcher puts its loader into the game folder.
write(join(mods, 'SKSE', 'Root', 'skse64_loader.exe'), '');
const base = plugin(['Skyrim.esm'], 0, [
  [0x000800, 'Iron', 8],
  [0x01000900, 'Steel', 10],
]);
const patch = plugin(['Skyrim.esm', 'Base.esp'], 0, [
  [0x000800, 'Iron', 8], // same as Base: no real conflict
  [0x01000900, 'Steel', 12], // differs from Base
]);
write(join(mods, 'Base', 'Base.esp'), base);
// No Nexus id, but a Nexus archive name (PLAN Phase 9, AutoMeta).
write(join(mods, 'Base', 'meta.ini'), '[General]\r\nmodid=0\r\nversion=\r\ninstallationFile=Base Mod-12345-1-2-1700000000.7z\r\n');
write(join(mods, 'Patch', 'Patch.esp'), patch);
write(join(mods, 'Loose', 'Loose.esp'), plugin(['Skyrim.esm'], 0, [[0x01000a00, 'Small', 1]]));
write(join(mods, 'Loose', 'textures', 'loose', 'a.dds'), 'DDS a');
write(join(mods, 'Loose', 'meshes', 'loose', 'b.nif'), 'NIF b');
// A plugin whose master is not active, and one that only needs that plugin (PLAN Phase 9).
write(join(mods, 'Orphan', 'Gone.esm'), plugin([], 1, []));
write(join(mods, 'Orphan', 'Orphan.esp'), plugin(['Skyrim.esm', 'Gone.esm'], 0, []));
write(join(mods, 'Orphan', 'Child.esp'), plugin(['Orphan.esp'], 0, []));
// Damaged assets (PLAN Phase 9, Asset Detective): a cut-off BC1 texture, a file that is
// no NIF, and a crash log naming the texture and a mesh nobody provides.
{
  const dds = Buffer.alloc(128 + (64 * 64) / 2 - 100);
  dds.write('DDS ', 0, 'latin1');
  dds.writeUInt32LE(124, 4);
  dds.writeUInt32LE(0x1007 | 0x20000, 8); // caps, height, width, pixel format, mip count
  dds.writeUInt32LE(64, 12);
  dds.writeUInt32LE(64, 16);
  dds.writeUInt32LE(1, 28);
  dds.writeUInt32LE(32, 76);
  dds.writeUInt32LE(0x4, 80); // FourCC
  dds.write('DXT1', 84, 'latin1');
  write(join(mods, 'Orphan', 'textures', 'broken', 'cut.dds'), dds);
  write(join(mods, 'Orphan', 'meshes', 'broken', 'junk.nif'), 'this is not a mesh');
  write(
    join(dir, 'overwrite', 'NetScriptFramework', 'Crash', 'Crash_2026_12_10.txt'),
    'Possible relevant objects:\n  Texture: "textures\\broken\\cut.dds"\n  File: "meshes\\broken\\gone.nif"\n',
  );
}
// xEdit, installed as a mod: only its name matters to the fake launcher.
write(join(mods, 'SSEEdit', 'SSEEdit.exe'), 'MZ');

// The fake launcher: writes what xEdit's QuickAutoClean would (the cleaned plugin and its
// log) into the run's upper folder instead of starting anything.
const launcher = join(root, 'fake-launch.mjs');
write(
  launcher,
  `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const a = process.argv.slice(2);
const dir = a[1];
if (a[0] === 'prefix-run') {
  // lodlite: prints its progress and writes into its output mod, until stdin closes.
  process.stdin.on('end', () => process.exit(143)).resume();
  const value = (name) => a[a.indexOf(name) + 1];
  const out = value('--out').replace(/^Z:/, '').replaceAll('\\\\', '/');
  console.log('worlds with LOD: 2: Tamriel, Sovngarde');
  console.log('--- Tamriel (no completed build record)');
  writeFileSync(join(out, 'half.dds.tmp'), 'x');
  while (existsSync(join(dir, 'hold-lod'))) await new Promise((r) => setTimeout(r, 50));
  if (process.env.E2E_LOD === 'fail') {
    console.log('error: no gamePath');
    process.exit(2);
  }
  mkdirSync(join(out, 'meshes', 'terrain'), { recursive: true });
  writeFileSync(join(out, 'meshes', 'terrain', 'tamriel.4.0.0.bto'), 'bto');
  console.log('Sovngarde: up to date, same inputs as the last build; 0.0 s');
  process.exit(0);
}
const upper = a[a.indexOf('--upper') + 1];
const rest = a.slice(a.indexOf('--') + 1);
const program = rest[0];
const args = rest.slice(1);
if (program.endsWith('skse64_loader.exe')) {
  // The game: crashes, does not start, or runs until the test closes it.
  const mode = process.env.E2E_GAME;
  if (mode === 'fail') {
    console.log('no runner found');
    process.exit(4);
  }
  if (mode === 'crash') {
    const crashes = join(dir, 'overwrite', 'NetScriptFramework', 'Crash');
    mkdirSync(crashes, { recursive: true });
    writeFileSync(join(crashes, 'Crash_e2e.txt'), 'Unhandled native exception');
  }
  while (mode === 'open' && !existsSync(join(dir, 'close-game'))) await new Promise((r) => setTimeout(r, 50));
  process.exit(0);
}
if (!args.includes('-qac')) process.exit(3);
const name = args[args.length - 1];
const mod = readdirSync(join(dir, 'mods')).find((m) => { try { readFileSync(join(dir, 'mods', m, name)); return true; } catch { return false; } });
const bytes = readFileSync(join(dir, 'mods', mod, name));
mkdirSync(upper, { recursive: true });
writeFileSync(join(upper, name), Buffer.concat([bytes, Buffer.from('cleaned')]));
mkdirSync(join(upper, 'SSEEdit Cache'), { recursive: true });
writeFileSync(join(upper, 'SSEEdit Cache', 'x.refcache'), 'cache');
// A tool installed as a mod runs from the virtual Data folder: its log lands in the upper.
const logDir = existsSync(program) ? dirname(program) : upper;
appendFileSync(join(logDir, 'SSEEdit_log.txt'),
  'Removing: [REFR:01000F00] (places X in "Cell")\\nUndeleting: [REFR:01000F01]\\nSaving: ' + name + '\\n');
`,
);
chmodSync(launcher, 0o755);
process.env.STRIPTEASE_TOOL_LAUNCHER = launcher;

const read = (p: string) => (existsSync(p) ? readFileSync(p) : null);

async function main() {
  toolSetup.configureTools();
  const ui = await openUiSession(dir);
  const profile = ui.profile;

  // Detection.
  const info = native.toolsList(ui.handle) as ToolsInfo;
  const xedit = info.installed.find((t) => t.id === 'xedit');
  check('xEdit detected from the mod', !!xedit && xedit.source.kind === 'mod', info.installed);
  check(
    'catalog lists the table tools',
    ['loot', 'synthesis', 'dyndolod', 'pandora', 'bodyslide', 'smash'].every((id) => info.catalog.some((t) => t.id === id)),
  );

  // The Run page offers tools of mods; once added, they are the same tool, not a second one.
  const [program] = native.modPrograms(ui.handle) as ModProgram[];
  check(
    'tool of a mod offered for the Run page',
    program?.binary === join(mods, 'SSEEdit', 'SSEEdit.exe') && program.mod === 'SSEEdit',
    program,
  );
  const before = native.listExecutables(dir, profile) as Executable[];
  const entry = { ...program!, workingDirectory: null, steamAppId: '', hide: false, toolbar: false, outputMod: 'Patch', cpuAffinity: '' };
  native.saveExecutables(dir, profile, [...before, entry]);
  const saved = (native.listExecutables(dir, profile) as Executable[]).find((e) => e.title === entry.title);
  check('added tool can start and has its output mod', saved?.exists === true && saved.outputMod === 'Patch', saved);
  check('added tool is not offered again', (native.modPrograms(ui.handle) as ModProgram[]).length === 0);
  const asEntry = (native.toolsList(ui.handle) as ToolsInfo).installed.filter((t) => t.id === 'xedit');
  check('added tool detected once', asEntry.length === 1 && asEntry[0]!.source.kind === 'executable', asEntry);
  native.saveExecutables(dir, profile, before);

  // QuickAutoClean through the fake launcher.
  const started = await tools.startRun(dir, profile, { tool: 'xedit', action: 'quickAutoClean', params: { plugin: 'Patch.esp' } }, 'user');
  check('external run starts', started.status === 'running', started);
  check('only one external run per instance', tools.activeRun(dir) === started.id);
  const qac: ToolRun = await tools.waitRun(dir, started.id, 30_000);
  check('run applied', qac.status === 'applied', qac);
  check(
    'invocation has -qac -autoexit',
    !!qac.invocation?.args.includes('-qac') && qac.invocation.args.includes('-autoexit'),
    qac.invocation,
  );
  const cleaned = read(join(mods, 'Patch', 'Patch.esp'));
  check('cleaned plugin went back into its mod', !!cleaned && cleaned.subarray(-7).toString() === 'cleaned');
  check('new files went to the overwrite', existsSync(join(dir, 'overwrite', 'SSEEdit Cache', 'x.refcache')));
  const summary = (qac.summary ?? {}) as Record<string, unknown>;
  check('clean log summarized', summary['itmRemoved'] === 1 && summary['udrFixed'] === 1 && summary['saved'] === true, summary);

  const reverted = await tools.revertRun(dir, profile, qac.id);
  check('revert', reverted.status === 'reverted', reverted);
  check('original plugin restored', Buffer.compare(read(join(mods, 'Patch', 'Patch.esp')) ?? Buffer.alloc(0), patch) === 0);
  check('new files removed again', !existsSync(join(dir, 'overwrite', 'SSEEdit Cache', 'x.refcache')));

  // lodlite: works in its output mod, without the deployment; no edits meanwhile.
  const lodExe = join(dir, 'tools', 'lodlite', 'lodlite_cli.exe');
  write(lodExe, 'MZ');
  const lodEntry = { ...entry, title: 'lodlite', binary: lodExe, arguments: '', outputMod: null };
  native.saveExecutables(dir, profile, [...before, lodEntry]);
  const hold = join(dir, 'hold-lod');
  const updateLod = () => tools.startRun(dir, profile, { tool: 'lodlite', action: 'update', params: {} }, 'user');
  const lodMod = join(mods, 'lodlite - Output');
  const ownIni = join(dir, 'profiles', 'Default', 'settings.ini');
  write(ownIni, '[General]\nLocalSettings=true\n');
  check(
    'no LOD run without Skyrim.ini',
    await updateLod().then(
      () => false,
      (e: Error) => e.message.includes('Skyrim.ini'),
    ),
  );
  check('refused run leaves the instance open', !native.writeStatus(ui.handle).readOnly);
  write(join(dir, 'profiles', 'Default', 'Skyrim.ini'), '[Archive]\n');
  write(hold, '');
  const lod = await updateLod();
  check(
    'output mod created on top',
    readFileSync(join(dir, 'profiles', 'Default', 'modlist.txt'), 'utf8').includes('+lodlite - Output\r\n+SKSE'),
  );
  check('runs without the deployment', lod.invocation?.deployed === false, lod.invocation);
  check(
    'warns about the missing SKSE plugin',
    lod.notes.some((n) => n.includes('lodlite.dll')),
    lod.notes,
  );
  check('instance closed for edits', native.writeStatus(ui.handle).readOnly && !!native.toolWriting(dir));
  const until = Date.now() + 10_000;
  const report = () => tools.runs(dir, 1)[0]?.summary as { built: number; worlds: number; current: string } | null;
  while (!report()?.built && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  check('progress while running', report()?.worlds === 2 && report()?.current === 'Tamriel', report());
  rmSync(hold);
  const lodDone = await tools.waitRun(dir, lod.id, 30_000);
  check('LOD run applied', lodDone.status === 'applied' && existsSync(join(lodMod, 'meshes', 'terrain', 'tamriel.4.0.0.bto')), lodDone);
  check('instance open for edits again', !native.writeStatus(ui.handle).readOnly);
  check(
    'LOD run cannot be reverted',
    await tools.revertRun(dir, profile, lod.id).then(
      () => false,
      () => true,
    ),
  );
  process.env.E2E_LOD = 'fail';
  const lodFailed = await tools.waitRun(dir, (await updateLod()).id, 30_000);
  delete process.env.E2E_LOD;
  check('failed LOD run says why', lodFailed.status === 'failed' && !!lodFailed.error?.includes('no gamePath'), lodFailed.error);
  check('half-written files removed', !existsSync(join(lodMod, 'half.dds.tmp')));
  write(hold, '');
  const lodStopped = await updateLod();
  tools.cancelRun(lodStopped.id);
  const stopped = await tools.waitRun(dir, lodStopped.id, 30_000);
  check('LOD run stopped', stopped.status === 'failed' && stopped.error === 'stopped by the user', stopped);
  check('open for edits after stopping', !native.writeStatus(ui.handle).readOnly);
  rmSync(hold);
  native.saveExecutables(dir, profile, before);

  // Built in: ESL flag.
  const esl = await tools.startRun(dir, profile, { tool: 'eslflag', action: 'flag', params: { plugin: 'Loose.esp' } }, 'user');
  const flags = (read(join(mods, 'Loose', 'Loose.esp')) ?? Buffer.alloc(12)).readUInt32LE(8);
  check('ESL flag set', esl.status === 'applied' && (flags & 0x200) !== 0, { esl, flags });
  await tools.revertRun(dir, profile, esl.id);
  check('ESL flag reverted', ((read(join(mods, 'Loose', 'Loose.esp')) ?? Buffer.alloc(12)).readUInt32LE(8) & 0x200) === 0);

  // Built in: Auto BSA.
  const bsa = await tools.startRun(dir, profile, { tool: 'autobsa', action: 'pack', params: { mod: 'Loose' } }, 'user');
  check(
    'loose files packed into Loose.bsa',
    bsa.status === 'applied' &&
      existsSync(join(mods, 'Loose', 'Loose.bsa')) &&
      !existsSync(join(mods, 'Loose', 'meshes', 'loose', 'b.nif')),
    bsa,
  );
  await tools.revertRun(dir, profile, bsa.id);
  check(
    'Auto BSA reverted',
    !existsSync(join(mods, 'Loose', 'Loose.bsa')) && read(join(mods, 'Loose', 'meshes', 'loose', 'b.nif'))?.toString() === 'NIF b',
  );

  // Real record conflicts.
  const rc = (await native.recordConflicts(ui.handle, 'Base.esp', null, 10)) as {
    conflicts: { plugin: string; differing: number; identical: number }[];
  };
  const p = rc.conflicts.find((c) => c.plugin === 'Patch.esp');
  check('real conflict Base.esp ↔ Patch.esp (1 differing, 1 identical)', p?.differing === 1 && p?.identical === 1, rc);

  // Plugins with missing masters: switched off (cascading), restored once the master is back.
  await analyze(ui.handle, true);
  const status = () => native.pluginStatus(ui.handle) as PluginStatus;
  let st = status();
  check('missing masters found, cascading', st.missingMasterPlugins.join() === 'Orphan.esp,Child.esp', st);
  const baseIdx = native.pluginIndex(ui.handle, 'Base.esp');
  const det = native.pluginDetails(ui.handle, baseIdx ?? 0) as PluginDetails;
  check('Patch.esp listed as a dependent of Base.esp', det.dependents.join() === 'Patch.esp', det.dependents);
  check('switched off', native.disableMissingMasterPlugins(ui.handle) === 2);
  await analyze(ui.handle, true);
  st = status();
  check('remembered, not restorable yet', !st.missingMasterPlugins.length && st.switchedOff.length === 2 && !st.restorable.length, st);
  check('restore does nothing while the master is off', native.restoreMissingMasterPlugins(ui.handle) === 0);
  native.setPluginsActive(ui.handle, ['Gone.esm'], true);
  await analyze(ui.handle, true);
  st = status();
  check('restorable once the master is back', st.restorable.join() === 'Orphan.esp,Child.esp', st);
  check('restored', native.restoreMissingMasterPlugins(ui.handle) === 2);
  await analyze(ui.handle, true);
  st = status();
  check('nothing remembered after restoring', !st.switchedOff.length && !st.missingMasterPlugins.length, st);

  // Nexus ids from archive names.
  const ids = native.nexusIdCandidates(ui.handle) as NexusIdCandidates;
  const cand = ids.candidates.find((c) => c.mod === 'Base');
  check('Nexus id read from the archive name', cand?.modId === 12345 && cand.version === '1.2', ids);
  check('Nexus ids filled in', (await native.nexusIdsFill(ui.handle, cand ? [cand.index] : [])) === 1);
  const baseMeta = readFileSync(join(mods, 'Base', 'meta.ini'), 'utf8');
  check(
    'meta.ini has id, version and repository',
    /modid=12345/.test(baseMeta) && /version=1\.2/.test(baseMeta) && /repository=Nexus/.test(baseMeta),
    baseMeta,
  );
  check('no candidates left', !(native.nexusIdCandidates(ui.handle) as NexusIdCandidates).candidates.some((c) => c.mod === 'Base'));

  // Installed version corrected by hand.
  const baseIndex = cand?.index ?? 0;
  const baseVersion = () => (native.modDetails(ui.handle, baseIndex) as ModDetails).meta.version;
  await native.setModVersion(ui.handle, baseIndex, ' 1.3 ');
  check('version set by hand', baseVersion() === '1.3', baseVersion());
  check('version written to meta.ini', /^version=1\.3\r?$/m.test(readFileSync(join(mods, 'Base', 'meta.ini'), 'utf8')));
  const emptyRefused = await native.setModVersion(ui.handle, baseIndex, ' ').then(
    () => false,
    () => true,
  );
  check('empty version refused', emptyRefused && baseVersion() === '1.3', baseVersion());

  // Mods with a GitHub repository as their web page (the update check for them is offered only then).
  check('no GitHub mods', native.githubModCount(ui.handle) === 0);
  await native.setModSourceUrl(ui.handle, cand?.index ?? 0, 'https://github.com/owner/repo');
  check('GitHub mod counted', native.githubModCount(ui.handle) === 1);
  await native.setModSourceUrl(ui.handle, cand?.index ?? 0, '');
  check('no GitHub mods after clearing the page', native.githubModCount(ui.handle) === 0);

  // Overwrite rules: pattern → mod or trash, first match wins, missing mods are skipped.
  const ow = join(dir, 'overwrite');
  write(join(ow, 'SSEEdit Cache', 'y.refcache'), 'cache');
  write(join(ow, 'meshes', 'actors', 'body.nif'), 'NIF body');
  write(join(ow, 'notes', 'todo.txt'), 'todo');
  write(join(ow, 'SKSE', 'Plugins', 'keep.ini'), 'ini');
  let badRules = false;
  try {
    native.setOverwriteRules(ui.handle, [{ pattern: 'x', action: 'move', target: '', enabled: true }]);
  } catch {
    badRules = true;
  }
  check('move rule without a target refused', badRules);
  native.setOverwriteRules(ui.handle, [
    { pattern: '*.refcache', action: 'discard', target: '', enabled: true },
    { pattern: 'meshes', action: 'move', target: 'loose', enabled: true },
    { pattern: 'notes/*.txt', action: 'move', target: 'Missing Mod', enabled: true },
    { pattern: '*', action: 'discard', target: '', enabled: false },
  ]);
  const owr = native.overwriteRules(ui.handle) as OverwriteRules;
  check(
    'overwrite rules preview',
    owr.matches.map((m) => `${m.path}:${m.rule}`).join() === 'SSEEdit Cache/y.refcache:0,meshes/actors/body.nif:1,notes/todo.txt:2' &&
      owr.missingTargets.join() === 'Missing Mod',
    owr,
  );
  const applied = (await native.overwriteRulesApply(ui.handle)) as OverwriteRulesResult;
  check('overwrite rules applied', applied.moved === 1 && applied.discarded === 1 && applied.skipped === 1 && !!applied.edit, applied);
  check(
    'files sorted, empty folders gone',
    read(join(mods, 'Loose', 'meshes', 'actors', 'body.nif'))?.toString() === 'NIF body' &&
      !existsSync(join(ow, 'meshes')) &&
      !existsSync(join(ow, 'SSEEdit Cache')) &&
      existsSync(join(ow, 'notes', 'todo.txt')) &&
      existsSync(join(ow, 'SKSE', 'Plugins', 'keep.ini')),
  );

  // Deletion markers of the overlay are no files: they stay, and one in a mod gives way.
  const marker = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    return spawnSync('mknod', [path, 'c', '0', '0']).status === 0;
  };
  const markerRules: OverwriteRules['rules'] = [{ pattern: 'e2e-cache', action: 'move', target: 'Loose', enabled: true }];
  if (process.platform === 'linux' && marker(join(ow, 'e2e-cache', 'gone.bin'))) {
    marker(join(mods, 'Loose', 'e2e-cache', 'Sky'));
    write(join(mods, 'Loose', 'e2e-cache', 'gone.bin', 'inside.txt'), 'kept');
    write(join(ow, 'e2e-cache', 'Sky', 'a.bin'), 'a');
    native.setOverwriteRules(ui.handle, markerRules);
    const r = (await native.overwriteRulesApply(ui.handle)) as OverwriteRulesResult;
    check('a marker in the mod gives way to the folder', r.moved === 1 && r.failed === 0, r);
    check('file moved to where the marker was', read(join(mods, 'Loose', 'e2e-cache', 'Sky', 'a.bin'))?.toString() === 'a');
    check('markers are not listed', !native.overwriteEntries(ui.handle, '').some((x) => x.name === 'e2e-cache'));
    write(join(ow, 'e2e-cache', 'b.bin'), 'b');
    await native.overwriteToMod(ui.handle, ['e2e-cache'], 'Loose');
    check(
      'moving a folder by hand leaves its markers and what they hide in the mod',
      read(join(mods, 'Loose', 'e2e-cache', 'b.bin'))?.toString() === 'b' &&
        read(join(mods, 'Loose', 'e2e-cache', 'gone.bin', 'inside.txt'))?.toString() === 'kept' &&
        existsSync(join(ow, 'e2e-cache', 'gone.bin')),
    );
    // One file that cannot be moved does not stop the others.
    write(join(mods, 'Loose', 'e2e-cache', 'file'), 'a file, not a folder');
    write(join(ow, 'e2e-cache', 'file', 'x.bin'), 'x');
    write(join(ow, 'e2e-cache', 'z.bin'), 'z');
    const part = (await native.overwriteRulesApply(ui.handle)) as OverwriteRulesResult;
    check(
      'a blocked file is reported, the others move',
      part.moved === 1 && part.failed === 1 && !!part.error?.startsWith('e2e-cache/file/x.bin: ') && !!part.edit,
      part,
    );
    rmSync(join(ow, 'e2e-cache'), { recursive: true });
    rmSync(join(mods, 'Loose', 'e2e-cache'), { recursive: true });
  } else console.log('skip deletion marker checks (no mknod)');

  // Moving or discarding single files by hand takes the folders they leave empty along.
  write(join(ow, 'e2e-notes', 'a', 'one.txt'), 'one');
  write(join(ow, 'e2e-notes', 'a', 'two.txt'), 'two');
  await native.overwriteToMod(ui.handle, ['e2e-notes/a/one.txt'], 'Loose');
  check('folder with files left stays', existsSync(join(ow, 'e2e-notes', 'a', 'two.txt')));
  await native.overwriteToMod(ui.handle, ['e2e-notes/a/two.txt'], 'Loose');
  check(
    'folders emptied by a move are gone',
    read(join(mods, 'Loose', 'e2e-notes', 'a', 'two.txt'))?.toString() === 'two' &&
      !existsSync(join(ow, 'e2e-notes')) &&
      !native.overwriteEntries(ui.handle, '').some((e) => e.name === 'e2e-notes'),
  );
  write(join(ow, 'e2e-notes', 'b', 'junk.txt'), 'junk');
  await native.overwriteDiscard(ui.handle, ['e2e-notes/b/junk.txt']);
  check('folders emptied by a discard are gone', !existsSync(join(ow, 'e2e-notes')) && existsSync(ow));

  // Files marked as logs stay in the overwrite folder, but only the Logs page shows them.
  const pluginLog = join(ow, 'SKSE', 'Plugins', 'E2ELogger.log');
  const marked = join(ow, 'e2e-logs', 'marked.txt');
  const listed = (name: string) => (native.skseLogs(ui.handle) as LogFileInfo[]).filter((l) => l.name === name).map((l) => l.path);
  const shown = (path: string) => native.overwriteEntries(ui.handle, path).map((e) => `${e.name}:${e.files}:${e.size}`);
  write(pluginLog, 'log');
  write(marked, 'log');
  check('plugin log listed without a rule', listed('E2ELogger.log').join() === pluginLog && listed('marked.txt').length === 0);
  const logRules: OverwriteRules['rules'] = [
    { pattern: 'SKSE/Plugins/**/*.log', action: 'log', target: '', enabled: true },
    { pattern: 'e2e-logs', action: 'log', target: '', enabled: true },
  ];
  native.setOverwriteRules(ui.handle, [...logRules, { pattern: 'e2e-none', action: 'move', target: 'E2E Target', enabled: true }]);
  await native.overwriteRulesCreateTargets(ui.handle);
  const created = native.overwriteRules(ui.handle) as OverwriteRules;
  check('missing target mod created', created.missingTargets.length === 0 && existsSync(join(mods, 'E2E Target')), created);
  native.setOverwriteRules(ui.handle, logRules);
  check('marked logs listed once', listed('E2ELogger.log').join() === pluginLog && listed('marked.txt').join() === marked);
  const keepIni = `keep.ini:1:${readFileSync(join(ow, 'SKSE', 'Plugins', 'keep.ini')).length}`;
  check(
    'marked logs hidden in the overwrite folder',
    !shown('').some((e) => e.startsWith('e2e-logs')) &&
      shown('SKSE/Plugins').join() === keepIni &&
      shown('SKSE').join() === keepIni.replace('keep.ini', 'Plugins'),
    [shown(''), shown('SKSE'), shown('SKSE/Plugins')],
  );
  const kept = (await native.overwriteRulesApply(ui.handle)) as OverwriteRulesResult;
  check('applying the rules leaves marked logs', kept.moved + kept.discarded === 0 && existsSync(pluginLog) && existsSync(marked), kept);
  write(join(ow, 'e2e-mixed', 'sub', 'a.txt'), 'a');
  write(join(ow, 'e2e-mixed', 'sub', 'b.log'), 'b');
  native.setOverwriteRules(ui.handle, [...logRules, { pattern: 'e2e-mixed/**/*.log', action: 'log', target: '', enabled: true }]);
  await native.overwriteDiscard(ui.handle, ['e2e-mixed']);
  check(
    'discarding a folder keeps the hidden logs in it',
    !existsSync(join(ow, 'e2e-mixed', 'sub', 'a.txt')) && existsSync(join(ow, 'e2e-mixed', 'sub', 'b.log')),
  );
  native.setOverwriteRules(ui.handle, []);
  check('without the rule they are listed again', shown('').includes('e2e-logs:1:3'), shown(''));
  for (const p of [pluginLog, join(ow, 'e2e-logs'), join(ow, 'e2e-mixed')]) rmSync(p, { recursive: true }); // the freeze report below expects no plugin logs

  await native.dataOpen(ui.handle);
  const providers = native.dataProviders(ui.handle, 'meshes/actors/body.nif');
  check('moved file comes from its mod in the data tree', providers.map((p) => p.name).join() === 'Loose', providers);

  // Pinned plugins: "last" stays at the end, a lock keeps its index; moving a locked
  // plugin by hand moves the lock.
  const lo = () =>
    readFileSync(join(dir, 'profiles', 'Default', 'loadorder.txt'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l && !l.startsWith('#'));
  await analyze(ui.handle, true);
  check('pin last moves Base.esp to the end', native.pinPlugins(ui.handle, ['Base.esp'], 'last') > 0 && lo().at(-1) === 'Base.esp', lo());
  await analyze(ui.handle, true);
  const lockedAt = lo().indexOf('Loose.esp');
  check('lock moves nothing', native.pinPlugins(ui.handle, ['Loose.esp'], 'lock') === 0);
  await analyze(ui.handle, true);
  native.movePlugins(ui.handle, ['Child.esp'], 1);
  native.movePlugins(ui.handle, ['Base.esp'], 1);
  await analyze(ui.handle, true);
  check(
    'locked and last plugins hold their place',
    lo().indexOf('Loose.esp') === lockedAt && lo().at(-1) === 'Base.esp' && lo().indexOf('Child.esp') < lockedAt,
    { lockedAt, order: lo() },
  );
  native.movePlugins(ui.handle, ['Loose.esp'], lo().length - 1);
  await analyze(ui.handle, true);
  const pinsNow = native.pluginPins(ui.handle) as PluginPins;
  check(
    'a lock moved by hand follows the plugin',
    lo().at(-2) === 'Loose.esp' && pinsNow.locked[0]?.index === lo().length - 2 && pinsNow.last.join() === 'Base.esp',
    { pinsNow, order: lo() },
  );
  native.pinPlugins(ui.handle, ['Base.esp', 'Loose.esp'], 'none');
  const released = native.pluginPins(ui.handle) as PluginPins;
  check('pins released', !released.last.length && !released.locked.length, released);

  // Plugins leave the list with their mod and return to their place and state.
  const pluginsTxt = () => readFileSync(join(dir, 'profiles', 'Default', 'plugins.txt'), 'utf8');
  await analyze(ui.handle, true);
  native.setPluginsActive(ui.handle, ['Child.esp'], false);
  await analyze(ui.handle, true);
  const withOrphan = { order: lo().join(), plugins: pluginsTxt() };
  const orphan = (await native.jumpCandidates(ui.handle, 'Orphan', 10)).find((c) => c.name === 'Orphan')!.index;
  await native.setModsEnabled(ui.handle, [orphan], false);
  const gone = lo().filter((n) => ['Gone.esm', 'Orphan.esp', 'Child.esp'].includes(n));
  check('plugins of a disabled mod leave both files', !gone.length && !/Orphan|Child|Gone/.test(pluginsTxt()), pluginsTxt());
  // Without a new analysis: the edit must not bring them back.
  native.setPluginsActive(ui.handle, ['Loose.esp'], false);
  native.setPluginsActive(ui.handle, ['Loose.esp'], true);
  check('a plugin edit right after does not bring them back', !/Orphan|Child|Gone/.test(pluginsTxt()), pluginsTxt());
  await native.setModsEnabled(ui.handle, [orphan], true);
  check('plugins return with their mod', lo().join() === withOrphan.order && pluginsTxt() === withOrphan.plugins, {
    withOrphan,
    order: lo(),
    plugins: pluginsTxt(),
  });
  await analyze(ui.handle, true);

  // Game registry entries: the synthetic game has no Wine prefix, so the check reports
  // that instead of guessing (the Tools page then shows no banner).
  if (process.platform !== 'win32') {
    let regError = '';
    try {
      native.gameRegistry(ui.handle);
    } catch (e) {
      regError = (e as Error).message;
    }
    check('registry check needs the Wine prefix', /Wine prefix is unknown/.test(regError), regError);
    check('registry file written', /\.striptease[\\/]registry[\\/]Skyrim-Special-Edition\.reg$/.test(native.gameRegistryFile(ui.handle)));
  }

  // Asset check: whole instance, one mod, the files of a crash log.
  const scanAll = (await native.assetScan(ui.handle, 'all', null, false)) as AssetScan;
  const broken = scanAll.files.map((f) => f.path);
  check(
    'asset check finds the cut-off texture and the junk mesh',
    broken.includes('textures/broken/cut.dds') && broken.includes('meshes/broken/junk.nif'),
    scanAll,
  );
  check(
    'asset check explains the problems',
    scanAll.files.some((f) => f.issues.some((i) => i.message.startsWith('cut off'))) &&
      scanAll.files.some((f) => f.issues.some((i) => i.message.includes('not a NIF'))),
    scanAll.files,
  );
  // The Loose mod's placeholder files ("DDS a", "NIF b", and body.nif moved there by the
  // overwrite rules) are no real assets either.
  const scanMod = (await native.assetScan(ui.handle, 'mod', 'Loose', false)) as AssetScan;
  check('asset check of one mod', scanMod.checked === 3 && scanMod.errors === 3 && scanMod.files.every((f) => f.mod === 'Loose'), scanMod);
  const scanCrash = (await native.assetScan(ui.handle, 'crash', null, false)) as AssetScan;
  check(
    'asset check of a crash log (broken and missing files)',
    scanCrash.checked === 1 &&
      scanCrash.files[0]?.path === 'textures/broken/cut.dds' &&
      scanCrash.missing.join() === 'meshes/broken/gone.nif',
    scanCrash,
  );

  // Installing a tool from its downloaded archive (tools folder, Run page).
  const dyn = join(root, 'DynDOLOD 3.00-68518-3-00.zip');
  writeFileSync(dyn, zip({ 'DynDOLOD/DynDOLODx64.exe': 'dyn', 'DynDOLOD/TexGenx64.exe': 'tex', 'readme.txt': 'r' }));
  const plan = native.toolArchiveInspect(ui.handle, dyn) as ToolArchive;
  check(
    'tool archive: DynDOLOD and TexGen found',
    !plan.asMod && plan.programs.map((p) => p.id).join() === 'dyndolod,texgen' && plan.target === join(dir, 'tools', 'DynDOLOD'),
    plan,
  );
  const inst = (await native.toolArchiveInstall(ui.handle, dyn)) as { programs: { binary: string }[] };
  check(
    'tool archive installed into the tools folder',
    existsSync(join(dir, 'tools', 'DynDOLOD', 'TexGenx64.exe')) &&
      inst.programs[0]?.binary === join(dir, 'tools', 'DynDOLOD', 'DynDOLODx64.exe'),
    inst,
  );
  const exes = native.listExecutables(dir, profile) as Executable[];
  native.saveExecutables(dir, profile, [
    ...exes,
    ...inst.programs.map((p, i) => ({
      title: i ? 'TexGen' : 'DynDOLOD',
      binary: p.binary,
      arguments: '',
      workingDirectory: null,
      steamAppId: '',
      hide: false,
      toolbar: false,
      outputMod: null,
      cpuAffinity: '',
    })),
  ]);
  // The open session sees the new Run page entries right away.
  const found = (native.toolsList(ui.handle) as ToolsInfo).installed.filter((t) => t.source.kind === 'executable');
  check(
    'installed tools detected from the Run page (same session)',
    ['dyndolod', 'texgen'].every((id) => found.some((t) => t.id === id && t.exists)),
    found,
  );
  const bsZip = join(root, 'BodySlide.zip');
  writeFileSync(bsZip, zip({ 'CalienteTools/BodySlide/BodySlide x64.exe': 'b' }));
  check('mod tools are installed as mods', (native.toolArchiveInspect(ui.handle, bsZip) as ToolArchive).asMod);
  check(
    'resources listed with their state',
    (native.toolsList(ui.handle) as ToolsInfo).resources.some((r) => r.def.modId === 52897 && r.mod === null),
  );

  // xLODGen falls back to SSEEdit in its LODGen mode.
  const xl = (native.toolsList(ui.handle) as ToolsInfo).installed.find((t) => t.id === 'xlodgen');
  check('SSEEdit stands in for xLODGen', xl?.via === 'xedit', xl);

  // .NET runtimes a tool needs (from its runtimeconfig).
  check('no .NET needs for native programs', (native.toolDotnet(ui.handle, 'dyndolod') as ToolDotnet).needs.length === 0);
  writeFileSync(
    join(dir, 'tools', 'DynDOLOD', 'DynDOLODx64.runtimeconfig.json'),
    JSON.stringify({ runtimeOptions: { framework: { name: 'Microsoft.NETCore.App', version: '9.0.0' } } }),
  );
  const dn = native.toolDotnet(ui.handle, 'dyndolod') as ToolDotnet;
  check('.NET 9 need read from the runtimeconfig', dn.needs.length === 1 && dn.needs[0]?.major === 9, dn);

  // Ignored dirty plugins.
  check('ignore a dirty plugin', native.toolIgnoreDirty(ui.handle, 'Patch.esp', true).includes('Patch.esp'));
  check('ignored dirty plugins persist', native.toolIgnoredDirty(ui.handle).includes('Patch.esp'));
  check('show an ignored plugin again', !native.toolIgnoreDirty(ui.handle, 'Patch.esp', false).includes('Patch.esp'));

  // Uninstalling only trashes direct tool folders.
  const refused = (folder: string) => {
    try {
      native.toolFolderTrash(ui.handle, folder);
      return false;
    } catch {
      return true;
    }
  };
  check(
    'uninstall refuses folders outside the tools folder',
    refused(dir) &&
      refused(join(dir, 'tools')) &&
      refused(join(dir, 'tools', '..', 'mods')) &&
      refused(join(dir, 'tools', '.DynDOLOD.partial')),
  );

  // MCP.
  const mcp = await startMcpServer(0);
  const client = new Client({ name: 'striptease-tools-e2e', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcp.url), {
      requestInit: { headers: { authorization: `Bearer ${mcp.token}`, 'x-striptease-instance': dir } },
    }),
  );
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = r.content.map((c) => c.text).join('\n');
    try {
      return { isError: !!r.isError, json: JSON.parse(text) as Record<string, unknown>, text };
    } catch {
      return { isError: !!r.isError, json: {} as Record<string, unknown>, text };
    }
  };
  // Overwrite rules: the AI suggests, the user adds them on the Overwrite page.
  for (const f of ['e2e-ai/a.cache', 'e2e-ai/b.cache', 'e2e-ai/deep/c.nif']) write(join(ow, f), 'x');
  const rulesBefore = (native.overwriteRules(ui.handle) as OverwriteRules).rules;
  native.setOverwriteRules(ui.handle, [{ pattern: 'e2e-ai/a.cache', action: 'discard', target: '', enabled: true }]);
  const owListed = async (args: object) =>
    ((await call('overwrite_files', { text: 'e2e-ai', ...args })).json?.['files'] as { path: string }[]).map((f) => f.path).join();
  check('overwrite files without a rule listed', (await owListed({})) === 'e2e-ai/b.cache,e2e-ai/deep/c.nif', await owListed({}));
  check('covered overwrite files on request', (await owListed({ includeCovered: true })).startsWith('e2e-ai/a.cache,'));
  const cacheRule = { pattern: 'e2e-ai/*.cache', action: 'discard', reason: 'Made again.' };
  const useless = await call('suggest_overwrite_rules', {
    summary: 's',
    rules: [cacheRule, { pattern: 'E2E-AI/b.cache', action: 'log', reason: 'Never reached.' }],
  });
  check(
    'a suggestion that takes no file is refused',
    useless.isError && useless.text.includes('E2E-AI/b.cache') && overwriteSuggest.suggestions(dir).rules.length === 0,
    useless.text,
  );
  const noTarget = await call('suggest_overwrite_rules', { summary: 's', rules: [{ ...cacheRule, action: 'move' }] });
  check('a suggested move needs a target', noTarget.isError, noTarget.text);
  const suggested = await call('suggest_overwrite_rules', {
    summary: 'Test files.',
    rules: [cacheRule, { pattern: 'e2e-ai/**/*.nif', action: 'move', target: 'E2E New Mod', reason: 'Meshes.' }],
  });
  check(
    'overwrite rules suggested, saved rules untouched',
    JSON.stringify(suggested.json?.['files']) === '[1,1]' &&
      JSON.stringify(suggested.json?.['newMods']) === '["E2E New Mod"]' &&
      overwriteSuggest.suggestions(dir).rules.length === 2 &&
      (native.overwriteRules(ui.handle) as OverwriteRules).rules.length === 1,
    suggested.text,
  );
  overwriteSuggest.drop(dir, ['e2e-ai/*.cache']);
  check(
    'a dropped suggestion is gone',
    overwriteSuggest
      .suggestions(dir)
      .rules.map((r) => r.pattern)
      .join() === 'e2e-ai/**/*.nif',
  );
  overwriteSuggest.drop(dir, ['e2e-ai/**/*.nif']);
  native.setOverwriteRules(ui.handle, rulesBefore);
  rmSync(join(ow, 'e2e-ai'), { recursive: true });

  const names = (await client.listTools()).tools.map((t) => t.name);
  check(
    'MCP tool adapters registered',
    [
      'list_tools',
      'run_tool',
      'tool_run_status',
      'list_tool_runs',
      'record_conflicts',
      'record_diff',
      'skse_logs',
      'read_log',
      'crash_log_summary',
      'freeze_report',
    ].every((n) => names.includes(n)),
  );
  const fr = await call('freeze_report', { instanceDir: dir });
  check(
    'freeze_report over MCP (no logs: empty report)',
    !fr.isError && fr.json['sessionStart'] === null && Array.isArray(fr.json['lastLogs']) && fr.json['crashLog'] === null,
    fr.text.slice(0, 300),
  );
  const lt = await call('list_tools', { instanceDir: dir });
  check('list_tools', !lt.isError && lt.text.includes('xedit'), lt.text.slice(0, 300));
  const rcm = await call('record_conflicts', { instanceDir: dir, plugin: 'Base.esp' });
  check('record_conflicts over MCP', !rcm.isError && rcm.text.includes('Patch.esp'), rcm.text.slice(0, 300));
  // A plugin's own masters are not reported: overriding them is what a patch is for.
  const own = await call('record_conflicts', { instanceDir: dir, plugin: 'Patch.esp' });
  check('masters of the plugin are not conflicts', !own.isError && !own.text.includes('"Base.esp"'), own.text.slice(0, 300));
  const rd = await call('record_diff', { instanceDir: dir, formKey: '000900:Base.esp' });
  check('record_diff over MCP (subrecord level)', !rd.isError && rd.text.includes('DATA'), rd.text.slice(0, 400));
  // Field level when the Mutagen helper is built (sidecar/striptease-records/publish).
  const helper = (await native.recordsHelperStatus()) as { path: string | null; ok: boolean; error: string | null };
  if (helper.path) {
    check('Mutagen helper answers', helper.ok, helper);
    const fields = (rd.json['fields'] ?? null) as { fields?: { path: string; values: Record<string, string> }[] } | null;
    const damage = fields?.fields?.find((f) => f.path === 'BasicStats.Damage');
    check(
      'record_diff field level: BasicStats.Damage 10 vs 12',
      damage?.values['Base.esp'] === '10' && damage?.values['Patch.esp'] === '12',
      rd.text.slice(0, 600),
    );
  } else console.log('skip Mutagen helper checks (not built)');

  // run_tool: the user declines, then allows.
  const answerNext = async (text: string) => {
    for (let i = 0; i < 200; i++) {
      const q = (await changes.state(dir)).questions[0];
      if (q) return changes.answer(q.id, text);
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('no question showed up');
  };
  const args = {
    instanceDir: dir,
    tool: 'xedit',
    action: 'quickAutoClean',
    params: { plugin: 'Patch.esp' },
    reason: 'e2e',
    waitSeconds: 30,
  };
  const [declined] = await Promise.all([call('run_tool', args), answerNext("Don't run")]);
  check('run_tool declined by the user', declined.json['status'] === 'declined', declined.text);
  const [ran] = await Promise.all([call('run_tool', args), answerNext('Run')]);
  check('run_tool approved and applied', ran.json['status'] === 'applied', ran.text.slice(0, 500));
  const lr = await call('list_tool_runs', { instanceDir: dir });
  check('list_tool_runs', !lr.isError && Array.isArray(lr.json) && (lr.json as unknown as unknown[]).length === 7, lr.text.slice(0, 300));

  // "Always": the same run starts without a question; any difference asks again.
  const ALWAYS = 'Always run with exactly these parameters';
  await Promise.all([call('ask_user', { instanceDir: dir, question: 'e2e?', choices: [ALWAYS] }), answerNext(ALWAYS)]);
  check('an answer to ask_user allows no run', (await changes.state(dir)).allowedRuns.length === 0);
  const [always] = await Promise.all([call('run_tool', args), answerNext(ALWAYS)]);
  check('run_tool always allowed: runs', always.json['status'] === 'applied', always.text.slice(0, 500));
  const allowed = (await changes.state(dir)).allowedRuns;
  check('permission listed', allowed.length === 1 && allowed[0]!.scope.binary === xedit?.binary, allowed);
  // A question would time out and decline the run.
  const silent = await call('run_tool', { ...args, reason: 'another reason', waitSeconds: 5 });
  check('same run starts without asking', silent.json['status'] === 'applied', silent.text.slice(0, 500));
  const [other] = await Promise.all([call('run_tool', { ...args, params: { plugin: 'Base.esp' } }), answerNext("Don't run")]);
  check('another parameter asks', other.json['status'] === 'declined', other.text);
  const [more] = await Promise.all([call('run_tool', { ...args, params: { ...args.params, x: true } }), answerNext("Don't run")]);
  check('an additional parameter asks', more.json['status'] === 'declined', more.text);
  askAgain(dir, allowed[0]!.id);
  const [again] = await Promise.all([call('run_tool', args), answerNext("Don't run")]);
  check('asks again after the permission was taken back', again.json['status'] === 'declined', again.text);

  // launch_game: the same question and permission as for tools.
  const others = native.listExecutables(dir, profile) as Executable[];
  const skse = (native.defaultExecutables(dir, profile) as Executable[])[0]!;
  check(
    'SKSE from a mod is found in the game folder',
    skse.title === 'SKSE' && skse.binary === join(game, 'skse64_loader.exe') && skse.exists === true,
    skse,
  );
  const viewer = { ...skse, title: 'xEdit', binary: join(mods, 'SSEEdit', 'SSEEdit.exe') };
  native.saveExecutables(dir, profile, [viewer, skse, ...others]);
  const start = { instanceDir: dir, reason: 'e2e', waitSeconds: 30 };
  const notGame = await call('launch_game', { ...start, executable: 'xEdit' });
  check('launch_game starts only the game', notGame.isError === true, notGame.text);
  const early = await call('game_status', { instanceDir: dir, waitSeconds: 0 });
  check('game_status without a start', early.isError === true, early.text);
  const [noGame] = await Promise.all([call('launch_game', start), answerNext("Don't run")]);
  check('launch_game declined by the user', noGame.json['status'] === 'declined', noGame.text);
  process.env.E2E_GAME = 'crash';
  const [crashed] = await Promise.all([call('launch_game', start), answerNext(ALWAYS)]);
  check(
    'crash of the started game reported, not an older one',
    crashed.json['status'] === 'crashed' && crashed.json['crashLog'] === 'Crash_e2e.txt',
    crashed.text,
  );
  const gameRun = (await changes.state(dir)).allowedRuns;
  check('permission for the game listed', gameRun.length === 1 && gameRun[0]!.scope.binary === skse.binary, gameRun);
  rmSync(join(dir, 'overwrite', 'NetScriptFramework', 'Crash', 'Crash_e2e.txt'));
  process.env.E2E_GAME = 'open';
  const opened = await call('launch_game', { ...start, waitSeconds: 1 });
  check('allowed start does not ask, game goes on', opened.json['status'] === 'starting', opened.text);
  const second = await call('launch_game', start);
  check('no second start', second.isError === true && second.text.includes('already running'), second.text);
  write(join(dir, 'close-game'), '');
  const closed = await call('game_status', { instanceDir: dir, waitSeconds: 30 });
  check('closed game reported', closed.json['status'] === 'ended', closed.text);
  process.env.E2E_GAME = 'fail';
  const unstarted = await call('launch_game', start);
  check(
    'failed start reported with its log',
    unstarted.json['status'] === 'failed' && unstarted.text.includes('no runner found'),
    unstarted.text,
  );
  askAgain(dir, gameRun[0]!.id);
  const [asked] = await Promise.all([call('launch_game', start), answerNext("Don't run")]);
  check('the game asks again after the permission was taken back', asked.json['status'] === 'declined', asked.text);
  await client.close();

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
