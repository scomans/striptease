// Connections to the main process (tRPC) and the backend (MessagePort RPC), and themes.
import { DOCUMENT, Injectable, inject, signal } from '@angular/core';
import { createTRPCClient } from '@trpc/client';
import { ipcLink } from 'electron-trpc/renderer';

import type { AppRouter } from '../../../main/router';
import type { ThemeInfo } from '../../../shared/app-api';
import type { BackendApi, PtyEvent, TerminalApi, TerminalMessage } from '../../../shared/backend-api';
import { type Client, createClient } from '../../../shared/rpc';

@Injectable({ providedIn: 'root' })
export class Trpc {
  readonly client = createTRPCClient<AppRouter>({ links: [ipcLink()] });
}

/** Resolves with the MessagePort the preload forwards under `striptease:<name>`. */
function windowPort(name: string): Promise<MessagePort> {
  return new Promise((resolve) => {
    window.addEventListener('message', function handler(e) {
      if (e.data !== `striptease:${name}` || !e.ports[0]) return;
      window.removeEventListener('message', handler);
      resolve(e.ports[0]);
    });
  });
}

// Listen right away: the ports arrive once the page has loaded, possibly before the
// services that use them are created.
const backendPort = windowPort('backend-port');
const terminalPort = windowPort('terminal-port');

/** Typed client for the backend in the utility process. */
@Injectable({ providedIn: 'root' })
export class Backend {
  readonly ready: Promise<Client<BackendApi>> = backendPort.then((port) => {
    port.start();
    return createClient<BackendApi>({
      post: (m) => port.postMessage(m),
      onMessage: (h) => port.addEventListener('message', (e) => h(e.data)),
    });
  });
}

/** Pseudo terminals in the backend (own port) plus their output events. */
@Injectable({ providedIn: 'root' })
export class TerminalService {
  private readonly listeners = new Map<number, (event: PtyEvent) => void>();
  /** Buffered events of terminals whose listener is not registered yet. */
  private readonly early = new Map<number, PtyEvent[]>();
  readonly ready: Promise<Client<TerminalApi>> = terminalPort.then((port) => {
    port.start();
    port.addEventListener('message', (e) => {
      const m = e.data as TerminalMessage;
      if (m?.t !== 'pty') return;
      const l = this.listeners.get(m.id);
      if (l) l(m.event);
      else this.early.set(m.id, [...(this.early.get(m.id) ?? []), m.event]);
    });
    return createClient<TerminalApi>({
      post: (m) => port.postMessage(m),
      onMessage: (h) => port.addEventListener('message', (e) => h(e.data)),
    });
  });

  listen(id: number, listener: (event: PtyEvent) => void): () => void {
    this.listeners.set(id, listener);
    for (const ev of this.early.get(id) ?? []) listener(ev);
    this.early.delete(id);
    return () => this.listeners.delete(id);
  }
}

const THEME_LINK_ID = 'st-theme';

/**
 * Loads themes through the `striptease-theme://` protocol. A theme's CSS is linked after
 * the built-in styles, so its `--st-*` overrides win. The row height is read back from
 * the variables because VirtualList needs it as a number.
 */
@Injectable({ providedIn: 'root' })
export class Themes {
  private readonly doc = inject(DOCUMENT);
  private readonly trpc = inject(Trpc).client;

  readonly available = signal<ThemeInfo[]>([]);
  readonly current = signal('dark');
  /** User accent color; `null` uses the theme's `--st-color-accent`. */
  readonly accent = signal<string | null>(null);
  readonly rowHeight = signal(24);

  async init(): Promise<void> {
    const [themes, settings] = await Promise.all([this.trpc.themes.list.query(), this.trpc.settings.get.query()]);
    this.available.set(themes);
    this.applyAccent(settings.accent);
    await this.apply(themes.some((t) => t.id === settings.theme) ? settings.theme : 'dark');
  }

  async select(id: string): Promise<void> {
    await this.apply(id);
    await this.trpc.settings.setTheme.mutate(id);
  }

  async setAccent(color: string | null): Promise<void> {
    this.applyAccent(color);
    await this.trpc.settings.setAccent.mutate(color);
  }

  /**
   * An inline custom property on <html> beats the theme's stylesheet. Hover, focus and
   * selection derive from the accent in the tokens, so they follow along.
   */
  private applyAccent(color: string | null) {
    const style = this.doc.documentElement.style;
    if (color) style.setProperty('--st-color-accent', color);
    else style.removeProperty('--st-color-accent');
    this.accent.set(color);
  }

  private apply(id: string): Promise<void> {
    let link = this.doc.getElementById(THEME_LINK_ID) as HTMLLinkElement | null;
    if (!link) {
      link = this.doc.createElement('link');
      link.id = THEME_LINK_ID;
      link.rel = 'stylesheet';
      this.doc.head.appendChild(link);
    }
    const loaded = new Promise<void>((resolve) => {
      link.onload = () => resolve();
      link.onerror = () => resolve();
    });
    link.href = `striptease-theme://${id}/theme.css`;
    this.current.set(id);
    return loaded.then(() => this.readMetrics());
  }

  private readMetrics() {
    const raw = getComputedStyle(this.doc.documentElement).getPropertyValue('--st-row-height');
    const px = Number.parseFloat(raw);
    this.rowHeight.set(Number.isFinite(px) && px > 0 ? px : 24);
  }
}
