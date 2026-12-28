// The tabs of the terminal panel: the shell with the user's own chat, and one tab per task
// handed to the AI CLI, so every task has a context of its own. The panel shows them
// (tools/terminal-panel).
import { Injectable, type Signal, type WritableSignal, computed, signal } from '@angular/core';

import type { AgentLaunch, AgentTaskInfo } from '../../../../shared/backend-api';
import { type FinishedItem, type TaskState, outdated, startable } from './task-queue';

/**
 * An AI CLI redraws its progress at least every second while it works. Without output for
 * this long it is finished or waits for the user.
 */
const QUIET_MS = 5000;

/** What goes into a terminal to start the AI CLI, or to give a running one a task. */
export type TerminalInput = Pick<AgentLaunch, 'command'> & {
  /** Typed into a CLI that already runs; null: leave it alone. */
  prompt: string | null;
};

export class TerminalTab implements FinishedItem {
  private readonly current: WritableSignal<TaskState>;
  readonly state: Signal<TaskState>;
  readonly queued = computed(() => this.state() === 'queued');
  readonly working = computed(() => this.state() === 'working');
  /** The shell ended. */
  readonly exited = signal(false);
  readonly title: string;
  readonly changes: boolean;
  private readonly terminal = Promise.withResolvers<(input: TerminalInput) => Promise<void>>();
  private quiet?: ReturnType<typeof setTimeout>;
  private stoppedAt: number | null = null;
  private closed = false;

  /**
   * `task`: null for the shell with the user's own chat; otherwise the tab is queued and
   * `command` starts it. `onIdle` runs whenever the work in it has stopped.
   */
  constructor(
    readonly task: AgentTaskInfo | null,
    private readonly command: string,
    private readonly onIdle: () => void,
  ) {
    this.current = signal(task ? 'queued' : 'idle');
    this.state = this.current.asReadonly();
    this.title = task?.title ?? 'Terminal';
    this.changes = task?.changes ?? false;
  }

  idleSince(): number | null {
    return this.stoppedAt;
  }

  /** Starts a queued task, whether or not it is its turn. */
  start(): void {
    if (!this.queued()) return;
    this.printed();
    this.type({ command: this.command, prompt: null });
  }

  /** Something was printed: the tab works until it stays quiet. */
  printed(): void {
    if (this.closed) return;
    this.current.set('working');
    this.stoppedAt = null;
    clearTimeout(this.quiet);
    this.quiet = setTimeout(() => {
      this.stoppedAt = Date.now();
      this.current.set('idle');
      this.onIdle();
    }, QUIET_MS);
  }

  /** The terminal is ready for input. */
  attach(type: (input: TerminalInput) => Promise<void>): void {
    this.terminal.resolve(type);
  }

  type(input: TerminalInput): void {
    void this.terminal.promise.then((type) => type(input));
  }

  /** Ends the tab, unless something works in it and `confirm` says no. */
  close(confirm: (question: string) => boolean): boolean {
    if (this.working() && !confirm(`“${this.title}” is still working. End it?`)) return false;
    this.closed = true;
    clearTimeout(this.quiet);
    return true;
  }
}

@Injectable({ providedIn: 'root' })
export class TerminalTabs {
  /** Whether the terminal shows. */
  readonly open = signal(false);
  private readonly list = signal<readonly TerminalTab[]>([]);
  readonly tabs = this.list.asReadonly();
  private readonly selected = signal<TerminalTab | null>(null);
  readonly active = this.selected.asReadonly();
  /** Changes whenever the active terminal should get the keyboard. */
  readonly focusSeq = signal(0);

  /** Names of the working tasks that change the setup (queued ones wait for them). */
  readonly changing = computed(() =>
    this.list()
      .filter((t) => t.changes && t.working())
      .map((t) => t.title),
  );

  /** Shows the shell with the user's own chat, with `input` typed into it. */
  chat(input?: TerminalInput): void {
    const tab = this.list().find((t) => !t.task) ?? this.add(null, '');
    if (input) tab.type(input);
    this.show(tab);
  }

  /**
   * Gives a task a tab of its own; it starts as soon as the others allow it. The same task
   * is not started twice while it waits or works, unless it is asked for `anew`.
   */
  run(task: AgentTaskInfo, command: string, anew: boolean): void {
    const same = this.list().findLast((t) => t.task?.prompt === task.prompt && (t.queued() || t.working()));
    if (same && !anew) {
      this.show(same);
      return;
    }
    this.show(this.add(task, command));
    this.startNext();
  }

  show(tab: TerminalTab): void {
    this.selected.set(tab);
    this.open.set(true);
    this.focusSeq.update((n) => n + 1);
  }

  /** Shows the terminal as it was left. */
  reopen(): void {
    const tab = this.selected();
    if (tab) this.show(tab);
    else this.chat();
  }

  /** Ends the tab with everything that runs in it; while something works, `confirm` decides. */
  close(tab: TerminalTab, confirm: (question: string) => boolean): void {
    const wasActive = this.selected() === tab;
    if (!this.remove(tab, confirm)) return;
    if (wasActive) this.focusSeq.update((n) => n + 1);
    this.startNext();
  }

  /**
   * Ends the tabs of tasks that changed the setup and have been idle for `afterMs`. The
   * keyboard stays where it is: the user may be typing somewhere else.
   */
  closeOutdated(afterMs: number): void {
    for (const t of outdated(this.list(), Date.now(), afterMs)) this.remove(t, () => false);
  }

  /** Takes the tab out of the list; its neighbour shows instead. */
  private remove(tab: TerminalTab, confirm: (question: string) => boolean): boolean {
    const i = this.list().indexOf(tab);
    if (i < 0 || !tab.close(confirm)) return false;
    const left = this.list().filter((t) => t !== tab);
    this.list.set(left);
    if (!left.length) this.open.set(false);
    if (this.selected() === tab) this.selected.set(left[Math.min(i, left.length - 1)] ?? null);
    return true;
  }

  /** Ends all tabs (the instance was closed). */
  closeAll(): void {
    for (const t of this.list()) t.close(() => true);
    this.list.set([]);
    this.selected.set(null);
    this.open.set(false);
  }

  /** The user's own chat comes first, tasks in the order they were asked for. */
  private add(task: AgentTaskInfo | null, command: string): TerminalTab {
    const tab = new TerminalTab(task, command, () => this.startNext());
    this.list.update((l) => (task ? [...l, tab] : [tab, ...l]));
    return tab;
  }

  private startNext(): void {
    for (const t of startable(this.list().filter((x) => x.task))) t.start();
  }
}
