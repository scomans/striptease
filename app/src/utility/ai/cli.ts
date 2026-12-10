// Finds an installed AI CLI (Claude Code). The app only starts it; it never installs,
// updates, logs in or configures the CLI itself (PLAN 4.6.8).
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import type { CliStatus } from '../../shared/backend-api';

export const CLAUDE_INSTALL_URL = 'https://docs.anthropic.com/en/docs/claude-code/setup';

function executable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findClaude(): CliStatus {
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
  const dirs = [
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
    // Default locations of the native installer and the npm-local install.
    join(homedir(), '.local', 'bin'),
    join(homedir(), '.claude', 'local'),
  ];
  for (const dir of dirs) {
    for (const name of names) {
      const p = join(dir, name);
      if (executable(p)) return { found: true, path: p, installUrl: CLAUDE_INSTALL_URL };
    }
  }
  return { found: false, path: null, installUrl: CLAUDE_INSTALL_URL };
}
