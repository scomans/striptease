// Tool runs (PLAN Phase 7): starts external tools through `striptease-launch tool` with
// the run's own upper folder, waits for them and lets the addon evaluate and apply the
// result. Built-in actions (ESL flag, Auto BSA) run in the addon directly.
//
// One external run per instance at a time: two tools writing the same plugins at once
// would make the results ambiguous.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { GameRegistry, ToolRun, ToolRunRequest, ToolsInfo } from '../../shared/backend-api';
import * as changes from '../ai/changes';
import { native } from '../native';
import { bundledBin, installHelper, installedBin, stateDir } from '../paths';
import { edited, mcpSession } from '../sessions';

interface Running {
  dir: string;
  profile: string;
  done: Promise<ToolRun>;
}

const running = new Map<string, Running>();
const key = (dir: string) => (process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir));

/** Where the Mutagen helper may be: env, installed helpers, app bundle, repo build output. */
export function configureTools(): void {
  const dirs = [installedBin('x'), bundledBin('x')].map((p) => join(p, '..'));
  // Development: the sidecar's publish folder in the repository.
  dirs.push(join(__dirname, '..', '..', 'sidecar', 'striptease-records', 'publish'));
  native.toolsConfigure(dirs);
}

function launcher(): string {
  if (process.env.STRIPTEASE_TOOL_LAUNCHER) return process.env.STRIPTEASE_TOOL_LAUNCHER;
  try {
    const p = installHelper('striptease-launch');
    if (p) return p;
  } catch {
    // fall back to the bundled copy
  }
  return bundledBin('striptease-launch');
}

async function handle(dir: string, profile: string): Promise<number> {
  return (await mcpSession(dir, profile)).handle;
}

export async function toolsInfo(h: number): Promise<ToolsInfo> {
  return native.toolsList(h) as ToolsInfo;
}

/** The external run of the instance that is still going, if any. */
export function activeRun(dir: string): string | undefined {
  const k = key(dir);
  for (const [id, r] of running) if (key(r.dir) === k) return id;
  return undefined;
}

function afterEdit(dir: string, h: number, res: { edit?: unknown }): void {
  if (res.edit) {
    edited(h, res.edit);
    changes.markEdited(dir);
  } else changes.notifyUi();
}

/** Starts an action. Built-in ones finish before this returns; external ones run on. */
export async function startRun(dir: string, profile: string, req: ToolRunRequest, by: 'user' | 'ai'): Promise<ToolRun> {
  const h = await handle(dir, profile);
  const info = native.toolsList(h) as ToolsInfo;
  const def = info.catalog.find((t) => t.id === req.tool);
  const action = def?.actions.find((a) => a.id === req.action);
  if (!def || !action) throw new Error(`unknown tool action ${req.tool}/${req.action}`);
  if (action.automation === 'builtin') {
    if (action.output !== 'none')
      throw new Error(`${action.title} is part of the app: use the plugin list (LOOT sort) or a change set (lootSort)`);
    const res = (await native.toolBuiltin(h, req.tool, req.action, req.params, by)) as { record: ToolRun; edit?: unknown };
    afterEdit(dir, h, res);
    return res.record;
  }
  const other = activeRun(dir);
  if (other) throw new Error(`another tool is still running for this instance (run ${other}); wait for it to close`);
  const prepared = (await native.toolRunPrepare(h, req.tool, req.action, req.binary ?? null, req.params, by)) as {
    id: string;
    upper: string;
    invocation: { program: string; args: string[]; cwd: string | null; steamAppId: number | null };
    record: ToolRun;
  };
  const bin = launcher();
  if (!existsSync(bin)) throw new Error(`striptease-launch not found (${bin})`);
  const inv = prepared.invocation;
  const args = ['tool', dir, '--profile', profile, '--upper', prepared.upper];
  if (inv.cwd) args.push('--cwd', inv.cwd);
  if (inv.steamAppId) args.push('--steam-app-id', String(inv.steamAppId));
  args.push('--', inv.program, ...inv.args);
  const logDir = join(stateDir(), 'logs');
  mkdirSync(logDir, { recursive: true });
  const fd = openSync(join(logDir, `tool-${prepared.id}.log`), 'a');
  const child = spawn(bin, args, { stdio: ['ignore', fd, fd], windowsHide: true });
  closeSync(fd);
  native.toolRunStarted(dir, prepared.id);
  changes.notifyUi();
  const done = new Promise<ToolRun>((resolveDone) => {
    let error: string | null = null;
    child.on('error', (e) => {
      error = String(e);
    });
    child.on('close', (code) => {
      void (async () => {
        try {
          const h2 = await handle(dir, profile);
          const res = (await native.toolRunFinish(h2, prepared.id, code ?? -1, error)) as { record: ToolRun; edit?: unknown };
          afterEdit(dir, h2, res);
          resolveDone(res.record);
        } catch (e) {
          resolveDone({ ...prepared.record, status: 'failed', error: e instanceof Error ? e.message : String(e) });
        } finally {
          running.delete(prepared.id);
          changes.notifyUi();
        }
      })();
    });
  });
  running.set(prepared.id, { dir, profile, done });
  return { ...prepared.record, status: 'running' };
}

/**
 * Installs Microsoft's .NET runtime for a framework's major version into the game's Wine
 * prefix (Linux): the installer is downloaded and checked by the backend, then run quietly
 * through `striptease-launch prefix-run` (no overlay).
 */
export async function installDotnet(dir: string, framework: string, major: number): Promise<void> {
  if (process.platform === 'win32') throw new Error('On Windows, install the .NET runtime from Microsoft directly.');
  const file = await native.dotnetDownload(framework, major);
  const bin = launcher();
  if (!existsSync(bin)) throw new Error(`striptease-launch not found (${bin})`);
  const logDir = join(stateDir(), 'logs');
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, `dotnet-${major}.log`);
  const fd = openSync(logFile, 'a');
  const child = spawn(bin, ['prefix-run', dir, '--', file, '/install', '/quiet', '/norestart'], { stdio: ['ignore', fd, fd] });
  closeSync(fd);
  const code = await new Promise<number>((done, fail) => {
    child.on('error', fail);
    child.on('close', (c) => done(c ?? -1));
  });
  // 3010: installed, restart wanted (not needed in a Wine prefix); 1638: a newer one is there.
  if (code !== 0 && code !== 3010 && code !== 1638) throw new Error(`The .NET installer ended with code ${code} (log: ${logFile}).`);
}

/**
 * Writes the game's registry entries (`Installed Path`) so tools find the game. Linux:
 * Wine's `reg import` in the game's prefix (through `striptease-launch prefix-run`).
 * Windows: HKLM needs administrator rights, so regedit is started elevated and asks the
 * user before importing. The `.reg` file is generated by the backend, never taken from
 * the caller.
 */
export async function fixGameRegistry(dir: string, h: number): Promise<GameRegistry> {
  const file = native.gameRegistryFile(h);
  const logDir = join(stateDir(), 'logs');
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, 'registry.log');
  const fd = openSync(logFile, 'a');
  const child =
    process.platform === 'win32'
      ? spawn(
          'powershell.exe',
          ['-NoProfile', '-Command', "Start-Process regedit.exe -ArgumentList ('\"' + $env:ST_REG_FILE + '\"') -Verb RunAs -Wait"],
          { stdio: ['ignore', fd, fd], windowsHide: true, env: { ...process.env, ST_REG_FILE: file } },
        )
      : spawn(launcherBin(), ['prefix-run', dir, '--', 'reg', 'import', 'Z:' + file.replaceAll('/', '\\')], {
          stdio: ['ignore', fd, fd],
        });
  closeSync(fd);
  const code = await new Promise<number>((done, fail) => {
    child.on('error', fail);
    child.on('close', (c) => done(c ?? -1));
  });
  const state = native.gameRegistry(h) as GameRegistry;
  if (code !== 0 && !state.ok) throw new Error(`Writing the registry entries failed with code ${code} (log: ${logFile}).`);
  return state;
}

function launcherBin(): string {
  const bin = launcher();
  if (!existsSync(bin)) throw new Error(`striptease-launch not found (${bin})`);
  return bin;
}

/** The run's record, after waiting up to `waitMs` for it to finish. */
export async function waitRun(dir: string, id: string, waitMs: number): Promise<ToolRun> {
  const r = running.get(id);
  if (r && waitMs > 0) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([r.done, new Promise((ok) => (timer = setTimeout(ok, waitMs)))]);
    clearTimeout(timer);
  }
  return native.toolRun(dir, id) as ToolRun;
}

export function runs(dir: string, limit: number): ToolRun[] {
  return native.toolRuns(dir, limit) as ToolRun[];
}

export async function applyRun(dir: string, profile: string, id: string): Promise<ToolRun> {
  const h = await handle(dir, profile);
  const res = (await native.toolRunApply(h, id)) as { record: ToolRun; edit?: unknown };
  afterEdit(dir, h, res);
  return res.record;
}

export async function revertRun(dir: string, profile: string, id: string): Promise<ToolRun> {
  const h = await handle(dir, profile);
  const res = (await native.toolRunRevert(h, id)) as { record: ToolRun; edit?: unknown };
  afterEdit(dir, h, res);
  return res.record;
}

/** A compact view of a run for the AI (no full file lists). */
export function brief(r: ToolRun, maxFiles = 40): Record<string, unknown> {
  const count = (c: string) => r.files.filter((f) => f.change === c).length;
  return {
    id: r.id,
    tool: r.tool,
    action: r.action,
    status: r.status,
    exitCode: r.exitCode,
    error: r.error ?? undefined,
    outputMod: r.outputMod ?? undefined,
    summary: r.summary ?? undefined,
    notes: r.notes.length ? r.notes : undefined,
    files: { new: count('new'), modified: count('modified'), deleted: count('deleted') },
    fileList: r.files
      .slice(0, maxFiles)
      .map((f) => ({ path: f.path, change: f.change, from: f.origin ?? undefined, to: f.destination ?? undefined })),
    logs: r.logs.map((l) => ({ name: l.name, lines: l.lines, tail: l.tail.slice(-15) })),
  };
}
