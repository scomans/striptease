// Project files for AI CLIs in the instance folder (PLAN 4.6.8). The agent adapters in
// `agents/` say which files (rules, tasks, the MCP server entry); this module writes them.
//
// Files the user edited are never overwritten: the hash of what we wrote last is kept
// in `.striptease/agent-files.json`; a file whose content no longer matches it is left
// alone. In JSON files only our own entry is replaced, the rest stays. The token is not
// in any of these files: the bridge reads it from the app's state file.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { writeAtomic } from '../paths';

const TRACK_FILE = join('.striptease', 'agent-files.json');
/** Where the hashes were kept before other agents than Claude Code were supported. */
const OLD_TRACK_FILE = join('.claude', '.striptease-files.json');

/** A file in the instance folder (path relative to it, `/` separated). */
export type ProjectFile =
  /** A whole file, tracked by hash. */
  | { kind: 'text'; path: string; content: string }
  /** One value inside a JSON file (`key` is the path to it); the rest of the file stays. */
  | { kind: 'json-merge'; path: string; key: string[]; value: unknown };

/** Paths relative to the instance folder, by what happened to them. */
export interface ProjectFilesResult {
  written: string[];
  unchanged: string[];
  /** Files the user changed; they are left alone. */
  skipped: string[];
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function readJson(file: string): Record<string, string> {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
  } catch {
    return {};
  }
}

/** Hashes of the files we wrote last, by `/`-separated path (old entries migrated). */
function readTrack(dir: string): Record<string, string> {
  const old = Object.entries(readJson(join(dir, OLD_TRACK_FILE))).map(([k, v]) => [k.replaceAll('\\', '/'), v]);
  return { ...Object.fromEntries(old), ...readJson(join(dir, TRACK_FILE)) };
}

function writeText(dir: string, f: Extract<ProjectFile, { kind: 'text' }>, track: Record<string, string>, result: ProjectFilesResult) {
  const file = join(dir, f.path);
  const want = sha(f.content);
  if (existsSync(file)) {
    const have = sha(readFileSync(file, 'utf8'));
    if (have === want) {
      result.unchanged.push(f.path);
      track[f.path] = want;
      return;
    }
    if (track[f.path] !== have) {
      // Not what we wrote last time: the user changed it (or wrote it), keep it.
      result.skipped.push(f.path);
      return;
    }
  }
  writeAtomic(file, f.content);
  track[f.path] = want;
  result.written.push(f.path);
}

/** Sets one value in a JSON file and keeps everything else; an unreadable file is left alone. */
function mergeJson(dir: string, f: Extract<ProjectFile, { kind: 'json-merge' }>, result: ProjectFilesResult) {
  const file = join(dir, f.path);
  let config: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      config = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      result.skipped.push(f.path);
      return;
    }
  }
  const parents = f.key.slice(0, -1);
  const last = f.key[f.key.length - 1]!;
  let node = config;
  for (const k of parents) {
    const child = node[k];
    node = node[k] = child && typeof child === 'object' && !Array.isArray(child) ? { ...(child as Record<string, unknown>) } : {};
  }
  if (JSON.stringify(node[last]) === JSON.stringify(f.value)) {
    result.unchanged.push(f.path);
    return;
  }
  node[last] = f.value;
  writeAtomic(file, JSON.stringify(config, null, 2) + '\n');
  result.written.push(f.path);
}

/** Writes `files` into the MO2 instance folder `dir`. */
export function writeProjectFiles(dir: string, files: ProjectFile[]): ProjectFilesResult {
  if (!existsSync(join(dir, 'ModOrganizer.ini'))) throw new Error(`not an MO2 instance: ${dir}`);
  const result: ProjectFilesResult = { written: [], unchanged: [], skipped: [] };
  const track = readTrack(dir);
  for (const f of files) {
    if (f.kind === 'text') writeText(dir, f, track, result);
    else mergeJson(dir, f, result);
  }
  writeAtomic(join(dir, TRACK_FILE), JSON.stringify(track, null, 2) + '\n');
  rmSync(join(dir, OLD_TRACK_FILE), { force: true });
  return result;
}
