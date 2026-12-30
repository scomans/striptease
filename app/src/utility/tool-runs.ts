// Tool runs (PLAN Phase 7): starts external tools through `striptease-launch tool` with
// the run's own upper folder, waits for them and lets the addon evaluate and apply the
// result. Built-in actions (ESL flag, Auto BSA) run in the addon directly.
//
// A tool that keeps its output mod up to date itself (lodlite) runs without the deployment
// and without a window: its console output goes to the run's log, where the addon reads the
// progress, and it can be stopped.
//
// One external run per instance at a time: two tools writing the same plugins at once
// would make the results ambiguous.
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';

import type { ToolRun, ToolRunRequest, ToolsInfo } from '../shared/backend-api';
import * as events from './events';
import { runningProgram } from './launch';
import { native } from './native';
import { launcherBin, stateDir } from './paths';
import { edited, mcpSession } from './sessions';

interface Running {
  dir: string;
  profile: string;
  done: Promise<ToolRun>;
  /** Stops a run without a window. */
  cancel?: () => void;
}

const running = new Map<string, Running>();

/** Ends a program without a window. The launcher ends everything Wine started once its stdin closes. */
function stop(child: ChildProcess): void {
  if (process.platform === 'win32') child.kill();
  else child.stdin?.end();
}

interface Invocation {
  program: string;
  args: string[];
  cwd: string | null;
  steamAppId: number | null;
  deployed: boolean;
}

/** Program and arguments that start a prepared run. */
function commandLine(dir: string, profile: string, upper: string, inv: Invocation): [string, string[]] {
  if (!inv.deployed) {
    if (process.platform === 'win32') return [inv.program, inv.args];
    return [launcherBin(), ['prefix-run', dir, '--console', '--', inv.program, ...inv.args]];
  }
  const args = ['tool', dir, '--profile', profile, '--upper', upper];
  if (inv.cwd) args.push('--cwd', inv.cwd);
  if (inv.steamAppId) args.push('--steam-app-id', String(inv.steamAppId));
  return [launcherBin(), [...args, '--', inv.program, ...inv.args]];
}

async function handle(dir: string, profile: string): Promise<number> {
  return (await mcpSession(dir, profile)).handle;
}

/** The external run of the instance that is still going, if any. */
export function activeRun(dir: string): string | undefined {
  const k = events.instanceKey(dir);
  for (const [id, r] of running) if (events.instanceKey(r.dir) === k) return id;
  return undefined;
}

function afterEdit(dir: string, h: number, res: { edit?: unknown }): void {
  if (res.edit) {
    edited(h, res.edit);
    events.markEdited(dir);
  } else events.notifyUi();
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
  if (action.output === 'outputMod') {
    const program = native.gameRunning(dir) ? 'the game' : runningProgram(dir);
    if (program) throw new Error(`${program} is running with this instance's mods; close it before ${def.name} changes them`);
  }
  const prepared = (await native.toolRunPrepare(h, req.tool, req.action, req.binary ?? null, req.params, by)) as {
    id: string;
    upper: string;
    /** Log for the output of a console program. */
    console: string | null;
    invocation: Invocation;
    record: ToolRun;
    edit?: unknown;
  };
  if (prepared.edit) afterEdit(dir, h, prepared);
  let error: string | null = null;
  let child: ChildProcess;
  const finish = async (code: number): Promise<ToolRun> => {
    try {
      const h2 = await handle(dir, profile);
      const res = (await native.toolRunFinish(h2, prepared.id, code, error)) as { record: ToolRun; edit?: unknown };
      afterEdit(dir, h2, res);
      return res.record;
    } catch (e) {
      return { ...prepared.record, status: 'failed', error: e instanceof Error ? e.message : String(e) };
    } finally {
      running.delete(prepared.id);
      events.notifyUi();
    }
  };
  try {
    const [bin, args] = commandLine(dir, profile, prepared.upper, prepared.invocation);
    const logDir = join(stateDir(), 'logs');
    mkdirSync(logDir, { recursive: true });
    const fd = openSync(prepared.console ?? join(logDir, `tool-${prepared.id}.log`), 'a');
    // The open stdin says that we still want a program without a window: it closes with us.
    child = spawn(bin, args, { stdio: [prepared.console ? 'pipe' : 'ignore', fd, fd], windowsHide: true });
    closeSync(fd);
    native.toolRunStarted(dir, prepared.id);
  } catch (e) {
    // The run is prepared: end it, or the instance stays closed for edits.
    error = e instanceof Error ? e.message : String(e);
    return finish(-1);
  }
  events.notifyUi();
  const done = new Promise<ToolRun>((resolveDone) => {
    child.on('error', (e) => {
      error = String(e);
    });
    child.on('close', (code) => void finish(code ?? -1).then(resolveDone));
  });
  const cancel = () => {
    error = 'stopped by the user';
    stop(child);
  };
  running.set(prepared.id, { dir, profile, done, cancel: prepared.console ? cancel : undefined });
  return { ...prepared.record, status: 'running' };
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

/** Stops a run without a window; what it finished so far stays. */
export function cancelRun(id: string): void {
  const r = running.get(id);
  if (!r?.cancel) throw new Error('this run cannot be stopped here; close its window');
  r.cancel();
}

export function runs(dir: string, limit: number): ToolRun[] {
  return (native.toolRuns(dir, limit) as ToolRun[]).map((r) =>
    // Nobody waits for it any more, so its result will never be collected.
    r.status === 'running' && !running.has(r.id) ? { ...r, status: 'failed', error: 'the app was closed during this run' } : r,
  );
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
