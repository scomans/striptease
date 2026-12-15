// Finds an installed AI CLI. The app only starts it; it never installs, updates, logs in
// or configures the CLI itself (PLAN 4.6.8).
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

function executable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The first executable `name` (`name.exe` / `name.cmd` on Windows) on PATH or in
 * `extraDirs` (default install locations that may not be on PATH).
 */
export function findExecutable(name: string, extraDirs: string[]): string | null {
  const names = process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`] : [name];
  const dirs = [...(process.env.PATH ?? '').split(delimiter).filter(Boolean), ...extraDirs];
  for (const dir of dirs) {
    for (const n of names) {
      const p = join(dir, n);
      if (executable(p)) return p;
    }
  }
  return null;
}

/** A path for the user's shell (PowerShell on Windows, a POSIX shell or fish elsewhere). */
export function shellPath(path: string): string {
  // PowerShell needs the call operator for quoted paths.
  if (process.platform === 'win32') return `& "${path}"`;
  return /^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
}

/** One shell argument, without expansion of `$`, backticks and the like. */
export function shellArg(arg: string): string {
  if (process.platform === 'win32') return `'${arg.replaceAll("'", "''")}'`;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}
