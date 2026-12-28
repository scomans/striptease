// Runs the user always allows: `run_tool` and `launch_game` start them without asking.
//
// - A permission covers exactly one run: tool, action, all parameters, the program file
//   and the profile. Anything else asks again.
// - Only the user's answer to the question before a run creates one. They are stored in the
//   app's configuration folder, out of reach of the AI CLI, like the autonomy setting.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type { AllowedRun, ToolRunRequest } from '../../shared/backend-api';
import { instanceKey, publish } from '../events';
import { readAiSettings, updateAiSettings } from './settings';

/** The parts of a run that must be the same. */
function scope({ tool, action, params, binary }: ToolRunRequest, profile: string) {
  // As stored: JSON has no `undefined`.
  return { tool, action, params: JSON.parse(JSON.stringify(params)) as Record<string, unknown>, binary: binary ?? null, profile };
}

export function allowedRuns(dir: string): AllowedRun[] {
  return readAiSettings().allowedRuns?.[instanceKey(dir)] ?? [];
}

export function isAllowed(dir: string, profile: string, request: ToolRunRequest): boolean {
  const wanted = scope(request, profile);
  return allowedRuns(dir).some((r) => isDeepStrictEqual(r.scope, wanted));
}

/** `title` names the run in the list where the user can take the permission back. */
export function allowAlways(dir: string, profile: string, request: ToolRunRequest, title: string): void {
  if (isAllowed(dir, profile, request)) return;
  const run: AllowedRun = { id: randomUUID(), title, scope: scope(request, profile) };
  updateAiSettings((s) => ((s.allowedRuns ??= {})[instanceKey(dir)] = [...allowedRuns(dir), run]));
  publish();
}

export function askAgain(dir: string, id: string): void {
  updateAiSettings((s) => ((s.allowedRuns ??= {})[instanceKey(dir)] = allowedRuns(dir).filter((r) => r.id !== id)));
  publish();
}
