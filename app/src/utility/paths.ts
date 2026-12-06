// Well-known locations used by the utility process.
import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const exe = process.platform === 'win32' ? '.exe' : '';

/** App configuration folder (the main process passes it; same default as main/store.ts). */
export function configDir(): string {
  if (process.env.STRIPTEASE_CONFIG_DIR) return process.env.STRIPTEASE_CONFIG_DIR;
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'striptease');
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'striptease');
}

/** Per-user state: `$XDG_STATE_HOME/striptease` or `%LOCALAPPDATA%\striptease`. */
export function stateDir(): string {
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'striptease');
  return join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'striptease');
}

/** Where the MCP server publishes its URL and token for `striptease-mcp`. */
export function mcpStateFile(): string {
  return process.env.STRIPTEASE_MCP_STATE ?? join(stateDir(), 'mcp.json');
}

/** Helper binaries built next to the addon (`app/native/bin`, see build-native.mjs). */
export function bundledBin(name: string): string {
  return join(__dirname, '..', 'native', 'bin', name + exe);
}

/**
 * Stable location for helper binaries that other programs reference (the AI CLI's
 * `.mcp.json`, Steam launch options): app updates and AppImage mounts change the bundle
 * path, this one stays.
 */
export function installedBin(name: string): string {
  const base =
    process.platform === 'win32'
      ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'striptease', 'bin')
      : join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'striptease', 'bin');
  return join(base, name + exe);
}

/** Copies a bundled helper to its stable location if missing or different. Returns its path. */
export function installHelper(name: string): string | null {
  const src = bundledBin(name);
  const dst = installedBin(name);
  if (!existsSync(src)) return existsSync(dst) ? dst : null;
  const a = statSync(src);
  const b = existsSync(dst) ? statSync(dst) : null;
  if (!b || a.size !== b.size || a.mtimeMs > b.mtimeMs) {
    mkdirSync(dirname(dst), { recursive: true });
    const tmp = `${dst}.${process.pid}.tmp`;
    copyFileSync(src, tmp);
    if (process.platform !== 'win32') chmodSync(tmp, 0o755);
    renameSync(tmp, dst);
  }
  return dst;
}

/** Writes a file atomically; `mode` applies on Unix. */
export function writeAtomic(file: string, data: string | Uint8Array, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, data, mode === undefined ? undefined : { mode });
  if (mode !== undefined && process.platform !== 'win32') chmodSync(tmp, mode);
  renameSync(tmp, file);
}
