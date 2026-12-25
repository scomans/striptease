// Copying out of the terminal: by keyboard, and by the programs in it.
import type { Terminal } from '@xterm/xterm';

/**
 * Sets up copying for `term`, which is shown in `host`.
 *
 * Ctrl+C copies while text is selected and interrupts otherwise, Ctrl+Shift+C only copies.
 * Programs copy with OSC 52, as Claude Code does with text selected in it. They can only
 * write the clipboard: a request to read it gets no answer. In programs that use the mouse,
 * selecting past them with Shift copies right away, like selecting in them does.
 */
export function copyFromTerminal(term: Terminal, host: HTMLElement, write: (text: string) => void): void {
  term.attachCustomKeyEventHandler((e) => {
    if (e.code !== 'KeyC' || !e.ctrlKey || e.altKey || e.metaKey) return true;
    if (!term.hasSelection()) return !e.shiftKey;
    if (e.type === 'keydown') {
      write(term.getSelection());
      // The next Ctrl+C interrupts again.
      term.clearSelection();
    }
    e.preventDefault();
    return false;
  });
  // On release, not on xterm's selection event: that one stays silent when the same cells are
  // selected again, even with new text in them. Captured, as xterm stops the event.
  const copySelected = () => {
    if (term.modes.mouseTrackingMode !== 'none' && term.hasSelection()) write(term.getSelection());
  };
  host.addEventListener(
    'mousedown',
    (e) => {
      // After xterm's own listener, which finishes the selection.
      if (e.shiftKey) host.ownerDocument.addEventListener('mouseup', () => setTimeout(copySelected), { once: true });
    },
    { capture: true },
  );
  // `<targets>;<base64 text>`, with `?` instead of the text to read.
  term.parser.registerOscHandler(52, (data) => {
    const text = decodeBase64(data.slice(data.indexOf(';') + 1));
    if (text) write(text);
    return true;
  });
}

/** UTF-8 text from base64; `null` when it is none. */
function decodeBase64(data: string): string | null {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}
