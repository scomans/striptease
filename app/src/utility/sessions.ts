// Session bookkeeping in the utility process.
//
// The UI opens sessions explicitly. MCP tools need one for whatever instance the AI CLI
// asks about: they reuse an open UI session of the same instance and profile, or open
// their own, which is closed after some idle time.

import type { AnalysisSummary, OpenResult } from '../shared/backend-api';
import { instanceKey } from './events';
import { masterlistFiles } from './masterlist';
import { native } from './native';

interface Entry {
  result: OpenResult;
  owner: 'ui' | 'mcp';
  lastUsed: number;
}

const sessions = new Map<number, Entry>();
const MCP_IDLE_MS = 10 * 60_000;

export const isVr = (r: OpenResult) => /vr/i.test(r.gameName);

const uiOpened: ((handle: number) => void)[] = [];

/** Called whenever the UI opens a session (NXM links wait for one). */
export function onUiSession(f: (handle: number) => void): void {
  uiOpened.push(f);
}

export async function openUiSession(dir: string, profile?: string, useCache?: boolean): Promise<OpenResult> {
  const r = await native.openSession(dir, profile, useCache);
  sessions.set(r.handle, { result: r, owner: 'ui', lastUsed: Date.now() });
  for (const f of uiOpened) f(r.handle);
  return r;
}

/** The UI's most recently opened session that is still open. */
export function currentUiSession(): number | undefined {
  let best: [number, number] | undefined;
  for (const [h, e] of sessions) if (e.owner === 'ui' && (!best || e.lastUsed > best[1])) best = [h, e.lastUsed];
  return best?.[0];
}

/** The open result of a session (game name, instance folder). */
export function sessionInfo(handle: number): OpenResult {
  const e = sessions.get(handle);
  if (!e) throw new Error(`unknown session ${handle}`);
  return e.result;
}

export function closeSession(handle: number): void {
  sessions.delete(handle);
  native.closeSession(handle);
}

/**
 * After an edit through `handle`: MCP sessions of the same instance hold an old
 * snapshot, close them (they are reopened on demand). Returns `value` for chaining.
 */
export function edited<T>(handle: number, value: T): T {
  const e = sessions.get(handle);
  if (e) {
    const k = instanceKey(e.result.instanceDir);
    for (const [h, o] of sessions) {
      if (h !== handle && o.owner === 'mcp' && instanceKey(o.result.instanceDir) === k) closeSession(h);
    }
  }
  return value;
}

/** The same for edits by instance folder (profiles, executables). */
export function editedInstance(dir: string): void {
  const k = instanceKey(dir);
  for (const [h, o] of sessions) {
    if (o.owner === 'mcp' && instanceKey(o.result.instanceDir) === k) closeSession(h);
  }
}

/** LOOT sort of the session's plugins with the downloaded masterlist. */
export async function lootSort(handle: number, apply: boolean): Promise<unknown> {
  const e = sessions.get(handle);
  const files = masterlistFiles(e ? isVr(e.result) : false);
  return native.lootSortPlugins(handle, files.masterlist, files.prelude, apply);
}

/**
 * Activates plugins of a freshly installed mod and, with `place`, moves them where LOOT
 * sorts them. Re-analyzes first, because the analysis lists the plugins.
 */
export async function addPlugins(handle: number, names: string[], place: boolean): Promise<unknown> {
  await analyze(handle, true);
  const e = sessions.get(handle);
  const files = masterlistFiles(e ? isVr(e.result) : false);
  return native.addPlugins(handle, names, place, files.masterlist, files.prelude);
}

/** Runs the analysis (cached in the session unless `force`). */
export async function analyze(handle: number, force = false): Promise<AnalysisSummary> {
  const e = sessions.get(handle);
  const files = masterlistFiles(e ? isVr(e.result) : false);
  return (await native.analyzeSession(handle, files.masterlist, files.prelude, 'en', force)) as AnalysisSummary;
}

const opening = new Map<string, Promise<OpenResult>>();

/** A session for MCP tools, analyzed (waits for an analysis that is running). */
export async function mcpSession(dir: string, profile?: string): Promise<OpenResult> {
  const s = await instanceSession(dir, profile);
  await analyze(s.handle);
  return s;
}

/**
 * A session of the instance as it is, analyzed or not. For reading what does not depend on
 * the analysis: that must not wait while a change set is applied, which analyzes the
 * profile again. Concurrent calls for the same instance share one.
 */
export function instanceSession(dir: string, profile?: string): Promise<OpenResult> {
  const k = `${instanceKey(dir)}\u0000${profile ?? ''}`;
  let p = opening.get(k);
  if (!p) {
    p = findOrOpen(dir, profile).finally(() => opening.delete(k));
    opening.set(k, p);
  }
  return p;
}

async function findOrOpen(dir: string, profile?: string): Promise<OpenResult> {
  const k = instanceKey(dir);
  const now = Date.now();
  // Without a profile any session of the instance will do; the UI's is preferred.
  const candidates = [...sessions.values()].filter(
    (e) => instanceKey(e.result.instanceDir) === k && (!profile || e.result.profile === profile),
  );
  let found = candidates.find((e) => e.owner === 'ui') ?? candidates[0];
  if (!found) {
    const r = await native.openSession(dir, profile);
    found = { result: r, owner: 'mcp', lastUsed: now };
    sessions.set(r.handle, found);
  }
  found.lastUsed = now;
  return found.result;
}

setInterval(() => {
  const now = Date.now();
  for (const [handle, e] of sessions) {
    if (e.owner === 'mcp' && now - e.lastUsed > MCP_IDLE_MS) closeSession(handle);
  }
}, 60_000).unref();
