// Terminal panel (PLAN 4.6.8): a bar, the tabs (shell/terminal-tabs.ts) with a terminal each
// (terminal-view), and the window they can be moved to.
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
  viewChildren,
} from '@angular/core';

import { Trpc } from '../../shell/services';
import { type TerminalTab, TerminalTabs } from '../../shell/terminal/terminal-tabs';
import { Workspace } from '../../shell/workspace';
import { TerminalView } from '../terminal-view/terminal-view';
import { openTerminalWindow } from './terminal-window';

const HEIGHT_KEY = 'striptease.terminalHeight';
const MIN_HEIGHT = 120;

const STATE_TEXT = {
  queued: 'waits for its turn',
  working: 'working',
  idle: 'finished, or waiting for you',
};

@Component({
  selector: 'st-terminal-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [TerminalView],
  host: { '[style.height.px]': 'docked() ? height() : null', '[class.closed]': '!docked()' },
  templateUrl: './terminal-panel.html',
  styleUrl: './terminal-panel.css',
})
export class TerminalPanel {
  readonly ws = inject(Workspace);
  readonly tabs = inject(TerminalTabs);
  private readonly trpc = inject(Trpc).client;
  readonly cwd = input.required<string>();
  private readonly injector = inject(Injector);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef);
  /** Tabs and terminals: what moves to the detached window. */
  private readonly content = viewChild.required<ElementRef<HTMLDivElement>>('content');
  private readonly bar = viewChild.required<ElementRef<HTMLDivElement>>('bar');
  private readonly views = viewChildren(TerminalView);
  private readonly activeView = computed(() => this.views().find((v) => v.tab() === this.tabs.active()));

  readonly stateText = STATE_TEXT;
  /** A lone shell needs no tab. */
  readonly showTabs = computed(() => this.tabs.tabs().some((t) => t.task));

  /** The terminal is in a window of its own; the panel keeps only its bar. */
  readonly detached = signal(false);
  /** The terminal shows in the panel. */
  readonly docked = computed(() => this.tabs.open() && !this.detached());
  private window: Window | null = null;

  /** Height set by dragging the top edge (`null`: the default share of the window). */
  readonly height = signal<number | null>(loadHeight());

  constructor() {
    // A click anywhere on the bar toggles (its buttons stop their clicks).
    afterNextRender(() => this.bar().nativeElement.addEventListener('click', () => this.toggle()));
    effect(() => {
      this.tabs.focusSeq();
      if (this.tabs.open()) untracked(() => this.focusRendered());
      // The last tab was closed: its window goes too.
      else untracked(() => this.dock());
    });
    // Dialogs leave the open terminal free (the overlay ends above it; styles.css), so
    // the user can work with the AI CLI in it while an installer stays open.
    const root = document.documentElement.style;
    const panel = new ResizeObserver(([e]) => root.setProperty('--st-terminal-h', `${e?.borderBoxSize[0]?.blockSize ?? 0}px`));
    panel.observe(this.element.nativeElement);
    inject(DestroyRef).onDestroy(() => {
      panel.disconnect();
      root.removeProperty('--st-terminal-h');
      this.window?.close();
    });
  }

  /** Shows or hides the panel; a detached terminal comes to the front instead. */
  toggle() {
    if (this.docked()) this.tabs.open.set(false);
    else this.tabs.reopen();
  }

  /** Moves the terminals, with everything running in them, to a window of their own. */
  detach() {
    if (this.detached()) return;
    if (!this.tabs.open()) this.tabs.reopen();
    const panel = this.element.nativeElement;
    const content = this.content().nativeElement;
    this.window = openTerminalWindow(`Terminal – ${this.cwd()}`, content, () => {
      panel.append(content);
      this.window = null;
      this.detached.set(false);
      this.moved();
    });
    if (!this.window) return;
    this.detached.set(true);
    this.moved();
  }

  /** Closes the terminal's window, which brings the terminals back to the panel. */
  dock() {
    this.window?.close();
  }

  close(tab: TerminalTab) {
    this.tabs.close(tab, (question) => (this.window ?? window).confirm(question));
  }

  restart() {
    void this.activeView()?.restart();
  }

  private moved() {
    for (const v of this.views()) v.moved();
    this.focusRendered();
  }

  /** Rendered first: a new tab, or one in a collapsed panel, cannot take the focus. */
  private focusRendered() {
    afterNextRender(
      () => {
        if (this.window) void this.trpc.focusTerminalWindow.mutate();
        this.activeView()?.focus();
      },
      { injector: this.injector },
    );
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
