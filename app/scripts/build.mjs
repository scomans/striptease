// Bundles main, preload, utility and renderer with esbuild.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';

const common = { bundle: true, sourcemap: true, logLevel: 'warning', target: 'es2024' };
const node = { ...common, platform: 'node', format: 'cjs', external: ['electron', '*.node'] };

mkdirSync('dist', { recursive: true });
await Promise.all([
  build({ ...node, entryPoints: ['src/main/main.ts'], outfile: 'dist/main.js' }),
  build({ ...node, entryPoints: ['src/preload/preload.ts'], outfile: 'dist/preload.js' }),
  build({ ...node, entryPoints: ['src/utility/utility.ts'], outfile: 'dist/utility.js' }),
  build({ ...node, entryPoints: ['src/utility/mcp-standalone.ts'], outfile: 'dist/mcp-standalone.js' }),
  build({ ...common, platform: 'browser', format: 'iife', entryPoints: ['src/renderer/renderer.ts'], outfile: 'dist/renderer.js' }),
]);
copyFileSync('src/renderer/index.html', 'dist/index.html');
