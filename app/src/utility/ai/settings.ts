// Global AI settings in `ai.json` of the config folder: the selected AI CLI, and per
// instance the autonomy and the tool runs that are always allowed.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { AgentId, AllowedRun, Autonomy } from '../../shared/backend-api';
import { configDir, writeAtomic } from '../paths';

export interface AiSettings {
  /** Unset: Claude Code. */
  agent?: AgentId;
  /** By instance key. */
  instances: Record<string, Autonomy>;
  /** By instance key (see allowed-runs.ts). */
  allowedRuns?: Record<string, AllowedRun[]>;
}

const settingsFile = () => join(configDir(), 'ai.json');

export function readAiSettings(): AiSettings {
  try {
    const v = JSON.parse(readFileSync(settingsFile(), 'utf8')) as Partial<AiSettings>;
    return { ...v, instances: v.instances ?? {} };
  } catch {
    return { instances: {} };
  }
}

export function updateAiSettings(change: (s: AiSettings) => void): void {
  const s = readAiSettings();
  change(s);
  writeAtomic(settingsFile(), JSON.stringify(s, null, 2) + '\n');
}
