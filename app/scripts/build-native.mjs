// Builds the Rust addon and copies it to app/native/striptease.node.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
execFileSync('cargo', ['build', '--release', '-p', 'striptease-napi'], { cwd: root, stdio: 'inherit' });
const lib = {
  linux: 'libstriptease_napi.so',
  win32: 'striptease_napi.dll',
  darwin: 'libstriptease_napi.dylib',
}[process.platform];
mkdirSync(join(root, 'app', 'native'), { recursive: true });
copyFileSync(join(root, 'target', 'release', lib), join(root, 'app', 'native', 'striptease.node'));
console.log('native addon -> app/native/striptease.node');
