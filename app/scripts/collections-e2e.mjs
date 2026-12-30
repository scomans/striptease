// Builds and runs the collections end-to-end test (src/utility/e2e/collections-e2e.ts) with Node.
// Needs STRIPTEASE_CONFIG_DIR (a test folder); it builds its own instance and mock Nexus.
// The addon must be built (pnpm build:native).
import { spawnSync } from 'node:child_process';

import { build } from 'esbuild';

await build({
  entryPoints: ['src/utility/e2e/collections-e2e.ts'],
  outfile: 'dist/collections-e2e.js',
  bundle: true,
  sourcemap: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2024',
  external: ['electron', '*.node'],
  logLevel: 'warning',
});
const r = spawnSync(process.execPath, ['--enable-source-maps', 'dist/collections-e2e.js'], { stdio: 'inherit' });
process.exit(r.status ?? 1);
