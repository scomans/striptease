// Session bookkeeping in the utility process.
//
// The UI opens sessions explicitly. MCP tools need one for whatever instance the AI CLI
// asks about: they reuse an open UI session of the same instance and profile, or open
// their own, which is closed after some idle time.
import { resolve } from 'node:path';

import type { AnalysisSummary, OpenResult } from '../shared/backend-api';
import { masterlistFiles } from './masterlist';
import { native } from './native';

interface Entry {
  result: OpenResult;
  owner: 'ui' | 'mcp';
  lastUsed: number;
}

const sessions = new Map<number, Entry>();
const MCP_IDLE_MS = 10 * 60_000;

const key = (dir: string) => (process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir));

export const isVr = (r: OpenResult) => /vr/i.test(r.gameName);

export async function openUiSession(dir: string, profile?: string, useCache?: boolean): Promise<OpenResult> {
  const r = await native.openSession(dir, profile, useCache);
  sessions.set(r.handle, { result: r, owner: 'ui', lastUsed: Date.now() });
  return r;
}

export function closeSession(handle: number): void {
  sessions.delete(handle);
  native.closeSession(handle);
}

/** Runs the analysis (cached in the session unless `force`). */
export async function analyze(handle: number, force = false): Promise<AnalysisSummary> {
  const e = sessions.get(handle);
  const files = masterlistFiles(e ? isVr(e.result) : false);
  return (await native.analyzeSession(handle, files.masterlist, files.prelude, 'en', force)) as AnalysisSummary;
}

const opening = new Map<string, Promise<OpenResult>>();

/** A session for MCP tools, analyzed. Concurrent calls for the same instance share one. */
export function mcpSession(dir: string, profile?: string): Promise<OpenResult> {
  const k = `${key(dir)}\u0000${profile ?? ''}`;
  let p = opening.get(k);
  if (!p) {
    p = findOrOpen(dir, profile).finally(() => opening.delete(k));
    opening.set(k, p);
  }
  return p;
}

async function findOrOpen(dir: string, profile?: string): Promise<OpenResult> {
  const k = key(dir);
  const now = Date.now();
  // Without a profile any session of the instance will do; the UI's is preferred.
  const candidates = [...sessions.values()].filter((e) => key(e.result.instanceDir) === k && (!profile || e.result.profile === profile));
  let found = candidates.find((e) => e.owner === 'ui') ?? candidates[0];
  if (!found) {
    const r = await native.openSession(dir, profile);
    found = { result: r, owner: 'mcp', lastUsed: now };
    sessions.set(r.handle, found);
  }
  found.lastUsed = now;
  await analyze(found.result.handle);
  return found.result;
}

setInterval(() => {
  const now = Date.now();
  for (const [handle, e] of sessions) {
    if (e.owner === 'mcp' && now - e.lastUsed > MCP_IDLE_MS) closeSession(handle);
  }
}, 60_000).unref();
