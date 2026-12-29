// End-to-end test of the Nexus features (PLAN Phase 6) against a local mock of the Nexus
// API and CDN: key check (memory keystore, never the real keyring), update check with
// meta.ini and knowledge-base data, the update assessment, an `updateMod` change set
// (download, replace, undo), an NXM link, download tags and delete protection.
//
// Everything happens in a synthetic instance in a fresh temporary folder; no real
// instance, key or Nexus server is involved.
//
//   STRIPTEASE_CONFIG_DIR=/tmp/cfg pnpm test:nexus
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { type IncomingMessage, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.STRIPTEASE_CONFIG_DIR) {
  console.error('set STRIPTEASE_CONFIG_DIR to a test folder');
  process.exit(2);
}
process.env.STRIPTEASE_CUSTOM_CONFIG = '1';
process.env.STRIPTEASE_NEXUS_MEMORY_KEY = '1';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import type { ChangeSet, DownloadRow, FomodRecordInfo, FomodView, ModUpdate, QueueItem, UpdateCheckResult } from '../../shared/backend-api';
import type { PickInput } from '../ai/fomod-suggest';
import { zip } from './test-zip';

// ----- mock Nexus ------------------------------------------------------------------------------

const KEY = 'mock-key-for-tests';
const seen: { path: string; headers: IncomingMessage['headers'] }[] = [];
const archives: Record<string, Buffer> = {
  'DynDOLOD Resources SE-52897-9.zip': zip({ 'Meshes/LOD/x.nif': 'lod' }),
  'TestMod-1234-2-0.zip': zip({ 'TestMod.esp': 'v2 plugin', 'textures/new.dds': 'new' }),
  'Extra-1234-3.zip': zip({ 'Extra.esp': 'extra' }),
  'LightPatch-555-7-1.zip': zip({ 'Light.esp': '7.1' }),
};
const files = [
  {
    file_id: 1,
    name: 'Test Mod',
    version: '1.0',
    category_id: 4,
    category_name: 'OLD_VERSION',
    file_name: 'TestMod-1234-1-0.zip',
    uploaded_timestamp: 1,
  },
  {
    file_id: 2,
    name: 'Test Mod',
    version: '2.0',
    category_id: 1,
    category_name: 'MAIN',
    file_name: 'TestMod-1234-2-0.zip',
    uploaded_timestamp: 2,
  },
  {
    file_id: 3,
    name: 'Extra',
    version: '2.0',
    category_id: 3,
    category_name: 'OPTIONAL',
    file_name: 'Extra-1234-3.zip',
    uploaded_timestamp: 3,
  },
  {
    file_id: 4,
    name: 'Compatibility Patch',
    version: '0.5',
    category_id: 3,
    category_name: 'OPTIONAL',
    file_name: 'Patch-1234-0-5.zip',
    uploaded_timestamp: 1,
  },
];

/** A tool resource (DynDOLOD Resources SE): an old and the current main file. */
const resourceFiles = [
  {
    file_id: 8,
    name: 'Resources',
    version: '3.0',
    category_id: 4,
    category_name: 'OLD_VERSION',
    file_name: 'old.zip',
    uploaded_timestamp: 1,
  },
  {
    file_id: 9,
    name: 'DynDOLOD Resources SE',
    version: '3.1',
    category_id: 1,
    category_name: 'MAIN',
    file_name: 'DynDOLOD Resources SE-52897-9.zip',
    uploaded_timestamp: 2,
  },
];
/** A main file with a later patch on top of it (like Lux 7.0 and its "main plugin update" 7.1). */
const luxFiles = [
  {
    file_id: 20,
    name: 'Light (main)',
    version: '7.0',
    category_id: 1,
    category_name: 'MAIN',
    file_name: 'Light-555-7-0.zip',
    uploaded_timestamp: 1,
  },
  {
    file_id: 21,
    name: 'Light (main plugin update)',
    version: '7.1',
    category_id: 2,
    category_name: 'UPDATE',
    file_name: 'LightPatch-555-7-1.zip',
    uploaded_timestamp: 2,
  },
];
const allFiles = () => [...files, ...resourceFiles, ...luxFiles];

/** While set, the CDN holds its answers (a download that runs long enough to cancel). */
let slowCdn = false;

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  seen.push({ path: url.pathname, headers: req.headers });
  const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  if (url.pathname.startsWith('/cdn/')) {
    // The first path segment names the archive; the rest imitates the raw file name the
    // real CDN puts into its links (spaces, brackets, non-ASCII: not URL-encoded).
    const data = archives[decodeURIComponent(url.pathname.slice(5).split('/')[0]!)];
    if (!data) return send(404, {});
    if (slowCdn) return void setTimeout(() => res.destroy(), 5000);
    res.writeHead(200, { 'content-length': data.length, 'content-type': 'application/octet-stream' });
    return res.end(data);
  }
  if (req.headers.apikey !== KEY) return send(401, { message: 'Please provide a valid API Key' });
  const rl = { 'x-rl-daily-limit': '20000', 'x-rl-daily-remaining': '19990', 'x-rl-hourly-limit': '500', 'x-rl-hourly-remaining': '490' };
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const g = '/v1/games/skyrimspecialedition/mods';
  const m = url.pathname.match(/\/files\/(\d+)(\.json|\/download_link\.json)$/);
  if (url.pathname === '/v1/users/validate.json')
    return send(200, { user_id: 7, name: 'tester', is_premium: true, 'is_premium?': true, is_supporter: false, profile_url: '' }, rl);
  if (url.pathname === `${g}/updated.json`) {
    // Changed a day ago: queried once, then skipped until it changes again.
    const t = Math.floor(Date.now() / 1000) - 86_400;
    return send(200, [{ mod_id: 1234, latest_file_update: t, latest_mod_activity: t }], rl);
  }
  if (url.pathname === `${g}/1234.json`)
    return send(
      200,
      {
        mod_id: 1234,
        name: 'Test Mod',
        summary: 'mock',
        version: '2.0',
        author: 'me',
        category_id: 42,
        updated_timestamp: 1_800_000_000,
        available: true,
        status: 'published',
      },
      rl,
    );
  if (url.pathname === `${g}/1234/files.json`)
    return send(
      200,
      { files, file_updates: [{ old_file_id: 1, new_file_id: 2, old_file_name: 'a', new_file_name: 'b', uploaded_timestamp: 2 }] },
      rl,
    );
  if (url.pathname === '/v1/user/endorsements.json')
    return send(
      200,
      [
        { mod_id: 1234, domain_name: 'skyrimspecialedition', status: 'Endorsed' },
        { mod_id: 99, domain_name: 'fallout4', status: 'Endorsed' },
      ],
      rl,
    );
  if (req.method === 'POST' && url.pathname === `${g}/52897/endorse.json`) return send(200, { status: 'Endorsed', message: 'ok' }, rl);
  if (url.pathname === `${g}/52897/files.json`) return send(200, { files: resourceFiles, file_updates: [] }, rl);
  if (url.pathname === `${g}/555/files.json`) return send(200, { files: luxFiles, file_updates: [] }, rl);
  if (url.pathname === `${g}/555.json`)
    return send(200, { mod_id: 555, name: 'Light', version: '7.1', category_id: 1, available: true, status: 'published' }, rl);
  if (url.pathname === `${g}/52897.json`)
    return send(
      200,
      {
        mod_id: 52897,
        name: 'DynDOLOD Resources SE',
        version: '3.1',
        category_id: 39,
        available: true,
        status: 'published',
        description: '[b]Needs SKSE[/b]',
      },
      rl,
    );
  if (url.pathname === `${g}/1234/changelogs.json`)
    return send(200, { '1.5': ['Fixed a crash'], '2.0': ['Now requires SKSE 2.2.6', 'Start a new game'] }, rl);
  if (m && m[2] === '.json') {
    const f = allFiles().find((x) => x.file_id === Number(m[1]));
    return f ? send(200, f, rl) : send(404, { message: 'Not found' });
  }
  if (m) {
    const f = allFiles().find((x) => x.file_id === Number(m[1]));
    return f
      ? send(200, [{ name: 'Mock CDN', short_name: 'Mock', URI: `${base}/cdn/${encodeURIComponent(f.file_name)}/Test Mod [SE] ü.zip` }], rl)
      : send(404, {});
  }
  send(404, { message: 'Not found' });
});

// ----- a mod with a FOMOD installer ------------------------------------------------------------

/** An installer with one choice (body A or B) and, in newer versions, an extra group. */
function fomodZip(version: string, extraGroup: boolean): Buffer {
  const group = (name: string, options: [string, string][]) =>
    `<group name="${name}" type="SelectExactlyOne"><plugins order="Explicit">${options
      .map(
        ([n, src]) =>
          `<plugin name="${n}"><description/><files><file source="${src}" destination="${name}.txt"/></files>` +
          '<typeDescriptor><type name="Optional"/></typeDescriptor></plugin>',
      )
      .join('')}</plugins></group>`;
  const extra = extraGroup
    ? group('Extra', [
        ['None', 'x.txt'],
        ['Some', 'y.txt'],
      ])
    : '';
  const body = group('Body', [
    ['A', 'a.txt'],
    ['B', 'b.txt'],
  ]);
  return zip({
    'fomod/ModuleConfig.xml':
      '<config><moduleName>Skeleton</moduleName><installSteps order="Explicit"><installStep name="Main">' +
      `<optionalFileGroups order="Explicit">${body}${extra}</optionalFileGroups></installStep></installSteps></config>`,
    'a.txt': `A ${version}`,
    'b.txt': `B, ${version}`,
    'x.txt': 'x',
    'y.txt': 'yy',
  });
}

// ----- checks ---------------------------------------------------------------------------------

let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
  if (!ok) failed++;
}

/** The AI installs a plugin it built (`installFile`), over MCP; the user approves each time. */
async function installFromFile(inst: string) {
  const changes = await import('../ai/changes');
  const { startMcpServer } = await import('../ai/mcp');
  const info = await startMcpServer(0);
  const client = new Client({ name: 'striptease-install-e2e', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(info.url), {
      requestInit: { headers: { authorization: `Bearer ${info.token}`, 'x-striptease-instance': inst } },
    }),
  );
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = r.content.map((c) => c.text).join('\n');
    return { text, isError: !!r.isError, id: r.isError ? 0 : (JSON.parse(text) as { id: number }).id };
  };
  const build = join(inst, '..', 'build');
  mkdirSync(build, { recursive: true });
  const file = join(build, 'MyPlugin.zip');
  const dll = join(inst, 'mods', 'My Plugin', 'SKSE', 'Plugins', 'MyPlugin.dll');
  const ini = join(inst, 'mods', 'My Plugin', 'SKSE', 'Plugins', 'MyPlugin.ini');
  const profile = (name: string) => readFileSync(join(inst, 'profiles', 'Default', name), 'utf8');
  const op = (over: Record<string, unknown> = {}) => ({
    op: 'installFile',
    mod: 'My Plugin',
    file,
    version: '1.0',
    reason: 'built from source',
    ...over,
  });
  const propose = (operation: unknown) =>
    call('propose_change_set', { title: 'Install My Plugin', reason: 'Built from source', operations: [operation] });

  // Even when small sets apply without asking, an install waits for the user.
  changes.setAutonomy(inst, { level: 'small', maxSize: 50 });
  writeFileSync(file, zip({ 'SKSE/Plugins/MyPlugin.dll': 'build 1', 'SKSE/Plugins/MyPlugin.ini': 'a=1', 'MyPlugin.esp': 'plugin' }));
  const first = await propose(op());
  const pending = first.isError ? null : await changes.get(inst, first.id);
  const row = pending?.preview?.installs?.[0];
  check('an install from a file always waits for the user', pending?.status === 'pending' && !existsSync(dll), first.text);
  check('the preview names the file and the new mod', !!row?.newMod && row.path === file && row.files === 3, row);
  check('the preview activates its plugin', !!pending?.preview?.plugins.enabled.includes('MyPlugin.esp'), pending?.preview?.plugins);
  const stillPending = await changes.requestApply(inst, first.id, 0);
  check('asking to apply does not install it either', stillPending.status === 'pending' && !existsSync(dll), stillPending.status);
  const one = await changes.apply(inst, first.id, 'user');
  check('installed after the approval', one.status === 'applied' && readFileSync(dll, 'utf8') === 'build 1', one);
  check('the new mod is enabled', /^\+My Plugin\r?$/m.test(profile('modlist.txt')), profile('modlist.txt'));
  check('its plugin is active', /^\*MyPlugin\.esp\r?$/m.test(profile('plugins.txt')), profile('plugins.txt'));
  const meta = () => readFileSync(join(inst, 'mods', 'My Plugin', 'meta.ini'), 'utf8');
  check('the version is stored', /^version=1\.0/m.test(meta()), meta());

  // The next build has the same file name. What the user approves is what was proposed.
  writeFileSync(file, zip({ 'SKSE/Plugins/MyPlugin.dll': 'build 2', 'MyPlugin.esp': 'plugin' }));
  const second = await propose(op({ version: '1.1' }));
  const warned = (await changes.get(inst, second.id)).preview?.warnings ?? [];
  check(
    'files that would be gone are named',
    warned.some((w) => w.includes('MyPlugin.ini')),
    warned,
  );
  writeFileSync(file, zip({ 'SKSE/Plugins/MyPlugin.dll': 'build 3', 'MyPlugin.esp': 'plugin' }));
  const swapped = await changes.apply(inst, second.id, 'user');
  check(
    'a file changed after the proposal is refused',
    swapped.status === 'failed' && /changed after/.test(swapped.error ?? '') && readFileSync(dll, 'utf8') === 'build 1',
    { status: swapped.status, error: swapped.error },
  );
  const third = await propose(op({ version: '1.1' }));
  const updated = await changes.apply(inst, third.id, 'user');
  check('the new build replaces the old one', updated.status === 'applied' && readFileSync(dll, 'utf8') === 'build 3', updated);
  check(
    'both builds are kept in the downloads',
    /installationFile=MyPlugin \(2\)\.zip/.test(meta()) && existsSync(join(inst, 'downloads', 'MyPlugin.zip')),
    meta(),
  );
  await changes.undo(inst, third.id, 'user');
  check('undo brings the first build back', readFileSync(dll, 'utf8') === 'build 1' && existsSync(ini) && /^version=1\.0/m.test(meta()));
  const gone = await changes.undo(inst, first.id, 'user');
  check(
    'undoing the first install removes the mod',
    gone.status === 'undone' && !existsSync(dll) && !/My Plugin/.test(profile('modlist.txt')),
  );

  // Archives that need a decision, and unclear paths, are errors right away.
  writeFileSync(file, fomodZip('v1', false));
  const fomod = await propose(op());
  check('an installer for a new mod is left to the user', fomod.isError && /installed by the user/.test(fomod.text), fomod.text);
  const relative = await propose(op({ file: 'build/MyPlugin.zip' }));
  check('relative paths are refused', relative.isError && /full path/.test(relative.text), relative.text);
  changes.setAutonomy(inst, { level: 'propose', maxSize: 5 });
  await client.close();
}

async function main() {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.STRIPTEASE_NEXUS_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Loaded after the environment is set.
  const { native } = await import('../native');
  const changes = await import('../ai/changes');
  const { initNexus, nxmLink, nxmEvents } = await import('../nexus');
  const { openUiSession } = await import('../sessions');
  const { startMcpServer } = await import('../ai/mcp');

  // Synthetic instance with one Nexus mod (version 1.0, file 1).
  const root = mkdtempSync(join(tmpdir(), 'striptease-nexus-e2e-'));
  const inst = join(root, 'inst');
  const game = join(root, 'game');
  mkdirSync(join(game, 'Data'), { recursive: true });
  writeFileSync(join(game, 'SkyrimSE.exe'), '');
  native.createInstance(inst, game, 'Steam');
  const mod = join(inst, 'mods', 'TestMod');
  mkdirSync(mod, { recursive: true });
  writeFileSync(join(mod, 'TestMod.esp'), 'v1 plugin');
  writeFileSync(
    join(mod, 'meta.ini'),
    '[General]\ngameName=SkyrimSE\nmodid=1234\nversion=1.0\nrepository=Nexus\ninstallationFile=TestMod-1234-1-0.zip\n' +
      '[installedFiles]\n1\\modid=1234\n1\\fileid=1\nsize=1\n',
  );
  // A second mod from the same Nexus page, already current: its update below asks for a
  // file Nexus does not have, so only that one fails while TestMod is still updated.
  const other = join(inst, 'mods', 'OtherMod');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'meta.ini'), '[General]\ngameName=SkyrimSE\nmodid=1234\nversion=2.0\nrepository=Nexus\n');
  // The current patch from the same page: its version is older than the page's, yet there
  // is no update for it.
  const patch = join(inst, 'mods', 'PatchMod');
  mkdirSync(patch, { recursive: true });
  const patchMeta = (newest: string) =>
    writeFileSync(
      join(patch, 'meta.ini'),
      `[General]\ngameName=SkyrimSE\nmodid=1234\nversion=0.5\nnewestVersion=${newest}\nrepository=Nexus\n` +
        '[installedFiles]\n1\\modid=1234\n1\\fileid=4\nsize=1\n',
    );
  patchMeta('');
  // Installed by another manager with option B: no installer choices are recorded.
  const skeleton = join(inst, 'mods', 'Skeleton');
  mkdirSync(skeleton, { recursive: true });
  writeFileSync(join(skeleton, 'Body.txt'), 'B, v1');
  writeFileSync(join(skeleton, 'meta.ini'), '[General]\ngameName=SkyrimSE\nversion=1.0\ninstallationFile=Skeleton-1.zip\n');
  const downloads = join(inst, 'downloads');
  mkdirSync(downloads, { recursive: true });
  for (const [v, extra] of [
    [2, false],
    [3, true],
  ] as const) {
    writeFileSync(join(downloads, `Skeleton-${v}.zip`), fomodZip(`v${v}`, extra));
    writeFileSync(join(downloads, `Skeleton-${v}.zip.meta`), `[General]\ngameName=SkyrimSE\nmodID=77\nfileID=${v}\nversion=${v}.0\n`);
  }
  writeFileSync(join(inst, 'profiles', 'Default', 'modlist.txt'), '+TestMod\n+OtherMod\n+Skeleton\n+PatchMod\n');
  console.log(`instance: ${inst}`);

  initNexus();
  const account = (await native.nexusSetKey(KEY)) as { name: string; isPremium: boolean };
  check('key validated (memory keystore)', account.name === 'tester' && account.isPremium, account);
  const status = native.nexusStatus() as { hasKey: boolean; keystore: string; userAgent: string };
  check('status has no key text', status.hasKey && status.keystore === 'memory' && !JSON.stringify(status).includes(KEY));
  const first = seen.find((s) => s.path === '/v1/users/validate.json');
  check(
    'own app identity',
    first?.headers['application-name'] === 'STRIPTEASE' && String(first?.headers['user-agent']).startsWith('STRIPTEASE/'),
    first?.headers,
  );

  const s = await openUiSession(inst);
  const r = (await native.nexusCheckUpdates(s.handle, false)) as UpdateCheckResult;
  check('update check finds the update', r.updates === 1 && r.checked === 1, r);
  const meta = readFileSync(join(mod, 'meta.ini'), 'utf8');
  check(
    'meta.ini has the Nexus fields',
    /newestVersion=2\.0/.test(meta) && /lastNexusQuery=/.test(meta) && /nexusCategory=42/.test(meta),
    meta,
  );
  check('no update for a current patch', /newestVersion=0\.5/.test(readFileSync(join(patch, 'meta.ini'), 'utf8')), r.updatedMods);
  // As an earlier check left it: corrected from the stored file list, without a query.
  patchMeta('2.0');
  await native.refreshSession(s.handle);
  const r2 = (await native.nexusCheckUpdates(s.handle, false)) as UpdateCheckResult;
  check('second check skips fresh mods', r2.checked === 0 && r2.skipped === 1, r2);
  check(
    'a stored false update is corrected',
    /newestVersion=0\.5/.test(readFileSync(join(patch, 'meta.ini'), 'utf8')) && r2.updates === 1,
    r2,
  );

  const ups = (await native.nexusUpdates(s.handle, false)) as { mods: ModUpdate[] };
  const u = ups.mods[0];
  check('assessment: candidate via the author link', u?.candidates[0]?.file.fileId === 2 && u.candidates[0].via === 'chain', u?.candidates);
  check(
    'assessment: the rest of the files with a reason',
    Array.isArray(u?.skipped) && u.skipped.every((f) => f.why && !u.installedFiles.includes(f.fileId) && f.fileId !== 2),
    u?.skipped,
  );
  check('assessment: changelog and hints', u?.changelog.length === 2 && u.hints.savegame && u.hints.skse && u.risk !== 'low', {
    changelog: u?.changelog,
    hints: u?.hints,
    risk: u?.risk,
  });

  // Cancelling while the update downloads: nothing changes, the set stays pending, the
  // waiting AI hears it, and other backend calls keep working meanwhile.
  slowCdn = true;
  const c0 = await changes.propose(inst, undefined, 'user', 'Update Test Mod (cancelled)', '', [
    { op: 'updateMod', mod: 'TestMod', modId: 1234, fileId: 2, version: '2.0', risk: 'medium' },
  ]);
  const waiting = changes.requestApply(inst, c0.id, 30);
  const run0 = changes.apply(inst, c0.id, 'user');
  await new Promise((r) => setTimeout(r, 300));
  const st = await Promise.race([changes.state(inst), new Promise<null>((r) => setTimeout(() => r(null), 3000))]);
  check('backend answers while an apply downloads', !!st);
  check('the UI state names the running apply', !!st?.applying.some((a) => a.id === c0.id && a.downloads.length === 1), st?.applying);
  check('cancel accepted', changes.cancelApply(inst, c0.id));
  const r0 = await run0;
  const told = await waiting;
  slowCdn = false;
  check('cancelled apply leaves the set pending', r0.status === 'pending' && !changes.isApplying(inst, c0.id), r0.status);
  check('the waiting AI hears of the cancel', told.error === changes.CANCELLED, told.error);
  check('nothing installed after the cancel', readFileSync(join(mod, 'TestMod.esp'), 'utf8') === 'v1 plugin');
  // The stalled transfer notices the stop when its connection ends.
  const find0 = () => (native.downloadQueue() as { items: QueueItem[] }).items.find((q) => q.info.fileId === 2 && q.purpose === 'update');
  for (let i = 0; i < 40 && find0()?.status === 'downloading'; i++) await new Promise((r) => setTimeout(r, 250));
  check('its download is cancelled', find0()?.status === 'cancelled', find0()?.status);
  // Cancelling during the native install: rolled back, pending again.
  native.updateApplyCancel(true);
  const c1 = (await native.changeSetApply(s.handle, c0.id, 'user')) as ChangeSet;
  native.updateApplyCancel(false);
  check('cancel during the install rolls back to pending', c1.status === 'pending' && !c1.result, { status: c1.status, error: c1.error });
  await changes.reject(inst, c0.id, 'user', 'test');

  // Update as a change set: download (premium), replace, undo.
  let cs = await changes.propose(inst, undefined, 'user', 'Update Test Mod', '', [
    { op: 'updateMod', mod: 'TestMod', modId: 1234, fileId: 2, version: '2.0', risk: 'medium' },
    { op: 'updateMod', mod: 'OtherMod', modId: 1234, fileId: 99, version: '9.0', risk: 'low' },
  ]);
  check('preview lists the update', cs.preview?.updates?.[0]?.mod === 'TestMod' && !cs.preview.updates[0].downloaded, cs.preview?.updates);
  const running = changes.apply(inst, cs.id, 'user');
  // While it downloads and installs, the AI's wait sees "approved, still applying".
  const mid = await changes.requestApply(inst, cs.id, 0);
  check('apply in progress is visible to the AI', mid.status === 'pending' && changes.isApplying(inst, cs.id), mid.status);
  cs = await running;
  check('applying ends with the apply', !changes.isApplying(inst, cs.id));
  check('update applied', cs.status === 'applied', { status: cs.status, error: cs.error, result: cs.result });
  const res = cs.result?.updates ?? [];
  check(
    'a failed download skips only its mod, with the reason',
    !!res.find((x) => x.mod === 'TestMod' && !x.skipped) && /download failed/.test(res.find((x) => x.mod === 'OtherMod')?.skipped ?? ''),
    res,
  );
  const prog = native.updateApplyProgress() as { running: boolean; done: number; total: number };
  check('install progress counted every update', !prog.running && prog.done === 2 && prog.total === 2, prog);
  check(
    'new files installed',
    readFileSync(join(mod, 'TestMod.esp'), 'utf8') === 'v2 plugin' && existsSync(join(mod, 'textures', 'new.dds')),
  );
  const meta2 = readFileSync(join(mod, 'meta.ini'), 'utf8');
  check('meta.ini: version and file of the update', /version=2\.0/.test(meta2) && /fileid=2/.test(meta2), meta2);
  check(
    'archive and .meta in downloads',
    existsSync(join(inst, 'downloads', 'TestMod-1234-2-0.zip')) && existsSync(join(inst, 'downloads', 'TestMod-1234-2-0.zip.meta')),
  );
  const cdn = seen.find((x) => x.path.startsWith('/cdn/'));
  check('no API key sent to the CDN', !!cdn && cdn.headers.apikey === undefined);
  check('raw characters in CDN links are encoded', !!cdn && cdn.path.endsWith('/Test%20Mod%20%5BSE%5D%20%C3%BC.zip'), cdn?.path);
  const undone: ChangeSet = await changes.undo(inst, cs.id, 'user');
  check('undo restores the old version', undone.status === 'undone' && readFileSync(join(mod, 'TestMod.esp'), 'utf8') === 'v1 plugin', {
    status: undone.status,
    error: undone.error,
  });

  // A manual install of the update file (as after "Install with choices…") clears the entry.
  const before = ((await native.nexusUpdates(s.handle, false)) as { mods: ModUpdate[] }).mods.map((m) => m.name);
  await native.installArchive(s.handle, { file: 'TestMod-1234-2-0.zip', name: 'TestMod', mode: 'replace', enable: true });
  const after = ((await native.nexusUpdates(s.handle, false)) as { mods: ModUpdate[] }).mods.map((m) => m.name);
  check('manual install of the update clears the entry', before.includes('TestMod') && !after.includes('TestMod'), { before, after });

  // FOMOD update without recorded choices: left for the installer, until the choices the
  // installed version was made with are saved.
  const { saveInstalled, suggest, suggestionFor } = await import('../ai/fomod-suggest');
  const { edited } = await import('../sessions');
  const updateSkeleton = async (fileId: number) => {
    const set = await changes.propose(inst, undefined, 'user', 'Update Skeleton', '', [
      { op: 'updateMod', mod: 'Skeleton', modId: 77, fileId, version: `${fileId}.0`, risk: 'low' },
    ]);
    return (await changes.apply(inst, set.id, 'user')).result?.updates?.[0];
  };
  const body = () => readFileSync(join(skeleton, 'Body.txt'), 'utf8');
  const save = async (options?: string[], force = false) => {
    const at = native.modIndex(s.handle, 'Skeleton')!;
    const picks = options && {
      file: 'Skeleton-2.zip',
      choices: [{ step: 0, group: 0, options: options.map((name) => ({ name })) }],
    };
    return saveInstalled(s, at, 'Skeleton', picks, force);
  };
  const asked = await updateSkeleton(2);
  check(
    'FOMOD update without a record waits for the installer',
    /no recorded/.test(asked?.needsChoices ?? '') && asked?.file === 'Skeleton-2.zip' && body() === 'B, v1',
    asked,
  );
  check('without the old archive nothing is reconstructed', (await save()).status === 'noArchive');
  const wrong = await save(['C']).then(
    () => '',
    (e: Error) => e.message,
  );
  check('unknown options are refused', /no option "C"/.test(wrong), wrong);
  check('choices named by the AI are saved', (await save(['B'])).status === 'saved' && body() === 'B, v1');
  const reused = await updateSkeleton(2);
  check('the next update reuses them', !reused?.needsChoices && !reused?.skipped && body() === 'B, v2', { reused, body: body() });
  check("the user's own choices are kept", (await save(['A'])).status === 'kept');
  check('unless replacing them is asked for', (await save(['A'], true)).status === 'saved');
  const grown = await updateSkeleton(3);
  check('new options of an update still ask', /new options: Main › Extra/.test(grown?.needsChoices ?? '') && body() === 'B, v2', grown);
  const pick = (notChosen: { name: string; reason: string }[], extra: PickInput[] = []) =>
    suggest(
      inst,
      'Skeleton',
      'Skeleton-3.zip',
      [{ step: 0, group: 0, options: [{ name: 'B', reason: 'as before' }], notChosen }, ...extra],
      'B again',
    );
  const partly = await pick([]);
  check(
    'a suggestion names the options without a reason',
    partly.withoutReason.join() === 'Main / Body / A,Main / Extra / None,Main / Extra / Some',
    partly,
  );
  const full = await pick(
    [{ name: 'A', reason: 'B fits better' }],
    [
      {
        step: 0,
        group: 1,
        options: [{ name: 'None', reason: 'no need' }],
        notChosen: [{ name: 'Some', reason: 'its mod is not installed' }],
      },
    ],
  );
  const notes = suggestionFor(inst, 'Skeleton', 'Skeleton-3.zip')?.notes;
  check('reasons against options are stored too', !full.withoutReason.length && notes?.['0:1:1'] === 'its mod is not installed', {
    full,
    notes,
  });
  const both = await pick([{ name: 'B', reason: 'no' }]).then(
    () => '',
    (e: Error) => e.message,
  );
  check('an option cannot be both chosen and not chosen', /both chosen and not chosen/.test(both), both);
  const open = async () => (await changes.list(inst, false)).flatMap((c) => c.result?.updates ?? []).filter((u) => u.needsChoices);
  check(
    'only the update that is not installed yet stays open',
    (await open()).map((u) => u.file).join() === 'Skeleton-3.zip',
    await open(),
  );
  const wiz = (await native.fomodOpen(s.handle, 'Skeleton-3.zip', 'Skeleton')) as FomodView;
  await native.installArchive(s.handle, { file: 'Skeleton-3.zip', name: 'Skeleton', mode: 'replace', wizard: wiz.id, choices: [] });
  edited(s.handle, null);
  check('installed another way, it is no longer open', (await open()).length === 0, await open());
  const again = (await native.fomodOpen(s.handle, 'Skeleton-3.zip', 'Skeleton')) as FomodView;
  check('the same installer can repeat its choices', again.previous?.repeatable === true, again.previous);
  native.fomodClose(again.id);
  rmSync(join(skeleton, 'Extra.txt'));
  writeFileSync(join(downloads, 'Skeleton-1.zip'), fomodZip('v1', false));
  writeFileSync(join(skeleton, 'Body.txt'), 'B, v1');
  const meta1 = readFileSync(join(skeleton, 'meta.ini'), 'utf8').replace(/installationFile=.*/, 'installationFile=Skeleton-1.zip');
  writeFileSync(join(skeleton, 'meta.ini'), meta1);
  const s2 = await openUiSession(inst);
  const rebuilt = await saveInstalled(s2, native.modIndex(s2.handle, 'Skeleton')!, 'Skeleton', undefined, true);
  check('choices are reconstructed from the old archive', rebuilt.status === 'saved' && rebuilt.confidence === 1, rebuilt);
  const record = native.fomodRecord(s2.handle, native.modIndex(s2.handle, 'Skeleton')!) as FomodRecordInfo;
  check('the record names option B', record.record?.steps[0]?.groups[0]?.chosen.join() === 'B', record.record);

  // NXM link (with a key, as from "Mod Manager Download").
  const expires = Math.floor(Date.now() / 1000) + 3600;
  nxmLink(`nxm://skyrimspecialedition/mods/1234/files/3?key=abc&expires=${expires}&user_id=7`);
  const ev = nxmEvents(0).at(-1);
  check('nxm link queued', !!ev && ev.id !== undefined && !ev.error, ev);
  const item = (await native.downloadWait(ev?.id ?? 0, 20_000)) as QueueItem | null;
  check('nxm download done', item?.status === 'done' && item.fileName === 'Extra-1234-3.zip', item);
  const bad = nxmEvents(0).length;
  nxmLink('nxm://skyrimspecialedition/mods/1234/files/3?key=abc&expires=1&user_id=7');
  check('expired link refused', !!nxmEvents(0)[bad]?.error, nxmEvents(0)[bad]);
  nxmLink('nxm://fallout4/mods/1/files/1?key=abc&expires=' + expires);
  check('other games refused', /another game/.test(nxmEvents(0)[bad + 1]?.error ?? ''), nxmEvents(0)[bad + 1]);

  // Tool resources: the newest main file of a known resource mod is queued.
  const rid = await native.toolNexusDownload(s.handle, 52897);
  const resource = (await native.downloadWait(rid, 20_000)) as QueueItem | null;
  check(
    'tool resource: newest main file downloaded',
    resource?.status === 'done' && resource.info.fileId === 9 && resource.purpose === 'tool-resource',
    resource,
  );
  const unknown = await native.toolNexusDownload(s.handle, 1234).then(
    () => false,
    () => true,
  );
  check('only known tool resources', unknown);

  // Endorsements: the list for this game, and endorsing by mod id (not in the mod list).
  const ends = (await native.nexusEndorsements(s.handle)) as Record<string, string>;
  check('endorsements of this game', ends['1234'] === 'Endorsed' && !('99' in ends), ends);
  const endorsed = await native.nexusEndorseId(s.handle, 52897, true);
  check('endorse by mod id', endorsed === 'Endorsed' && seen.some((r) => r.path.endsWith('/52897/endorse.json')), endorsed);

  // Mod pages by link or id, for mods that are not installed.
  type Page = { modId: number; cache: { info?: { name: string }; files?: { files: unknown[] } } | null };
  const requests = () => seen.filter((r) => r.path.endsWith('/mods/52897.json')).length;
  const readPage = async (page: string, refresh = false) => (await native.nexusPage(s.handle, page, refresh)) as Page;
  const linked = await readPage('https://www.nexusmods.com/skyrimspecialedition/mods/52897?tab=description');
  check(
    'a page of a mod that is not installed is fetched',
    linked.modId === 52897 && linked.cache?.info?.name === 'DynDOLOD Resources SE' && linked.cache.files?.files.length === 2,
    linked,
  );
  const asked1 = requests();
  await readPage('52897');
  check('the stored page is used the next time', asked1 > 0 && requests() === asked1);
  await readPage('52897', true);
  check('refresh fetches it again', requests() === asked1 + 1);
  const refused = (page: string) =>
    readPage(page).then(
      () => '',
      (e: Error) => e.message,
    );
  const otherGame = await refused('https://www.nexusmods.com/fallout4/mods/1');
  check('pages of other games are refused', /another game/.test(otherGame), otherGame);
  const gone = await refused('999999');
  check('an unknown page is an error', /not found on Nexus/.test(gone), gone);

  // The same through the AI's tool.
  const mcp = await startMcpServer(0);
  const client = new Client({ name: 'striptease-nexus-e2e', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcp.url), {
      requestInit: { headers: { authorization: `Bearer ${mcp.token}`, 'x-striptease-instance': inst } },
    }),
  );
  const modInfo = async (args: Record<string, unknown>) => {
    const r = (await client.callTool({ name: 'nexus_mod_info', arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { isError: !!r.isError, text: r.content.map((c) => c.text).join('') };
  };
  const byLink = await modInfo({ page: 'https://www.nexusmods.com/skyrimspecialedition/mods/52897', description: true });
  check(
    'AI: reads a link, with the page text',
    !byLink.isError && /Needs \[?SKSE/.test(byLink.text) && /checkedAt/.test(byLink.text),
    byLink,
  );
  const byName = await modInfo({ name: 'TestMod' });
  check('AI: an installed mod by name', !byName.isError && /"modId":1234/.test(byName.text), byName);
  check(
    'AI: name and page together are refused',
    (await modInfo({ name: 'TestMod', page: '52897' })).isError && (await modInfo({})).isError,
  );
  await client.close();

  // Tags and delete protection (nothing reaches the trash here).
  const tag = native.downloadTagSave(s.handle, { name: 'Keep', color: '#ff0000', protected: true, match: ['extra'] });
  const rows = (await native.downloadsList(s.handle)) as DownloadRow[];
  const extra = rows.find((d) => d.file === 'Extra-1234-3.zip');
  check('keyword tag assigned and protects', !!extra && extra.tags.includes(tag) && extra.protected, extra);
  const del = (await native.downloadsDelete(s.handle, ['Extra-1234-3.zip'], false)) as { deleted: string[]; skipped: { reason: string }[] };
  check('protected download kept', del.deleted.length === 0 && /protected/.test(del.skipped[0]?.reason ?? ''), del);
  const bad2 = (() => {
    try {
      native.downloadsHide(s.handle, ['../escape.zip'], true);
      return false;
    } catch {
      return true;
    }
  })();
  check('paths outside the downloads folder refused', bad2);
  native.downloadsHide(s.handle, ['Extra-1234-3.zip'], true);
  const hidden = ((await native.downloadsList(s.handle)) as DownloadRow[]).find((d) => d.file === 'Extra-1234-3.zip');
  check('hide sets the removed flag', !!hidden?.removed);
  check('queue persisted in the config folder', readdirSync(process.env.STRIPTEASE_CONFIG_DIR!).includes('downloads-queue.json'));

  // A patch for a main file: offered as an addition while it is missing, and once it is
  // installed (as its own mod behind the main one) the main mod is up to date.
  const light = join(inst, 'mods', 'Light');
  mkdirSync(light, { recursive: true });
  writeFileSync(join(light, 'Light.esp'), '7.0');
  writeFileSync(
    join(light, 'meta.ini'),
    '[General]\ngameName=SkyrimSE\nmodid=555\nversion=7.0\nrepository=Nexus\n[installedFiles]\n1\\modid=555\n1\\fileid=20\nsize=1\n',
  );
  const modlist = join(inst, 'profiles', 'Default', 'modlist.txt');
  writeFileSync(modlist, `${readFileSync(modlist, 'utf8').trimEnd()}\n+Light\n`);
  const s3 = await openUiSession(inst);
  // Read by its link: the installed copy learns the newest version, as from an update check.
  await native.nexusPage(s3.handle, 'https://www.nexusmods.com/skyrimspecialedition/mods/555?tab=files', false);
  check('a page read by link updates the installed mod', /newestVersion=7\.1/.test(readFileSync(join(light, 'meta.ini'), 'utf8')));
  const lightUpdate = async () =>
    ((await native.nexusUpdates(s3.handle, false)) as { mods: ModUpdate[] }).mods.find((x) => x.name === 'Light');
  const missing = await lightUpdate();
  check('a missing patch is offered as an addition', !missing?.candidates.length && missing?.skipped[0]?.why === 'patch', missing);
  const patchId = native.downloadAdd(s3.handle, 555, 21, 'patch');
  const patchItem = () => (native.downloadQueue() as { items: QueueItem[] }).items.find((q) => q.id === patchId);
  for (let i = 0; i < 40 && patchItem()?.status !== 'done'; i++) await new Promise((r) => setTimeout(r, 250));
  await native.installArchive(s3.handle, {
    file: patchItem()!.fileName,
    name: 'Light patch',
    mode: 'new',
    enable: true,
    target: native.modIndex(s3.handle, 'Light')! + 1,
  });
  await native.nexusSettleUpdates(s3.handle);
  check('the patch lands behind its main mod', native.modIndex(s3.handle, 'Light patch') === native.modIndex(s3.handle, 'Light')! + 1);
  check(
    'with the patch installed the main mod is up to date',
    !(await lightUpdate()) && readFileSync(join(light, 'Light.esp'), 'utf8') === '7.0',
  );

  await installFromFile(inst);

  server.close();
  console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
