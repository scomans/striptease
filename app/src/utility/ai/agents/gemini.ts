// Google Gemini CLI: rules in `GEMINI.md`, the MCP server in `.gemini/settings.json`,
// tasks as task files, started with `-i` (interactive with a first prompt). Gemini reads
// the project settings only once the user trusts the folder; it asks itself.
import { findExecutable, shellArg, shellPath, userBinDirs } from '../cli';
import { taskFiles, taskLine } from './task-files';
import type { AgentAdapter } from './types';

/** Native binary or the npm package's script. */
const GEMINI = /(^|[\\/])gemini(\.exe|\.cmd)?$|[\\/]@google[\\/]gemini-cli[\\/]/i;

export const gemini: AgentAdapter = {
  id: 'gemini',
  displayName: 'Gemini CLI',
  shortName: 'Gemini',
  vendor: 'Google',
  installUrl: 'https://github.com/google-gemini/gemini-cli#-installation',
  find: () => findExecutable('gemini', userBinDirs()),
  isRunning: (argv) => argv.some((a) => GEMINI.test(a)),
  projectFiles: ({ instanceDir, bridge }) => [
    ...(bridge
      ? [
          {
            kind: 'json-merge' as const,
            path: '.gemini/settings.json',
            key: ['mcpServers', 'striptease'],
            value: { command: bridge, args: [], env: { STRIPTEASE_INSTANCE: instanceDir } },
          },
        ]
      : []),
    ...taskFiles('GEMINI.md'),
  ],
  launch: (cli, task) => shellPath(cli) + (task ? ` -i ${shellArg(taskLine(task))}` : ''),
  prompt: taskLine,
};
