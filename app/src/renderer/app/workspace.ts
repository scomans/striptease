// State of the opened profile shared by the pages: session, analysis summary, current
// page, cross-page requests (open the mod list with a filter, run a command in the
// terminal).
import { Injectable, inject, signal } from '@angular/core';

import type { AnalysisSummary, CliStatus, OpenResult } from '../../shared/backend-api';
import { Backend } from './services';

export type Page = 'overview' | 'mods' | 'plugins' | 'skse';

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
  /** Flag mask the mod list should apply when it is shown next. */
  readonly modFlagRequest = signal<{ flags: number } | null>(null);
  readonly terminalOpen = signal(false);
  readonly terminalRequest = signal<TerminalRequest | null>(null);
  readonly cli = signal<CliStatus | null>(null);
  private seq = 0;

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
