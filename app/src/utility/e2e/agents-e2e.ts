// Test of the AI CLI adapters (PLAN 4.6.8) on a fake instance folder with fake CLIs:
// Claude Code's project files byte for byte, the mods to sort in, the move of
// the hash track file, user edits that stay, merged JSON files, launch commands and the
// agent selection in `ai.json`.
//
// Never touches a real instance or CLI. Needs STRIPTEASE_TEST_ROOT (an empty scratch
// folder) and STRIPTEASE_CONFIG_DIR; scripts/agents-e2e.mjs sets both, PATH and HOME.
//
//   pnpm test:agents
import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { type TaskState, outdated, startable } from '../../renderer/app/shell/terminal/task-queue';
import { agentLaunch, agentRunning, agents, setAgent } from '../ai/agents';
import { claude } from '../ai/agents/claude';
import { modsToPlace, queueModsToPlace, takeModsToPlace } from '../ai/place-queue';
import { writeProjectFiles } from '../ai/project-files';
import { seq } from '../events';

const root = process.env.STRIPTEASE_TEST_ROOT ?? '';
if (!root || !process.env.STRIPTEASE_CONFIG_DIR) {
  console.error('set STRIPTEASE_TEST_ROOT and STRIPTEASE_CONFIG_DIR (use pnpm test:agents)');
  process.exit(2);
}
const bin = join(root, 'bin');
const bridge = '/opt/bridge';

/** Hash of Claude Code's project files; update it when a task or the rules change on purpose. */
const CLAUDE_FILES_SHA = '2689c3e538925a6b6b8842b0ac2e052da73cb8e1d0b43255c8c99c19a436b039';

function instance(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ModOrganizer.ini'), '[General]\n');
  return dir;
}

/** Every file below `dir` by `/`-separated path, without the given ones. */
function files(dir: string, without: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (p: string, rel: string) => {
    for (const e of readdirSync(p)) {
      const f = join(p, e);
      const r = rel ? `${rel}/${e}` : e;
      if (statSync(f).isDirectory()) walk(f, r);
      else if (!without.includes(r)) out[r] = readFileSync(f, 'utf8');
    }
  };
  walk(dir, '');
  return out;
}

function fakeCli(name: string) {
  mkdirSync(bin, { recursive: true });
  const p = join(bin, name);
  writeFileSync(p, '#!/bin/sh\n');
  chmodSync(p, 0o755);
  return p;
}

function claudeFiles() {
  const dir = instance('claude');
  // A hash file from before the track file moved: its entry must keep protecting the file.
  mkdirSync(join(dir, '.claude', 'commands'), { recursive: true });
  const old = { '.claude/commands/sort-mods.md': 'not the hash of anything' };
  writeFileSync(join(dir, '.claude', '.striptease-files.json'), JSON.stringify(old));
  writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));

  let r = writeProjectFiles(dir, claude.projectFiles({ instanceDir: dir, bridge }));
  equal(r.written.length, 17, `written: ${r.written.join(', ')}`);
  const track = JSON.parse(readFileSync(join(dir, '.striptease', 'agent-files.json'), 'utf8')) as Record<string, string>;
  ok(track['.claude/commands/sort-mods.md'], 'track file lists the commands');
  ok(!existsSync(join(dir, '.claude', '.striptease-files.json')), 'old track file removed');
  const mcp = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8')) as { mcpServers: Record<string, unknown> };
  deepStrictEqual(mcp.mcpServers['other'], { command: 'x' }, 'other MCP servers stay');

  // Byte for byte the expected files (with `.mcp.json` as it is in a fresh folder).
  const fresh = instance('claude-fresh');
  writeProjectFiles(fresh, claude.projectFiles({ instanceDir: fresh, bridge }));
  const h = createHash('sha256');
  const got = files(fresh, ['ModOrganizer.ini', '.striptease/agent-files.json']);
  for (const k of Object.keys(got).sort()) h.update(`${k}\0${got[k]!.replaceAll(fresh, '<DIR>')}\0`);
  equal(h.digest('hex'), CLAUDE_FILES_SHA, 'Claude Code project files unchanged');

  // A file the user changed is left alone; the others are unchanged.
  writeFileSync(join(dir, '.claude', 'commands', 'sort-mods.md'), 'my own version\n');
  r = writeProjectFiles(dir, claude.projectFiles({ instanceDir: dir, bridge }));
  deepStrictEqual(r.skipped, ['.claude/commands/sort-mods.md']);
  deepStrictEqual(r.written, []);
  equal(readFileSync(join(dir, '.claude', 'commands', 'sort-mods.md'), 'utf8'), 'my own version\n');
}

function claudeLaunch() {
  const cli = fakeCli('claude');
  const dir = instance('launch');
  equal(agents().selected, 'claude', 'Claude Code is the default');
  deepStrictEqual(agentLaunch(dir, bridge, null), { command: cli, task: null });
  deepStrictEqual(agentLaunch(dir, bridge, { task: 'place-new-mods', args: ['A B', "Bob's"] }), {
    command: `${cli} '/place-new-mods "A B" "Bob'\\''s"'`,
    task: { prompt: `/place-new-mods "A B" "Bob's"`, title: 'Sort in mods: A B +1', changes: true },
  });
  deepStrictEqual(agentLaunch(dir, bridge, { task: 'check-after-update', args: ['1.6.1170'] }), {
    command: `${cli} '/check-after-update 1.6.1170'`,
    task: { prompt: '/check-after-update 1.6.1170', title: 'Check game update: 1.6.1170', changes: false },
  });
  equal(
    agentLaunch(dir, bridge, { task: 'pick-installer-options', args: ['A B (archive: a b.7z)', 'C (archive: c.zip)'] })?.task?.prompt,
    '/pick-installer-options "A B (archive: a b.7z)" "C (archive: c.zip)"',
    'several installers stay apart',
  );
  ok(existsSync(join(dir, '.claude', 'CLAUDE.md')), 'launch writes the project files');
}

function selection() {
  const all = agents().all.map((a) => [a.id, a.found]);
  ok(all.some(([id, found]) => id === 'claude' && found));
  let threw = false;
  try {
    setAgent('nope' as 'claude');
  } catch {
    threw = true;
  }
  ok(threw, 'unknown agents are refused');
  setAgent('claude');
  const settings = JSON.parse(readFileSync(join(process.env.STRIPTEASE_CONFIG_DIR!, 'ai.json'), 'utf8')) as { agent: string };
  equal(settings.agent, 'claude');
}

/** Codex, Gemini CLI and opencode: rules file, task files, MCP entry, launch, process test. */
function taskFileAgents() {
  const dir = instance('task-files');
  const codexCli = fakeCli('codex');
  const geminiCli = fakeCli('gemini');
  const opencodeCli = fakeCli('opencode');
  const call = { task: 'place-new-mods' as const, args: ['A B', "Bob's"] };
  const line = 'Do the task in .striptease/agent-tasks/place-new-mods.md. Arguments: "A B" "Bob\'s"';
  const info = { prompt: line, title: 'Sort in mods: A B +1', changes: true };
  const quoted = `'Do the task in .striptease/agent-tasks/place-new-mods.md. Arguments: "A B" "Bob'\\''s"'`;

  setAgent('codex');
  deepStrictEqual(agentLaunch(dir, bridge, call), {
    command: `${codexCli} -c 'mcp_servers.striptease={command='\\''/opt/bridge'\\'', args=[], env={STRIPTEASE_INSTANCE='\\''${dir}'\\''}}' ${quoted}`,
    task: info,
  });
  const rules = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
  ok(rules.includes('(`.striptease/agent-tasks/pick-installer-options.md`)'), 'task references name the task file');
  ok(rules.includes('Reading the files in `.striptease/agent-tasks/` is fine'), 'rules allow reading the task files');
  const task = readFileSync(join(dir, '.striptease', 'agent-tasks', 'check-load-order.md'), 'utf8');
  ok(task.startsWith('# Check plugins and load order for problems\n\n'), task.slice(0, 80));
  ok(task.includes('(`.striptease/agent-tasks/sort-plugins.md`)'));
  ok(!existsSync(join(dir, '.codex')), 'nothing for Codex outside AGENTS.md and .striptease');

  setAgent('gemini');
  deepStrictEqual(agentLaunch(dir, bridge, call), { command: `${geminiCli} -i ${quoted}`, task: info });
  const gemini = JSON.parse(readFileSync(join(dir, '.gemini', 'settings.json'), 'utf8')) as { mcpServers: Record<string, unknown> };
  deepStrictEqual(gemini.mcpServers['striptease'], { command: bridge, args: [], env: { STRIPTEASE_INSTANCE: dir } });
  ok(existsSync(join(dir, 'GEMINI.md')));

  setAgent('opencode');
  deepStrictEqual(agentLaunch(dir, bridge, null), { command: opencodeCli, task: null });
  deepStrictEqual(agentLaunch(dir, bridge, call), { command: `${opencodeCli} --prompt ${quoted}`, task: info });
  const oc = JSON.parse(readFileSync(join(dir, 'opencode.json'), 'utf8')) as { mcp: { servers: Record<string, unknown> } };
  deepStrictEqual(oc.mcp.servers['striptease'], { type: 'local', command: [bridge], environment: { STRIPTEASE_INSTANCE: dir } });

  // Process detection: the npm launchers and the native binaries.
  const running = (id: 'codex' | 'gemini' | 'opencode', argv: string[]) => {
    setAgent(id);
    return agentRunning(argv);
  };
  ok(running('codex', ['node', '/usr/lib/node_modules/@openai/codex/bin/codex.js']));
  ok(running('codex', ['/home/u/.codex/packages/standalone/current/bin/codex', 'Do the task']));
  ok(running('gemini', ['node', '/usr/lib/node_modules/@google/gemini-cli/bundle/gemini.js']));
  ok(running('opencode', ['/home/u/.opencode/bin/opencode']));
  ok(!running('codex', ['/usr/bin/fish']));
  setAgent('claude');
}

/** Mods to sort in: one hand-over until the CLI takes the list, per instance. */
function placeQueue() {
  const dir = instance('place');
  const other = instance('place-other');
  ok(!queueModsToPlace(dir, []), 'nothing to hand over');
  ok(queueModsToPlace(dir, ['A']), 'the first mod hands the task over');
  ok(!queueModsToPlace(dir, ['B', 'A']), 'the task already waits');
  ok(queueModsToPlace(other, ['X']), 'instances are separate');
  deepStrictEqual(modsToPlace(dir), ['A', 'B']);
  const before = seq();
  deepStrictEqual(takeModsToPlace(dir), ['A', 'B']);
  ok(seq() > before, 'the UI learns that the list was taken');
  deepStrictEqual(takeModsToPlace(dir), []);
  deepStrictEqual(modsToPlace(other), ['X']);
  ok(queueModsToPlace(dir, ['C']), 'a mod after the run started needs a new one');
}

/** Tasks in terminal tabs: looking side by side, changing one after another. */
function taskQueue() {
  const task = (name: string, changes: boolean, state: TaskState = 'queued') => ({ name, changes, state: () => state });
  const next = (...tasks: ReturnType<typeof task>[]) => startable(tasks).map((t) => t.name);
  deepStrictEqual(next(task('look', false), task('sort', true), task('label', true)), ['look', 'sort']);
  deepStrictEqual(next(task('sort', true, 'working'), task('label', true), task('look', false)), ['look'], 'looking overtakes');
  deepStrictEqual(next(task('sort', true, 'idle'), task('label', true)), ['label'], 'a finished change lets the next one start');
  deepStrictEqual(
    next(task('a', false, 'working'), task('b', false, 'working'), task('c', false), task('d', false)),
    ['c'],
    'at most three',
  );
}

/** Finished tasks whose tabs close by themselves. */
function finishedTabs() {
  const tab = (name: string, changes: boolean, state: TaskState, since: number | null) => ({
    name,
    changes,
    state: () => state,
    idleSince: () => since,
  });
  const gone = outdated(
    [
      tab('done', true, 'idle', 1000),
      tab('just done', true, 'idle', 1001),
      tab('explanation', false, 'idle', 0),
      tab('working', true, 'working', null),
      tab('queued', true, 'queued', null),
      tab('never worked', true, 'idle', null),
    ],
    1600,
    600,
  );
  deepStrictEqual(
    gone.map((t) => t.name),
    ['done'],
  );
}

const tests: [string, () => void][] = [
  ['Claude Code project files', claudeFiles],
  ['Claude Code launch', claudeLaunch],
  ['agent selection', selection],
  ['task-file agents', taskFileAgents],
  ['mods to sort in', placeQueue],
  ['tasks in tabs', taskQueue],
  ['finished tabs', finishedTabs],
];
let failed = 0;
for (const [name, run] of tests) {
  try {
    run();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n${e instanceof Error ? e.message : String(e)}`);
  }
}
process.exit(failed ? 1 : 0);
