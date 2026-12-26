// Installer choices the AI suggests for updates that need them (the apply left them for
// the user). A suggestion only preselects options in the FOMOD wizard: the user still
// goes through it and installs. Stored per mod in `.striptease/fomod-suggestions.json`.
// Also the choices an installed mod was made with (`saveInstalled`): those go into the
// mod's installer record, which later updates and reinstalls reuse.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { FomodEvaluation, FomodSuggestion, FomodView, OpenResult, PendingChoice, ReconstructResult } from '../../shared/backend-api';
import * as changes from './changes';
import * as events from '../events';
import { native } from '../native';
import { writeAtomic } from '../paths';
import { edited, mcpSession } from '../sessions';

/** Longest option description handed to the AI (the rest is cut). */
const DESC_MAX = 600;

const file = (dir: string) => join(dir, '.striptease', 'fomod-suggestions.json');

function readAll(dir: string): Record<string, FomodSuggestion> {
  try {
    return JSON.parse(readFileSync(file(dir), 'utf8')) as Record<string, FomodSuggestion>;
  } catch {
    return {};
  }
}

/** The stored suggestions of an instance by mod name. */
export function suggestions(dir: string): Record<string, FomodSuggestion> {
  return readAll(dir);
}

/** The suggestion for a mod's archive, if one was made for exactly that file. */
export function suggestionFor(dir: string, mod: string, archive: string): FomodSuggestion | null {
  const s = readAll(dir)[mod];
  return s && s.file === archive ? s : null;
}

/** Updates that change sets left for installer choices (not installed by hand yet). */
export async function pending(dir: string): Promise<PendingChoice[]> {
  const sets = await changes.list(dir, false, 200);
  const stored = readAll(dir);
  const out: PendingChoice[] = [];
  for (const cs of sets) {
    for (const u of cs.result?.updates ?? []) {
      if (!u.needsChoices || !u.file) continue;
      out.push({ changeSet: cs.id, mod: u.mod, file: u.file, reason: u.needsChoices, suggested: stored[u.mod]?.file === u.file });
    }
  }
  return out;
}

/** Opens the installer of an archive, runs `f` and closes it again. */
async function withInstaller<T>(dir: string, mod: string, archive: string, f: (v: FomodView) => T | Promise<T>): Promise<T> {
  const s = await mcpSession(dir);
  const view = (await native.fomodOpen(s.handle, archive, mod)) as FomodView;
  try {
    return await f(view);
  } finally {
    native.fomodClose(view.id);
  }
}

/**
 * The installer of an update for the AI: steps, groups and options with descriptions,
 * the option types for this profile (required, recommended, not usable…), what the
 * installer selects by default and what was chosen last time.
 */
export async function installer(dir: string, mod: string, archive: string) {
  return withInstaller(dir, mod, archive, (v) => {
    const ev = native.fomodEvaluate(v.id, []) as FomodEvaluation;
    const prev = new Set((v.previous?.marks ?? []).filter((m) => m[3]).map(([s, g, p]) => `${s}:${g}:${p}`));
    const none = new Set((v.previous?.none ?? []).map(([s, g]) => `${s}:${g}`));
    return {
      mod,
      file: archive,
      module: v.module,
      version: v.version,
      description: v.description.slice(0, DESC_MAX),
      previousChoices: v.previous?.hasChoices ? { source: v.previous.source, sameInstaller: v.previous.sameInstaller } : null,
      steps: v.steps.map((st, si) => ({
        step: si,
        name: st.name,
        shownByDefault: ev.steps[si]?.visible ?? false,
        groups: st.groups.map((g, gi) => ({
          group: gi,
          name: g.name,
          kind: g.kind,
          choseNoneLastTime: none.has(`${si}:${gi}`) || undefined,
          options: g.plugins.map((p, pi) => ({
            name: p.name,
            description: p.description.length > DESC_MAX ? p.description.slice(0, DESC_MAX) + '…' : p.description,
            type: ev.steps[si]?.groups[gi]?.types[pi] ?? 'Optional',
            default: !!ev.steps[si]?.groups[gi]?.selected.includes(pi),
            chosenLastTime: prev.has(`${si}:${gi}:${pi}`),
          })),
        })),
      })),
    };
  });
}

export interface PickInput {
  step: number;
  group: number;
  options: { name: string; reason?: string }[];
  /** Why the other options of the group were not picked. */
  notChosen?: { name: string; reason: string }[];
}

/** Picks by option name as choices of the installer, and what it makes of them. Throws on unknown names. */
function resolvePicks(v: FomodView, picks: PickInput[]) {
  const problems: string[] = [];
  const notes: Record<string, string> = {};
  const choices = picks.flatMap((p) => {
    const g = v.steps[p.step]?.groups[p.group];
    if (!g) {
      problems.push(`step ${p.step} has no group ${p.group}`);
      return [];
    }
    const plugins: number[] = [];
    for (const o of p.options) {
      const i = g.plugins.findIndex((x) => x.name === o.name);
      if (i < 0) {
        problems.push(`"${g.name}" has no option "${o.name}"`);
        continue;
      }
      plugins.push(i);
      if (o.reason) notes[`${p.step}:${p.group}:${i}`] = o.reason;
    }
    for (const o of p.notChosen ?? []) {
      const i = g.plugins.findIndex((x) => x.name === o.name);
      if (i < 0) problems.push(`"${g.name}" has no option "${o.name}"`);
      else if (plugins.includes(i)) problems.push(`"${g.name}": "${o.name}" is both chosen and not chosen`);
      else notes[`${p.step}:${p.group}:${i}`] = o.reason;
    }
    return [{ step: p.step, group: p.group, plugins: plugins.sort((a, b) => a - b) }];
  });
  if (problems.length) throw new Error(`nothing stored: ${problems.join('; ')}`);
  const ev = native.fomodEvaluate(v.id, choices) as FomodEvaluation;
  // What the installer did not take as given (hidden steps, rules of the group).
  const warnings: string[] = [];
  for (const c of choices) {
    const s = ev.steps[c.step];
    const name = `${v.steps[c.step]?.name} / ${v.steps[c.step]?.groups[c.group]?.name}`;
    if (!s?.visible) warnings.push(`step "${v.steps[c.step]?.name}" is not shown with these choices`);
    else if (JSON.stringify(s.groups[c.group]?.selected) !== JSON.stringify(c.plugins))
      warnings.push(`"${name}": the installer selects ${JSON.stringify(s.groups[c.group]?.selected)} instead`);
  }
  return { choices, notes, ev, warnings };
}

/** Options the user can see and decide on that have no reason yet, as "step / group / option". */
function withoutReason(v: FomodView, ev: FomodEvaluation, notes: Record<string, string>): string[] {
  return v.steps.flatMap((st, si) => {
    if (!ev.steps[si]?.visible) return [];
    return st.groups.flatMap((g, gi) => {
      if (g.kind === 'SelectAll') return [];
      const explained = new Set(g.plugins.filter((_, pi) => notes[`${si}:${gi}:${pi}`]).map((p) => p.name));
      return g.plugins
        .filter((p, pi) => ev.steps[si]?.groups[gi]?.types[pi] !== 'Required' && !explained.has(p.name))
        .map((p) => `${st.name} / ${g.name} / ${p.name}`);
    });
  });
}

/**
 * Stores the AI's choices for an update's installer after checking them against it.
 * Returns what the installer makes of them (steps shown, files, problems) and the
 * options that still lack a reason.
 */
export async function suggest(dir: string, mod: string, archive: string, picks: PickInput[], summary: string) {
  return withInstaller(dir, mod, archive, (v) => {
    const { choices, notes, ev, warnings } = resolvePicks(v, picks);
    const all = readAll(dir);
    all[mod] = { file: archive, choices, notes, summary, at: Date.now() };
    writeAtomic(file(dir), JSON.stringify(all, null, 2) + '\n');
    events.notifyUi();
    return {
      stored: true,
      files: ev.files,
      missingSources: ev.missing,
      requirementsMet: ev.dependenciesMet,
      warnings,
      withoutReason: withoutReason(v, ev, notes),
    };
  });
}

/** Choices worked out by the AI: the archive whose installer names them, and the options. */
export interface InstalledPicks {
  file: string;
  choices: PickInput[];
}

/**
 * Records the choices an installed mod was made with; nothing is installed. Without
 * `picks` they are reconstructed from the mod's download and its files. Choices the user
 * made in an installer are kept unless `force`.
 */
export async function saveInstalled(s: OpenResult, index: number, mod: string, picks: InstalledPicks | undefined, force: boolean) {
  const saved = async (r: ReconstructResult): Promise<ReconstructResult> => {
    if (r.status !== 'saved') return r;
    edited(s.handle, null);
    events.markEdited(s.instanceDir);
    return r;
  };
  if (!picks) {
    const [r] = (await native.fomodReconstruct(s.handle, [index], force)) as ReconstructResult[];
    if (!r) throw new Error(`"${mod}" is not an installed mod`);
    return saved(r);
  }
  return withInstaller(s.instanceDir, mod, picks.file, async (v) => {
    const { choices, warnings } = resolvePicks(v, picks.choices);
    // A record must say what is installed, so what the installer would change is refused.
    if (warnings.length) throw new Error(`nothing stored: ${warnings.join('; ')}`);
    return saved((await native.fomodSaveChoices(v.id, mod, choices, force)) as ReconstructResult);
  });
}
