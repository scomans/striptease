// OpenAI Codex CLI: rules in `AGENTS.md`, tasks as task files (Codex loads custom prompts
// only from ~/.codex). The MCP server goes on the command line (`-c`), since a project
// `.codex/config.toml` is only read in trusted projects and the app never writes ~/.codex.
// Approval and sandbox modes stay Codex's defaults; the change-set approval is the app's.
import { findExecutable, shellArg, shellPath, tomlString, userBinDirs } from '../cli';
import { taskFiles, taskLine } from './task-files';
import type { AgentAdapter } from './types';

/** npm launcher (`codex.js`), native binary, release archive name. */
const CODEX = /(^|[\\/])codex(\.exe|\.cmd|\.js)?$|[\\/]@openai[\\/]codex|(^|[\\/])codex-(x86_64|aarch64)-/i;

export const codex: AgentAdapter = {
  id: 'codex',
  displayName: 'Codex',
  shortName: 'Codex',
  vendor: 'OpenAI',
  installUrl: 'https://github.com/openai/codex#quickstart',
  find: () => findExecutable('codex', userBinDirs()),
  isRunning: (argv) => argv.some((a) => CODEX.test(a)),
  projectFiles: () => taskFiles('AGENTS.md'),
  launch: (cli, task, { instanceDir, bridge }) => {
    const parts = [shellPath(cli)];
    if (bridge) {
      const server = `{command=${tomlString(bridge)}, args=[], env={STRIPTEASE_INSTANCE=${tomlString(instanceDir)}}}`;
      parts.push('-c', shellArg(`mcp_servers.striptease=${server}`));
    }
    if (task) parts.push(shellArg(taskLine(task)));
    return parts.join(' ');
  },
  prompt: taskLine,
};
