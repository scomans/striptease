// State of the opened profile shared by the pages: session, analysis summary, and
// the tasks handed to the AI CLI in the terminal.
import { Injectable, computed, inject, signal } from '@angular/core';

import type {
  AgentId,
  AgentLaunch,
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
import { Pages } from './pages';
import { Prefs } from './prefs';
import { Backend } from './services';
import { type TerminalInput, TerminalTabs } from './terminal/terminal-tabs';

/** How often finished task tabs are looked for. */
const TAB_CHECK_MS = 30_000;

@Injectable({ providedIn: 'root' })
export class Workspace {
  private readonly backend = inject(Backend);
  private readonly pages = inject(Pages);
  private readonly prefs = inject(Prefs);
  private readonly terminals = inject(TerminalTabs);

  readonly session = signal<OpenResult | null>(null);
  readonly analysis = signal<AnalysisSummary | null>(null);
  readonly analyzing = signal(false);
  readonly analysisError = signal('');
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
  private aiLoop = 0;
  private analyzeTimer?: ReturnType<typeof setTimeout>;
  private statusTimer?: ReturnType<typeof setInterval>;
  private tabTimer?: ReturnType<typeof setInterval>;

  /** Opens another profile of the instance; the app shell, which opens sessions, sets it. */
  openProfile: (profile: string) => Promise<void> = () => Promise.resolve();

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
      void this.pages.go('tools');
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

  /** Closes the tabs of finished tasks after the time from the settings, while a session is open. */
  watchTaskTabs(): void {
    clearInterval(this.tabTimer);
    this.tabTimer = setInterval(() => {
      const minutes = this.prefs.closeTaskTabsAfter();
      if (minutes > 0 && !this.aiWaitsForUser()) this.terminals.closeOutdated(minutes * 60_000);
    }, TAB_CHECK_MS);
  }

  /**
   * Whether an AI CLI may be quiet because it waits: for an answer, for a decision on a
   * change set or its downloads, or to be allowed to take the mods to sort in. The state
   * does not tell which tab that is.
   */
  private aiWaitsForUser(): boolean {
    const ai = this.ai();
    return !ai || !!(ai.questions.length || ai.requested.length || ai.applying.length || ai.modsToPlace.length);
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
    if (task) await this.runTask(task, 'once');
    else if (this.session()) this.terminals.chat(task === null ? await this.launch(null) : undefined);
  }

  /**
   * Lets the AI CLI sort mods into the list. While it has not started on the mods handed
   * over before, these join them (one run for all); a closed CLI is started again.
   */
  async placeMods(names: string[]): Promise<void> {
    const s = this.session();
    if (!s || !names.length) return;
    const handOver = await (await this.backend.ready).queueModsToPlace(s.instanceDir, names);
    await this.runTask({ task: 'place-new-mods' }, handOver ? 'anew' : 'waiting');
  }

  /** Has the AI CLI pick the installer options of archives (one run for all); nothing is installed. */
  async pickInstallerOptions(installs: { mod: string; file: string }[]): Promise<void> {
    if (!installs.length) return;
    await this.runInTerminal({ task: 'pick-installer-options', args: installs.map((i) => `${i.mod} (archive: ${i.file})`) });
  }

  /** Forgets the mods waiting to be sorted in. */
  async clearModsToPlace(): Promise<void> {
    const s = this.session();
    if (s) await (await this.backend.ready).clearModsToPlace(s.instanceDir);
  }

  /**
   * Hands a task to the AI CLI: in a tab of its own, or in the one chat (settings).
   * `once`: not again while the same task waits or works; `anew`: in any case; `waiting`:
   * it was handed over before, so only a CLI that is gone needs it again.
   */
  private async runTask(call: TaskCall, how: 'once' | 'anew' | 'waiting'): Promise<void> {
    const launch = await this.launch(call);
    if (launch?.task && this.prefs.taskTabs()) this.terminals.run(launch.task, launch.command, how === 'anew');
    else if (this.session()) this.terminals.chat(launch && { ...launch, prompt: how === 'waiting' ? null : launch.prompt });
  }

  /** How to start the selected AI CLI; `undefined` when it is not installed. */
  private async launch(call: TaskCall | null): Promise<(TerminalInput & Pick<AgentLaunch, 'task'>) | undefined> {
    const s = this.session();
    if (!s) return undefined;
    const backend = await this.backend.ready;
    const [agents, launch] = await Promise.all([backend.agents(), backend.agentLaunch(s.instanceDir, call)]);
    this.agents.set(agents);
    return launch ? { ...launch, prompt: launch.task?.prompt ?? null } : undefined;
  }

  reset(): void {
    clearTimeout(this.analyzeTimer);
    clearInterval(this.statusTimer);
    clearInterval(this.tabTimer);
    this.aiLoop++;
    this.ai.set(null);
    this.writeStatus.set(null);
    this.editError.set('');
    this.analysis.set(null);
    this.analysisError.set('');
  }
}
