// The AI CLIs the app can start (PLAN 4.6.8) and the one the user picked.
import type { AgentId, AgentLaunch, AgentStatus, Agents, TaskCall } from '../../../shared/backend-api';
import { writeProjectFiles } from '../project-files';
import { readAiSettings, updateAiSettings } from '../settings';
import { taskInfo } from '../tasks';
import { claude } from './claude';
import { codex } from './codex';
import { gemini } from './gemini';
import { opencode } from './opencode';
import type { AgentAdapter } from './types';

const ADAPTERS: readonly AgentAdapter[] = [claude, codex, gemini, opencode];

function selected(): AgentAdapter {
  const id = readAiSettings().agent;
  return ADAPTERS.find((a) => a.id === id) ?? claude;
}

function status(a: AgentAdapter): AgentStatus {
  const path = a.find();
  const { id, displayName, shortName, vendor, installUrl } = a;
  return { id, displayName, shortName, vendor, found: !!path, path, installUrl };
}

export function agents(): Agents {
  return { selected: selected().id, all: ADAPTERS.map(status) };
}

export function setAgent(id: AgentId): Agents {
  if (!ADAPTERS.some((a) => a.id === id)) throw new Error(`unknown AI CLI: ${id}`);
  updateAiSettings((s) => (s.agent = id));
  return agents();
}

/**
 * Writes the selected agent's project files into the instance folder and returns how to
 * start it with `task`; null when it is not installed.
 */
export function agentLaunch(instanceDir: string, bridge: string | null, task: TaskCall | null): AgentLaunch | null {
  const agent = selected();
  const cli = agent.find();
  if (!cli) return null;
  const ctx = { instanceDir, bridge };
  writeProjectFiles(instanceDir, agent.projectFiles(ctx));
  return { command: agent.launch(cli, task, ctx), task: task && taskInfo(task, agent.prompt(task)) };
}

/** Whether the selected agent is the foreground process (its command line `argv`). */
export function agentRunning(argv: string[]): boolean {
  return selected().isRunning(argv);
}
