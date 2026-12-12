// Builds the app into dist/:
//   main.js, preload.js, utility.js, mcp-standalone.js   esbuild (Node/Electron side)
//   renderer/                                            Angular (ng build)
//   themes/                                              bundled themes
//   assets/                                              window icon
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync } from 'node:fs';

import { build } from 'esbuild';

const common = { bundle: true, sourcemap: true, logLevel: 'warning', target: 'es2024' };
const node = { ...common, platform: 'node', format: 'cjs', external: ['electron', '*.node'] };

mkdirSync('dist', { recursive: true });
await Promise.all([
  build({ ...node, entryPoints: ['src/main/main.ts'], outfile: 'dist/main.js' }),
  build({ ...node, entryPoints: ['src/preload/preload.ts'], outfile: 'dist/preload.js' }),
  build({ ...node, entryPoints: ['src/utility/utility.ts'], outfile: 'dist/utility.js' }),
  build({ ...node, entryPoints: ['src/utility/ai/mcp-standalone.ts'], outfile: 'dist/mcp-standalone.js' }),
]);
execFileSync('pnpm', ['exec', 'ng', 'build'], { stdio: 'inherit', shell: process.platform === 'win32' });
cpSync('themes', 'dist/themes', { recursive: true });
cpSync('assets', 'dist/assets', { recursive: true });
