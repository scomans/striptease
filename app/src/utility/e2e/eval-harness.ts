// Shared by the behaviour evals that run a project command with the real Claude CLI against
// a test copy of an instance (summary-eval.ts, label-eval.ts). They cost model calls, so they
// are not part of the normal tests.
//
//   STRIPTEASE_CONFIG_DIR=/tmp/cfg STRIPTEASE_MCP_STATE=/tmp/cfg/mcp.json STRIPTEASE_TEST_INSTANCE=/tmp/inst pnpm eval:<name>
// Optional: STRIPTEASE_EVAL_MODEL (CLI model alias), STRIPTEASE_EVAL_RUNS (default 1).
//
// Exit codes: 0 passed, 1 the AI got it wrong, 2 could not run (no CLI, login expired, wrong setup).
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { startMcpServer } from '../ai/mcp';
import { claude } from '../ai/agents/claude';
import { writeProjectFiles } from '../ai/project-files';
import { bundledBin, mcpStateFile } from '../paths';

export interface EvalEnv {
  /** The test copy of the instance. */
  dir: string;
  cli: string;
}

/** The test copy and the CLI, or exit with code 2. The eval must not touch real data. */
export function evalEnv(): EvalEnv {
  const dir = process.env.STRIPTEASE_TEST_INSTANCE ?? '';
  if (!dir || !existsSync(join(dir, 'STRIPTEASE_TEST_COPY'))) {
    console.error('STRIPTEASE_TEST_INSTANCE must point to a test copy (with a STRIPTEASE_TEST_COPY file)');
    process.exit(2);
  }
  if (!process.env.STRIPTEASE_CONFIG_DIR || !process.env.STRIPTEASE_MCP_STATE) {
    console.error('set STRIPTEASE_CONFIG_DIR and STRIPTEASE_MCP_STATE (the eval must not touch the real app state)');
    process.exit(2);
  }
  const cli = claude.find();
  if (!cli) {
    console.error('Claude Code CLI not found');
    process.exit(2);
  }
  return { dir, cli };
}

export const evalRuns = () => Number(process.env.STRIPTEASE_EVAL_RUNS ?? 1);

function profileName(dir: string): string {
  const ini = readFileSync(join(dir, 'ModOrganizer.ini'), 'utf8');
  return /selected_profile=(?:@ByteArray\()?([^)\r\n]+)/.exec(ini)?.[1] ?? 'Default';
}

/**
 * Adds a mod with one dummy file to the instance (folder and top of `modlist.txt`). Call it
 * before the first session opens: the MCP server reuses that session.
 */
export function addFixtureMod(dir: string, name: string): void {
  const mod = join(dir, 'mods', name);
  mkdirSync(join(mod, 'textures', 'fixture'), { recursive: true });
  writeFileSync(join(mod, 'textures', 'fixture', 'placeholder.dds'), 'x');
  const file = join(dir, 'profiles', profileName(dir), 'modlist.txt');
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
function runCli(cmd: string, args: string[], cwd: string): Promise<{ stdout: string; stderr: string; status: number | null }> {
  return new Promise((done) => {
    // stdin closed: otherwise the CLI waits for piped input before it starts.
    const child = spawn(cmd, args, { cwd, timeout: 8 * 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('close', (status) => done({ stdout, stderr, status }));
    child.on('error', (e) => done({ stdout, stderr: String(e), status: null }));
  });
}

let serverStarted = false;

/**
 * Runs `prompt` (a project command) with only the given `striptease` tools allowed and
 * prints the CLI's answer. `error` is set when the run never reached the model (login
 * expired, no network, MCP server unreachable): that proves nothing and must not count as
 * "the AI did the right thing".
 */
export async function runClaude(env: EvalEnv, prompt: string, tools: string[]): Promise<{ costUsd?: number; error?: string }> {
  if (!serverStarted) {
    await startMcpServer(0, undefined, true);
    serverStarted = true;
  }
  const bridge = bundledBin('striptease-mcp');
  writeProjectFiles(env.dir, claude.projectFiles({ instanceDir: env.dir, bridge }));
  const mcpConfig = join(process.env.STRIPTEASE_CONFIG_DIR!, 'eval-mcp.json');
  writeFileSync(
    mcpConfig,
    JSON.stringify({
      mcpServers: {
        striptease: {
          type: 'stdio',
          command: bridge,
          args: [],
          env: { STRIPTEASE_INSTANCE: env.dir, STRIPTEASE_MCP_STATE: mcpStateFile() },
        },
      },
    }),
  );
  const args = [
    '-p',
    prompt,
    '--output-format',
    'json',
    '--mcp-config',
    mcpConfig,
    '--strict-mcp-config',
    '--allowedTools',
    tools.map((t) => `mcp__striptease__${t}`).join(','),
    ...(process.env.STRIPTEASE_EVAL_MODEL ? ['--model', process.env.STRIPTEASE_EVAL_MODEL] : []),
  ];
  console.log(`claude -p ${JSON.stringify(prompt)} …`);
  const r = await runCli(env.cli, args, env.dir);
  try {
    const out = JSON.parse(r.stdout) as {
      total_cost_usd?: number;
      is_error?: boolean;
      result?: string;
      permission_denials?: { tool_name?: string }[];
    };
    console.log(`CLI answer: ${(out.result ?? '').slice(0, 1500)}`);
    const denied = (out.permission_denials ?? []).map((d) => d.tool_name);
    if (denied.length) console.log(`denied tools: ${denied.join(', ')}`);
    return { costUsd: out.total_cost_usd, error: out.is_error ? (out.result ?? 'the CLI reported an error') : undefined };
  } catch {
    return { error: `the CLI exited with ${r.status}; stdout: ${r.stdout.slice(0, 400)}; stderr: ${r.stderr.slice(0, 400)}` };
  }
}

/** Runs an eval's `main` and turns its result (or a crash) into the exit code. */
export function exitWith(main: () => Promise<number>): void {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
