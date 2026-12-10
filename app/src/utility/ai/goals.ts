// What the user wants from an instance's mod setup (style, focus, limits), in their own
// words. Stored in the instance (`.striptease/setup-goals.md`) so the AI reads it with
// the instance; it only guides suggestions and grants nothing.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { writeAtomic } from '../paths';

const MAX = 4000;
const file = (dir: string) => join(dir, '.striptease', 'setup-goals.md');

export function setupGoals(dir: string): string {
  try {
    return readFileSync(file(dir), 'utf8').trim();
  } catch {
    return '';
  }
}

export function setSetupGoals(dir: string, text: string): void {
  writeAtomic(file(dir), text.trim().slice(0, MAX) + '\n');
}
