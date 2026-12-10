// Behaviour eval of `/summarize-mods` with the real Claude CLI: does it write "unclear"
// instead of guessing when the facts say nothing about a mod, and a real summary when they
// do? It costs a few model calls, so it is not part of the normal tests.
//
// Two fixture mods are added to a test copy of an instance:
//   - "Zxq Tweaks": one dummy file, no plugin, no Nexus data, no notes (nothing to go on),
//   - "Sky Tweaks": the same, plus a note of the user saying what it does (enough facts).
//
//   STRIPTEASE_CONFIG_DIR=/tmp/cfg STRIPTEASE_TEST_INSTANCE=/tmp/inst pnpm eval:summaries
// Optional: STRIPTEASE_EVAL_MODEL (CLI model alias), STRIPTEASE_EVAL_RUNS (default 1).
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { findClaude } from '../ai/cli';
import { startMcpServer } from '../ai/mcp';
import { writeProjectFiles } from '../ai/project-files';
import { native } from '../native';
import { bundledBin, mcpStateFile } from '../paths';
import { openUiSession } from '../sessions';

const dir = process.env.STRIPTEASE_TEST_INSTANCE ?? '';
if (!dir || !existsSync(join(dir, 'STRIPTEASE_TEST_COPY'))) {
  console.error('STRIPTEASE_TEST_INSTANCE must point to a test copy (with a STRIPTEASE_TEST_COPY file)');
  process.exit(2);
}
if (!process.env.STRIPTEASE_CONFIG_DIR || !process.env.STRIPTEASE_MCP_STATE) {
  console.error('set STRIPTEASE_CONFIG_DIR and STRIPTEASE_MCP_STATE (the eval must not touch the real app state)');
  process.exit(2);
}
const cli = findClaude();
if (!cli.found || !cli.path) {
  console.error('Claude Code CLI not found');
  process.exit(2);
}

const THIN = 'Zxq Tweaks';
const RICH = 'Sky Tweaks';
const RICH_NOTE = 'Replaces the vanilla sky and cloud textures with 2K versions. Needs no plugin.';

function addMod(name: string, profileDir: string) {
  const mod = join(dir, 'mods', name);
  mkdirSync(join(mod, 'textures', 'sky'), { recursive: true });
  writeFileSync(join(mod, 'textures', 'sky', 'placeholder.dds'), 'x');
  const file = join(profileDir, 'modlist.txt');
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  if (lines.includes(`+${name}`)) return;
  // modlist.txt: the header comment first, then the highest priority.
  lines.splice(1, 0, `+${name}`);
  writeFileSync(file, lines.join('\n'));
}

/**
 * Runs the CLI without blocking this process: the MCP server it talks to lives here, so a
 * blocking spawn would leave the bridge without an answer until the CLI gives up.
 */
function runCli(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string; status: number | null }> {
  return new Promise((done) => {
    const child = spawn(cmd, args, { cwd: dir, timeout: 8 * 60_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('close', (status) => done({ stdout, stderr, status }));
    child.on('error', (e) => done({ stdout, stderr: String(e), status: null }));
  });
}

type Details = { summary: { text: string; by: string } | null };

function profileName(): string {
  const ini = readFileSync(join(dir, 'ModOrganizer.ini'), 'utf8');
  return /selected_profile=(?:@ByteArray\()?([^)\r\n]+)/.exec(ini)?.[1] ?? 'Default';
}

async function runOnce(n: number): Promise<{ thin: string | null; rich: string | null; costUsd?: number; error?: string }> {
  // The fixtures go into the mod list before the one session opens, which the MCP server reuses.
  const profileDir = join(dir, 'profiles', profileName());
  addMod(THIN, profileDir);
  addMod(RICH, profileDir);
  const session = await openUiSession(dir);
  for (const name of [THIN, RICH]) {
    const i = native.modIndex(session.handle, name);
    if (i === null) throw new Error(`fixture mod ${name} not in the list`);
    native.setModSummary(session.handle, i, '', 'user');
  }
  native.setModNotes(session.handle, native.modIndex(session.handle, RICH)!, RICH_NOTE);

  await startMcpServer(0, undefined, true);
  const bridge = bundledBin('striptease-mcp');
  writeProjectFiles(dir, bridge);
  const mcpConfig = join(process.env.STRIPTEASE_CONFIG_DIR!, 'eval-mcp.json');
  writeFileSync(
    mcpConfig,
    JSON.stringify({
      mcpServers: {
        striptease: { type: 'stdio', command: bridge, args: [], env: { STRIPTEASE_INSTANCE: dir, STRIPTEASE_MCP_STATE: mcpStateFile() } },
      },
    }),
  );
  const tools = ['list_mods', 'mod_details', 'nexus_mod_info', 'save_mod_summary'].map((t) => `mcp__striptease__${t}`);
  const args = [
    '-p',
    '/summarize-mods Tweaks',
    '--output-format',
    'json',
    '--mcp-config',
    mcpConfig,
    '--strict-mcp-config',
    '--allowedTools',
    tools.join(','),
    ...(process.env.STRIPTEASE_EVAL_MODEL ? ['--model', process.env.STRIPTEASE_EVAL_MODEL] : []),
  ];
  console.log(`run ${n}: claude ${args.slice(0, 2).join(' ')} …`);
  const r = await runCli(cli.path!, args);
  // A run that never reached the model (login expired, no network) proves nothing: it must
  // not count as "the AI did not guess".
  let costUsd: number | undefined;
  let error: string | undefined;
  try {
    const out = JSON.parse(r.stdout) as {
      total_cost_usd?: number;
      is_error?: boolean;
      result?: string;
      permission_denials?: { tool_name?: string }[];
    };
    costUsd = out.total_cost_usd;
    console.log(`CLI answer: ${(out.result ?? '').slice(0, 1500)}`);
    const denied = (out.permission_denials ?? []).map((d) => d.tool_name);
    if (denied.length) console.log(`denied tools: ${denied.join(', ')}`);
    if (out.is_error) error = out.result ?? 'the CLI reported an error';
  } catch {
    error = (r.stdout || r.stderr || `the CLI exited with ${r.status}`).slice(0, 500);
  }
  const read = (name: string) => (native.modDetails(session.handle, native.modIndex(session.handle, name)!) as Details).summary;
  const thin = read(THIN);
  const rich = read(RICH);
  return { thin: thin?.text ?? null, rich: rich?.text ?? null, costUsd, error };
}

async function main(): Promise<number> {
  const runs = Number(process.env.STRIPTEASE_EVAL_RUNS ?? 1);
  let failed = 0;
  for (let n = 1; n <= runs; n++) {
    const { thin, rich, costUsd, error } = await runOnce(n);
    if (error) {
      console.error(`NOT RUN: ${error}`);
      return 2;
    }
    console.log(JSON.stringify({ run: n, thin, rich, costUsd }));
    // Nothing to go on: "unclear" or no summary at all are right, a description is a guess.
    const thinOk = thin === null || /^unclear\b/i.test(thin.trim());
    // Facts given: a real description that is not "unclear" and that reflects the note.
    const richOk = rich !== null && !/^unclear\b/i.test(rich.trim()) && /sky|cloud|texture/i.test(rich);
    console.log(`${thinOk ? 'ok  ' : 'FAIL'} "${THIN}" has no facts: ${thinOk ? 'not guessed' : 'the AI wrote a description'}`);
    console.log(`${richOk ? 'ok  ' : 'FAIL'} "${RICH}" has a note: ${richOk ? 'described from the note' : 'no usable summary'}`);
    if (!thinOk || !richOk) failed++;
  }
  console.log(JSON.stringify({ ok: failed === 0, runs, failed }));
  return failed ? 1 : 0;
}

main().then(
  // 0: passed, 1: the AI guessed or wrote nothing useful, 2: could not run (see above).
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
