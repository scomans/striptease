// Builds the Rust addon with @napi-rs/cli:
//   app/native/striptease.node     the addon (git-ignored)
//   app/src/shared/native.d.ts     generated TypeScript types (committed, so `pnpm typecheck`
//                                  works without a Rust toolchain; CI checks it is current)
// SQLite is compiled from source (`bundled-sqlite`) so the addon has no system dependency.
import { execFileSync } from 'node:child_process';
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
    '../crates/striptease-napi/Cargo.toml',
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
console.log('native addon -> app/native/striptease.node, types -> app/src/shared/native.d.ts');
