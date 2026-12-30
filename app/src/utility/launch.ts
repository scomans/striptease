// Starts programs of an instance (PLAN Phase 4: deployment and launch).
//
// Both platforms go through `striptease-launch tool`: on Linux it mounts the overlay in
// a private namespace and runs the program through the game's runner (Proton, Wine,
// umu-run); on Windows it links the mods with usvfs. The app only starts the process
// and keeps its log; it never waits for the game.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import type { Executable, LaunchInfo, OverwriteRulesResult } from '../shared/backend-api';
import * as events from './events';
import { native } from './native';
import { launcherPath, stateDir } from './paths';
import { edited, mcpSession } from './sessions';

/** By process id; `dir` is the instance the program was started for. */
const running = new Map<number, { dir: string; info: LaunchInfo }>();

/** Splits an MO2 argument string (double quotes group, no escapes). */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  let any = false;
  for (const c of s) {
    if (c === '"') {
      quoted = !quoted;
      any = true;
    } else if (/\s/.test(c) && !quoted) {
      if (any || cur) out.push(cur);
      cur = '';
      any = false;
    } else cur += c;
  }
  if (any || cur) out.push(cur);
  return out;
}

function pruneLogs(dir: string): void {
  try {
    const logs = readdirSync(dir)
      .filter((f) => f.startsWith('launch-') && f.endsWith('.log'))
      .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of logs.slice(20)) unlinkSync(join(dir, f));
  } catch {
    // best effort
  }
}

/** Starts the executable `title` of the instance with the profile's mods. */
export function launch(dir: string, profile: string, title: string): LaunchInfo {
  const list = native.listExecutables(dir, profile) as Executable[];
  const exe = list.find((e) => e.title === title);
  if (!exe) throw new Error(`no executable named "${title}"`);
  if (!exe.exists) throw new Error(`${exe.binary} does not exist`);
  const writing = native.toolWriting(dir);
  if (writing) throw new Error(writing);
  const bin = launcherPath();
  if (!existsSync(bin)) throw new Error(`striptease-launch not found (${bin})`);

  const args = ['tool', dir, '--profile', profile];
  // STRIPTEASE_UPPER redirects writes during tests; otherwise the output mod, if any.
  const upper = process.env.STRIPTEASE_UPPER ?? exe.outputModPath ?? undefined;
  if (upper) args.push('--upper', upper);
  if (exe.workingDirectory) args.push('--cwd', exe.workingDirectory);
  if (exe.cpuAffinity?.trim()) args.push('--affinity', exe.cpuAffinity.trim());
  const appId = Number(exe.steamAppId);
  if (exe.steamAppId && Number.isInteger(appId) && appId > 0) args.push('--steam-app-id', String(appId));
  args.push('--', exe.binary, ...splitArgs(exe.arguments));

  const logDir = join(stateDir(), 'logs');
  mkdirSync(logDir, { recursive: true });
  pruneLogs(logDir);
  const log = join(logDir, `launch-${Date.now()}.log`);
  const fd = openSync(log, 'a');
  const child = spawn(bin, args, { detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
  closeSync(fd);
  const info: LaunchInfo = { pid: child.pid ?? 0, title, profile, log, startedAt: Date.now(), exitCode: null };
  const pluginsBefore = activePlugins(dir, profile);
  running.set(info.pid, { dir, info });
  child.on('exit', (code) => {
    info.exitCode = code ?? -1;
    setTimeout(() => running.delete(info.pid), 10 * 60_000).unref();
    // New files went to the overwrite folder: sort them by the instance's rules.
    if (!upper) void applyOverwriteRules(dir, profile, info);
    void checkPlugins(dir, profile, pluginsBefore, info);
  });
  child.on('error', (e) => {
    info.exitCode = -1;
    info.error = String(e);
  });
  child.unref();
  return info;
}

function activePlugins(dir: string, profile: string): string[] {
  try {
    return native.activePlugins(dir, profile);
  } catch {
    return [];
  }
}

/**
 * Load Order Detective: reports plugins that were enabled when the program started and
 * are not any more (something, e.g. the game's own plugin list repair, switched them off).
 */
async function checkPlugins(dir: string, profile: string, before: string[], info: LaunchInfo): Promise<void> {
  if (!before.length) return;
  try {
    const h = (await mcpSession(dir, profile)).handle;
    const off = native.pluginsSwitchedOff(h, before) as { plugin: string; mod: string }[];
    if (off.length) info.pluginsSwitchedOff = off;
  } catch {
    // session gone or profile unreadable
  }
}

/**
 * Applies the overwrite rules after a program exited. Fails quietly while MO2 has the
 * instance open (the rules can be applied later from the Overwrite page).
 */
async function applyOverwriteRules(dir: string, profile: string, info: LaunchInfo): Promise<void> {
  try {
    const h = (await mcpSession(dir, profile)).handle;
    const r = (await native.overwriteRulesApply(h)) as OverwriteRulesResult;
    if (!r.edit) return;
    edited(h, r);
    info.overwriteRules = { moved: r.moved, discarded: r.discarded };
    events.markEdited(dir);
  } catch {
    // instance not writable or session gone
  }
}

/** The title of a program that still runs with the instance's mods. */
export function runningProgram(dir: string): string | undefined {
  const key = events.instanceKey(dir);
  return [...running.values()].find((r) => r.info.exitCode === null && events.instanceKey(r.dir) === key)?.info.title;
}

/** Programs started in this app session (exited ones stay listed for a while). */
export function launches(): LaunchInfo[] {
  return [...running.values()].map((r) => r.info).sort((a, b) => b.startedAt - a.startedAt);
}
