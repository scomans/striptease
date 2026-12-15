// opencode (v2): rules in `AGENTS.md`, the MCP server in `opencode.json` (`mcp.servers`),
// tasks as task files, started with `--prompt`.
import { homedir } from 'node:os';
import { join } from 'node:path';

import { findExecutable, shellArg, shellPath, userBinDirs } from '../cli';
import { taskFiles, taskLine } from './task-files';
import type { AgentAdapter } from './types';

/** Native binary, the npm launcher (`opencode.cjs`) or its package. */
const OPENCODE = /(^|[\\/])opencode(\.exe|\.cmd|\.cjs)?$|[\\/]@opencode[\\/]cli/i;

export const opencode: AgentAdapter = {
  id: 'opencode',
  displayName: 'opencode',
  shortName: 'opencode',
  vendor: 'open source',
  installUrl: 'https://opencode.ai/docs/',
  // The install script puts it in ~/.opencode/bin.
  find: () => findExecutable('opencode', [join(homedir(), '.opencode', 'bin'), ...userBinDirs()]),
  isRunning: (argv) => argv.some((a) => OPENCODE.test(a)),
  projectFiles: ({ instanceDir, bridge }) => [
    ...(bridge
      ? [
          {
            kind: 'json-merge' as const,
            path: 'opencode.json',
            key: ['mcp', 'servers', 'striptease'],
            value: { type: 'local', command: [bridge], environment: { STRIPTEASE_INSTANCE: instanceDir } },
          },
        ]
      : []),
    ...taskFiles('AGENTS.md'),
  ],
  launch: (cli, task) => shellPath(cli) + (task ? ` --prompt ${shellArg(taskLine(task))}` : ''),
  prompt: taskLine,
};
