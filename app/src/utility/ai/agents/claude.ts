// Claude Code: project-scoped MCP server (`.mcp.json`), rules in `.claude/CLAUDE.md` and
// one slash command per task in `.claude/commands/`.
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { TaskCall } from '../../../shared/backend-api';
import { findExecutable, shellArg, shellPath } from '../cli';
import { RULES, TASKS, renderRefs, taskById } from '../tasks';
import type { ProjectFile } from '../project-files';
import type { AgentAdapter } from './types';

/** Claude Code's command line or executable (native install, npm package, Windows). */
const CLAUDE = /(^|[\\/])claude(\.exe|\.cmd)?$|[\\/]claude[\\/]versions[\\/]|claude-code/i;

const slashRef = (id: string) => `/${id}`;

/** `/task args`: names of a list in double quotes, other arguments as they are. */
function slashCommand(call: TaskCall): string {
  const args = call.args ?? [];
  const text = taskById(call.task).argList ? args.map((a) => `"${a}"`) : args;
  return [`/${call.task}`, ...text].join(' ');
}

function commandFile(t: (typeof TASKS)[number]): string {
  // YAML: a hint that contains double quotes goes in single quotes.
  const hint =
    t.argumentHint === undefined
      ? ''
      : t.argumentHint.includes('"')
        ? `argument-hint: '${t.argumentHint}'\n`
        : `argument-hint: "${t.argumentHint}"\n`;
  return `---\ndescription: ${t.description}\n${hint}---\n${renderRefs(t.body, slashRef)}`;
}

export const claude: AgentAdapter = {
  id: 'claude',
  displayName: 'Claude Code',
  shortName: 'Claude',
  vendor: 'Anthropic',
  installUrl: 'https://docs.anthropic.com/en/docs/claude-code/setup',
  // Default locations of the native installer and the npm-local install.
  find: () => findExecutable('claude', [join(homedir(), '.local', 'bin'), join(homedir(), '.claude', 'local')]),
  isRunning: (argv) => argv.some((a) => CLAUDE.test(a)),
  projectFiles: ({ instanceDir, bridge }) => {
    const files: ProjectFile[] = [];
    if (bridge) {
      files.push({
        kind: 'json-merge',
        path: '.mcp.json',
        key: ['mcpServers', 'striptease'],
        value: { type: 'stdio', command: bridge, args: [], env: { STRIPTEASE_INSTANCE: instanceDir } },
      });
    }
    files.push({ kind: 'text', path: '.claude/CLAUDE.md', content: renderRefs(RULES, slashRef) });
    for (const t of TASKS) files.push({ kind: 'text', path: `.claude/commands/${t.id}.md`, content: commandFile(t) });
    return files;
  },
  launch: (cli, task) => shellPath(cli) + (task ? ` ${shellArg(slashCommand(task))}` : ''),
  prompt: slashCommand,
};
