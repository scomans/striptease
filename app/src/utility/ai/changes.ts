// Change sets, autonomy, questions to the user and the event feed for the UI
// (PLAN 4.6.6, 4.6.7, Phase 3).
//
// - Every change the AI wants goes through a change set (native.changeSetPropose). The
//   autonomy setting decides whether it waits for the user (default) or, when small, is
//   applied right away after a snapshot.
// - The autonomy setting lives in the app's configuration folder, not in the instance:
//   the AI CLI runs in the instance folder and must not be able to raise its own limits.
// - While MO2 has the instance open, approved change sets are queued and applied as soon
//   as the instance is writable again (PLAN 4.4).
// - Questions (`ask_user`) and decisions are delivered to MCP tool calls that wait for
//   them; the UI learns about news through a long poll (`waitEvents`).
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { AiState, Autonomy, ChangeSet, LootRules, OpenResult, Question } from '../../shared/backend-api';
import { masterlistFiles } from '../integrations/masterlist';
import { fetchUpdates } from '../integrations/nexus';
import { native } from '../native';
import { configDir, writeAtomic } from '../paths';
import { edited, isVr, mcpSession } from '../sessions';

const DEFAULT_AUTONOMY: Autonomy = { level: 'propose', maxSize: 5 };
/** The stdio bridge gives up on a request after 600 s; waiting tools stay below. */
export const MAX_WAIT_S = 540;

const key = (dir: string) => (process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir));

// ----- events ------------------------------------------------------------------------------

let seq = 1;
const waiters = new Set<() => void>();
/** Edits made here (apply, undo, restore) per instance: the UI reloads its rows. */
const editSeq = new Map<string, number>();
/** Change sets the AI asked to apply (shown prominently until decided). */
const requested = new Set<string>();
/**
 * Change sets being applied right now (approved; downloads and installs can take
 * minutes), with the user's cancel request.
 */
const applying = new Map<string, ApplyRun>();

export interface ApplyRun {
  cancelled: boolean;
  /** Download queue ids of the update archives (the UI pauses and resumes them). */
  downloads: number[];
}

/** Whether the change set was approved and is still being applied. */
export function isApplying(dir: string, id: number): boolean {
  return applying.has(csKey(dir, id));
}

/**
 * Stops a running apply: downloads are cancelled, update installs stop before the next
 * mod and are rolled back. The change set stays pending. Returns false when none runs.
 */
export function cancelApply(dir: string, id: number): boolean {
  const run = applying.get(csKey(dir, id));
  if (!run) return false;
  run.cancelled = true;
  for (const d of run.downloads) {
    try {
      native.downloadCancel(d);
    } catch {
      // finished meanwhile
    }
  }
  native.updateApplyCancel(true);
  return true;
}

function bump(): void {
  seq++;
  for (const w of waiters) w();
  waiters.clear();
}

/** Tells the UI to reload its AI state (suggestions and other side data changed). */
export function notifyUi(): void {
  bump();
}

export function markEdited(dir: string): void {
  editSeq.set(key(dir), seq + 1);
  bump();
}

/** Resolves once something changed after `since` (or after `timeoutMs`). */
export function waitEvents(since: number, timeoutMs: number): Promise<number> {
  if (seq > since) return Promise.resolve(seq);
  return new Promise((done) => {
    const finish = () => {
      clearTimeout(timer);
      waiters.delete(finish);
      done(seq);
    };
    const timer = setTimeout(finish, Math.min(Math.max(timeoutMs, 0), 60_000));
    waiters.add(finish);
  });
}

// ----- autonomy ----------------------------------------------------------------------------

const settingsFile = () => join(configDir(), 'ai.json');

function readSettings(): { instances: Record<string, Autonomy> } {
  try {
    const v = JSON.parse(readFileSync(settingsFile(), 'utf8')) as { instances?: Record<string, Autonomy> };
    return { instances: v.instances ?? {} };
  } catch {
    return { instances: {} };
  }
}

export function autonomy(dir: string): Autonomy {
  const a = readSettings().instances[key(dir)];
  if (!a || (a.level !== 'propose' && a.level !== 'small')) return { ...DEFAULT_AUTONOMY };
  return { level: a.level, maxSize: Math.min(Math.max(Math.round(a.maxSize) || 1, 1), 50) };
}

export function setAutonomy(dir: string, value: Autonomy): Autonomy {
  const s = readSettings();
  const clean: Autonomy = {
    level: value.level === 'small' ? 'small' : 'propose',
    maxSize: Math.min(Math.max(Math.round(value.maxSize) || 1, 1), 50),
  };
  s.instances[key(dir)] = clean;
  writeAtomic(settingsFile(), JSON.stringify(s, null, 2) + '\n');
  bump();
  return clean;
}

/** Whether a change set may be applied without asking. */
function autoApplicable(dir: string, cs: ChangeSet): boolean {
  const a = autonomy(dir);
  const p = cs.preview;
  // Updates replace mod files: they always wait for the user (PLAN 4.6.9).
  return a.level === 'small' && !!p && !p.error && p.size <= a.maxSize && !p.deactivates && !p.updates?.length;
}

// ----- change sets -------------------------------------------------------------------------

function masterlist(r: OpenResult) {
  const f = masterlistFiles(isVr(r));
  return [f.masterlist, f.prelude] as const;
}

/** Decision waiters per change set (`dir\0id`). */
const decisions = new Map<string, Set<(cs: ChangeSet) => void>>();
const csKey = (dir: string, id: number) => `${key(dir)}\u0000${id}`;

function decided(dir: string, cs: ChangeSet): void {
  if (cs.status === 'pending' || cs.status === 'queued') return;
  const k = csKey(dir, cs.id);
  requested.delete(k);
  for (const w of decisions.get(k) ?? []) w(cs);
  decisions.delete(k);
}

/** Instances with queued change sets (retried while the instance is read-only). */
const queuedDirs = new Set<string>();
let queueTimer: ReturnType<typeof setInterval> | undefined;

function watchQueue(dir: string): void {
  queuedDirs.add(dir);
  queueTimer ??= setInterval(() => void retryQueued(), 3000);
}

async function retryQueued(): Promise<void> {
  for (const dir of [...queuedDirs]) {
    try {
      const any = await mcpSession(dir);
      const open = native.changeSets(any.handle, true, 100) as ChangeSet[];
      const queued = open.filter((c) => c.status === 'queued');
      if (!queued.length) {
        queuedDirs.delete(dir);
        continue;
      }
      for (const cs of queued.reverse()) {
        const s = await mcpSession(dir, cs.profile);
        if (native.writeStatus(s.handle).readOnly) break;
        await apply(dir, cs.id, cs.decidedBy ?? 'user');
      }
    } catch (e) {
      console.error('applying queued change sets failed:', e);
    }
  }
  if (!queuedDirs.size && queueTimer) {
    clearInterval(queueTimer);
    queueTimer = undefined;
  }
}

export async function list(dir: string, openOnly: boolean, limit = 50): Promise<ChangeSet[]> {
  const s = await mcpSession(dir);
  const out = native.changeSets(s.handle, openOnly, limit) as ChangeSet[];
  if (out.some((c) => c.status === 'queued')) watchQueue(dir);
  return out;
}

export async function get(dir: string, id: number): Promise<ChangeSet> {
  const s = await mcpSession(dir);
  return native.changeSetGet(s.handle, id) as ChangeSet;
}

/**
 * Validates, previews and stores a change set; applies it right away when the autonomy
 * setting allows it. Throws on invalid operations (nothing stored).
 */
export async function propose(
  dir: string,
  profile: string | undefined,
  actor: string,
  title: string,
  reason: string,
  ops: unknown[],
): Promise<ChangeSet> {
  const s = await mcpSession(dir, profile);
  const [ml, pl] = masterlist(s);
  let cs = (await native.changeSetPropose(s.handle, actor, title, reason, ops, ml, pl)) as ChangeSet;
  bump();
  if (actor !== 'user' && autoApplicable(dir, cs)) cs = await apply(dir, cs.id, 'autonomy');
  return cs;
}

export async function apply(dir: string, id: number, by: string): Promise<ChangeSet> {
  const k = csKey(dir, id);
  if (applying.has(k)) throw new Error(`change set #${id} is already being applied`);
  const run: ApplyRun = { cancelled: false, downloads: [] };
  applying.set(k, run);
  // Approved: no longer "waiting for the user" while it runs.
  requested.delete(k);
  bump();
  try {
    return await applyNow(dir, id, by, run);
  } finally {
    applying.delete(k);
    bump();
  }
}

async function applyNow(dir: string, id: number, by: string, run: ApplyRun): Promise<ChangeSet> {
  const rec = await get(dir, id);
  const s = await mcpSession(dir, rec.profile);
  const [ml, pl] = masterlist(s);
  // Update archives are fetched first (the native apply installs from the downloads folder).
  let failed = new Map<string, string>();
  if (rec.status === 'pending' && rec.preview?.updates?.some((u) => !u.downloaded)) {
    failed = await fetchUpdates(s.handle, rec, run);
    if (run.cancelled) return cancelled(dir, id);
    await native.changeSetRefresh(s.handle, id, ml, pl);
  }
  if (run.cancelled) return cancelled(dir, id);
  native.updateApplyCancel(false);
  const cs = (await native.changeSetApply(s.handle, id, by, ml, pl)) as ChangeSet;
  if (run.cancelled && cs.status === 'pending') return cancelled(dir, id);
  // Updates whose download failed were skipped by the native apply: name the real reason.
  for (const u of cs.result?.updates ?? []) {
    const why = failed.get(u.mod);
    if (why && u.skipped) u.skipped = why;
  }
  edited(s.handle, null);
  if (cs.status === 'queued') watchQueue(dir);
  else markEdited(dir);
  decided(dir, cs);
  bump();
  return cs;
}

/** The error the waiting AI gets when the user cancelled applying (the set stays pending). */
export const CANCELLED = 'the user cancelled applying';

/** The change set after a cancelled apply (still pending; the waiting AI is told). */
async function cancelled(dir: string, id: number): Promise<ChangeSet> {
  const cs = await get(dir, id);
  markEdited(dir);
  for (const w of decisions.get(csKey(dir, id)) ?? []) w({ ...cs, error: CANCELLED });
  decisions.delete(csKey(dir, id));
  return cs;
}

/** An update the apply left for installer choices was installed by hand. */
export async function updateByHand(dir: string, id: number, mod: string): Promise<ChangeSet> {
  const s = await mcpSession(dir);
  const cs = native.changeSetUpdateByHand(s.handle, id, mod) as ChangeSet;
  bump();
  return cs;
}

export async function reject(dir: string, id: number, by: string, note?: string): Promise<ChangeSet> {
  const s = await mcpSession(dir);
  const cs = native.changeSetReject(s.handle, id, by, note) as ChangeSet;
  decided(dir, cs);
  bump();
  return cs;
}

export async function undo(dir: string, id: number, by: string): Promise<ChangeSet> {
  const rec = await get(dir, id);
  const s = await mcpSession(dir, rec.profile);
  const [ml, pl] = masterlist(s);
  const cs = (await native.changeSetUndo(s.handle, id, by, ml, pl)) as ChangeSet;
  edited(s.handle, null);
  markEdited(dir);
  return cs;
}

export async function refresh(dir: string, id: number): Promise<ChangeSet> {
  const rec = await get(dir, id);
  const s = await mcpSession(dir, rec.profile);
  const [ml, pl] = masterlist(s);
  return (await native.changeSetRefresh(s.handle, id, ml, pl)) as ChangeSet;
}

/** A change made by the user from the UI as a change set: applied at once, undoable. */
export async function userChange(dir: string, profile: string, title: string, ops: unknown[]): Promise<ChangeSet> {
  const cs = await propose(dir, profile, 'user', title, '', ops);
  const done = await apply(dir, cs.id, 'user');
  // Cancelled: nothing was changed; it does not wait for approval like an AI proposal.
  return done.status === 'pending' ? reject(dir, cs.id, 'user', 'cancelled') : done;
}

/**
 * Asks the user to decide (the UI highlights the request) and waits up to `waitS`
 * seconds. Returns the change set as it is then.
 */
export async function requestApply(dir: string, id: number, waitS: number): Promise<ChangeSet> {
  let cs = await get(dir, id);
  if (cs.status !== 'pending' && cs.status !== 'queued') return cs;
  if (cs.status === 'pending' && autoApplicable(dir, cs)) return apply(dir, id, 'autonomy');
  const k = csKey(dir, id);
  // Already approved and running: just wait for the result (no new request in the UI).
  if (!applying.has(k)) {
    requested.add(k);
    bump();
  }
  cs = await new Promise<ChangeSet>((done) => {
    const set = decisions.get(k) ?? new Set();
    const finish = (c: ChangeSet) => {
      clearTimeout(timer);
      set.delete(finish);
      done(c);
    };
    const timer = setTimeout(
      () => {
        set.delete(finish);
        void get(dir, id).then(done, () => done(cs));
      },
      Math.min(waitS, MAX_WAIT_S) * 1000,
    );
    set.add(finish);
    decisions.set(k, set);
  });
  return cs;
}

export async function lootRules(dir: string, profile?: string): Promise<LootRules> {
  const s = await mcpSession(dir, profile);
  const [ml, pl] = masterlist(s);
  return (await native.lootRules(s.handle, ml, pl)) as LootRules;
}

// ----- questions ---------------------------------------------------------------------------

let nextQuestion = 1;
const questions = new Map<number, Question & { resolve?: (q: Question) => void }>();

/** Asks the user in the UI and waits up to `waitS` seconds for the answer. */
export function ask(
  dir: string,
  question: string,
  choices: string[],
  allowText: boolean,
  waitS: number,
  context?: string,
): Promise<Question> {
  const id = nextQuestion++;
  const q: Question = {
    id,
    instanceDir: dir,
    question,
    choices,
    allowText: allowText || choices.length === 0,
    context: context ?? null,
    askedAt: Date.now(),
    status: 'open',
    answer: null,
  };
  return new Promise((done) => {
    const timer = setTimeout(
      () => {
        if (q.status !== 'open') return;
        q.status = 'timeout';
        questions.delete(id);
        bump();
        done({ ...q });
      },
      Math.min(waitS, MAX_WAIT_S) * 1000,
    );
    questions.set(id, {
      ...q,
      resolve: (answered) => {
        clearTimeout(timer);
        done(answered);
      },
    });
    bump();
  });
}

export function answer(id: number, text: string | null): void {
  const q = questions.get(id);
  if (!q) throw new Error('the question is no longer open');
  questions.delete(id);
  const result: Question = {
    id: q.id,
    instanceDir: q.instanceDir,
    question: q.question,
    choices: q.choices,
    allowText: q.allowText,
    context: q.context,
    askedAt: q.askedAt,
    status: text === null ? 'dismissed' : 'answered',
    answer: text,
  };
  q.resolve?.(result);
  bump();
}

// ----- UI state ----------------------------------------------------------------------------

/** What the UI shows for an instance: open change sets, questions, autonomy. */
export async function state(dir: string): Promise<AiState> {
  const k = key(dir);
  const open = await list(dir, true, 100);
  return {
    seq,
    editSeq: editSeq.get(k) ?? 0,
    open,
    requested: open.filter((c) => requested.has(csKey(dir, c.id))).map((c) => c.id),
    applying: open
      .filter((c) => applying.has(csKey(dir, c.id)))
      .map((c) => ({ id: c.id, downloads: applying.get(csKey(dir, c.id))!.downloads })),
    questions: [...questions.values()].filter((q) => key(q.instanceDir) === k).map((q) => ({ ...q, resolve: undefined })),
    autonomy: autonomy(dir),
  };
}
