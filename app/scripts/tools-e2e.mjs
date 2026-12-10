// Builds and runs the tool adapter end-to-end test (src/utility/e2e/tools-e2e.ts) with Node on
// a synthetic instance in a fresh temporary folder (own app configuration, fake launcher).
// The addon must be built (pnpm build:native).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { build } from 'esbuild';

await build({
  entryPoints: ['src/utility/e2e/tools-e2e.ts'],
  outfile: 'dist/tools-e2e.js',
  bundle: true,
  sourcemap: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2024',
  external: ['electron', '*.node'],
  logLevel: 'warning',
});
const root = mkdtempSync(join(tmpdir(), 'striptease-tools-e2e-'));
const env = { ...process.env, STRIPTEASE_TEST_ROOT: root, STRIPTEASE_CONFIG_DIR: join(root, 'config') };
const r = spawnSync(process.execPath, ['--enable-source-maps', 'dist/tools-e2e.js'], { stdio: 'inherit', env });
if (r.status === 0) rmSync(root, { recursive: true, force: true });
else console.log(`kept ${root}`);
process.exit(r.status ?? 1);
