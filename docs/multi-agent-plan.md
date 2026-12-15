# Plan: support AI CLIs besides Claude Code (Codex, Gemini CLI, opencode)

Status: implemented (phases 1–5); manual tests with Codex, Gemini CLI and opencode installed are still open. Written for an implementing agent; read it fully before
changing code. Repo rules apply (`AGENTS.md`: run `deslop-please` at the root and in
`app/`; code, comments and commits in English; `PLAN.md` stays German).

## Goal

The user picks which installed AI CLI the app uses. Every "… with Claude" button, the
terminal panel, the project files in the instance folder and the install dialogs work the
same way for that agent. Claude Code stays the default and must behave exactly as today.

First agents: **Claude Code** and **Codex CLI**. **Gemini CLI** and **opencode** afterwards
(phase 4). Each one after the first two should only need one small adapter file.

## Non-goals and hard rules

- **No writes outside the instance folder.** PLAN 4.6.8 says the app never installs,
  updates, logs in or configures a CLI, apart from project files in the instance folder.
  So nothing goes into `~/.codex/`, `~/.gemini/` and so on. Where an agent only takes
  something from global config, use command-line flags or the task-file fallback below.
- No agent of our own and no API calls to model providers. The app only starts the
  user's own CLI in the terminal panel.
- The MCP server (`app/src/utility/ai/mcp.ts`) and the stdio bridge
  (`bins/striptease-mcp`) stay as they are. They already work with any agent.
- `app/src/utility/e2e/eval-harness.ts` (`claude -p …`) is dev tooling and stays
  Claude-only. Only adjust it if a signature it uses changes.
- Files the user edited are never overwritten. Keep the hash tracking from
  `project-files.ts` (`.claude/.striptease-files.json`) and extend it to every file any
  adapter writes. Move the track file to `.striptease/agent-files.json` and migrate the
  old file's entries.

## Where Claude is wired in today

| Place | What is Claude-specific |
|---|---|
| `app/src/utility/ai/cli.ts` `findClaude()` | looks for the `claude` binary only. Returns `CliStatus` (`shared/backend-api.ts:405`). |
| `app/src/utility/ai/project-files.ts` | `CLAUDE_MD` and 16 command strings with `$ARGUMENTS` front matter. `writeProjectFiles()` writes `.mcp.json` plus `.claude/CLAUDE.md` and `.claude/commands/*.md`. `claudeCommand()` (line 468) is unused: delete it. |
| `app/src/utility/terminal.ts:10` | `CLAUDE` regex. `claudeRunning(id)` tells whether Claude is the foreground process of a pty. |
| `app/src/utility/utility.ts:159-160` | `cliStatus: () => findClaude()`, `writeProjectFiles: (dir) => writeProjectFiles(dir, bridge)` |
| `app/src/shared/backend-api.ts` | `CliStatus`, `ProjectFilesResult`, `cliStatus()`, `writeProjectFiles()`, `TerminalApi.claudeRunning` (~line 734) |
| `app/src/renderer/app/shell/workspace.ts:53` `TerminalRequest`, `:248` `runInTerminal(claudeCommand?)` | takes a **Claude slash command string** (`'/sort-mods'`, `'/place-new-mods "A" "B"'`). It builds `claude "/cmd"`, or `''` starts plain Claude. |
| `app/src/renderer/app/tools/terminal-panel.ts:158-175` | if Claude already runs, it types the slash command into the Claude prompt and sends Enter after 150 ms |
| 23 callers of `runInTerminal(...)` in the renderer | pass Claude slash commands: `skse-page`, `plugins-page`, `overview-page`, `install-ui`, `updates-page`, `logs-page`, `terminal-panel`, `mod-details`, `mod-list-page`, `change-views`, `changes-page`. Find them with `grep -rn "runInTerminal(" app/src/renderer`. |
| UI texts | "Check with Claude", "Start Claude Code", "Let Claude pick the options", `askClaude()`, tooltips mentioning `/review-install-options`, CSS class `st-claude` (`styles.css`). `install-ui.ts` alone has ~27 mentions. |
| `PLAN.md` 4.6.8 | describes Claude only (German, update in German) |

## Target design

```
renderer ── runInTerminal({ task: 'sort-mods', args: ['A', 'B'] } | null)
   │          (no agent syntax anywhere in the renderer)
   ▼
workspace ── backend.agentLaunch(instanceDir, task) → { command, prompt }
   │
utility/ai/tasks.ts       task catalogue: the 16 tasks + rules text, agent-neutral
utility/ai/agents/
   types.ts               AgentAdapter interface
   claude.ts  codex.ts    one adapter per agent (gemini.ts, opencode.ts in phase 4)
   index.ts               registry, selected agent, detection of all agents
utility/ai/project-files.ts  generic writer: takes files from the adapter, keeps hash tracking
```

### 1. Task catalogue: `app/src/utility/ai/tasks.ts`

Move the content of `project-files.ts` here as data and keep the text itself unchanged:

```ts
export type TaskId = 'check-after-update' | 'check-load-order' | 'sort-plugins' | /* … all 16 */;
export interface AgentTask {
  id: TaskId;
  description: string;      // today's front-matter `description`
  argumentHint?: string;    // today's `argument-hint`
  body: string;             // today's text after the front matter; `$ARGUMENTS` is the placeholder
}
export const TASKS: readonly AgentTask[];
export const RULES: string;  // today's CLAUDE_MD body, title adjusted so no agent is named
```

- Make the rules text agent-neutral: "the assistant" instead of "Claude". Some tasks
  reference others as `/sort-plugins` or `/pick-installer-options`. Write those as
  `{{task:sort-plugins}}` and let each adapter render the reference (Claude:
  `/sort-plugins`; prompt-only agents: "the task `sort-plugins`").
- `args` from the renderer is a `string[]`. Each adapter joins and quotes it the way its
  CLI expects (Claude today: `"A" "B"` with double quotes, see `mod-list-page.ts:1070`).

### 2. Adapter interface: `app/src/utility/ai/agents/types.ts`

```ts
export type AgentId = 'claude' | 'codex' | 'gemini' | 'opencode';

export interface AgentAdapter {
  id: AgentId;
  displayName: string;          // 'Claude Code', 'Codex', …
  shortName: string;            // 'Claude', 'Codex' (for button labels)
  installUrl: string;
  /** Executable names per platform plus extra default install dirs (like findClaude today). */
  find(): string | null;
  /** Foreground-process test for the terminal (replaces the CLAUDE regex). */
  isRunning(argv: string[]): boolean;
  /** Files relative to the instance folder; the generic writer handles tracking and merging. */
  projectFiles(ctx: { instanceDir: string; bridge: string | null }): ProjectFile[];
  /** Shell command that starts the agent, with an optional task. */
  launch(cli: string, task: TaskCall | null, ctx: LaunchCtx): string;
  /** Text typed into an already running agent for a task (one line, no Enter). */
  prompt(task: TaskCall): string;
}

export type ProjectFile =
  | { kind: 'text'; path: string; content: string }                       // tracked by hash
  | { kind: 'json-merge'; path: string; key: string[]; value: unknown }   // e.g. mcpServers.striptease
  | { kind: 'toml-merge'; path: string; table: string; value: unknown };  // only if really needed
```

Keep the interface narrow, because `deslop-please` flags `shallow-module` and
`field-leak`. The renderer sees none of this, only `AgentStatus` and launch results.

### 3. Task-file fallback (for agents without project-scoped commands)

Some agents cannot load custom commands from the project folder (Codex: prompts only in
`~/.codex/prompts`). For them:

- The adapter writes every task as `.striptease/agent-tasks/<task>.md`, a tracked text
  file. That is the task body with `{{task:…}}` references rendered as file names.
- `launch` and `prompt` produce one short line:
  `Do the task in .striptease/agent-tasks/sort-mods.md. Arguments: "A" "B"`
- Why: it is a single line, so it survives shell quoting on bash, zsh, fish and
  PowerShell, typing into a running TUI (no newline that would submit early), and
  agents without slash commands. Check that the rules text still says "never edit files
  in `.striptease/`". Reading the task files is fine; say so in the rules.

### 4. Settings and detection

- New global setting **`agent: AgentId`**, default `'claude'`. Store it in the existing
  `ai.json` (`app/src/utility/ai/changes.ts:70`, today `{ instances: { … autonomy } }`).
  It sits next to the autonomy setting and is utility-side. Add a small read/write pair
  there or in `agents/index.ts`. If more than one module ends up reading `ai.json`,
  consider moving the file handling into one module.
- Replace `CliStatus` with:
  ```ts
  export interface AgentStatus {
    id: AgentId; displayName: string; shortName: string;
    found: boolean; path: string | null; installUrl: string;
  }
  ```
  Backend API: `agents(): { selected: AgentId; all: AgentStatus[] }`,
  `setAgent(id: AgentId)`. `cliStatus()` becomes the status of the selected agent; keep
  it if that keeps the call sites simple. Update `utility.ts` and `backend-api.ts`.
- `writeProjectFiles(dir)` writes the selected agent's files. Writing the files of
  every found agent is also defensible (switching agents then needs no rewrite), but
  costs more clutter in the instance folder. **Decide: selected agent only** unless the
  user says otherwise.

### 5. Terminal

- `TerminalApi.claudeRunning(id)` → `agentRunning(id): boolean`. It uses the selected
  adapter's `isRunning` on `native.ptyForeground(id)`.
- `TerminalRequest`: `{ seq; command?: string; prompt?: string }`. `prompt` is typed
  into a running agent. Keep the existing Enter-after-150 ms behaviour
  (`terminal-panel.ts:166-171`) and its comment about pastes.
- `workspace.runInTerminal(task: TaskCall | null | undefined)`: `undefined` opens a
  plain shell; `null` starts the agent without a task (today `''`); a `TaskCall` starts
  it with that task. Call the backend for the launch command, so quoting stays in one
  place (today `shellQuote`/`shellArg` live in the renderer, `workspace.ts:283-288`).

### 6. Renderer

- Replace all 23 callers: `ws.runInTerminal('/sort-mods')` →
  `ws.runInTerminal({ task: 'sort-mods' })`;
  `'/place-new-mods ' + names.map(n => `"${n}"`).join(' ')` →
  `{ task: 'place-new-mods', args: names }`;
  `'/check-after-update ' + target` → `{ task: 'check-after-update', args: [target] }`.
  Import `TaskId` from `shared/` (move the type there, since the renderer must not import
  `utility/`).
- Labels come from the selected agent: `ws.agent()?.shortName ?? 'AI'`. Examples:
  "Check with {{ name }}", "Start {{ displayName }}", "Let {{ name }} pick the options".
  Rename `askClaude()` → `askAgent()` and `st-claude` → `st-ai` (CSS too).
- Tooltips that name a slash command (`/review-install-options`, `/place-new-mods`)
  should name the task neutrally or come from the adapter.
- The settings dialog (`instance/settings-dialog.ts`) gets an "AI assistant" select:
  only found agents are selectable, missing ones are listed with their install link. The
  goals text ("read by Claude") becomes neutral.
- `overview-page.ts:317-333` and `terminal-panel.ts:43` show the install hint for the
  selected agent.

## Per-agent details

**Check each item against the agent's current docs before implementing.** These CLIs
change fast; the facts below come from memory, not from verified docs.

### Claude Code (`claude.ts`)
- Find: today's logic from `cli.ts` (PATH, `~/.local/bin`, `~/.claude/local`; `.exe`/`.cmd` on Windows).
- isRunning: today's `CLAUDE` regex.
- Files: `.mcp.json` (merge `mcpServers.striptease`, as today), `.claude/CLAUDE.md`,
  `.claude/commands/<task>.md` with today's front matter. Option: write the rules once as
  `AGENTS.md` and let `CLAUDE.md` contain `@AGENTS.md`, if `AGENTS.md` is written for
  Codex/opencode anyway. Only do this if the resulting Claude behaviour is identical.
- Launch: `<cli> "/task args"`; prompt: `/task args`.
- **Acceptance: byte-identical project files and launch commands compared to today**,
  apart from the track-file move. Prove it with a snapshot comparison before/after.

### Codex CLI (`codex.ts`)
- Find: `codex` (npm global, Homebrew, `~/.local/bin`; `codex.cmd`/`.exe` on Windows).
- isRunning: `codex` binary or `@openai/codex` in argv.
- Rules: `AGENTS.md` in the instance folder (tracked text file).
- MCP: **no write to `~/.codex/config.toml`.** Options in order:
  1. `-c` config overrides on the command line
     (`codex -c 'mcp_servers.striptease.command="<bridge>"' -c 'mcp_servers.striptease.env={STRIPTEASE_INSTANCE="<dir>"}'`).
     Check the exact syntax and quoting on every shell.
  2. Project-scoped `.codex/config.toml`, if the installed Codex version reads it
     (possibly only for trusted projects).
- Tasks: task-file fallback (section 3).
- Launch: `<cli> <mcp overrides> "Do the task in …"`.
- Approval and sandbox mode: leave Codex's defaults. The app's change-set approval
  is the safety net; do not add `--full-auto` or similar.

### Gemini CLI (`gemini.ts`, phase 4)
- Files: `.gemini/settings.json` (merge `mcpServers.striptease`), `GEMINI.md` (rules),
  `.gemini/commands/<task>.toml` (`description`, `prompt` with `{{args}}`).
- Launch with a task: check whether `gemini -i "<prompt>"` (interactive with an initial
  prompt) exists; otherwise use the task-file line.

### opencode (`opencode.ts`, phase 4)
- Files: `opencode.json` (merge `mcp.striptease`, which has a different shape than
  `.mcp.json`), `AGENTS.md`, `.opencode/command/<task>.md`.

## Phases

Each phase ends green: `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm
test:mcp` in `app/`, and `deslop-please --allow .deslop-please.allow` at the root and in
`app/`. One commit per phase (Conventional Commits, English).

1. **Refactor without behaviour change.** Add `tasks.ts`, `agents/types.ts`,
   `agents/claude.ts`, `agents/index.ts` (registry with only Claude). Make
   `project-files.ts` a generic writer, and pass `TaskCall` objects from the renderer
   through `runInTerminal`. Rename `claudeRunning` → `agentRunning`. Check: project files
   and launch commands identical to before (snapshot test on a temporary instance
   folder containing a `ModOrganizer.ini`).
2. **Agent selection.** `AgentStatus`, the `agents()`/`setAgent()` API, the setting in
   `ai.json`, the select in the settings dialog, neutral UI labels and the `st-ai` class.
   With only Claude registered, the UI looks as before apart from the new select.
3. **Codex.** `agents/codex.ts`, the task-file fallback, the MCP command-line overrides,
   and `AGENTS.md`. Manual test with Codex installed: start it from the overview page,
   run `/sort-mods`, `/place-new-mods` with two names (first not running, then while it
   is already running), the FOMOD "pick the options" flow, and `ask_user` showing up in
   the app. Check that a change set it proposes appears on the Changes page.
4. **Gemini CLI and opencode.** One adapter each, the same manual test.
5. **Docs.** Update `PLAN.md` 4.6.8 in German: agent selection, the adapters, the
   no-global-config rule, the task-file fallback. Update `README.md` where Claude is named
   as the only option.

## Open questions for the user

- Write project files for the selected agent only, or for every installed agent? The
  plan assumes the selected agent only.
- Should the selection be global or per instance? The plan assumes global.
- `PLAN.md` 4.6.8 cites Anthropic's terms for embedding the CLI. Do the same release
  checks apply to the other vendors' terms (OpenAI Codex, Google Gemini)? This is not a
  code question, but it should be noted before release.
