// Which tasks of the AI CLI may run at the same time (each has a terminal tab of its own).
// Tasks that only look run side by side; tasks that change the setup run one after another,
// so none plans with an order another one is about to change.

/** `idle`: finished, or waiting for the user in the terminal. */
export type TaskState = 'queued' | 'working' | 'idle';

export interface QueueItem {
  state(): TaskState;
  /** Proposes changes to the setup. */
  changes: boolean;
}

/** More at once mostly use up the user's limits. */
const MAX_WORKING = 3;

/** The queued tasks that may start now, given all tasks in the order they were asked for. */
export function startable<T extends QueueItem>(tasks: readonly T[]): T[] {
  const working = tasks.filter((t) => t.state() === 'working');
  let free = MAX_WORKING - working.length;
  let changing = working.some((t) => t.changes);
  const out: T[] = [];
  for (const t of tasks) {
    if (t.state() !== 'queued' || free <= 0 || (t.changes && changing)) continue;
    out.push(t);
    free--;
    changing ||= t.changes;
  }
  return out;
}
