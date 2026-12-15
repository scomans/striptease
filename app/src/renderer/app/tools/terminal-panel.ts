// Terminal panel (PLAN 4.6.8): the user's shell in the instance folder, where they run
// their own AI CLI. xterm.js is loaded lazily, so it costs nothing until first opened.
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  afterNextRender,
  ElementRef,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';

const HEIGHT_KEY = 'striptease.terminalHeight';
const MIN_HEIGHT = 120;

import { TerminalService, Trpc } from '../shell/services';
import { Workspace } from '../shell/workspace';

@Component({
  selector: 'st-terminal-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[style.height.px]': 'open() ? height() : null', '[class.closed]': '!open()' },
  template: `
    @if (open()) {
      <div class="grip" title="Drag to resize" (pointerdown)="startResize($event)" (dblclick)="height.set(null)"></div>
    }
    <!-- The whole bar opens and closes the terminal (see the constructor); the button is
         its keyboard access. -->
    <div #bar class="bar" [title]="open() ? 'Hide terminal' : 'Show terminal'">
      <button class="toggle" type="button" [attr.aria-expanded]="open()" (click)="$event.stopPropagation(); toggle()">
        <span class="st-icon" style="--icon: var(--st-icon-terminal)" aria-hidden="true"></span>
        <strong>Terminal</strong>
      </button>
      <span class="muted mono">{{ cwd() }}</span>
      <span class="st-spacer"></span>
      @if (ws.agent(); as cli) {
        @if (!cli.found) {
          <span class="warn">{{ cli.displayName }} is not installed.</span>
          <button class="st-button" (click)="$event.stopPropagation(); openInstallPage(cli.installUrl)">Installation guide</button>
        }
      }
      @if (exited()) {
        <button class="st-button" (click)="$event.stopPropagation(); restart()">New shell</button>
      }
      <button
        class="st-button ghost st-ai"
        type="button"
        [title]="'Starts ' + (ws.agent()?.displayName ?? 'the AI CLI') + ' in the terminal (or goes to it, when it already runs)'"
        (click)="$event.stopPropagation(); ws.runInTerminal(null)"
      >
        {{ ws.agentName() }}
      </button>
    </div>
    <div class="term" #host></div>
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      flex: none;
      min-height: 0;
      height: 38%;
      max-height: calc(100vh - 160px);
      border-top: 1px solid var(--st-color-border);
      background: #0e0f12;
    }
    .grip {
      height: 5px;
      margin-top: -3px;
      flex: none;
      cursor: ns-resize;
      position: relative;
      z-index: 1;
    }
    .grip:hover {
      background: var(--st-color-accent, var(--st-color-border));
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
    :host(.closed) {
      height: auto;
    }
    :host(.closed) .term {
      display: none;
    }
    .bar {
      cursor: pointer;
      user-select: none;
    }
    .bar:hover {
      background: var(--st-color-row-hover);
    }
    .toggle {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 0;
      border: 0;
      background: none;
      color: inherit;
      font: inherit;
      cursor: pointer;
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
  readonly open = this.ws.terminalOpen;
  private readonly bar = viewChild.required<ElementRef<HTMLDivElement>>('bar');

  toggle() {
    this.open.update((o) => !o);
  }
  /** Height set by dragging the top edge (`null`: the default share of the window). */
  readonly height = signal<number | null>(loadHeight());
  private term?: Terminal;
  private fit?: FitAddon;
  private id?: number;
  private unlisten?: () => void;
  private lastSeq = 0;
  private starting?: Promise<void>;

  constructor() {
    const resize = new ResizeObserver(() => this.resize());
    // A click anywhere on the bar toggles (its buttons stop their clicks).
    afterNextRender(() => this.bar().nativeElement.addEventListener('click', () => this.toggle()));
    // The bar is always there; the shell starts when the terminal is first opened.
    effect(() => {
      const req = this.ws.terminalRequest();
      if (!this.open()) return;
      untracked(() => {
        void this.ensure().then(async () => {
          if (req && req.seq !== this.lastSeq) {
            this.lastSeq = req.seq;
            const t = await this.terminals.ready;
            if (req.command !== undefined && this.id !== undefined && (await t.agentRunning(this.id))) {
              // The AI CLI is open: the task goes to its prompt (Enter separately, so it
              // is not taken as part of a paste).
              if (req.prompt) {
                await this.send(req.prompt);
                await new Promise((r) => setTimeout(r, 150));
                await this.send('\r');
              }
            } else if (req.command) await this.send(req.command + '\r');
          }
          this.term?.focus();
        });
      });
    });
    effect(() => resize.observe(this.host().nativeElement));
    // Dialogs leave the open terminal free (the overlay ends above it; styles.css), so
    // the user can work with the AI CLI in it while an installer stays open.
    const root = document.documentElement.style;
    const panel = new ResizeObserver(([e]) => root.setProperty('--st-terminal-h', `${e?.borderBoxSize[0]?.blockSize ?? 0}px`));
    panel.observe(inject<ElementRef<HTMLElement>>(ElementRef).nativeElement);
    inject(DestroyRef).onDestroy(() => {
      panel.disconnect();
      root.removeProperty('--st-terminal-h');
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
    const [{ Terminal }, { FitAddon }, { WebLinksAddon }] = await Promise.all([
      import('@xterm/xterm'),
      import('@xterm/addon-fit'),
      import('@xterm/addon-web-links'),
    ]);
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

  private openLink(uri: string) {
    void this.trpc.openLink.mutate(uri).catch(() => undefined);
  }

  startResize(down: PointerEvent) {
    if (down.button !== 0) return;
    down.preventDefault();
    const grip = down.target as HTMLElement;
    grip.setPointerCapture(down.pointerId);
    const startY = down.clientY;
    const startHeight = (grip.parentElement as HTMLElement).getBoundingClientRect().height;
    const move = (ev: PointerEvent) => {
      const max = Math.max(MIN_HEIGHT, window.innerHeight - 160);
      this.height.set(Math.round(Math.min(max, Math.max(MIN_HEIGHT, startHeight + startY - ev.clientY))));
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      saveHeight(this.height());
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  }

  openInstallPage(url: string) {
    void this.trpc.openExternal.mutate(url);
  }
}

function loadHeight(): number | null {
  try {
    const v = Number(localStorage.getItem(HEIGHT_KEY));
    return v >= MIN_HEIGHT ? v : null;
  } catch {
    return null;
  }
}

function saveHeight(height: number | null) {
  try {
    if (height === null) localStorage.removeItem(HEIGHT_KEY);
    else localStorage.setItem(HEIGHT_KEY, String(height));
  } catch {
    // Storage unavailable: the height just is not remembered.
  }
}
