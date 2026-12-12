// Builds the Rust addon with @napi-rs/cli:
//   app/native/striptease.node     the addon (git-ignored)
//   app/src/shared/native.d.ts     generated TypeScript types (committed, so `pnpm typecheck`
//                                  works without a Rust toolchain; CI checks it is current)
//   app/native/bin/                helper binaries: striptease-mcp (stdio bridge for AI CLIs)
//                                  and striptease-launch (git-ignored)
// SQLite is compiled from source (`bundled-sqlite`) so the addon has no system dependency.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const debug = process.argv.includes('--debug');
execFileSync(
  'pnpm',
  [
    'exec',
    'napi',
    'build',
    '--manifest-path',
    '../bins/striptease-napi/Cargo.toml',
    '--package-json-path',
    'package.json',
    '--output-dir',
    'native',
    '--dts',
    '../src/shared/native.d.ts',
    '--features',
    'bundled-sqlite',
    ...(debug ? [] : ['--release']),
  ],
  { cwd: app, stdio: 'inherit', shell: process.platform === 'win32' },
);
const helpers = ['striptease-mcp', 'striptease-launch'];
// striptease-launch links SQLite through striptease-index; without the bundled copy the
// Windows link step looks for a system sqlite3.lib that does not exist.
execFileSync(
  'cargo',
  ['build', ...(debug ? [] : ['--release']), ...helpers.flatMap((h) => ['-p', h]), '--features', 'striptease-index/bundled-sqlite'],
  { cwd: join(app, '..'), stdio: 'inherit' },
);
const exe = process.platform === 'win32' ? '.exe' : '';
mkdirSync(join(app, 'native', 'bin'), { recursive: true });
for (const h of helpers) {
  copyFileSync(join(app, '..', 'target', debug ? 'debug' : 'release', h + exe), join(app, 'native', 'bin', h + exe));
}
console.log('native addon -> app/native/striptease.node, types -> app/src/shared/native.d.ts, helpers -> app/native/bin');
