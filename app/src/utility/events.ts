// The event feed of the utility process: the UI long-polls it (`waitEvents`) to learn that
// AI state changed (suggestions, questions, change sets) or that files of an instance were
// edited here (apply, undo, launched programs) and its rows must reload.
import { resolve } from 'node:path';

/** Instances are compared by their resolved folder (case-insensitive on Windows). */
export const instanceKey = (dir: string) => (process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir));

let counter = 1;
const waiters = new Set<() => void>();
/** Edits made here (apply, undo, restore) per instance: the UI reloads its rows. */
const edits = new Map<string, number>();

/** The number of the latest event. */
export const seq = () => counter;

/** The event number of the latest edit of the instance (0: none yet). */
export const editSeqOf = (key: string) => edits.get(key) ?? 0;

export function publish(): void {
  counter++;
  for (const w of waiters) w();
  waiters.clear();
}

/** Tells the UI to reload its AI state (suggestions and other side data changed). */
export function notifyUi(): void {
  publish();
}

export function markEdited(dir: string): void {
  edits.set(instanceKey(dir), counter + 1);
  publish();
}

/** Resolves once something changed after `since` (or after `timeoutMs`). */
export function waitEvents(since: number, timeoutMs: number): Promise<number> {
  if (counter > since) return Promise.resolve(counter);
  return new Promise((done) => {
    const finish = () => {
      clearTimeout(timer);
      waiters.delete(finish);
      done(counter);
    };
    const timer = setTimeout(finish, Math.min(Math.max(timeoutMs, 0), 60_000));
    waiters.add(finish);
  });
}
