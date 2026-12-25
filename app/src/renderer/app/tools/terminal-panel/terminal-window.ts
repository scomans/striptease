// The page side of the detached terminal (main/terminal-window.ts has the window itself).
import type { Terminal } from '@xterm/xterm';

import { TERMINAL_WINDOW } from '../../../../shared/app-api';

/**
 * Opens the terminal window and moves `content` into it. The window belongs to this page's
 * context, so listeners and state of the moved elements stay alive. `onClosing` runs while
 * the window still exists, whoever closes it: the place to move `content` back.
 */
export function openTerminalWindow(title: string, content: HTMLElement, onClosing: () => void): Window | null {
  const win = window.open('about:blank', TERMINAL_WINDOW);
  if (!win) return null;
  const doc = win.document;
  doc.title = title;
  for (const node of document.head.querySelectorAll<HTMLElement>('style, link[rel="stylesheet"]')) {
    const copy = doc.importNode(node, true);
    // The new document has no <base>.
    if (node instanceof HTMLLinkElement) copy.setAttribute('href', node.href);
    doc.head.append(copy);
  }
  Object.assign(doc.body.style, { display: 'flex', flexDirection: 'column', background: '#0e0f12' });
  doc.body.append(content);

  const frames = trackFrames(doc.defaultView ?? window);
  // A reload of the main page would leave the window behind without its terminal.
  const close = () => win.close();
  window.addEventListener('pagehide', close);
  win.addEventListener('pagehide', () => {
    window.removeEventListener('pagehide', close);
    onClosing();
    for (const callback of frames.values()) window.requestAnimationFrame(callback);
  });
  return win;
}

/** Tells xterm that its element (in `host`) is in another window now. */
export function switchWindow(term: Terminal, host: HTMLElement): void {
  // `open` again on an opened terminal only takes over the new window.
  term.open(host);
  // It keeps listening for mouse drags on the first document though (xterm 6.0.0), so
  // programs that use the mouse, like the AI CLIs, would see clicks but no selecting.
  (term as unknown as { _core: { _document: Document } })._core._document = host.ownerDocument;
}

/**
 * The animation frames requested in `win` that have not run yet. A closing window never runs
 * them, but xterm draws nothing more until its last one ran: they go to the main window.
 */
function trackFrames(win: Window & typeof globalThis): ReadonlyMap<number, FrameRequestCallback> {
  const pending = new Map<number, FrameRequestCallback>();
  const request = win.requestAnimationFrame.bind(win);
  const cancel = win.cancelAnimationFrame.bind(win);
  win.requestAnimationFrame = (callback) => {
    const id = request((time) => {
      pending.delete(id);
      callback(time);
    });
    pending.set(id, callback);
    return id;
  };
  win.cancelAnimationFrame = (id) => {
    pending.delete(id);
    cancel(id);
  };
  return pending;
}
