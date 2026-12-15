// Builds and runs the AI CLI adapter test (src/utility/e2e/agents-e2e.ts) with Node in a
// fresh temporary folder: own app configuration, HOME and PATH with fake CLIs only.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { build } from 'esbuild';

await build({
  entryPoints: ['src/utility/e2e/agents-e2e.ts'],
  outfile: 'dist/agents-e2e.js',
  bundle: true,
  sourcemap: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2024',
  external: ['electron', '*.node'],
  logLevel: 'warning',
});
const root = mkdtempSync(join(tmpdir(), 'striptease-agents-e2e-'));
const env = {
  ...process.env,
  STRIPTEASE_TEST_ROOT: root,
  STRIPTEASE_CONFIG_DIR: join(root, 'config'),
  HOME: join(root, 'home'),
  USERPROFILE: join(root, 'home'),
  PATH: join(root, 'bin'),
};
const r = spawnSync(process.execPath, ['--enable-source-maps', 'dist/agents-e2e.js'], { stdio: 'inherit', env });
if (r.status === 0) rmSync(root, { recursive: true, force: true });
else console.log(`kept ${root}`);
process.exit(r.status ?? 1);
