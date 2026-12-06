// Terminal panel (PLAN 4.6.8): the user's shell in the instance folder, where they run
// their own AI CLI. xterm.js is loaded lazily, so it costs nothing until first opened.
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';

import { TerminalService, Trpc } from './services';
import { Workspace } from './workspace';

@Component({
  selector: 'st-terminal-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="bar">
      <strong>Terminal</strong>
      <span class="muted mono">{{ cwd() }}</span>
      <span class="st-spacer"></span>
      @if (ws.cli(); as cli) {
        @if (!cli.found) {
          <span class="warn">Claude Code is not installed.</span>
          <button class="st-button" (click)="openInstallPage(cli.installUrl)">Installation guide</button>
        }
      }
      @if (exited()) {
        <button class="st-button" (click)="restart()">New shell</button>
      }
      <button class="st-button ghost" title="Hide terminal" (click)="ws.terminalOpen.set(false)">Hide</button>
    </div>
    <div class="term" #host></div>
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      min-height: 0;
      border-top: 1px solid var(--st-color-border);
      background: #0e0f12;
    }
    .bar {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      height: 32px;
      padding: 0 var(--st-space-3);
      background: var(--st-color-surface);
      flex: none;
      font-size: var(--st-font-size-small);
    }
    .warn {
      color: var(--st-color-warning);
    }
    .term {
      flex: 1;
      min-height: 0;
      padding: 4px 0 0 8px;
    }
  `,
})
export class TerminalPanel {
  readonly ws = inject(Workspace);
  private readonly terminals = inject(TerminalService);
  private readonly trpc = inject(Trpc).client;
  readonly cwd = input.required<string>();
  private readonly host = viewChild.required<ElementRef<HTMLDivElement>>('host');

  readonly exited = signal(false);
  private term?: Terminal;
  private fit?: FitAddon;
  private id?: number;
  private unlisten?: () => void;
  private lastSeq = 0;
  private starting?: Promise<void>;

  constructor() {
    const resize = new ResizeObserver(() => this.resize());
    effect(() => {
      const req = this.ws.terminalRequest();
      untracked(() => {
        void this.ensure().then(async () => {
          if (req && req.seq !== this.lastSeq) {
            this.lastSeq = req.seq;
            if (req.command) await this.send(req.command + '\r');
          }
        });
      });
    });
    effect(() => resize.observe(this.host().nativeElement));
    inject(DestroyRef).onDestroy(() => {
      resize.disconnect();
      void this.kill();
      this.term?.dispose();
    });
  }

  private ensure(): Promise<void> {
    this.starting ??= this.start();
    return this.starting;
  }

  private async start() {
    const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
    const style = getComputedStyle(document.documentElement);
    this.term = new Terminal({
      fontFamily: style.getPropertyValue('--st-font-mono') || 'monospace',
      fontSize: 13,
      cursorBlink: true,
      scrollback: 5000,
      theme: { background: '#0e0f12' },
    });
    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    this.term.open(this.host().nativeElement);
    this.fit.fit();
    this.term.onData((d) => void this.send(d));
    this.term.onResize(({ cols, rows }) => {
      if (this.id !== undefined) void this.terminals.ready.then((t) => t.resize(this.id!, cols, rows));
    });
    await this.spawn();
    this.term.focus();
  }

  private async spawn() {
    const t = await this.terminals.ready;
    const term = this.term!;
    this.exited.set(false);
    const id = await t.open(this.cwd(), term.cols, term.rows);
    this.id = id;
    this.unlisten?.();
    this.unlisten = this.terminals.listen(id, (ev) => {
      if (ev.kind === 'data' && ev.data) term.write(ev.data);
      if (ev.kind === 'exit') {
        term.write(`\r\n[process exited with code ${ev.exitCode ?? '?'}]\r\n`);
        this.exited.set(true);
        this.id = undefined;
      }
    });
  }

  async restart() {
    await this.spawn();
    this.term?.focus();
  }

  private async send(data: string) {
    if (this.id === undefined) return;
    await (await this.terminals.ready).write(this.id, data);
  }

  private resize() {
    if (!this.fit || !this.term) return;
    this.fit.fit();
  }

  private async kill() {
    this.unlisten?.();
    if (this.id !== undefined) await (await this.terminals.ready).kill(this.id);
  }

  openInstallPage(url: string) {
    void this.trpc.openExternal.mutate(url);
  }
}
