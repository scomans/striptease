// One tab of the terminal panel (PLAN 4.6.8): the user's shell in the instance folder, where
// their own AI CLI runs. xterm.js is loaded lazily, so it costs nothing until first opened.
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  untracked,
  viewChild,
} from '@angular/core';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';

import { TerminalService, Trpc } from '../../shell/services';
import { type TerminalInput, type TerminalTab, TerminalTabs } from '../../shell/terminal/terminal-tabs';
import { copyFromTerminal } from './terminal-clipboard';
import { switchWindow } from './switch-window';

@Component({
  selector: 'st-terminal-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './terminal-view.html',
  styleUrl: './terminal-view.css',
})
export class TerminalView {
  private readonly terminals = inject(TerminalService);
  private readonly trpc = inject(Trpc).client;
  readonly tabs = inject(TerminalTabs);
  readonly tab = input.required<TerminalTab>();
  readonly cwd = input.required<string>();
  private readonly host = viewChild.required<ElementRef<HTMLDivElement>>('host');

  /** What a queued task waits for. */
  readonly waitsFor = computed(() => {
    const names = this.tab().task?.changes ? this.tabs.changing() : [];
    return names.length ? `“${names.join('”, “')}”` : 'other tasks';
  });

  private term?: Terminal;
  private fit?: FitAddon;
  private size?: ResizeObserver;
  private id?: number;
  private unlisten?: () => void;
  private starting?: Promise<void>;
  private destroyed = false;

  constructor() {
    const injector = inject(Injector);
    afterNextRender(() => {
      this.watchSize();
      // The shell of a queued task starts with the task.
      effect(
        () => {
          if (!this.tab().queued()) untracked(() => (this.starting ??= this.start()));
        },
        { injector },
      );
    });
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.size?.disconnect();
      this.unlisten?.();
      if (this.id !== undefined) void this.kill(this.id);
      this.term?.dispose();
    });
  }

  focus(): void {
    void this.starting?.then(() => this.term?.focus());
  }

  /** After the terminal changed windows: xterm and the size observer belong to a window. */
  moved(): void {
    if (this.term) switchWindow(this.term, this.host().nativeElement);
    this.watchSize();
  }

  /** A new shell after the last one ended. */
  async restart(): Promise<void> {
    await this.spawn();
    this.focus();
  }

  private watchSize() {
    const host = this.host().nativeElement;
    this.size?.disconnect();
    this.size = new (host.ownerDocument.defaultView ?? window).ResizeObserver(() => this.fit?.fit());
    this.size.observe(host);
  }

  private async start() {
    const [{ Terminal }, { FitAddon }, { WebLinksAddon }] = await Promise.all([
      import('@xterm/xterm'),
      import('@xterm/addon-fit'),
      import('@xterm/addon-web-links'),
    ]);
    if (this.destroyed) return;
    const host = this.host().nativeElement;
    const style = getComputedStyle(document.documentElement);
    this.term = new Terminal({
      fontFamily: style.getPropertyValue('--st-font-mono') || 'monospace',
      fontSize: 13,
      cursorBlink: true,
      scrollback: 5000,
      theme: { background: '#0e0f12' },
      // OSC 8 links (AI CLIs print them) open in the system browser, not in a new
      // Electron window and without xterm's confirm dialog.
      linkHandler: { activate: (_event, uri) => this.openLink(uri), allowNonHttpProtocols: false },
    });
    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    this.term.loadAddon(new WebLinksAddon((_event, uri) => this.openLink(uri)));
    copyFromTerminal(this.term, host, (text) => void this.trpc.copyText.mutate(text));
    this.term.open(host);
    // Started while the panel is in a window of its own.
    if (host.ownerDocument !== document) switchWindow(this.term, host);
    this.fit.fit();
    this.term.onData((d) => void this.send(d));
    this.term.onResize(({ cols, rows }) => {
      if (this.id !== undefined) void this.terminals.ready.then((t) => t.resize(this.id!, cols, rows));
    });
    await this.spawn();
    this.tab().attach((input) => this.type(input));
  }

  private async spawn() {
    const t = await this.terminals.ready;
    const term = this.term!;
    const tab = this.tab();
    tab.exited.set(false);
    const id = await t.open(this.cwd(), term.cols, term.rows);
    if (this.destroyed) {
      await this.kill(id);
      return;
    }
    this.id = id;
    this.unlisten?.();
    this.unlisten = this.terminals.listen(id, (ev) => {
      if (ev.kind === 'data' && ev.data) {
        term.write(ev.data);
        tab.printed();
      }
      if (ev.kind === 'exit') {
        term.write(`\r\n[process exited with code ${ev.exitCode ?? '?'}]\r\n`);
        tab.exited.set(true);
        this.id = undefined;
      }
    });
  }

  private async type({ command, prompt }: TerminalInput) {
    const t = await this.terminals.ready;
    if (this.id === undefined || !(await t.agentRunning(this.id))) {
      await this.send(command + '\r');
      return;
    }
    // The AI CLI is open: the task goes to its prompt (Enter separately, so it is not
    // taken as part of a paste).
    if (prompt === null) return;
    await this.send(prompt);
    await new Promise((r) => setTimeout(r, 150));
    await this.send('\r');
  }

  private async send(data: string) {
    if (this.id === undefined) return;
    await (await this.terminals.ready).write(this.id, data);
  }

  private async kill(id: number) {
    await (await this.terminals.ready).kill(id);
  }

  private openLink(uri: string) {
    void this.trpc.openLink.mutate(uri).catch(() => undefined);
  }
}
