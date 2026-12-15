// State of the opened profile shared by the pages: session, analysis summary, current
// page, cross-page requests (open the mod list with a filter, run a command in the
// terminal).
import { Injectable, computed, inject, signal } from '@angular/core';

import type {
  AgentId,
  AgentStatus,
  Agents,
  AiState,
  AnalysisSummary,
  EditResult,
  OpenResult,
  ToolRun,
  ToolRunRequest,
  TaskCall,
  WriteStatus,
} from '../../../shared/backend-api';
import { Backend } from './services';

export type Page =
  | 'overview'
  | 'mods'
  | 'plugins'
  | 'data'
  | 'archives'
  | 'saves'
  | 'skse'
  | 'world'
  | 'logs'
  | 'updates'
  | 'executables'
  | 'tools'
  | 'overwrite'
  | 'changes';

/** Header tabs in their order. */
export const PAGES: { id: Page; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'mods', label: 'Mods' },
  { id: 'plugins', label: 'Plugins' },
  { id: 'data', label: 'Data' },
  { id: 'archives', label: 'Archives' },
  { id: 'saves', label: 'Saves' },
  { id: 'skse', label: 'SKSE' },
  { id: 'world', label: 'World' },
  { id: 'logs', label: 'Logs' },
  { id: 'updates', label: 'Updates' },
  { id: 'executables', label: 'Run' },
  { id: 'tools', label: 'Tools' },
  { id: 'overwrite', label: 'Overwrite' },
  { id: 'changes', label: 'Changes' },
];

/** A command for the terminal panel; `seq` makes repeated requests distinct. */
export interface TerminalRequest {
  seq: number;
  /** Typed into the shell: the command line that starts the AI CLI. */
  command?: string;
  /** With the AI CLI already running in the terminal: typed into it instead (if any). */
  prompt?: string;
}

@Injectable({ providedIn: 'root' })
export class Workspace {
  private readonly backend = inject(Backend);

  readonly session = signal<OpenResult | null>(null);
  readonly analysis = signal<AnalysisSummary | null>(null);
  readonly analyzing = signal(false);
  readonly analysisError = signal('');
  readonly page = signal<Page>('overview');
  /** Plugins the plugin page should scroll to and select when it is shown next. */
  readonly pluginFocus = signal<{ names: string[] } | null>(null);
  /** Flag mask the mod list should apply when it is shown next. */
  readonly modFlagRequest = signal<{ flags: number } | null>(null);
  /** Mod the mod list should scroll to and select when it is shown next. */
  readonly modFocus = signal<{ name: string } | null>(null);
  readonly terminalOpen = signal(false);
  readonly terminalRequest = signal<TerminalRequest | null>(null);
  /** The AI CLIs and the selected one (PLAN 4.6.8); null until first loaded. */
  readonly agents = signal<Agents | null>(null);
  /** The selected AI CLI. */
  readonly agent = computed<AgentStatus | null>(() => {
    const a = this.agents();
    return a?.all.find((x) => x.id === a.selected) ?? null;
  });
  /** Name of the selected AI CLI for labels ('Claude'). */
  readonly agentName = computed(() => this.agent()?.shortName ?? 'AI');
  /** Read-only state of the instance (MO2 or another app has it open). */
  readonly writeStatus = signal<WriteStatus | null>(null);
  /** Increases after every edit of the session (pages reload their rows). */
  readonly editSeq = signal(0);
  /** Last error of an edit, shown as a banner by the app shell. */
  readonly editError = signal('');
  /** Open change sets, questions and autonomy of the instance (live, see `watchAi`). */
  readonly ai = signal<AiState | null>(null);
  /** Increases when the executables list was saved (the header's Run button reloads). */
  readonly executablesSeq = signal(0);
  /** Increases when a tool run was started from another page (the Tools page reloads). */
  readonly toolSeq = signal(0);
  private seq = 0;
  private aiLoop = 0;
  private analyzeTimer?: ReturnType<typeof setTimeout>;
  private statusTimer?: ReturnType<typeof setInterval>;

  /** Bookkeeping after an edit: counts, reload signal and a deferred fresh analysis. */
  afterEdit(r?: EditResult, delayMs = 1500): void {
    const s = this.session();
    if (s && r) this.session.set({ ...s, modCount: r.modCount, activeCount: r.activeCount });
    this.editSeq.update((n) => n + 1);
    clearTimeout(this.analyzeTimer);
    this.analyzeTimer = setTimeout(() => void this.analyze(true), delayMs);
  }

  /** Runs an edit; errors go to the banner (and the write status is refreshed). */
  async edit<T>(f: () => Promise<T>): Promise<T | undefined> {
    this.editError.set('');
    try {
      return await f();
    } catch (e) {
      this.editError.set((e as Error).message);
      void this.pollWriteStatus();
      return undefined;
    }
  }

  /**
   * Starts a tool action from any page and shows the Tools page with the run. Errors go
   * to the banner.
   */
  async runTool(req: ToolRunRequest): Promise<ToolRun | undefined> {
    const s = this.session();
    if (!s) return undefined;
    const run = await this.edit(async () => (await this.backend.ready).toolRun(s.instanceDir, s.profile, req));
    if (run) {
      this.toolSeq.update((n) => n + 1);
      this.page.set('tools');
    }
    return run;
  }

  async pollWriteStatus(): Promise<void> {
    const s = this.session();
    if (!s) return;
    try {
      const st = await (await this.backend.ready).writeStatus(s.handle);
      const cur = this.writeStatus();
      if (this.session()?.handle === s.handle && (cur?.readOnly !== st.readOnly || cur?.reason !== st.reason)) this.writeStatus.set(st);
    } catch {
      // session closed meanwhile
    }
  }

  /** Watches the write status while a session is open (cheap: cached in the backend). */
  watchWriteStatus(): void {
    clearInterval(this.statusTimer);
    void this.pollWriteStatus();
    this.statusTimer = setInterval(() => void this.pollWriteStatus(), 3000);
  }

  /**
   * Follows the backend's event feed (long poll) while a session is open: change sets the
   * AI proposes or applies, questions, and edits made outside the UI (apply, undo,
   * restore), after which the pages reload.
   */
  watchAi(): void {
    const loop = ++this.aiLoop;
    void (async () => {
      const backend = await this.backend.ready;
      let editSeq = -1;
      while (loop === this.aiLoop) {
        const s = this.session();
        if (!s) return;
        let since = 0;
        try {
          const st = await backend.aiState(s.instanceDir);
          if (loop !== this.aiLoop) return;
          this.ai.set(st);
          since = st.seq;
          if (editSeq >= 0 && st.editSeq !== editSeq) await this.reloadAfterExternalEdit();
          editSeq = st.editSeq;
          await backend.aiWait(since, 25_000);
        } catch {
          // backend restarting or session gone: retry a bit later
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    })();
  }

  /** Brings the session's counts up to date after the backend changed the lists. */
  private async reloadAfterExternalEdit(): Promise<void> {
    const s = this.session();
    if (!s) return;
    try {
      const r = await (await this.backend.ready).refreshSession(s.handle);
      if (this.session()?.handle === s.handle) this.afterEdit(r, 300);
    } catch (e) {
      this.editError.set((e as Error).message);
    }
  }

  /** Runs a change-set action; the event feed then reloads the pages. */
  async aiAction<T>(f: () => Promise<T>): Promise<T | undefined> {
    const r = await this.edit(f);
    // Pick up the new state at once instead of waiting for the next event.
    const s = this.session();
    if (s) {
      try {
        const st = await (await this.backend.ready).aiState(s.instanceDir);
        if (this.session()?.handle === s.handle) this.ai.set(st);
      } catch {
        // ignored
      }
    }
    return r;
  }

  async analyze(force = false): Promise<void> {
    const s = this.session();
    if (!s) return;
    this.analyzing.set(true);
    this.analysisError.set('');
    try {
      const summary = await (await this.backend.ready).analyze(s.handle, force);
      if (this.session()?.handle === s.handle) this.analysis.set(summary);
    } catch (e) {
      this.analysisError.set((e as Error).message);
    } finally {
      this.analyzing.set(false);
    }
  }

  /** Re-reads the per-state counts (after notes/tags changed). */
  async refreshCounts(): Promise<void> {
    const s = this.session();
    const a = this.analysis();
    if (!s || !a) return;
    const counts = await (await this.backend.ready).modFlagCounts(s.handle);
    this.analysis.set({ ...a, flagCounts: counts });
  }

  showMods(flags: number): void {
    this.modFlagRequest.set({ flags });
    this.page.set('mods');
  }

  /** Switches to the mod list with the named mod scrolled into view and selected. */
  showMod(name: string): void {
    this.modFocus.set({ name });
    this.page.set('mods');
  }

  async loadAgents(): Promise<void> {
    this.agents.set(await (await this.backend.ready).agents());
  }

  async setAgent(id: AgentId): Promise<void> {
    this.agents.set(await (await this.backend.ready).setAgent(id));
  }

  /**
   * Opens the terminal in the instance folder. With a task (or `null` for none), writes
   * the project files first and starts the selected AI CLI with it; `undefined` opens a
   * plain shell.
   */
  async runInTerminal(task?: TaskCall | null): Promise<void> {
    const s = this.session();
    if (!s) return;
    let launch: { command?: string; prompt?: string } = {};
    if (task !== undefined) {
      const backend = await this.backend.ready;
      const [agents, started] = await Promise.all([backend.agents(), backend.agentLaunch(s.instanceDir, task)]);
      this.agents.set(agents);
      if (started) launch = { command: started.command, prompt: started.prompt ?? undefined };
    }
    this.terminalOpen.set(true);
    this.terminalRequest.set({ seq: ++this.seq, ...launch });
  }

  reset(): void {
    clearTimeout(this.analyzeTimer);
    clearInterval(this.statusTimer);
    this.aiLoop++;
    this.ai.set(null);
    this.writeStatus.set(null);
    this.editError.set('');
    this.analysis.set(null);
    this.analysisError.set('');
    this.page.set('overview');
    this.modFlagRequest.set(null);
    this.modFocus.set(null);
  }
}
