// End-to-end test of the change-set flow over MCP (Phase 3), with the official SDK client:
// propose a change set, ask to apply it, approve it as the UI would, check the files, undo.
// Also: reject with a note, auto-apply under the autonomy setting, ask_user, validation
// errors and the MO2 Improved snapshot import.
//
// Only runs against a test copy of an instance (a folder with a STRIPTEASE_TEST_COPY
// marker) and with STRIPTEASE_CONFIG_DIR set, so neither the real instance nor the real
// app configuration is touched.
//
//   STRIPTEASE_CONFIG_DIR=/tmp/cfg STRIPTEASE_TEST_INSTANCE=/tmp/inst pnpm test:mcp
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import type { BackupInfo, ChangeSet } from '../../shared/backend-api';
import * as changes from '../ai/changes';
import { startMcpServer } from '../ai/mcp';
import { queueModsToPlace } from '../ai/place-queue';
import { native } from '../native';
import { openUiSession } from '../sessions';

const dir = process.env.STRIPTEASE_TEST_INSTANCE ?? '';
if (!dir || !existsSync(join(dir, 'STRIPTEASE_TEST_COPY'))) {
  console.error('STRIPTEASE_TEST_INSTANCE must point to a test copy (with a STRIPTEASE_TEST_COPY file)');
  process.exit(2);
}
if (!process.env.STRIPTEASE_CONFIG_DIR) {
  console.error('set STRIPTEASE_CONFIG_DIR to a test folder');
  process.exit(2);
}

const report: Record<string, unknown> = { instance: dir };
const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
function check(name: string, ok: boolean, detail?: unknown) {
  checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ' ' + JSON.stringify(detail)}`);
}

type Entry = { name: string; state: string };
function modlist(profileDir: string): Entry[] {
  return readFileSync(join(profileDir, 'modlist.txt'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => /^[+\-*]/.test(l))
    .map((l) => ({ state: l[0]!, name: l.slice(1) }));
}
function activePlugins(profileDir: string): string[] {
  return readFileSync(join(profileDir, 'plugins.txt'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.startsWith('*'))
    .map((l) => l.slice(1));
}
const indexOf = (l: Entry[], name: string) => l.findIndex((e) => e.name === name);

async function main() {
  const ui = await openUiSession(dir);
  const profileDir = join(dir, 'profiles', ui.profile);
  report['profile'] = ui.profile;

  const info = await startMcpServer(0);
  const client = new Client({ name: 'striptease-e2e', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(info.url), {
      requestInit: { headers: { authorization: `Bearer ${info.token}`, 'x-striptease-instance': dir } },
    }),
  );
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
    const text = r.content.map((c) => c.text).join('\n');
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // error texts are plain
    }
    return { isError: !!r.isError, text, json: json as Record<string, unknown> };
  };
  /** Waits until the AI's apply request shows up in the UI state, then decides like the UI. */
  const decideWhenRequested = async (id: number, decide: () => Promise<unknown>) => {
    for (let i = 0; i < 200; i++) {
      const st = await changes.state(dir);
      if (st.requested.includes(id)) {
        await decide();
        return true;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };

  const tools = (await client.listTools()).tools.map((t) => t.name);
  const wanted = [
    'propose_change_set',
    'propose_mod_order',
    'propose_loot_rules',
    'revise_change_set',
    'withdraw_change_set',
    'apply_change_set',
    'get_change_set',
    'list_change_sets',
    'loot_rules',
    'ask_user',
    'list_backups',
    'save_mod_summary',
    'take_mods_to_place',
    'list_separators',
    'list_config_files',
    'read_config_file',
    'overwrite_files',
    'suggest_overwrite_rules',
  ];
  check(
    'tools listed',
    wanted.every((t) => tools.includes(t)),
    wanted.filter((t) => !tools.includes(t)),
  );

  // ----- mods to sort in: taken once, all together ----------------------------------------
  queueModsToPlace(dir, ['First']);
  queueModsToPlace(dir, ['Second']);
  check('UI state lists the mods to sort in', (await changes.state(dir)).modsToPlace.join() === 'First,Second');
  const taken = (await call('take_mods_to_place', {})).json;
  check('mods to sort in taken together', JSON.stringify(taken?.['mods']) === '["First","Second"]', taken);
  const again = (await call('take_mods_to_place', {})).json;
  check('mods to sort in taken once', JSON.stringify(again?.['mods']) === '[]', again);

  // ----- separators: all of them, and each mod names its own -------------------------------
  type Separator = { name: string; priority: number };
  const seps = ((await call('list_separators', {})).json?.['separators'] ?? []) as Separator[];
  const sepsOnDisk = modlist(profileDir)
    .filter((e) => e.name.endsWith('_separator'))
    .map((e) => e.name.replace(/_separator$/, ''))
    .reverse();
  check('every separator is listed, in priority order', seps.map((s) => s.name).join('\n') === sepsOnDisk.join('\n'), seps);
  const listedMods = ((await call('list_mods', { limit: 500 })).json?.['mods'] ?? []) as (Separator & { separator?: string })[];
  check(
    'mods name the separator they are under',
    listedMods.some((m) => m.separator) === seps.some((s) => listedMods.some((m) => m.priority > s.priority)) &&
      listedMods.every((m) => !m.separator || seps.some((s) => s.name === m.separator && s.priority < m.priority)),
    listedMods.slice(0, 5),
  );

  // ----- pick two neighbouring enabled mods and two active plugins ------------------------
  const before = modlist(profileDir);
  let a = -1;
  for (let i = before.length - 2; i >= 0; i--) {
    const x = before[i]!;
    const y = before[i + 1]!;
    if (x.state === '+' && y.state === '+' && !x.name.endsWith('_separator') && !y.name.endsWith('_separator')) {
      a = i;
      break;
    }
  }
  if (a < 0) throw new Error('no two neighbouring enabled mods');
  // modlist.txt lists the highest priority first: A (above) wins over B.
  const modA = before[a]!.name;
  const modB = before[a + 1]!.name;
  const plugins = activePlugins(profileDir).filter((p) => p.toLowerCase().endsWith('.esp'));
  const p1 = plugins.at(-2)!;
  const p2 = plugins.at(-1)!;
  report['picked'] = { modA, modB, p1, p2 };

  // ----- 1. propose, ask to apply, approve, check, undo -----------------------------------
  let t0 = performance.now();
  const proposed = await call('propose_change_set', {
    title: 'E2E: let B win over A and keep p2 after p1',
    reason: 'End-to-end test of the change-set flow.',
    operations: [
      { op: 'moveMods', mods: [modA], losesTo: modB, reason: `${modB} should overwrite ${modA}` },
      { op: 'addLootRule', plugin: p2, loadAfter: [p1], reason: `${p2} patches records of ${p1}` },
    ],
  });
  report['proposeMs'] = Math.round(performance.now() - t0);
  const id = Number(proposed.json?.['id']);
  check('proposed as pending', !proposed.isError && proposed.json?.['status'] === 'pending', proposed.text);
  const preview = proposed.json?.['preview'] as { modsMoved: string[]; lootRulesAdded: string[]; size: number } | undefined;
  check('preview shows the move and the rule', !!preview?.modsMoved.includes(modA) && !!preview?.lootRulesAdded.includes(p2), preview);
  check('nothing written before approval', JSON.stringify(modlist(profileDir)) === JSON.stringify(before));

  t0 = performance.now();
  const [applied, seen] = await Promise.all([
    call('apply_change_set', { id, waitSeconds: 30 }),
    decideWhenRequested(id, () => changes.apply(dir, id, 'user')),
  ]);
  report['approveAndApplyMs'] = Math.round(performance.now() - t0);
  check('UI saw the apply request', seen);
  check('apply_change_set returns applied', applied.json?.['status'] === 'applied', applied.text);
  const after = modlist(profileDir);
  check('B now wins over A', indexOf(after, modB) < indexOf(after, modA) && indexOf(after, modA) === indexOf(after, modB) + 1, {
    a: indexOf(after, modA),
    b: indexOf(after, modB),
  });
  check('only these two swapped', after.length === before.length && after.filter((e, i) => before[i]!.name !== e.name).length === 2);
  const rulesFile = join(dir, '.striptease', 'loot-rules.json');
  const userlist = join(dir, '.striptease', 'loot-userlist.yaml');
  check('LOOT rule stored', existsSync(rulesFile) && readFileSync(rulesFile, 'utf8').includes(p2));
  check('userlist carries the reason', existsSync(userlist) && readFileSync(userlist, 'utf8').includes(`patches records of ${p1}`));
  const cs = await changes.get(dir, id);
  check('snapshot recorded', !!cs.snapshotId);
  const backups = await call('list_backups', {});
  const list = backups.json as unknown as (BackupInfo & { createdAt: string })[];
  check('list_backups shows the automatic snapshot', Array.isArray(list) && list.some((b) => b.changeSet === id && b.kind === 'auto'));

  t0 = performance.now();
  const undone = await changes.undo(dir, id, 'user');
  report['undoMs'] = Math.round(performance.now() - t0);
  check('undo status', undone.status === 'undone', undone.status);
  check('mod list back as before', JSON.stringify(modlist(profileDir)) === JSON.stringify(before));
  check('LOOT rule removed again', !existsSync(rulesFile) && !existsSync(userlist));

  // ----- 2. reject with a note --------------------------------------------------------------
  const p2nd = await call('propose_mod_order', {
    title: 'E2E: to be rejected',
    reason: 'Test',
    moves: [{ mods: [modA], losesTo: modB, reason: 'test' }],
  });
  const id2 = Number(p2nd.json?.['id']);
  check('propose_mod_order', !p2nd.isError && p2nd.json?.['status'] === 'pending', p2nd.text);
  const [rejected] = await Promise.all([
    call('apply_change_set', { id: id2, waitSeconds: 30 }),
    decideWhenRequested(id2, () => changes.reject(dir, id2, 'user', 'keep the current order')),
  ]);
  check(
    'rejection reaches the AI with the note',
    rejected.json?.['status'] === 'rejected' && rejected.text.includes('keep the current order'),
    rejected.text,
  );
  check('nothing changed after reject', JSON.stringify(modlist(profileDir)) === JSON.stringify(before));

  // ----- 2b. revise a pending set in place ------------------------------------------------------
  const move = { op: 'moveMods', mods: [modA], losesTo: modB, reason: 'test' };
  const draft = await call('propose_change_set', { title: 'E2E: to be revised', reason: 'Test', operations: [move] });
  const id3 = Number(draft.json?.['id']);
  const seenRevision = (await changes.get(dir, id3)).revision;
  const more = { op: 'addLootRule', plugin: p2, loadAfter: [p1], reason: 'found later' };
  const revised = await call('revise_change_set', { id: id3, operations: [move, more] });
  const revisedPreview = revised.json?.['preview'] as typeof preview;
  check(
    'revising keeps the id and shows the new preview',
    !revised.isError && revised.json?.['id'] === id3 && !!revisedPreview?.lootRulesAdded.includes(p2),
    revised.text,
  );
  check('no second set is open', (await changes.list(dir, true)).filter((c) => c.title === 'E2E: to be revised').length === 1);
  const invalid = await call('revise_change_set', { id: id3, operations: [{ ...move, mods: ['No Such Mod 123'] }] });
  check('an invalid revision keeps the set', invalid.isError && (await changes.get(dir, id3)).ops.length === 2, invalid.text);
  const stale = await changes.apply(dir, id3, 'user', seenRevision).then(
    () => 'applied',
    (e: Error) => e.message,
  );
  check('approving the version seen before is refused', stale.includes('changed by the AI'), stale);
  check('nothing written by the stale approval', JSON.stringify(modlist(profileDir)) === JSON.stringify(before));
  await changes.reject(dir, id3, 'user', 'test');
  const late = await call('revise_change_set', { id: id3, title: 'Too late' });
  check('a rejected set cannot be revised', late.isError, late.text);

  // ----- 2c. withdraw a pending set ---------------------------------------------------------
  const unwanted = await call('propose_change_set', { title: 'E2E: to be withdrawn', reason: 'Test', operations: [move] });
  const id4 = Number(unwanted.json?.['id']);
  const [waiting] = await Promise.all([
    call('apply_change_set', { id: id4, waitSeconds: 30 }),
    decideWhenRequested(id4, () => call('withdraw_change_set', { id: id4, reason: 'not needed after all' })),
  ]);
  check('withdrawing ends the wait for approval', waiting.json?.['status'] === 'withdrawn', waiting.text);
  const inHistory = (await changes.list(dir, false)).find((c) => c.id === id4);
  check(
    'a withdrawn set stays in the history with the reason',
    inHistory?.status === 'withdrawn' && inHistory.error === 'not needed after all',
    inHistory,
  );
  check('a withdrawn set is not open', !(await changes.list(dir, true)).some((c) => c.id === id4));
  const lateApply = await changes.apply(dir, id4, 'user').then(
    () => 'applied',
    (e: Error) => e.message,
  );
  check('a withdrawn set cannot be applied', lateApply.includes('is withdrawn'), lateApply);
  check('nothing written by the withdrawn set', JSON.stringify(modlist(profileDir)) === JSON.stringify(before));
  const withdrawnAgain = await call('withdraw_change_set', { id: id4, reason: 'again' });
  check('a closed set cannot be withdrawn', withdrawnAgain.isError, withdrawnAgain.text);

  // ----- 3. autonomy: small sets apply at once ----------------------------------------------
  changes.setAutonomy(dir, { level: 'small', maxSize: 5 });
  const auto = await call('propose_change_set', {
    title: 'E2E: small set',
    reason: 'Autonomy test',
    operations: [{ op: 'moveMods', mods: [modA], losesTo: modB }],
  });
  check('small set applied at once', auto.json?.['status'] === 'applied', auto.text);
  const big = await call('propose_change_set', {
    title: 'E2E: disables something',
    reason: 'Autonomy test',
    operations: [{ op: 'enableMods', mods: [modB], enabled: false }],
  });
  check('disabling still waits for approval', big.json?.['status'] === 'pending', big.text);
  if (big.json?.['id']) await changes.reject(dir, Number(big.json['id']), 'user', 'test');
  await changes.undo(dir, Number(auto.json?.['id']), 'user');
  changes.setAutonomy(dir, { level: 'propose', maxSize: 5 });
  check(
    'autonomy stored outside the instance',
    existsSync(join(process.env.STRIPTEASE_CONFIG_DIR!, 'ai.json')) && !existsSync(join(dir, 'ai.json')),
  );
  check('mod list back after auto + undo', JSON.stringify(modlist(profileDir)) === JSON.stringify(before));

  // ----- 4. validation -------------------------------------------------------------------------
  const bad = await call('propose_change_set', {
    title: 'E2E: invalid',
    reason: 'Test',
    operations: [{ op: 'moveMods', mods: ['No Such Mod 123'], winsOver: modB }],
  });
  check('unknown mod is an error', bad.isError, bad.text);
  const cycle = await call('propose_loot_rules', {
    title: 'E2E: cycle',
    reason: 'Test',
    rules: [
      { plugin: p1, loadAfter: [p2], reason: 'a' },
      { plugin: p2, loadAfter: [p1], reason: 'b' },
    ],
    sort: false,
  });
  check('rule cycle is an error', cycle.isError, cycle.text);

  // ----- 5. ask_user -------------------------------------------------------------------------
  const [asked] = await Promise.all([
    call('ask_user', { question: 'Prefer the darker texture?', choices: ['Yes', 'No'], waitSeconds: 30 }),
    (async () => {
      for (let i = 0; i < 200; i++) {
        const q = (await changes.state(dir)).questions.find((x) => x.status === 'open');
        if (q) return changes.answer(q.id, 'Yes');
        await new Promise((r) => setTimeout(r, 50));
      }
    })(),
  ]);
  check('ask_user gets the answer', asked.json?.['status'] === 'answered' && asked.json?.['answer'] === 'Yes', asked.text);

  // ----- 6. MO2 Improved snapshots are offered once and imported ------------------------------
  const snapDir = join(profileDir, 'mo2_improved_snapshots');
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(
    join(snapDir, 'e2e.json'),
    JSON.stringify({
      name: 'E2E snapshot',
      note: 'from the test',
      created: '2026-01-02T03:04:05',
      source: 'manual',
      mods: [...before].reverse().map((e) => [e.name, e.state === '+']),
      plugins: activePlugins(profileDir).map((p) => [p, true]),
    }),
  );
  const offered = native.mo2ImprovedSnapshotsOffer(ui.handle);
  check('MO2 Improved snapshot offered', offered === 1, offered);
  native.importMo2ImprovedSnapshots(ui.handle, true);
  const all = native.backupsList(ui.handle) as BackupInfo[];
  check(
    'imported as a backup',
    all.some((b) => b.kind === 'imported' && b.name === 'E2E snapshot'),
  );
  check('offered only once', native.mo2ImprovedSnapshotsOffer(ui.handle) === 0);
  rmSync(snapDir, { recursive: true, force: true });

  // ----- 6. mod summaries: AI text, stale marker, the user's text is protected -----------------
  const names = async (states: string[]) => {
    const r = await call('list_mods', { states, limit: 500 });
    return ((r.json?.['mods'] ?? []) as { name: string }[]).map((m) => m.name);
  };
  const summaryOf = async () => (await call('mod_details', { name: modA })).json?.['summary'] as { text: string; by: string } | null;
  check('mod starts without a summary', (await names(['NoSummary'])).includes(modA) && (await summaryOf()) === null);
  const aiSaved = await call('save_mod_summary', { name: modA, text: 'Test summary by the AI.' });
  check('AI summary saved', aiSaved.json?.['saved'] === true, aiSaved.text);
  const stored = await summaryOf();
  check('summary is stored as written by the AI', stored?.text === 'Test summary by the AI.' && stored.by === 'ai', stored);
  check('mod is no longer listed as NoSummary or SummaryStale', !(await names(['NoSummary', 'SummaryStale'])).includes(modA));
  const tooLong = await call('save_mod_summary', { name: modA, text: 'x'.repeat(401) });
  check('over-long summary is an error', tooLong.isError, tooLong.text);
  const unknownMod = await call('save_mod_summary', { name: 'no such mod', text: 'x' });
  check('summary for an unknown mod is an error', unknownMod.isError, unknownMod.text);
  const unclear = await call('save_mod_summary', { name: modA, text: 'unclear' });
  check('"unclear" is accepted and replaces the AI text', unclear.json?.['saved'] === true && (await summaryOf())?.text === 'unclear');
  const modIdx = native.modIndex(ui.handle, modA) as number;
  native.setModSummary(ui.handle, modIdx, 'Written by the user.', 'user');
  const refused = await call('save_mod_summary', { name: modA, text: 'The AI tries again.' });
  const kept = await summaryOf();
  check(
    "AI never replaces the user's summary",
    refused.json?.['saved'] === false && kept?.text === 'Written by the user.' && kept.by === 'user',
    refused.text,
  );
  native.setModSummary(ui.handle, modIdx, '', 'user');
  check('clearing brings the mod back to NoSummary', (await names(['NoSummary'])).includes(modA) && (await summaryOf()) === null);

  // ----- 7. labelMods: categories and tags, only adding, undoable -------------------------------
  await native.saveCategories(ui.handle, [
    { id: 1, name: 'Armor', parent: 0 },
    { id: 2, name: 'UI', parent: 0 },
  ]);
  const metaIni = join(dir, 'mods', modA, 'meta.ini');
  // Qt writes values with commas in quotes: category="1,2,". MO2's own "no category" is 0.
  const categoryLine = () =>
    (/^category=(.*)$/m.exec(existsSync(metaIni) ? readFileSync(metaIni, 'utf8') : '')?.[1] ?? '')
      .trim()
      .replace(/^"|"$/g, '')
      .replace(/^0,$/, '');
  const tagsOf = async () => (((await call('mod_details', { name: modA })).json?.['tags'] ?? []) as string[]).join(',');
  // MO2 reads these files too: after a label set and its undo the meta.ini must be byte-identical.
  const metaBefore = existsSync(metaIni) ? readFileSync(metaIni, 'utf8') : null;
  const listed = await call('list_categories', {});
  const catNames = ((listed.json?.['categories'] ?? []) as { name: string }[]).map((c) => c.name);
  check('list_categories shows the categories', catNames.includes('Armor') && catNames.includes('UI'), listed.text);
  check('mod starts without category and tags', categoryLine() === '' && (await tagsOf()) === '');
  check('mod is listed as NoCategory and NoTags', (await names(['NoCategory'])).includes(modA) && (await names(['NoTags'])).includes(modA));

  const label = (items: unknown[], extra: Record<string, unknown> = {}) =>
    call('propose_change_set', {
      title: 'E2E: labels',
      reason: 'Test',
      operations: [{ op: 'labelMods', items, reason: 'test', ...extra }],
    });
  const unknownCat = await label([{ mod: modA, categories: ['Dragons'] }]);
  check('a category that does not exist is an error', unknownCat.isError && unknownCat.text.includes('categories.dat'), unknownCat.text);
  const manyTags = await label([{ mod: modA, tags: ['a', 'b', 'c', 'd', 'e', 'f'] }]);
  check('more than five tags is an error', manyTags.isError, manyTags.text);
  const twice = await label([
    { mod: modA, tags: ['x'] },
    { mod: modA, tags: ['y'] },
  ]);
  check('a mod listed twice is an error', twice.isError, twice.text);
  const ghost = await label([{ mod: 'no such mod', tags: ['x'] }]);
  check('an unknown mod is an error', ghost.isError, ghost.text);
  check('nothing was written by the failed proposals', categoryLine() === '' && (await tagsOf()) === '');

  const applyLabels = async (items: unknown[]) => {
    const p = await label(items);
    const lid = Number(p.json?.['id']);
    const [r] = await Promise.all([
      call('apply_change_set', { id: lid, waitSeconds: 30 }),
      decideWhenRequested(lid, () => changes.apply(dir, lid, 'user')),
    ]);
    return { id: lid, proposed: p, applied: r };
  };
  const first = await label([{ mod: modA, categories: ['armor'], tags: ['Body  Mesh', 'ui'] }]);
  const firstPreview = first.json?.['preview'] as { labels?: { mod: string; categories: string; tags: string }[] } | undefined;
  check('proposal shows the labels', first.json?.['status'] === 'pending' && firstPreview?.labels?.[0]?.categories === 'Armor', first.text);
  check('nothing written before approval', categoryLine() === '' && (await tagsOf()) === '');
  const firstId = Number(first.json?.['id']);
  const [firstApplied] = await Promise.all([
    call('apply_change_set', { id: firstId, waitSeconds: 30 }),
    decideWhenRequested(firstId, () => changes.apply(dir, firstId, 'user')),
  ]);
  check('labels applied', firstApplied.json?.['status'] === 'applied', firstApplied.text);
  check('category written to meta.ini in the MO2 format', categoryLine() === '1,', categoryLine());
  check('tags stored lower case and normalized', (await tagsOf()) === 'body mesh,ui', await tagsOf());
  check('mod is no longer NoCategory or NoTags', !(await names(['NoCategory', 'NoTags'])).includes(modA));

  // A second set only adds: the primary category stays, the old tags stay.
  const second = await applyLabels([{ mod: modA, categories: ['UI'], primary: 'UI', tags: ['menu'] }]);
  check('second label set applied', second.applied.json?.['status'] === 'applied', second.applied.text);
  check('primary category stays, new one is added', categoryLine() === '1,2,', categoryLine());
  check('old tags stay, new tag is added', (await tagsOf()) === 'body mesh,menu,ui', await tagsOf());

  const undoSecond = await changes.undo(dir, second.id, 'user');
  check('undo of the second set', undoSecond.status === 'undone', undoSecond.status);
  check('categories and tags are back to the first set', categoryLine() === '1,' && (await tagsOf()) === 'body mesh,ui', {
    c: categoryLine(),
    t: await tagsOf(),
  });
  const undoFirst = await changes.undo(dir, firstId, 'user');
  check('undo of the first set', undoFirst.status === 'undone', undoFirst.status);
  check('mod is unlabelled again', categoryLine() === '' && (await tagsOf()) === '', { c: categoryLine(), t: await tagsOf() });
  check('and listed as NoCategory again', (await names(['NoCategory'])).includes(modA));
  check(
    'meta.ini is byte-identical after the undo (MO2 compatible)',
    (existsSync(metaIni) ? readFileSync(metaIni, 'utf8') : null) === metaBefore,
    { before: metaBefore, after: existsSync(metaIni) ? readFileSync(metaIni, 'utf8') : null },
  );
  if (existsSync(join(dir, 'categories.dat.bak'))) rmSync(join(dir, 'categories.dat.bak'), { force: true });

  // ----- 8. editFile: configuration files, together with list operations, undoable ---------------
  const CONFIG = 'SKSE/Plugins/E2E.ini';
  const OWN = 'E2E Settings';
  const configOf = (mod: string) => join(dir, 'mods', mod, ...CONFIG.split('/'));
  const original = '[Main]\r\n; Gr\u00f6\u00dfe\r\nfScale=1.0\r\nbEnabled=0\r\n';
  mkdirSync(dirname(configOf(modA)), { recursive: true });
  writeFileSync(configOf(modA), original, 'latin1');
  const configText = (mod: string) => (existsSync(configOf(mod)) ? readFileSync(configOf(mod), 'latin1') : null);
  const scale = (to: string) => ({ find: 'fScale=1.0', replace: `fScale=${to}` });
  const proposeEdit = (...operations: Record<string, unknown>[]) =>
    call('propose_change_set', { title: 'E2E: settings', reason: 'Test', operations });
  const editA = (extra: Record<string, unknown>) => ({ op: 'editFile', mod: modA, path: CONFIG, reason: 'test', ...extra });
  const approve = async (pid: number) => {
    const [r] = await Promise.all([
      call('apply_change_set', { id: pid, waitSeconds: 30 }),
      decideWhenRequested(pid, () => changes.apply(dir, pid, 'user')),
    ]);
    return r;
  };

  const configs = await call('list_config_files', { mod: modA });
  check('list_config_files finds the file', configs.text.includes(CONFIG), configs.text);
  const readBack = await call('read_config_file', { mod: modA, path: CONFIG });
  check('read_config_file decodes Windows-1252', String(readBack.json?.['text']).includes('; Gr\u00f6\u00dfe\nfScale=1.0'), readBack.text);
  const outside = await call('read_config_file', { mod: modA, path: '../../ModOrganizer.ini' });
  check('files outside the mod cannot be read', outside.isError, outside.text);
  const noMatch = await proposeEdit(editA({ edits: [{ find: 'fOther=1', replace: 'fOther=2' }] }));
  check('an edit that does not fit is an error', noMatch.isError && noMatch.text.includes('not in the file'), noMatch.text);

  // One set: switch the mod's state and put its changed settings into a new mod.
  const enabledBefore = modlist(profileDir).find((e) => e.name === modA)?.state === '+';
  const listBefore = readFileSync(join(profileDir, 'modlist.txt'), 'utf8');
  changes.setAutonomy(dir, { level: 'small', maxSize: 50 });
  const combined = await proposeEdit(
    { op: 'enableMods', mods: [modA], enabled: !enabledBefore },
    editA({ saveTo: OWN, edits: [scale('2.5'), { find: 'bEnabled=0', replace: 'bEnabled=1\nbNew=1' }] }),
  );
  const combinedId = Number(combined.json?.['id']);
  const combinedFiles = (await changes.get(dir, combinedId)).preview?.files ?? [];
  check('edits are never applied without asking', combined.json?.['status'] === 'pending', combined.text);
  changes.setAutonomy(dir, { level: 'propose', maxSize: 5 });
  check(
    'the preview has the diff and the new mod',
    combinedFiles[0]?.newMod === true &&
      combinedFiles[0].copiedFrom === modA &&
      combinedFiles[0].diff
        .filter((l) => l.kind === 'added')
        .map((l) => l.text)
        .join() === 'fScale=2.5,bEnabled=1,bNew=1',
    combinedFiles,
  );
  check('nothing written before approval', configText(OWN) === null);
  const combinedApplied = await approve(combinedId);
  check('combined set applied', combinedApplied.json?.['status'] === 'applied', combinedApplied.text);
  check(
    'the copy has the edits, encoding and line ends stay',
    configText(OWN) === original.replace('1.0', '2.5').replace('bEnabled=0', 'bEnabled=1\r\nbNew=1'),
    configText(OWN),
  );
  check('the original is untouched', configText(modA) === original);
  const listAfter = modlist(profileDir);
  check(
    'the mod state changed and the new mod is enabled on top',
    (listAfter.find((e) => e.name === modA)?.state === '+') !== enabledBefore && listAfter[0]?.name === OWN && listAfter[0].state === '+',
    listAfter.slice(0, 3),
  );
  const configModNames = async () =>
    ((await call('instance_summary', {})).json?.['configMods'] as { name: string }[]).map((m) => m.name).join();
  check('a mod made for settings is marked as config mod', (await configModNames()) === OWN, await configModNames());
  const combinedUndo = await changes.undo(dir, combinedId, 'user');
  check('undo of the combined set', combinedUndo.status === 'undone' && !combinedUndo.restore?.filesLeft?.length, combinedUndo.restore);
  check('the new mod is gone', !existsSync(join(dir, 'mods', OWN)) && !modlist(profileDir).some((e) => e.name === OWN));
  check('the mod list is as before', readFileSync(join(profileDir, 'modlist.txt'), 'utf8') === listBefore);

  // In place, then undo.
  const inPlace = Number((await proposeEdit(editA({ edits: [scale('3.0')] }))).json?.['id']);
  await approve(inPlace);
  check('edit in place', configText(modA) === original.replace('1.0', '3.0'), configText(modA));
  await changes.undo(dir, inPlace, 'user');
  check('undo restores the file byte for byte', configText(modA) === original, configText(modA));

  // A config mod the user marked: the AI is told, and a set that ignores it warns.
  const configMod = modlist(profileDir).find((e) => e.state === '+' && e.name !== modA)!.name;
  native.setConfigMods(ui.handle, [native.modIndex(ui.handle, configMod)!], true);
  const configModsListed = (await call('list_config_files', { mod: modA })).json?.['configMods'] as { name: string }[];
  check('list_config_files names the config mod', configModsListed.map((m) => m.name).join() === configMod, configModsListed);
  const warningsFor = async (extra: Record<string, unknown>) => {
    const r = await proposeEdit(editA({ edits: [scale('3.0')], ...extra }));
    await changes.withdraw(dir, Number(r.json?.['id']), 'ai', 'test');
    return ((r.json?.['preview'] as { warnings?: string[] })?.warnings ?? []).filter((w) => w.includes('config mod'));
  };
  check('an edit beside the config mod warns', (await warningsFor({})).length === 1);
  check('an edit in the config mod does not', (await warningsFor({ saveTo: configMod })).length === 0);
  native.setConfigMods(ui.handle, [native.modIndex(ui.handle, configMod)!], false);
  check('the mark can be removed', (await configModNames()) === '');

  // The user changes the file after applying: undo must not throw that away.
  const touched = Number((await proposeEdit(editA({ edits: [scale('4.0')] }))).json?.['id']);
  await approve(touched);
  writeFileSync(configOf(modA), 'mine=1\r\n');
  const touchedUndo = await changes.undo(dir, touched, 'user');
  check(
    'undo leaves a file alone that changed since',
    configText(modA) === 'mine=1\r\n' && touchedUndo.restore?.filesLeft?.[0] === CONFIG,
    touchedUndo.restore,
  );
  writeFileSync(configOf(modA), original, 'latin1');

  // The second edit stops fitting between proposal and approval: the first is rolled back.
  const other = join(dir, 'mods', modA, 'second.json');
  writeFileSync(other, '{"a": 1}');
  const breaks = Number(
    (
      await proposeEdit(
        editA({ path: 'new.ini', content: 'x=1\n', mod: undefined, saveTo: OWN }),
        editA({ path: 'second.json', edits: [{ find: '"a": 1', replace: '"a": 2' }] }),
      )
    ).json?.['id'],
  );
  writeFileSync(other, '{"b": 1}');
  const broken = await approve(breaks);
  check('a set whose edit no longer fits fails', broken.json?.['status'] === 'failed', broken.text);
  check('and nothing of it stays', !existsSync(join(dir, 'mods', OWN)) && readFileSync(other, 'utf8') === '{"b": 1}');
  rmSync(other);
  rmSync(configOf(modA));

  // Profile INIs: only when the profile has its own.
  const settingsIni = join(profileDir, 'settings.ini');
  const settingsBefore = existsSync(settingsIni) ? readFileSync(settingsIni) : null;
  const skyrimIni = join(profileDir, 'Skyrim.ini');
  const skyrimBefore = existsSync(skyrimIni) ? readFileSync(skyrimIni) : null;
  const papyrus = {
    op: 'editFile',
    path: 'Skyrim.ini',
    edits: [{ find: 'bEnableLogging=0', replace: 'bEnableLogging=1' }],
    reason: 'test',
  };
  writeFileSync(skyrimIni, '[Papyrus]\r\nbEnableLogging=0\r\n');
  writeFileSync(settingsIni, '[General]\r\nLocalSettings=false\r\n');
  const shared = await proposeEdit(papyrus);
  check('INIs of a profile without its own are refused', shared.isError && shared.text.includes('My Games'), shared.text);
  writeFileSync(settingsIni, '[General]\r\nLocalSettings=true\r\n');
  const ini = Number((await proposeEdit(papyrus)).json?.['id']);
  await approve(ini);
  check('profile INI edited', readFileSync(skyrimIni, 'utf8') === '[Papyrus]\r\nbEnableLogging=1\r\n');
  await changes.undo(dir, ini, 'user');
  check('profile INI restored', readFileSync(skyrimIni, 'utf8') === '[Papyrus]\r\nbEnableLogging=0\r\n');
  for (const [file, before] of [
    [settingsIni, settingsBefore],
    [skyrimIni, skyrimBefore],
  ] as const) {
    if (before) writeFileSync(file, before);
    else rmSync(file);
  }

  const history = (await changes.list(dir, false, 20)) as ChangeSet[];
  report['history'] = history.map((c) => ({ id: c.id, status: c.status, title: c.title }));
  report['checks'] = checks;
  report['ok'] = checks.every((c) => c.ok);
  await client.close();
  console.log(
    JSON.stringify({
      ok: report['ok'],
      timings: { proposeMs: report['proposeMs'], approveAndApplyMs: report['approveAndApplyMs'], undoMs: report['undoMs'] },
    }),
  );
  writeFileSync(join(process.env.STRIPTEASE_CONFIG_DIR!, 'mcp-e2e-report.json'), JSON.stringify(report, null, 2));
  process.exit(report['ok'] ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
