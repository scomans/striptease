// The page side of the detached terminal (main/terminal-window.ts has the window itself).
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
  const styles = mirrorStyles(doc);
  Object.assign(doc.body.style, { display: 'flex', flexDirection: 'column', background: '#0e0f12' });
  doc.body.append(content);

  const frames = trackFrames(doc.defaultView ?? window);
  // A reload of the main page would leave the window behind without its terminal.
  const close = () => win.close();
  window.addEventListener('pagehide', close);
  win.addEventListener('pagehide', () => {
    window.removeEventListener('pagehide', close);
    styles.disconnect();
    onClosing();
    for (const callback of frames.values()) window.requestAnimationFrame(callback);
  });
  return win;
}

/**
 * Keeps the style sheets of `doc` the same as the main document's. Angular adds a component's
 * styles when it first renders one, which can be after the window opened (the first terminal).
 */
function mirrorStyles(doc: Document): MutationObserver {
  const copies = new Map<Node, HTMLElement>();
  const add = (node: Node) => {
    if (!(node instanceof HTMLElement) || !node.matches('style, link[rel="stylesheet"]')) return;
    const copy = doc.importNode(node, true);
    // The new document has no <base>.
    if (node instanceof HTMLLinkElement) copy.setAttribute('href', node.href);
    copies.set(node, copy);
    doc.head.append(copy);
  };
  document.head.childNodes.forEach(add);
  const observer = new MutationObserver((changes) => {
    for (const { addedNodes, removedNodes } of changes) {
      for (const node of removedNodes) {
        copies.get(node)?.remove();
        copies.delete(node);
      }
      addedNodes.forEach(add);
    }
  });
  observer.observe(document.head, { childList: true });
  return observer;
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
