// Game starts by the AI (`launch_game`), to reproduce a crash or to check a fix.
//
// The game starts like from the Run page (launch.ts); this module says how it went. The
// exit of the started program does not tell: the SKSE loader may end before the game does,
// and Proton may outlive it. So it looks for a crash log written since the start and at
// whether the game itself runs. It never ends the game: that could cost a savegame.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Executable, LaunchInfo, LogFileInfo } from '../shared/backend-api';
import { instanceKey } from './events';
import { launch } from './launch';
import { native } from './native';
import { instanceSession } from './sessions';
import { activeRun } from './tool-runs';

const POLL_MS = 1000;
const LOG_TAIL_LINES = 15;

interface Game {
  info: LaunchInfo;
  /** The game itself was seen running, not only the program that starts it. */
  seen: boolean;
}

export interface GameReport {
  /** `starting`: the program runs, the game was not seen yet. `failed`: it never was. */
  status: 'starting' | 'running' | 'crashed' | 'ended' | 'failed';
  executable: string;
  profile: string;
  startedAt: string;
  /** A crashed game can hang with an open window. */
  gameRunning: boolean;
  crashLog?: string;
  exitCode?: number;
  error?: string;
  /** End of the start log, when the game did not start. */
  startLog?: string[];
  pluginsSwitchedOff?: string[];
}

/** The latest start per instance. */
const games = new Map<string, Game>();

/** The executable that starts the game: the one named `title`, else the first of the list. */
export function gameExecutable(dir: string, profile: string, title?: string): Executable {
  const all = (native.listExecutables(dir, profile) as Executable[]).filter((e) => e.isGame);
  const exe = title ? all.find((e) => e.title === title) : all.find((e) => e.exists);
  if (exe?.exists) return exe;
  const known = all.map((e) => `"${e.title}"`).join(', ') || 'none; the user can add SKSE on the Run page';
  throw new Error(`${title ? `"${title}" does not start the game or does not exist` : 'no executable starts the game'} (known: ${known})`);
}

/** Throws when the game cannot be started now. */
export function assertCanStart(dir: string): void {
  const last = games.get(instanceKey(dir));
  if (native.gameRunning(dir) || (last && !last.seen && last.info.exitCode === null))
    throw new Error('the game is already running or starting; the user has to close it before another start');
  const run = activeRun(dir);
  if (run) throw new Error(`a tool is still running for this instance (run ${run}); wait for it to close`);
}

export function startGame(dir: string, profile: string, exe: Executable): void {
  assertCanStart(dir);
  games.set(instanceKey(dir), { info: launch(dir, profile, exe.title), seen: false });
}

/** The newest crash log written since the start. */
async function crashLog(dir: string, { info }: Game): Promise<LogFileInfo | undefined> {
  const { handle } = await instanceSession(dir, info.profile);
  return (native.skseLogs(handle) as LogFileInfo[])
    .filter((l) => l.kind === 'crash' && l.modified >= info.startedAt)
    .sort((a, b) => b.modified - a.modified)[0];
}

function startLog(path: string): string[] {
  try {
    return readFileSync(path, 'utf8').trimEnd().split('\n').slice(-LOG_TAIL_LINES);
  } catch {
    return [];
  }
}

function report({ info, seen }: Game, gameRunning: boolean, crash: LogFileInfo | undefined): GameReport {
  const over = !gameRunning && (seen || info.exitCode !== null);
  // A loader that ends without an error may have started a game that was over in no time.
  const failed = over && !seen && info.exitCode !== 0;
  const status = crash ? 'crashed' : failed ? 'failed' : over ? 'ended' : gameRunning ? 'running' : 'starting';
  return {
    status,
    executable: info.title,
    profile: info.profile,
    startedAt: new Date(info.startedAt).toISOString(),
    gameRunning,
    crashLog: crash?.name,
    exitCode: info.exitCode ?? undefined,
    error: info.error,
    startLog: status === 'failed' ? startLog(info.log) : undefined,
    pluginsSwitchedOff: info.pluginsSwitchedOff?.map((p) => p.plugin),
  };
}

/** Waits up to `waitMs` for the latest start to crash or to end, and says how it is. */
export async function waitGame(dir: string, waitMs: number): Promise<GameReport> {
  const game = games.get(instanceKey(dir));
  if (!game) throw new Error('launch_game has not started the game since the app was opened');
  const until = Date.now() + waitMs;
  let size = -1;
  for (;;) {
    const running = native.gameRunning(dir);
    game.seen ||= running;
    const crash = await crashLog(dir, game);
    const r = report(game, running, crash);
    // While the game still runs, the crash log may be half written.
    const settled = crash ? !running || crash.size === size : r.status === 'ended' || r.status === 'failed';
    const left = until - Date.now();
    if (settled || left <= 0) return r;
    size = crash?.size ?? -1;
    await sleep(Math.min(POLL_MS, left));
  }
}
