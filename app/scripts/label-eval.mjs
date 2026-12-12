// Builds and runs the /label-mods behaviour eval (src/utility/e2e/label-eval.ts); see there.
// Needs STRIPTEASE_TEST_INSTANCE (a test copy with a STRIPTEASE_TEST_COPY file) and
// STRIPTEASE_CONFIG_DIR; the addon must be built (pnpm build:native).
import { spawnSync } from 'node:child_process';

import { build } from 'esbuild';

await build({
  entryPoints: ['src/utility/e2e/label-eval.ts'],
  outfile: 'dist/label-eval.js',
  bundle: true,
  sourcemap: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2024',
  external: ['electron', '*.node'],
  logLevel: 'warning',
});
const r = spawnSync(process.execPath, ['--enable-source-maps', 'dist/label-eval.js'], { stdio: 'inherit' });
process.exit(r.status ?? 1);
