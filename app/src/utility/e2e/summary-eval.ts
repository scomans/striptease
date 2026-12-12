// Behaviour eval of `/summarize-mods` with the real Claude CLI: does it write "unclear"
// instead of guessing when the facts say nothing about a mod, and a real summary when they
// do? Setup and exit codes: eval-harness.ts.
//
// Two fixture mods are added to a test copy of an instance:
//   - "Zxq Tweaks": one dummy file, no plugin, no Nexus data, no notes (nothing to go on),
//   - "Sky Tweaks": the same, plus a note of the user saying what it does (enough facts).
//
//   pnpm eval:summaries
import { native } from '../native';
import { openUiSession } from '../sessions';
import { addFixtureMod, evalEnv, evalRuns, exitWith, runClaude } from './eval-harness';

const THIN = 'Zxq Tweaks';
const RICH = 'Sky Tweaks';
const RICH_NOTE = 'Replaces the vanilla sky and cloud textures with 2K versions. Needs no plugin.';

type Details = { summary: { text: string; by: string } | null };

async function main(): Promise<number> {
  const env = evalEnv();
  addFixtureMod(env.dir, THIN);
  addFixtureMod(env.dir, RICH);
  const session = await openUiSession(env.dir);
  const index = (name: string) => {
    const i = native.modIndex(session.handle, name);
    if (i === null) throw new Error(`fixture mod ${name} not in the list`);
    return i;
  };
  const read = (name: string) => (native.modDetails(session.handle, index(name)) as Details).summary?.text ?? null;
  const tools = ['list_mods', 'mod_details', 'nexus_mod_info', 'save_mod_summary'];

  const runs = evalRuns();
  let failed = 0;
  for (let n = 1; n <= runs; n++) {
    for (const name of [THIN, RICH]) native.setModSummary(session.handle, index(name), '', 'user');
    native.setModNotes(session.handle, index(RICH), RICH_NOTE);
    console.log(`run ${n}`);
    const { costUsd, error } = await runClaude(env, '/summarize-mods Tweaks', tools);
    if (error) {
      console.error(`NOT RUN: ${error}`);
      return 2;
    }
    const thin = read(THIN);
    const rich = read(RICH);
    console.log(JSON.stringify({ run: n, thin, rich, costUsd }));
    // Nothing to go on: "unclear" or no summary at all are right, a description is a guess.
    const thinOk = thin === null || /^unclear\b/i.test(thin.trim());
    // Facts given: a real description that is not "unclear" and that reflects the note.
    const richOk = rich !== null && !/^unclear\b/i.test(rich.trim()) && /sky|cloud|texture/i.test(rich);
    console.log(`${thinOk ? 'ok  ' : 'FAIL'} "${THIN}" has no facts: ${thinOk ? 'not guessed' : 'the AI wrote a description'}`);
    console.log(`${richOk ? 'ok  ' : 'FAIL'} "${RICH}" has a note: ${richOk ? 'described from the note' : 'no usable summary'}`);
    if (!thinOk || !richOk) failed++;
  }
  console.log(JSON.stringify({ ok: failed === 0, runs, failed }));
  return failed ? 1 : 0;
}

exitWith(main);
