// Terminal panel backend (PLAN 4.6.8): pseudo terminals from the Rust addon, served on
// a MessagePort of their own so the terminal stream never queues behind list requests.
import { homedir } from 'node:os';

import type { TerminalApi, TerminalMessage } from '../../shared/backend-api';
import { type Endpoint, serve } from '../../shared/rpc';
import { native } from '../native';

/** Claude Code's command line or executable (native install, npm package, Windows). */
const CLAUDE = /(^|[\\/])claude(\.exe|\.cmd)?$|[\\/]claude[\\/]versions[\\/]|claude-code/i;

function shell(): { file: string; args: string[] } {
  if (process.platform === 'win32') return { file: 'powershell.exe', args: ['-NoLogo'] };
  return { file: process.env.SHELL || '/bin/bash', args: ['-l'] };
}

export function serveTerminal(endpoint: Endpoint, onClose: (cb: () => void) => void): void {
  const open = new Set<number>();
  const api: TerminalApi = {
    open: (cwd, cols, rows, command) => {
      const { file, args } = shell();
      const id = native.ptySpawn(
        {
          file,
          args,
          cwd: cwd || homedir(),
          cols,
          rows,
          env: ['TERM=xterm-256color', 'COLORTERM=truecolor', `STRIPTEASE_INSTANCE=${cwd}`],
        },
        (event) => {
          if (event.kind === 'exit') open.delete(id);
          endpoint.post({ t: 'pty', id, event } satisfies TerminalMessage);
        },
      );
      open.add(id);
      if (command) native.ptyWrite(id, command + '\r');
      return id;
    },
    write: (id, data) => native.ptyWrite(id, data),
    resize: (id, cols, rows) => native.ptyResize(id, cols, rows),
    kill: (id) => native.ptyKill(id),
    claudeRunning: (id) => native.ptyForeground(id).some((a) => CLAUDE.test(a)),
  };
  serve(endpoint, api);
  // Page reload or window close: end the shells of that page.
  onClose(() => {
    for (const id of open) native.ptyKill(id);
    open.clear();
  });
}
