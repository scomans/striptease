// Change sets, autonomy and questions to the user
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
//   them; the UI learns about news through a long poll (`waitEvents`, see events.ts).
import type { AiState, Autonomy, ChangeSet, LootRules, OpenResult, Question } from '../../shared/backend-api';
import { editSeqOf, instanceKey as key, markEdited, publish, seq } from '../events';
import { masterlistFiles } from '../masterlist';
import { fetchUpdates } from '../nexus';
import { native } from '../native';
import { edited, instanceSession, isVr, mcpSession } from '../sessions';
import { allowedRuns } from './allowed-runs';
import { modsToPlace } from './place-queue';
import { readAiSettings, updateAiSettings } from './settings';

const DEFAULT_AUTONOMY: Autonomy = { level: 'propose', maxSize: 5 };
/** The stdio bridge gives up on a request after 600 s; waiting tools stay below. */
export const MAX_WAIT_S = 540;

// ----- events ------------------------------------------------------------------------------

/** Change sets the AI asked to apply (shown prominently until decided). */
const requested = new Set<string>();
/**
 * Change sets being applied right now (approved; downloads and installs can take
 * minutes), with the user's cancel request.
 */
const applying = new Map<string, ApplyRun>();

/** Change sets the AI is changing right now: they cannot be approved meanwhile. */
const revising = new Set<string>();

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

// ----- autonomy ----------------------------------------------------------------------------

export function autonomy(dir: string): Autonomy {
  const a = readAiSettings().instances[key(dir)];
  if (!a || (a.level !== 'propose' && a.level !== 'small')) return { ...DEFAULT_AUTONOMY };
  return { level: a.level, maxSize: Math.min(Math.max(Math.round(a.maxSize) || 1, 1), 50) };
}

export function setAutonomy(dir: string, value: Autonomy): Autonomy {
  const clean: Autonomy = {
    level: value.level === 'small' ? 'small' : 'propose',
    maxSize: Math.min(Math.max(Math.round(value.maxSize) || 1, 1), 50),
  };
  updateAiSettings((s) => (s.instances[key(dir)] = clean));
  publish();
  return clean;
}

/** Whether a change set may be applied without asking. */
function autoApplicable(dir: string, cs: ChangeSet): boolean {
  const a = autonomy(dir);
  const p = cs.preview;
  // Updates replace mod files (PLAN 4.6.9), local archives can bring any program code, and
  // edits change files: they always wait for the user.
  const touchesFiles = !!p?.updates?.length || !!p?.installs?.length || !!p?.files?.length;
  return a.level === 'small' && !!p && !p.error && p.size <= a.maxSize && !p.deactivates && !touchesFiles;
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
  const s = await instanceSession(dir);
  const out = native.changeSets(s.handle, openOnly, limit) as ChangeSet[];
  if (out.some((c) => c.status === 'queued')) watchQueue(dir);
  return out;
}

export async function get(dir: string, id: number): Promise<ChangeSet> {
  const s = await instanceSession(dir);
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
  publish();
  if (actor !== 'user' && autoApplicable(dir, cs)) cs = await apply(dir, cs.id, 'autonomy');
  return cs;
}

/** New contents for a pending change set; what is left out stays. */
export interface Revision {
  title?: string;
  reason?: string;
  /** Replaces all operations. */
  ops?: unknown[];
}

/**
 * Changes a pending change set of `actor` in place (same id, new preview). Like a new one
 * it is applied right away when the autonomy setting allows it. Throws on invalid
 * operations and when the user decided already (nothing changed).
 */
export async function revise(dir: string, id: number, actor: string, to: Revision): Promise<ChangeSet> {
  const k = csKey(dir, id);
  if (applying.has(k)) throw new Error(`change set #${id} was approved and is being applied; it cannot be changed any more`);
  if (revising.has(k)) throw new Error(`change set #${id} is already being changed`);
  revising.add(k);
  let cs: ChangeSet;
  try {
    const rec = await get(dir, id);
    if (rec.actor !== actor) throw new Error(`change set #${id} was made by ${rec.actor}; only your own can be changed`);
    const s = await mcpSession(dir, rec.profile);
    const [ml, pl] = masterlist(s);
    cs = (await native.changeSetRevise(s.handle, id, to.title, to.reason, to.ops, ml, pl)) as ChangeSet;
  } finally {
    revising.delete(k);
  }
  publish();
  return autoApplicable(dir, cs) ? apply(dir, id, 'autonomy', cs.revision) : cs;
}

/**
 * Applies a change set. `revision` is the one that was approved: when the set was changed
 * since, nothing is applied (the user has not seen the new contents).
 */
export async function apply(dir: string, id: number, by: string, revision?: number): Promise<ChangeSet> {
  const k = csKey(dir, id);
  if (applying.has(k)) throw new Error(`change set #${id} is already being applied`);
  if (revising.has(k)) throw new Error(`change set #${id} is being changed by the AI right now; look at the new version first`);
  const run: ApplyRun = { cancelled: false, downloads: [] };
  applying.set(k, run);
  publish();
  try {
    return await applyNow(dir, id, by, run, revision);
  } finally {
    applying.delete(k);
    publish();
  }
}

async function applyNow(dir: string, id: number, by: string, run: ApplyRun, revision?: number): Promise<ChangeSet> {
  const rec = await get(dir, id);
  if (revision !== undefined && rec.revision !== revision)
    throw new Error(`change set #${id} was changed by the AI meanwhile; look at the new version and approve it again`);
  // Approved: no longer "waiting for the user" while it runs.
  requested.delete(csKey(dir, id));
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
  publish();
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
  const s = await instanceSession(dir);
  const cs = native.changeSetUpdateByHand(s.handle, id, mod) as ChangeSet;
  publish();
  return cs;
}

export async function reject(dir: string, id: number, by: string, note?: string): Promise<ChangeSet> {
  const s = await instanceSession(dir);
  const cs = native.changeSetReject(s.handle, id, by, note) as ChangeSet;
  decided(dir, cs);
  publish();
  return cs;
}

/**
 * Takes back an open change set of `actor`: it stays in the history but can no longer be
 * applied. Throws when it is being applied or was decided already.
 */
export async function withdraw(dir: string, id: number, actor: string, reason: string): Promise<ChangeSet> {
  const rec = await get(dir, id);
  if (rec.actor !== actor) throw new Error(`change set #${id} was made by ${rec.actor}; only your own can be withdrawn`);
  const s = await instanceSession(dir);
  // Checked after the last await: from here to the native call nothing else can start.
  const k = csKey(dir, id);
  if (applying.has(k)) throw new Error(`change set #${id} was approved and is being applied; it cannot be withdrawn any more`);
  if (revising.has(k)) throw new Error(`change set #${id} is being changed right now`);
  const cs = native.changeSetWithdraw(s.handle, id, actor, reason) as ChangeSet;
  decided(dir, cs);
  publish();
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
    publish();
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
  const s = await instanceSession(dir, profile);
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
        publish();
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
    publish();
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
  publish();
}

// ----- UI state ----------------------------------------------------------------------------

/** What the UI shows for an instance: open change sets, questions, autonomy. */
export async function state(dir: string): Promise<AiState> {
  const k = key(dir);
  const open = await list(dir, true, 100);
  return {
    seq: seq(),
    editSeq: editSeqOf(k),
    open,
    requested: open.filter((c) => requested.has(csKey(dir, c.id))).map((c) => c.id),
    applying: open
      .filter((c) => applying.has(csKey(dir, c.id)))
      .map((c) => ({ id: c.id, downloads: applying.get(csKey(dir, c.id))!.downloads })),
    questions: [...questions.values()].filter((q) => key(q.instanceDir) === k).map((q) => ({ ...q, resolve: undefined })),
    modsToPlace: modsToPlace(dir),
    autonomy: autonomy(dir),
    allowedRuns: allowedRuns(dir),
  };
}
