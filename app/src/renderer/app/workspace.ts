// State of the opened profile shared by the pages: session, analysis summary, current
// page, cross-page requests (open the mod list with a filter, run a command in the
// terminal).
import { Injectable, inject, signal } from '@angular/core';

import type { AnalysisSummary, CliStatus, EditResult, OpenResult, WriteStatus } from '../../shared/backend-api';
import { Backend } from './services';

export type Page = 'overview' | 'mods' | 'plugins' | 'skse' | 'executables' | 'overwrite';

/** A command for the terminal panel; `seq` makes repeated requests distinct. */
export interface TerminalRequest {
  seq: number;
  command?: string;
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
  readonly terminalOpen = signal(false);
  readonly terminalRequest = signal<TerminalRequest | null>(null);
  readonly cli = signal<CliStatus | null>(null);
  /** Read-only state of the instance (MO2 or another app has it open). */
  readonly writeStatus = signal<WriteStatus | null>(null);
  /** Increases after every edit of the session (pages reload their rows). */
  readonly editSeq = signal(0);
  /** Last error of an edit, shown as a banner by the app shell. */
  readonly editError = signal('');
  private seq = 0;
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

  /**
   * Opens the terminal in the instance folder. With `claudeCommand` (e.g.
   * `/check-after-update`), writes the project files first and starts Claude Code with it.
   */
  async runInTerminal(claudeCommand?: string): Promise<void> {
    const s = this.session();
    if (!s) return;
    const backend = await this.backend.ready;
    let command: string | undefined;
    if (claudeCommand !== undefined) {
      const cli = await backend.cliStatus();
      this.cli.set(cli);
      if (!cli.found || !cli.path) {
        this.terminalOpen.set(true);
        return;
      }
      await backend.writeProjectFiles(s.instanceDir);
      command = shellQuote(cli.path) + (claudeCommand ? ` "${claudeCommand}"` : '');
    }
    this.terminalOpen.set(true);
    this.terminalRequest.set({ seq: ++this.seq, command });
  }

  reset(): void {
    clearTimeout(this.analyzeTimer);
    clearInterval(this.statusTimer);
    this.writeStatus.set(null);
    this.editError.set('');
    this.analysis.set(null);
    this.analysisError.set('');
    this.page.set('overview');
    this.modFlagRequest.set(null);
  }
}

function shellQuote(path: string): string {
  // PowerShell needs the call operator for quoted paths.
  if (navigator.userAgent.includes('Windows')) return `& "${path}"`;
  return /^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
}
