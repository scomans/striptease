// Test of the AI CLI adapters (PLAN 4.6.8) on a fake instance folder with fake CLIs:
// Claude Code's project files byte for byte as before the adapters existed, the move of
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

import { agentLaunch, agents, setAgent } from '../ai/agents';
import { claude } from '../ai/agents/claude';
import { writeProjectFiles } from '../ai/project-files';

const root = process.env.STRIPTEASE_TEST_ROOT ?? '';
if (!root || !process.env.STRIPTEASE_CONFIG_DIR) {
  console.error('set STRIPTEASE_TEST_ROOT and STRIPTEASE_CONFIG_DIR (use pnpm test:agents)');
  process.exit(2);
}
const bin = join(root, 'bin');
const bridge = '/opt/bridge';

/** Hash of Claude Code's project files as the app wrote them before the adapters. */
const CLAUDE_FILES_SHA = '52c92da549cfbf5d88ab127c1be63332960b7741da9d60189945821e2f0ecea2';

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

  // Byte for byte what the app wrote before (with `.mcp.json` as it is in a fresh folder).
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
  deepStrictEqual(agentLaunch(dir, bridge, null), { command: cli, prompt: null });
  deepStrictEqual(agentLaunch(dir, bridge, { task: 'place-new-mods', args: ['A B', "Bob's"] }), {
    command: `${cli} '/place-new-mods "A B" "Bob'\\''s"'`,
    prompt: `/place-new-mods "A B" "Bob's"`,
  });
  deepStrictEqual(agentLaunch(dir, bridge, { task: 'check-after-update', args: ['1.6.1170'] }), {
    command: `${cli} '/check-after-update 1.6.1170'`,
    prompt: '/check-after-update 1.6.1170',
  });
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

const tests: [string, () => void][] = [
  ['Claude Code project files', claudeFiles],
  ['Claude Code launch', claudeLaunch],
  ['agent selection', selection],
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
