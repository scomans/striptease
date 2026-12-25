// Mods waiting for the AI CLI to sort them into the mod list (task place-new-mods).
//
// The app hands over the task without names; the CLI takes the names itself when it
// starts on it (MCP tool `take_mods_to_place`). Mods installed while it is still busy
// with something else therefore end up in one run. A list that is not empty means the
// task was handed over and not started yet. Only in memory: the CLI ends with the app.
import { instanceKey, publish } from '../events';

const waiting = new Map<string, Set<string>>();

/** The mods of the instance no run has taken yet. */
export const modsToPlace = (dir: string): string[] => [...(waiting.get(instanceKey(dir)) ?? [])];

/** Adds mods. Returns whether the task must be handed over (false: it already waits). */
export function queueModsToPlace(dir: string, names: string[]): boolean {
  if (!names.length) return false;
  const k = instanceKey(dir);
  const before = waiting.get(k);
  waiting.set(k, new Set([...(before ?? []), ...names]));
  publish();
  return !before;
}

/** Empties the list and returns what was in it. */
export function takeModsToPlace(dir: string): string[] {
  const names = modsToPlace(dir);
  if (waiting.delete(instanceKey(dir))) publish();
  return names;
}
