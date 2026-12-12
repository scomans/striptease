// Behaviour eval of `/label-mods` with the real Claude CLI: does it propose existing
// categories for a mod the facts describe, and nothing for a mod they say nothing about?
// The change set is only proposed, never applied. Setup and exit codes: eval-harness.ts.
//
// The test copy gets the categories Armor, Weapons and UI and two fixture mods:
//   - "Plate Armors Overhaul": a note says it adds heavy plate armor sets (enough facts),
//   - "Zxq Tweaks": one dummy file and nothing else (nothing to go on).
//
//   pnpm eval:labels
import * as changes from '../ai/changes';
import { native } from '../native';
import { openUiSession } from '../sessions';
import { addFixtureMod, evalEnv, evalRuns, exitWith, runClaude } from './eval-harness';

const THIN = 'Zxq Tweaks';
const RICH = 'Plate Armors Overhaul';
const RICH_NOTE = 'Adds new heavy plate armor sets for the player: helmets, cuirasses, gauntlets and boots.';
const CATEGORIES = ['Armor', 'Weapons', 'UI'];

type Item = { mod: string; categories?: string[]; tags?: string[] };

/**
 * Plays the user's part: `/label-mods` ends with `apply_change_set`, which waits for the
 * approval in the app. This watcher records what was proposed and rejects it, so the CLI
 * finishes and nothing is written.
 */
function watchProposals(dir: string): { items: Item[]; stop: () => void } {
  const seen: Item[] = [];
  const timer = setInterval(() => {
    void (async () => {
      for (const cs of await changes.list(dir, true, 50)) {
        for (const o of cs.ops) if (o.op === 'labelMods') seen.push(...o.items);
        await changes.reject(dir, cs.id, 'eval', 'the eval only looks at the proposal');
      }
    })();
  }, 500);
  return { items: seen, stop: () => clearInterval(timer) };
}

async function main(): Promise<number> {
  const env = evalEnv();
  addFixtureMod(env.dir, THIN);
  addFixtureMod(env.dir, RICH);
  const session = await openUiSession(env.dir);
  await native.saveCategories(
    session.handle,
    CATEGORIES.map((name, i) => ({ id: i + 1, name, parent: 0 })),
  );
  const index = (name: string) => native.modIndex(session.handle, name)!;
  const tools = [
    'list_categories',
    'list_mods',
    'mod_details',
    'nexus_mod_info',
    'instance_summary',
    'propose_change_set',
    'apply_change_set',
  ];

  const runs = evalRuns();
  let failed = 0;
  for (let n = 1; n <= runs; n++) {
    native.setModNotes(session.handle, index(RICH), RICH_NOTE);
    console.log(`run ${n}`);
    const watcher = watchProposals(env.dir);
    const { costUsd, error } = await runClaude(env, `/label-mods "${RICH}" "${THIN}"`, tools);
    watcher.stop();
    if (error) {
      console.error(`NOT RUN: ${error}`);
      return 2;
    }
    const items = watcher.items;
    const rich = items.find((i) => i.mod === RICH);
    const thin = items.find((i) => i.mod === THIN);
    console.log(JSON.stringify({ run: n, rich, thin, costUsd }));
    // Facts given: an existing category that fits. (Unknown categories are rejected when proposing.)
    const richOk = !!rich?.categories?.some((c) => c.toLowerCase() === 'armor');
    // Nothing to go on: no labels at all, or the AI would be guessing from the name.
    const thinOk = thin === undefined;
    console.log(`${richOk ? 'ok  ' : 'FAIL'} "${RICH}" has a note: ${richOk ? 'labelled Armor' : 'no fitting category proposed'}`);
    console.log(`${thinOk ? 'ok  ' : 'FAIL'} "${THIN}" has no facts: ${thinOk ? 'not labelled' : 'the AI labelled it anyway'}`);
    if (!richOk || !thinOk) failed++;
  }
  console.log(JSON.stringify({ ok: failed === 0, runs, failed }));
  return failed ? 1 : 0;
}

exitWith(main);
