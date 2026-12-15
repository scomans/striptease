// What the app needs to know about one AI CLI (PLAN 4.6.8). One adapter per CLI; the
// renderer never sees them, only `AgentStatus` and `AgentLaunch`.
import type { AgentId, TaskCall } from '../../../shared/backend-api';
import type { ProjectFile } from '../project-files';

/** Where the app's MCP bridge is and which instance it serves. */
export interface AgentContext {
  instanceDir: string;
  /** Path of `striptease-mcp`; null when it is not built. */
  bridge: string | null;
}

export interface AgentAdapter {
  id: AgentId;
  /** 'Claude Code', 'Codex', … */
  displayName: string;
  /** 'Claude', 'Codex', … (button labels) */
  shortName: string;
  /** 'Anthropic', 'OpenAI', … */
  vendor: string;
  installUrl: string;
  /** Path of the installed executable, or null. */
  find(): string | null;
  /** Whether a foreground process's command line is this CLI. */
  isRunning(argv: string[]): boolean;
  /** The files it needs in the instance folder (rules, tasks, the MCP server). */
  projectFiles(ctx: AgentContext): ProjectFile[];
  /** Shell command that starts the CLI at `cli`, with a task if there is one. */
  launch(cli: string, task: TaskCall | null, ctx: AgentContext): string;
  /** Text typed into the running CLI for a task (one line, no Enter). */
  prompt(task: TaskCall): string;
}
