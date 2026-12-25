// The detached terminal: a second window for the terminal panel, e.g. on another monitor.
// The renderer opens it with `window.open` and moves the terminal into it, so both windows
// share one page context and the shell keeps running. This side gives it its options,
// remembers where it was and closes it with the main window.
import { type BrowserWindow, type BrowserWindowConstructorOptions, screen } from 'electron';

import { type AppSettings, TERMINAL_WINDOW } from '../shared/app-api';
import type { SettingsStore } from './store';

const DEFAULT_SIZE = { width: 900, height: 600 };

/** The remembered bounds, without the position when that monitor is gone. */
function restoredBounds(saved: AppSettings['terminalWindow']) {
  if (!saved) return DEFAULT_SIZE;
  const { x, y, width, height } = saved;
  const area = screen.getDisplayMatching({ x, y, width, height }).workArea;
  const visible = x < area.x + area.width && x + width > area.x && y < area.y + area.height && y + height > area.y;
  return visible ? { x, y, width, height } : { width, height };
}

export class TerminalWindow {
  private window?: BrowserWindow;

  constructor(
    private readonly settings: SettingsStore,
    private readonly icon: string,
  ) {}

  /** Options for the window when the page asks for the terminal's; `null` for any other. */
  options(url: string, frameName: string): BrowserWindowConstructorOptions | null {
    if (url !== 'about:blank' || frameName !== TERMINAL_WINDOW) return null;
    return {
      ...restoredBounds(this.settings.get().terminalWindow),
      minWidth: 320,
      minHeight: 160,
      backgroundColor: '#0e0f12',
      icon: this.icon,
    };
  }

  /** Brings the window to the front, if there is one (a page cannot do that itself). */
  focus(): void {
    if (this.window?.isMinimized()) this.window.restore();
    this.window?.focus();
  }

  attach(main: BrowserWindow, child: BrowserWindow): void {
    this.window = child;
    // Its page is only a frame for the terminal: no menu, so no reload either.
    child.removeMenu();
    if (this.settings.get().terminalWindow?.maximized) child.maximize();
    // The page closes the window itself (Dock), which skips 'close', and at 'closed' the
    // bounds are gone: so they are noted along the way.
    let last: AppSettings['terminalWindow'];
    const note = () => (last = { ...child.getNormalBounds(), maximized: child.isMaximized() });
    child.on('resize', note).on('move', note).on('maximize', note).on('unmaximize', note);
    child.once('closed', () => {
      if (last) this.settings.update({ terminalWindow: last });
    });
    const close = () => child.close();
    main.once('closed', close);
    child.once('closed', () => {
      this.window = undefined;
      main.off('closed', close);
      // The terminal is back in the main window: so is the keyboard.
      if (!main.isDestroyed() && !main.isMinimized()) main.focus();
    });
  }
}
