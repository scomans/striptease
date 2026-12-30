// Nexus Mods in the utility process (PLAN Phase 6): setting up the native client, NXM
// links from the browser, and fetching update archives before a change set installs them.
//
// The API key lives in the OS keyring and never passes through JavaScript except once,
// from the settings dialog to `nexusSetKey`.
import type { ChangeSet, QueueItem } from '../shared/backend-api';
import { native } from './native';
import { configDir } from './paths';
import { currentUiSession, onUiSession } from './sessions';

/** The command line that opens this app with a link (set by the main process). */
export function nxmCommand(): string[] {
  try {
    const v = JSON.parse(process.env.STRIPTEASE_NXM_COMMAND ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function initNexus(): void {
  try {
    native.nexusInit({
      configDir: configDir(),
      customConfig: process.env.STRIPTEASE_CUSTOM_CONFIG === '1',
      // Tests point this at a local mock server (plain HTTP only to loopback addresses).
      baseUrl: process.env.STRIPTEASE_NEXUS_API_BASE || undefined,
      memoryKeystore: process.env.STRIPTEASE_NEXUS_MEMORY_KEY === '1',
    });
  } catch (e) {
    console.error('setting up Nexus failed:', e);
  }
}

// ----- NXM links ---------------------------------------------------------------------------

export interface NxmEvent {
  url: string;
  at: number;
  id?: number;
  error?: string;
  /** The link of a collection: the UI shows what is in it before anything happens. */
  collection?: boolean;
}

const pending: string[] = [];
const events: NxmEvent[] = [];

function handle(url: string, session: number): void {
  const ev: NxmEvent = { url, at: Date.now() };
  try {
    if (/^nxm:\/\/[^/]+\/collections\//i.test(url)) ev.collection = true;
    else ev.id = (native.nxmHandle(session, url) as { id: number }).id;
  } catch (e) {
    ev.error = e instanceof Error ? e.message : String(e);
  }
  events.push(ev);
  if (events.length > 20) events.shift();
}

/** A link from the browser (forwarded by the main process). Waits for an open instance. */
export function nxmLink(url: string): void {
  const s = currentUiSession();
  if (s === undefined) pending.push(url);
  else handle(url, s);
}

onUiSession((h) => {
  for (const url of pending.splice(0)) handle(url, h);
});

/**
 * Rewrites our own handler entry when it holds another command line (the app folder
 * moved, or an older build registered a broken one). Another program's handler is left
 * alone. Linux only: on Windows the handler is a command line we cannot tell apart.
 */
export function refreshNxmHandler(): void {
  if (process.platform === 'win32') return;
  const command = nxmCommand();
  if (!command.length) return;
  try {
    const st = native.nxmStatus(command) as { current?: string | null; isOurs: boolean };
    if (st.current === 'striptease-nxm.desktop' && !st.isOurs) native.nxmRegister(command);
  } catch (e) {
    console.error('refreshing the nxm handler failed:', e);
  }
}

/** Recent link results (the UI shows errors such as expired links). */
export function nxmEvents(since: number): NxmEvent[] {
  return events.filter((e) => e.at > since);
}

// ----- updates in change sets --------------------------------------------------------------

/** How long the update downloads may take (paused time not counted) before applying gives up. */
const UPDATE_WAIT_MS = 30 * 60_000;
const POLL_MS = 400;

/** Download states the apply stops waiting for. */
const SETTLED = new Set<QueueItem['status']>(['done', 'failed', 'cancelled', 'waitingForNxm']);

/**
 * Downloads the archives a change set's `updateMod` operations need (they install from
 * the downloads folder). Throws with the reason when a file cannot be fetched: free
 * accounts need a click on "Mod Manager Download" for each file.
 *
 * A change set of only updates goes on without the files that failed (the others are
 * still installed; the result names the reason per mod, see the returned map). A change
 * set with other operations, or one where no update could be fetched, throws instead.
 *
 * Waits by polling the queue: a blocking wait per file would take a thread of the
 * small libuv pool each and stall every other backend call (the AI's included).
 * `run.cancelled` stops waiting; paused files are waited for without a time limit.
 */
export async function fetchUpdates(
  handle: number,
  cs: ChangeSet,
  run: { cancelled: boolean; downloads: number[] },
): Promise<Map<string, string>> {
  const failed = new Map<string, string>();
  const missing = (cs.preview?.updates ?? []).filter((u) => !u.downloaded);
  if (!missing.length) return failed;
  const ids = missing.map((u) => native.downloadAdd(handle, u.modId, u.fileId, 'update'));
  run.downloads.push(...ids);
  let items = new Map<number, QueueItem>();
  let budget = UPDATE_WAIT_MS;
  for (;;) {
    items = new Map((native.downloadQueue() as { items: QueueItem[] }).items.map((q) => [q.id, q]));
    if (run.cancelled) return failed;
    const open = ids.map((id) => items.get(id)).filter((q) => q && !SETTLED.has(q.status));
    if (!open.length || budget <= 0) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
    if (!open.every((q) => q!.status === 'paused')) budget -= POLL_MS;
  }
  const problems: string[] = [];
  ids.forEach((id, i) => {
    const item = items.get(id);
    const u = missing[i]!;
    if (item?.status === 'done') return;
    const why =
      item?.status === 'waitingForNxm'
        ? `needs Nexus Premium, or click "Mod Manager Download" on ${item.pageUrl} and apply again`
        : item && !SETTLED.has(item.status)
          ? 'the download took too long'
          : `download failed: ${item?.error ?? item?.status ?? 'download not found'}`;
    failed.set(u.mod, why);
    problems.push(`${u.mod}: ${why}`);
  });
  const onlyUpdates = cs.ops.every((o) => o.op === 'updateMod');
  const updates = cs.ops.filter((o) => o.op === 'updateMod').length;
  if (problems.length && (!onlyUpdates || failed.size >= updates)) throw new Error(`update downloads are missing:\n${problems.join('\n')}`);
  return failed;
}
