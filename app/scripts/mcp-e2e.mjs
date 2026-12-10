// Builds and runs the MCP end-to-end test (src/utility/e2e/mcp-e2e.ts) with Node.
// Needs STRIPTEASE_TEST_INSTANCE (a test copy with a STRIPTEASE_TEST_COPY file) and
// STRIPTEASE_CONFIG_DIR; the addon must be built (pnpm build:native).
import { spawnSync } from 'node:child_process';

import { build } from 'esbuild';

await build({
  entryPoints: ['src/utility/e2e/mcp-e2e.ts'],
  outfile: 'dist/mcp-e2e.js',
  bundle: true,
  sourcemap: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2024',
  external: ['electron', '*.node'],
  logLevel: 'warning',
});
const r = spawnSync(process.execPath, ['--enable-source-maps', 'dist/mcp-e2e.js'], { stdio: 'inherit' });
process.exit(r.status ?? 1);
