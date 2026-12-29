// Overwrite rules the AI suggests for the files in the overwrite folder. A suggestion
// changes nothing: the user adds it to the rules on the Overwrite page or dismisses it.
// Stored in `.striptease/overwrite-suggestions.json`.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { OpenResult, OverwriteCoverage, OverwriteRule, OverwriteRules, OverwriteSuggestions } from '../../shared/backend-api';
import * as events from '../events';
import { native } from '../native';
import { writeAtomic } from '../paths';

/** Most groups `files` returns. */
const GROUPS_MAX = 100;

const storeFile = (dir: string) => join(dir, '.striptease', 'overwrite-suggestions.json');

export function suggestions(dir: string): OverwriteSuggestions {
  try {
    return JSON.parse(readFileSync(storeFile(dir), 'utf8')) as OverwriteSuggestions;
  } catch {
    return { summary: '', rules: [] };
  }
}

function store(dir: string, value: OverwriteSuggestions): void {
  writeAtomic(storeFile(dir), JSON.stringify(value, null, 2) + '\n');
  events.notifyUi();
}

/** Forgets the suggestions with these patterns. */
export function drop(dir: string, patterns: string[]): void {
  const all = suggestions(dir);
  const rules = all.rules.filter((r) => !patterns.includes(r.pattern));
  if (rules.length !== all.rules.length) store(dir, { ...all, rules });
}

const plan = (handle: number, rules: OverwriteRule[]) => native.overwritePlan(handle, rules) as { path: string; rule: number | null }[];

export function coverage(handle: number, rules: OverwriteRule[]): OverwriteCoverage {
  const counts = rules.map(() => 0);
  let uncovered = 0;
  for (const { rule } of plan(handle, rules)) {
    if (rule === null) uncovered++;
    else counts[rule]!++;
  }
  return { counts, uncovered };
}

/** The files of the overwrite folder for the AI: summed up by folder and extension, and one page of paths. */
export function files(handle: number, query: { includeCovered: boolean; text?: string; offset: number; limit: number }) {
  const { rules } = native.overwriteRules(handle) as OverwriteRules;
  const text = query.text?.toLowerCase() ?? '';
  const found = plan(handle, rules).filter((f) => (query.includeCovered || f.rule === null) && f.path.toLowerCase().includes(text));
  const groups = new Map<string, number>();
  for (const { path } of found) {
    const parts = path.split('/');
    const name = parts.pop()!;
    const key = [...parts.slice(0, 2), parts.length > 2 ? `**/*${extension(name)}` : `*${extension(name)}`].join('/');
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  return {
    rules,
    total: found.length,
    groups: [...groups]
      .sort((a, b) => b[1] - a[1])
      .slice(0, GROUPS_MAX)
      .map(([pattern, count]) => ({ pattern, files: count })),
    offset: query.offset,
    files: found.slice(query.offset, query.offset + query.limit).map((f) => ({ path: f.path, rule: f.rule ?? undefined })),
  };
}

function extension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

/** Stores the AI's rules after checking that each takes files the rules before it leave. */
export function suggest(s: OpenResult, value: OverwriteSuggestions) {
  const saved = (native.overwriteRules(s.handle) as OverwriteRules).rules;
  const { counts, uncovered } = coverage(s.handle, [...saved, ...value.rules.map((r) => ({ ...r, enabled: true }))]);
  const taken = counts.slice(saved.length);
  const problems = value.rules.flatMap((r, i) => {
    if (r.action === 'move' && !r.target) return [`"${r.pattern}" has no target mod`];
    return taken[i] ? [] : [`"${r.pattern}" takes no file (none matches, or rules before it take them all)`];
  });
  if (problems.length) throw new Error(`nothing stored: ${problems.join('; ')}`);
  const installed = new Set(native.modNames(s.handle).map((n) => n.toLowerCase()));
  const targets = value.rules.filter((r) => r.action === 'move').map((r) => r.target);
  store(s.instanceDir, value);
  return {
    stored: true,
    files: taken,
    newMods: [...new Set(targets)].filter((t) => !installed.has(t.toLowerCase())),
    filesWithoutRule: uncovered,
  };
}
