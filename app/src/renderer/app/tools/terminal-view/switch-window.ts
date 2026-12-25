// xterm in a page with two windows (the panel can be in one of its own).
import type { Terminal } from '@xterm/xterm';

/** Tells xterm that its element (in `host`) is in another window now. */
export function switchWindow(term: Terminal, host: HTMLElement): void {
  // `open` again on an opened terminal only takes over the new window.
  term.open(host);
  // It keeps listening for mouse drags on the first document though (xterm 6.0.0), so
  // programs that use the mouse, like the AI CLIs, would see clicks but no selecting.
  (term as unknown as { _core: { _document: Document } })._core._document = host.ownerDocument;
}
