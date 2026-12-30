// End-to-end test of Nexus collections against a local mock of the Nexus API and CDN:
// preview, installation into a new profile (installer choices, bundled mods, patches, exact
// files, file overrides, INI values, plugins, LOOT rules), files from elsewhere, an update
// that keeps what the user changed, and removal.
//
// Everything happens in a synthetic instance in a fresh temporary folder; no real
// instance, key or Nexus server is involved.
//
//   STRIPTEASE_CONFIG_DIR=/tmp/cfg pnpm test:collections
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.STRIPTEASE_CONFIG_DIR) {
  console.error('set STRIPTEASE_CONFIG_DIR to a test folder');
  process.exit(2);
}
process.env.STRIPTEASE_CUSTOM_CONFIG = '1';
process.env.STRIPTEASE_NEXUS_MEMORY_KEY = '1';

import type { CollectionChanges, CollectionPreview, CollectionView } from '../../shared/collections';
import { zip } from './test-zip';

const KEY = 'mock-key-for-tests';
const GAME = 'skyrimspecialedition';
const SLUG = 'abc123';

// ----- the mods ----------------------------------------------------------------------------------

const installer = zip({
  'fomod/ModuleConfig.xml':
    '<config><moduleName>Skeleton</moduleName><installSteps order="Explicit"><installStep name="Main">' +
    '<optionalFileGroups order="Explicit"><group name="Body" type="SelectExactlyOne"><plugins order="Explicit">' +
    ['A', 'B']
      .map(
        (n) =>
          `<plugin name="${n}"><description/><files><file source="${n}.txt" destination="body.txt"/></files>` +
          '<typeDescriptor><type name="Optional"/></typeDescriptor></plugin>',
      )
      .join('') +
    '</plugins></group></optionalFileGroups></installStep></installSteps><conditionalFileInstalls><patterns><pattern>' +
    // Only right if it is installed after the mod it looks for, and that plugin is active.
    '<dependencies><fileDependency file="Base.esp" state="Active"/></dependencies>' +
    '<files><file source="patch.txt" destination="patch.txt"/></files></pattern></patterns></conditionalFileInstalls></config>',
  'A.txt': 'A',
  'B.txt': 'B',
  'patch.txt': 'for Base',
});

/** File id → mod id, title, version, archive. */
const nexusFiles: Record<number, { mod: number; name: string; version: string; data: Buffer }> = {
  101: { mod: 10, name: 'Base', version: '1.0', data: zip({ 'Base.esp': 'base', 'textures/a.dds': 'base a', 'textures/b.dds': 'base b' }) },
  111: {
    mod: 11,
    name: 'Retex',
    version: '1.0',
    data: zip({ 'Retex.esp': 'r', 'Textures/a.dds': 'retex a', 'textures/b.dds': 'retex b' }),
  },
  112: {
    mod: 11,
    name: 'Retex',
    version: '2.0',
    data: zip({ 'Retex.esp': 'r', 'Textures/a.dds': 'retex2 a', 'textures/b.dds': 'retex2 b' }),
  },
  121: { mod: 12, name: 'Skeleton', version: '1.0', data: installer },
  131: { mod: 13, name: 'Patched', version: '1.0', data: zip({ 'Patched.esp': 'old plugin' }) },
  141: { mod: 14, name: 'Exact', version: '1.0', data: zip({ 'one/x.txt': 'x', 'two/y.txt': 'y', 'readme.txt': 'no' }) },
  151: { mod: 15, name: 'Left out', version: '1.0', data: zip({ 'Out.esp': 'o' }) },
  161: { mod: 16, name: 'Fresh', version: '1.0', data: zip({ 'Fresh.esp': 'f' }) },
  // Nexus has the entry, but the CDN does not have the file.
  171: { mod: 17, name: 'Broken', version: '1.0', data: Buffer.alloc(0) },
};
const fileName = (id: number) => `${nexusFiles[id]!.name}-${nexusFiles[id]!.mod}-${id}.zip`;
const external = zip({ 'External.esp': 'e' });
const md5 = (b: Buffer | string) => createHash('md5').update(b).digest('hex');

/** Turns "old plugin" into "patched plugin" (BSDIFF40). */
const PATCH = Buffer.from(
  'QlNESUZGNDApAAAAAAAAAA4AAAAAAAAADgAAAAAAAABCWmg5MUFZJlNZnJ7lPgAAAEAARAkgADDNNBIaZwDxdyRThQkJye5T4EJaaDkXckU4UJAAAAAA' +
    'QlpoOTFBWSZTWS1WZHoAAAURgEAALuVGACAAMQDQAUwBpow2bN5II08LuSKcKEgWqzI9AA==',
  'base64',
);

/** Turns it into "pluginfixed"; its first step only moves in the old file. */
const PATCH_2 = Buffer.from(
  'QlNESUZGNDAsAAAAAAAAACUAAAAAAAAACwAAAAAAAABCWmg5MUFZJlNZgD9P2gAAAcAATwwgACGQ9EIYA4gm7Vq8XckU4UJCAP0/aEJaaDkxQVkmU1nFhUONAAAAQABQACAAIQCCgxdyRThQkMWFQ41CWmg5MUFZJlNZBtvJLgAAAQGAByAAQCAAIYNBmghccXckU4UJAG28kuA=',
  'base64',
);

const nexusMod = (id: number, more: Record<string, unknown> = {}) => {
  const f = nexusFiles[id]!;
  return {
    name: f.name,
    version: f.version,
    optional: false,
    domainName: GAME,
    source: { type: 'nexus', modId: f.mod, fileId: id, md5: md5(f.data), logicalFilename: f.name, tag: `t${f.mod}` },
    ...more,
  };
};
const after = (source: number, reference: number) => ({
  type: 'after',
  source: { tag: `t${source}` },
  reference: { tag: `t${reference}` },
});

const choices = {
  type: 'fomod',
  options: [{ name: 'Main', groups: [{ name: 'Body', choices: [{ name: 'B', idx: 1 }] }] }],
};
const common = [
  nexusMod(121, { choices }),
  // No other mod has the plugin, so it stays.
  nexusMod(101, { fileOverrides: ['C:\\Games\\Skyrim\\Data\\Base.esp'] }),
  { name: 'Preset', version: '1', optional: false, details: { type: 'enb' }, source: { type: 'bundle', fileExpression: 'Preset' } },
  { name: 'Bundled', version: '1', optional: false, source: { type: 'bundle', fileExpression: 'Bundled' } },
  nexusMod(131, { patches: { 'Patched.esp': '' } }),
  {
    name: 'External',
    version: '1',
    optional: false,
    source: { type: 'browse', url: 'https://example.test/x', md5: md5(external), fileSize: external.length, instructions: 'Take the zip' },
  },
];
/** Another mod provides this file. */
const override = { fileOverrides: ['C:\\Games\\Skyrim\\Data\\textures\\a.dds'] };
const plugins = (names: string[]) => names.map((name) => ({ name, enabled: name !== 'Patched.esp' }));
const manifests: Record<number, object> = {
  1: {
    info: { name: 'Test Collection', author: 'me', domainName: GAME, installInstructions: 'Read me' },
    mods: [
      // Before the mod it has to win over: only the rule puts it behind.
      nexusMod(111, override),
      ...common,
      nexusMod(141, {
        domainName: 'skyrim',
        hashes: [
          { path: 'x.txt', md5: md5('x') },
          { path: 'gone.txt', md5: md5('gone') },
        ],
      }),
      nexusMod(151, { optional: true }),
      nexusMod(171),
    ],
    modRules: [after(11, 10), after(12, 11), after(10, 99)],
    plugins: plugins(['Bundled.esp', 'Retex.esp', 'Base.esp', 'Patched.esp']),
    pluginRules: { plugins: [{ name: 'Retex.esp', after: ['Skyrim.esm'] }], groups: [] },
  },
  2: {
    info: { name: 'Test Collection', author: 'me', domainName: GAME },
    mods: [nexusMod(112, override), ...common, nexusMod(151, { optional: true }), nexusMod(161)],
    modRules: [after(11, 10), after(12, 11)],
    plugins: plugins(['Retex.esp', 'Base.esp', 'Fresh.esp', 'Patched.esp']),
    pluginRules: { plugins: [], groups: [] },
  },
};
const tweaks: Record<number, string> = { 1: '[Display]\nfShadow=2\niBlur=0\n', 2: '[Display]\nfShadow=3\niBlur=1\n' };
const archive = (revision: number) =>
  zip({
    'collection.json': JSON.stringify(manifests[revision]).replace('"Patched.esp":""', `"Patched.esp":"${patchCrc}"`),
    'bundled/Bundled/Bundled.esp': needs('Base.esp'),
    'bundled/Preset/enbseries.ini': 'enb',
    'bundled/Preset/enbseries/a.fx': 'fx',
    'patches/Patched/Patched.esp.diff': revision === 1 ? PATCH : PATCH_2,
    'INI Tweaks/Shadows [SkyrimPrefs].ini': tweaks[revision]!,
  });
/** CRC-32 of "old plugin". */
/** A plugin that needs another one. */
const needs = (master: string) => {
  const field = (type: string, data: Buffer) => {
    const head = Buffer.alloc(6);
    head.write(type, 0, 'latin1');
    head.writeUInt16LE(data.length, 4);
    return Buffer.concat([head, data]);
  };
  const body = Buffer.concat([field('HEDR', Buffer.alloc(12)), field('MAST', Buffer.from(`${master}\0`)), field('DATA', Buffer.alloc(8))]);
  const head = Buffer.alloc(24);
  head.write('TES4', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  head.writeUInt16LE(44, 20);
  return Buffer.concat([head, body]);
};
const patchCrc = 'ba8154d1';

// ----- mock Nexus --------------------------------------------------------------------------------

let newest = 1;
let premium = true;
const seen: string[] = [];

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  seen.push(url.pathname);
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const cdn = url.pathname.match(/^\/cdn\/(mod|collection)\/(\d+)$/);
  if (cdn) {
    const data = cdn[1] === 'mod' ? nexusFiles[Number(cdn[2])]!.data : archive(Number(cdn[2]));
    if (!data.length) return send(404, {});
    res.writeHead(200, { 'content-length': data.length });
    return res.end(data);
  }
  if (req.headers.apikey !== KEY) return send(401, { message: 'Please provide a valid API Key' });
  if (url.pathname === '/v1/users/validate.json')
    return send(200, { user_id: 7, name: 'tester', is_premium: premium, 'is_premium?': premium });
  const revision = url.pathname.match(/^\/v2\/collections\/1\/revisions\/(\d)\/download_link$/);
  if (revision) return send(200, { download_links: [{ name: 'Mock', short_name: 'Mock', URI: `${base}/cdn/collection/${revision[1]}` }] });
  const file = url.pathname.match(/\/files\/(\d+)\/download_link\.json$/);
  if (file) return send(200, [{ name: 'Mock', short_name: 'Mock', URI: `${base}/cdn/mod/${file[1]}` }]);
  if (url.pathname === '/v2/graphql') {
    let body = '';
    req.on('data', (d: Buffer) => (body += d.toString()));
    req.on('end', () => {
      const v = (JSON.parse(body) as { variables: { slug: string; revision: number | null } }).variables;
      const n = v.revision ?? newest;
      const m = manifests[n] as { mods: { optional: boolean; source: { type: string; fileId: number } }[] } | undefined;
      if (v.slug !== SLUG || !m) return send(200, { errors: [{ message: 'Not found', extensions: { code: 'NOT_FOUND' } }], data: null });
      send(200, {
        data: {
          collectionRevision: {
            revisionNumber: n,
            downloadLink: `/v2/collections/1/revisions/${n}/download_link`,
            totalSize: '1000',
            adultContent: false,
            gameVersions: [{ reference: '1.6.1170.0' }],
            collection: { name: 'Test Collection', summary: 'S', slug: SLUG, user: { name: 'me' }, game: { domainName: GAME } },
            externalResources: [{ name: 'External' }],
            modFiles: m.mods
              .filter((x) => x.source.type === 'nexus')
              .map((x) => {
                const f = nexusFiles[x.source.fileId]!;
                return {
                  fileId: x.source.fileId,
                  optional: x.optional,
                  file: {
                    modId: f.mod,
                    name: f.name,
                    version: f.version,
                    categoryId: 1,
                    sizeInBytes: String(f.data.length),
                    uri: fileName(x.source.fileId),
                    mod: { name: f.name, modCategory: { categoryId: 42 } },
                  },
                };
              }),
          },
        },
      });
    });
    return;
  }
  send(404, { message: 'Not found' });
});

// ----- checks ------------------------------------------------------------------------------------

let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
  if (!ok) failed++;
}

async function main() {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.STRIPTEASE_NEXUS_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { native } = await import('../native');
  const { initNexus, nxmEvents, nxmLink } = await import('../nexus');
  const { openUiSession } = await import('../sessions');

  const root = mkdtempSync(join(tmpdir(), 'striptease-collections-e2e-'));
  const inst = join(root, 'inst');
  const game = join(root, 'game');
  mkdirSync(join(game, 'Data'), { recursive: true });
  writeFileSync(join(game, 'SkyrimSE.exe'), '');
  native.createInstance(inst, game, 'Steam');
  // The user already has a mod called like one of the collection's.
  mkdirSync(join(inst, 'mods', 'Base'), { recursive: true });
  writeFileSync(join(inst, 'mods', 'Base', 'mine.txt'), 'mine');
  writeFileSync(join(inst, 'profiles', 'Default', 'modlist.txt'), '+Base\n');
  mkdirSync(join(inst, 'downloads'), { recursive: true });
  console.log(`instance: ${inst}`);

  initNexus();
  await native.nexusSetKey(KEY);
  const first = await openUiSession(inst, 'Default');

  const read = (...p: string[]) => readFileSync(join(inst, ...p), 'utf8');
  const file = (mod: string, path: string) => {
    const p = join(inst, 'mods', mod, path);
    return existsSync(p) ? readFileSync(p, 'utf8') : null;
  };
  /** Mods of the profile, highest priority first, as in the file. */
  const mods = (profile: string) =>
    read('profiles', profile, 'modlist.txt')
      .split(/\r?\n/)
      .filter((l) => /^[+-]/.test(l));
  const activePlugins = () =>
    read('profiles', 'Coll', 'plugins.txt')
      .split(/\r?\n/)
      .filter((l) => l && !l.startsWith('#'));

  // ----- preview and start -----
  const preview = (await native.collectionPreview(first.handle, `nxm://${GAME}/collections/${SLUG}/revisions/1`)) as CollectionPreview;
  check(
    'the preview names the collection and its files',
    preview.revision.name === 'Test Collection' && preview.revision.files.length === 7,
    preview,
  );
  check('the preview names files from elsewhere', preview.revision.external.join() === 'External' && !preview.installed);
  const wrong = await native.collectionPreview(first.handle, 'https://www.nexusmods.com/games/fallout4/collections/x').then(
    () => '',
    (e: Error) => e.message,
  );
  check('collections of other games are refused', /fallout4/.test(wrong), wrong);
  await native.collectionStart(first.handle, SLUG, 1, 'Coll', [151]);
  check(
    'the profile is new and has its own INI files',
    existsSync(join(inst, 'profiles', 'Coll', 'skyrimprefs.ini')) || existsSync(join(inst, 'profiles', 'Coll', 'SkyrimPrefs.ini')),
  );
  const prefs = join(
    inst,
    'profiles',
    'Coll',
    readdirSync(join(inst, 'profiles', 'Coll')).find((f) => f.toLowerCase() === 'skyrimprefs.ini')!,
  );
  writeFileSync(prefs, '[Display]\r\nfShadow=1\r\niBlur=5\r\n');

  const s = await openUiSession(inst, 'Coll');
  const view = async () => ((await native.collections(s.handle)) as CollectionView[])[0]!;
  const run = async () => {
    await native.collectionRun(s.handle, SLUG);
    for (let i = 0; i < 200; i++) {
      const v = await view();
      if (!v.live.running) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('the run does not end');
  };

  // ----- installation -----
  seen.length = 0;
  let v = await run();
  check('the run ends without an error', v.finished && !v.live.error, v);
  check('two mods need the user, one is left out', v.open === 2 && v.skipped === 1 && v.done === 7, v);
  const note = (name: string) => v.entries.find((e) => e.name === name)?.note ?? '';
  check('open mods say why', /not on Nexus/.test(note('External')) && !!note('Broken'), v.entries);
  check(
    'one request per file',
    seen.filter((p) => p.startsWith('/v1/')).every((p) => p.endsWith('/download_link.json')),
    seen,
  );
  check('an existing mod is not touched', file('Base', 'mine.txt') === 'mine' && file('Base (2)', 'Base.esp') === 'base');
  const order = mods('Coll');
  const enabled = order.filter((l) => l.startsWith('+')).map((l) => l.slice(1));
  check(
    'the rules set the order',
    enabled.indexOf('Skeleton') < enabled.indexOf('Retex') && enabled.indexOf('Retex') < enabled.indexOf('Base (2)'),
    order,
  );
  check('all of them are enabled, the others are not', enabled.length === 7 && order.includes('-Base'), order);
  check('other profiles list them disabled', mods('Default').includes('-Retex') && mods('Default').includes('+Base'), mods('Default'));
  check('the curator’s installer choice is used', file('Skeleton', 'body.txt') === 'B');
  check('installers see the other mods', file('Skeleton', 'patch.txt') === 'for Base');
  check('bundled mods are installed', !!file('Bundled', 'Bundled.esp')?.startsWith('TES4'));
  check('patches are applied', file('Patched', 'Patched.esp') === 'patched plugin', note('Patched'));
  check(
    'exact files only',
    file('Exact', 'x.txt') === 'x' && !file('Exact', 'readme.txt') && /1 of the curator/.test(note('Exact')),
    note('Exact'),
  );
  check(
    'files for the game folder go there',
    file('Preset', 'Root/enbseries.ini') === 'enb' && file('Preset', 'Root/enbseries/a.fx') === 'fx',
    readdirSync(join(inst, 'mods', 'Preset'), { recursive: true }),
  );
  check(
    'mods of another game are recorded as such',
    /gameName=Skyrim\r?\n/.test(file('Exact', 'meta.ini') ?? '') && /gameName=SkyrimSE\r?\n/.test(file('Retex', 'meta.ini') ?? ''),
    file('Exact', 'meta.ini'),
  );
  check(
    'a file override hides the copy of its mod',
    file('Retex', 'Textures/a.dds') === null &&
      file('Retex', 'Textures/a.dds.mohidden') === 'retex a' &&
      file('Retex', 'Textures/b.dds') === 'retex b' &&
      file('Base (2)', 'textures/a.dds') === 'base a',
    readdirSync(join(inst, 'mods', 'Retex'), { recursive: true }),
  );
  const listed = activePlugins();
  check(
    'plugins are active, masters before what needs them',
    listed.includes('*Retex.esp') && listed.indexOf('*Base.esp') >= 0 && listed.indexOf('*Base.esp') < listed.indexOf('*Bundled.esp'),
    listed,
  );
  check('a plugin the curator turned off is off', !listed.includes('*Patched.esp'), listed);
  check(
    'without LOOT the report says so',
    v.report.other.some((o) => o.includes('LOOT could not sort')),
    v.report,
  );
  check('INI values are set', readFileSync(prefs, 'utf8') === '[Display]\r\nfShadow=2\r\niBlur=0\r\n', readFileSync(prefs, 'utf8'));
  check('LOOT rules are added', read('.striptease', 'loot-rules.json').includes(`collection:${SLUG}`));
  check('rules without a mod are reported', v.report.unresolvedRules === 1, v.report);

  // ----- a file from elsewhere -----
  writeFileSync(join(inst, 'downloads', 'whatever.zip'), external);
  v = await run();
  check('a downloaded file is recognized', v.open === 1 && file('External', 'External.esp') === 'e', v.entries);
  const broken = v.entries.find((e) => e.name === 'Broken')!;
  await native.collectionSettle(s.handle, SLUG, broken.entry);
  v = await view();
  check('an open mod can be left out', v.open === 0 && v.skipped === 2, v);

  // ----- the user changes things -----
  const at = (name: string) => native.modIndex(s.handle, name)!;
  await native.moveMods(s.handle, [at('Bundled')], order.length + 1);
  await native.renameMod(s.handle, at('Patched'), 'My Patched');
  writeFileSync(prefs, '[Display]\r\nfShadow=2\r\niBlur=9\r\n');
  check('the moved mod is on top', mods('Coll')[0] === '+Bundled', mods('Coll'));
  check('nothing new yet', ((await native.collectionChanges(s.handle, SLUG)) as CollectionChanges).changes.length === 0);

  // ----- applying it again -----
  rmSync(join(inst, '.striptease', 'loot-rules.json'));
  for (const n of [1, 2]) {
    v = await run();
    check(
      `applied again (${n}): the user’s changes stay`,
      v.finished &&
        !v.live.error &&
        mods('Coll')[0] === '+Bundled' &&
        readFileSync(prefs, 'utf8') === '[Display]\r\nfShadow=2\r\niBlur=9\r\n',
      [v.live, mods('Coll'), readFileSync(prefs, 'utf8')],
    );
  }
  check('applied again: the LOOT rules are back', read('.striptease', 'loot-rules.json').includes(`collection:${SLUG}`));

  // ----- things that fail half way -----
  const statePath = join(inst, '.striptease', 'collections', SLUG, 'state.json');
  type Stored = { hidden: string[][]; dropped: string[]; entries: { modName: string }[] };
  const stored = () => JSON.parse(readFileSync(statePath, 'utf8')) as Stored;
  const locked = async <T>(path: string, mode: number, f: () => Promise<T>) => {
    const before = statSync(path).mode;
    chmodSync(path, mode);
    try {
      return await f();
    } finally {
      chmodSync(path, before);
    }
  };
  const ini = readFileSync(prefs, 'utf8');
  v = await locked(prefs, 0, run);
  check(
    'an INI file that cannot be read is not replaced',
    /cannot be read/.test(v.live.error ?? '') && readFileSync(prefs, 'utf8') === ini,
    v.live,
  );
  const shown = join(inst, 'mods', 'Retex', 'Textures', 'a.dds');
  renameSync(`${shown}.mohidden`, shown);
  writeFileSync(statePath, JSON.stringify({ ...stored(), hidden: [] }));
  v = await locked(join(inst, 'profiles', 'Coll'), 0o555, run);
  check('hidden files are remembered if the rest fails', !!v.live.error && stored().hidden.length === 1 && !existsSync(shown), [
    v.live,
    stored().hidden,
  ]);
  await native.analyzeSession(s.handle);
  native.pinPlugins(s.handle, ['Retex.esp'], 'last');
  v = await run();
  check(
    'and it works the next time; pinned plugins stay',
    v.finished && !v.live.error && activePlugins().at(-1) === '*Retex.esp',
    activePlugins(),
  );
  native.pinPlugins(s.handle, ['Retex.esp'], 'none');

  // ----- update -----
  newest = 2;
  const c = (await native.collectionChanges(s.handle, SLUG)) as CollectionChanges;
  const actions = Object.fromEntries(c.changes.map((x) => [x.name, x.action]));
  check(
    'the changes are found',
    actions['Retex'] === 'replace' && actions['Exact'] === 'remove' && actions['Fresh'] === 'install' && actions['Patched'] === 'reinstall',
    actions,
  );
  check('mods left out stay out', actions['Left out'] === 'keep' && c.revision === 2, actions);
  mkdirSync(join(inst, '.striptease', 'trash', 'mods'), { recursive: true });
  const failure = await locked(join(inst, '.striptease', 'trash', 'mods'), 0o555, () =>
    native.collectionUpdate(s.handle, SLUG, 2, []).then(
      () => '',
      (e: Error) => e.message,
    ),
  );
  check('mods that cannot be removed yet are remembered', /trash/.test(failure) && stored().dropped.join() === 'Exact', [
    failure,
    stored().dropped,
  ]);
  v = await run();
  check('the update is installed', v.revision === 2 && v.finished && !v.live.error && v.open === 0, v);
  check('a changed patch is applied', file('My Patched', 'Patched.esp') === 'pluginfixed', v.entries);
  check('the new version replaces the old one', file('Retex', 'Textures/b.dds') === 'retex2 b');
  check(
    'the override applies to the new version',
    file('Retex', 'Textures/a.dds.mohidden') === 'retex2 a' && file('Retex', 'Textures/a.dds') === null,
  );
  check(
    'removed and new mods',
    !existsSync(join(inst, 'mods', 'Exact')) && file('Fresh', 'Fresh.esp') === 'f' && mods('Coll').includes('+Fresh'),
  );
  check(
    'the old version is in the trash',
    readdirSync(join(inst, '.striptease', 'trash', 'mods')).some((d) => d.startsWith('Retex-')),
  );
  const now = mods('Coll');
  check('the user’s move is kept', now.indexOf('+Bundled') < now.indexOf('+Skeleton') && now.includes('+My Patched'), now);
  check(
    'INI: new value set, the user’s kept',
    readFileSync(prefs, 'utf8') === '[Display]\r\nfShadow=3\r\niBlur=9\r\n',
    readFileSync(prefs, 'utf8'),
  );
  check('LOOT rules that are gone are removed', !existsSync(join(inst, '.striptease', 'loot-rules.json')));
  check('only the new revision is kept', !readdirSync(join(inst, '.striptease', 'collections', SLUG)).some((f) => f.startsWith('1.')));

  // ----- removal -----
  const profile = await native.collectionRemove(s.handle, SLUG);
  check(
    'everything is removed, in all profiles',
    profile === 'Coll' && mods('Coll').join() === '-Base' && mods('Default').join() === '+Base',
    mods('Coll'),
  );
  check('the INI values are back', readFileSync(prefs, 'utf8') === '[Display]\r\nfShadow=1\r\niBlur=9\r\n', readFileSync(prefs, 'utf8'));
  check('no collection is left', ((await native.collections(s.handle)) as CollectionView[]).length === 0);

  // ----- a free account: a click per file, pausing, going on without a file -----
  premium = false;
  await native.nexusSetKey(KEY);
  for (const f of readdirSync(join(inst, 'downloads'))) rmSync(join(inst, 'downloads', f), { recursive: true });
  nxmLink(`nxm://${GAME}/collections/${SLUG}/revisions/2`);
  check('the UI gets links to collections', nxmEvents(0).at(-1)?.collection === true && !nxmEvents(0).at(-1)?.error, nxmEvents(0));
  await native.collectionStart(s.handle, SLUG, 2, 'Free', [151]);
  const free = await openUiSession(inst, 'Free');
  const until = async (what: (v: CollectionView) => boolean) => {
    for (let i = 0; i < 200; i++) {
      const now = ((await native.collections(free.handle)) as CollectionView[])[0]!;
      if (what(now)) return now;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`not reached: ${what.toString()}`);
  };
  await native.collectionRun(free.handle, SLUG);
  v = await until((x) => x.live.clicks.length === 5);
  check(
    'every file waits for a click on its page',
    v.live.clicks.every((c) => c.url.includes(`nexusmods.com/${GAME}/mods/`)),
    v.live,
  );
  const click = (mod: number, id: number) =>
    nxmLink(`nxm://${GAME}/mods/${mod}/files/${id}?key=k&expires=${Math.floor(Date.now() / 1000) + 600}&user_id=7`);
  click(10, 101);
  v = await until((x) => x.live.clicks.length === 4 && x.done >= 3);
  check('a clicked file is installed while the others wait', file('Base (2)', 'Base.esp') === 'base', v);
  native.collectionStop(free.handle, SLUG, false);
  v = await until((x) => !x.live.running);
  check('a pause keeps what is done', !v.finished && v.pending >= 4 && !v.live.error, v);
  await native.collectionRun(free.handle, SLUG);
  await until((x) => x.live.clicks.length === 4);
  await native.renameMod(free.handle, native.modIndex(free.handle, 'Base (2)')!, 'My base');
  const refused = await Promise.resolve()
    .then(() => native.renameProfile(inst, 'Free', 'Freed'))
    .then(
      () => '',
      (e: Error) => e.message,
    );
  check('the profile keeps its name during the installation', /being installed/.test(refused), refused);
  click(11, 112);
  await until((x) => x.live.clicks.length === 3);
  native.collectionStop(free.handle, SLUG, true);
  v = await until((x) => !x.live.running);
  check('it can finish without the rest', v.finished && v.pending === 0 && v.open === 4 && !v.live.error, v);
  check('the order is set for what is there', mods('Free').indexOf('+Retex') < mods('Free').indexOf('+My base'), mods('Free'));
  const names = stored().entries.map((e) => e.modName);
  check('a mod renamed during the installation is still known', names.includes('My base') && !names.includes('Base (2)'), names);

  // ----- a mod of the user, a renamed profile, damaged files -----
  await native.collectionSettle(free.handle, SLUG, v.entries.find((e) => e.name === 'Fresh')!.entry, 'Base', true);
  native.renameProfile(inst, 'Free', 'Freed');
  const only = async () => ((await native.collections(s.handle)) as CollectionView[])[0]!;
  v = await only();
  check('the collection follows its profile', v.profile === 'Freed' && v.own === 1, v);
  const stores = join(inst, '.striptease', 'collections', SLUG);
  writeFileSync(join(stores, '2.manifest.json'), '{');
  check('a damaged manifest is read from the archive again', (await only()).damaged === null);
  writeFileSync(join(stores, '2.manifest.json'), '{');
  rmSync(join(stores, '2.archive'));
  v = await only();
  check('a damaged collection is still listed', !!v.damaged && v.name === 'Test Collection', v);
  // Another session: the first one does not know what was installed in the other profile.
  const last = await openUiSession(inst, 'Default');
  await native.collectionRemove(last.handle, SLUG);
  check(
    'it can be removed, and the user’s mod stays',
    file('Base', 'mine.txt') === 'mine' && mods('Default').join() === '+Base' && !existsSync(join(inst, 'mods', 'My base')),
    readdirSync(join(inst, 'mods')),
  );

  server.close();
  if (!failed) rmSync(root, { recursive: true, force: true });
  console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
